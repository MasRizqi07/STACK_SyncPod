import type {
  Ack,
  ClientPresenceStatus,
  ErrorCode,
  PodMemberDTO,
  PodSnapshot,
  PresenceStatus,
  QuestionDTO,
  SocraticHint,
  TimerAction,
} from '@syncpod/shared';
import { AuthzError } from '@syncpod/db';
import { PodMutex } from '../lock/pod-mutex.js';
import { RateLimiter } from '../rate-limit/token-bucket.js';
import type { RealtimeStore, StoredPodRecord } from '../store/types.js';
import {
  advancePhaseOnExpiry,
  applyTimerAction,
  getPhaseDurationSec,
  recoverExpiredTimerState,
  startSprint,
  type TimerState,
} from './timer-machine.js';

interface RuntimePod {
  record: StoredPodRecord;
  connectedSocketsByUser: Map<string, Set<string>>;
  presenceByUser: Map<string, PresenceStatus>;
  preGeminiStatusByUser: Map<string, ClientPresenceStatus>;
  focusLastAccruedAt: number | null;
  phaseTimer: ReturnType<typeof setTimeout> | null;
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface PodManagerCallbacks {
  broadcastPodState: (podId: string, snapshot: PodSnapshot) => void;
  broadcastPresence: (podId: string, userId: string, status: PresenceStatus) => void;
  broadcastQueue: (podId: string, questions: QuestionDTO[]) => void;
  finalizeYjsPod: (podId: string) => Promise<string>;
}

export interface PodManagerOptions {
  store: RealtimeStore;
  callbacks: PodManagerCallbacks;
  maxRounds: number;
  podIdleMinutes: number;
  disconnectGraceMs?: number;
  now?: () => number;
  rateLimiter?: RateLimiter;
}

function fail<T>(code: ErrorCode, message: string): Ack<T> {
  return { ok: false, error: { code, message } };
}

function ok<T>(data: T): Ack<T> {
  return { ok: true, data };
}

function mapAuthzError<T>(err: unknown): Ack<T> {
  if (err instanceof AuthzError) {
    return fail(err.code, err.message);
  }
  return fail('INVALID_STATE', 'Operation failed');
}

/**
 * Authoritative live PodProjection & lifecycle manager (DESIGN B5, B6, D9, C1.6a/b).
 */
export class PodManager {
  private readonly store: RealtimeStore;
  private readonly callbacks: PodManagerCallbacks;
  private readonly maxRounds: number;
  private readonly podIdleMs: number;
  private readonly disconnectGraceMs: number;
  private readonly now: () => number;
  private readonly mutex = new PodMutex();
  private readonly rateLimiter: RateLimiter;
  private readonly pods = new Map<string, RuntimePod>();
  private readonly socketMembership = new Map<string, Set<string>>();

  constructor(options: PodManagerOptions) {
    this.store = options.store;
    this.callbacks = options.callbacks;
    this.maxRounds = options.maxRounds;
    this.podIdleMs = options.podIdleMinutes * 60 * 1000;
    this.disconnectGraceMs = options.disconnectGraceMs ?? 10_000;
    this.now = options.now ?? (() => Date.now());
    this.rateLimiter = options.rateLimiter ?? new RateLimiter();
  }

  public async recoverActivePods(): Promise<number> {
    const activeRecords = await this.store.listActivePods();
    const nowMs = this.now();
    let recoveredCount = 0;

    for (const record of activeRecords) {
      const initialTimer: TimerState = {
        phase: record.phase,
        round: record.round,
        phaseEndsAt: record.phaseEndsAt,
        pausedRemainingMs: record.pausedRemainingMs,
        focusDurationSec: record.focusDurationSec,
        breakDurationSec: record.breakDurationSec,
        maxRounds: this.maxRounds,
      };

      // C1.6a: advance expired phases sequentially without crediting downtime focusedSec.
      const recovered = recoverExpiredTimerState(initialTimer, nowMs);
      const changed =
        recovered.phase !== record.phase ||
        recovered.round !== record.round ||
        recovered.phaseEndsAt !== record.phaseEndsAt ||
        recovered.pausedRemainingMs !== record.pausedRemainingMs;

      if (changed) {
        record.phase = recovered.phase;
        record.round = recovered.round;
        record.phaseEndsAt = recovered.phaseEndsAt;
        record.pausedRemainingMs = recovered.pausedRemainingMs;
        const endedAt = recovered.phase === 'COMPLETED' ? nowMs : record.endedAt;
        record.endedAt = endedAt;
        await this.store.savePodTimerState({
          podId: record.podId,
          phase: record.phase,
          round: record.round,
          phaseEndsAt: record.phaseEndsAt,
          pausedRemainingMs: record.pausedRemainingMs,
          endedAt,
        });
      }

      if (record.phase !== 'COMPLETED') {
        const runtime = this.createRuntimePod(record);
        this.pods.set(record.podId, runtime);
        this.schedulePhaseTimer(runtime);
        this.scheduleIdleCheck(runtime);
        recoveredCount += 1;
      }
    }

    return recoveredCount;
  }

  public registerNewPod(record: StoredPodRecord): void {
    if (this.pods.has(record.podId)) return;
    const runtime = this.createRuntimePod(record);
    this.pods.set(record.podId, runtime);
    this.scheduleIdleCheck(runtime);
  }

  private createRuntimePod(record: StoredPodRecord): RuntimePod {
    const presenceByUser = new Map<string, PresenceStatus>();
    for (const member of record.members) {
      presenceByUser.set(member.userId, member.isSimulated ? 'IN_FOCUS' : 'DISCONNECTED');
    }

    return {
      record,
      connectedSocketsByUser: new Map(),
      presenceByUser,
      preGeminiStatusByUser: new Map(),
      focusLastAccruedAt:
        record.phase === 'FOCUS' && record.pausedRemainingMs === null ? this.now() : null,
      phaseTimer: null,
      disconnectTimers: new Map(),
      idleTimer: null,
    };
  }

  private async ensureRuntimePod(podId: string): Promise<RuntimePod | null> {
    const existing = this.pods.get(podId);
    if (existing) return existing;

    const record = await this.store.getPod(podId);
    if (!record) return null;

    const runtime = this.createRuntimePod(record);
    this.pods.set(podId, runtime);
    this.schedulePhaseTimer(runtime);
    return runtime;
  }

  private toTimerState(record: StoredPodRecord): TimerState {
    return {
      phase: record.phase,
      round: record.round,
      phaseEndsAt: record.phaseEndsAt,
      pausedRemainingMs: record.pausedRemainingMs,
      focusDurationSec: record.focusDurationSec,
      breakDurationSec: record.breakDurationSec,
      maxRounds: this.maxRounds,
    };
  }

  public buildSnapshot(runtime: RuntimePod): PodSnapshot {
    const { record } = runtime;
    const members: PodMemberDTO[] = record.members.map((m) => ({
      userId: m.userId,
      name: m.name,
      universityName: m.universityName,
      role: m.role,
      status: runtime.presenceByUser.get(m.userId) ?? 'DISCONNECTED',
      ...(m.isSimulated ? { isSimulated: true } : {}),
      focusedSec: m.focusedSec ?? 0,
    }));

    return {
      podId: record.podId,
      module: record.module,
      phase: record.phase,
      round: record.round,
      phaseEndsAt: record.phaseEndsAt,
      pausedRemainingMs: record.pausedRemainingMs,
      phaseDurationSec: getPhaseDurationSec(this.toTimerState(record)),
      serverNow: this.now(),
      leaderId: record.leaderId,
      members,
      questions: record.questions.map((q) => ({ ...q })),
    };
  }

  private async accrueFocusSeconds(runtime: RuntimePod, nowMs: number): Promise<void> {
    if (
      runtime.record.phase !== 'FOCUS' ||
      runtime.record.pausedRemainingMs !== null ||
      runtime.focusLastAccruedAt === null
    ) {
      runtime.focusLastAccruedAt = null;
      return;
    }

    const elapsedSec = Math.floor((nowMs - runtime.focusLastAccruedAt) / 1000);
    if (elapsedSec <= 0) return;

    runtime.focusLastAccruedAt += elapsedSec * 1000;
    const increments = new Map<string, number>();

    for (const member of runtime.record.members) {
      const connected =
        member.isSimulated === true ||
        (runtime.connectedSocketsByUser.get(member.userId)?.size ?? 0) > 0;
      if (!connected) continue;
      member.focusedSec = (member.focusedSec ?? 0) + elapsedSec;
      increments.set(member.userId, elapsedSec);
    }

    if (increments.size > 0) {
      await this.store.incrementFocusedSec(runtime.record.podId, increments);
    }
  }

  private schedulePhaseTimer(runtime: RuntimePod): void {
    if (runtime.phaseTimer) {
      clearTimeout(runtime.phaseTimer);
      runtime.phaseTimer = null;
    }

    const { phase, phaseEndsAt, pausedRemainingMs, podId } = runtime.record;
    if ((phase !== 'FOCUS' && phase !== 'BREAK') || pausedRemainingMs !== null || phaseEndsAt === null) {
      return;
    }

    const delayMs = Math.max(0, phaseEndsAt - this.now());
    runtime.phaseTimer = setTimeout(() => {
      runtime.phaseTimer = null;
      void this.handlePhaseExpiry(podId);
    }, delayMs);
  }

  private async handlePhaseExpiry(podId: string): Promise<void> {
    await this.mutex.runExclusive(podId, async () => {
      const runtime = this.pods.get(podId);
      if (!runtime) return;
      const { record } = runtime;
      if (
        (record.phase !== 'FOCUS' && record.phase !== 'BREAK') ||
        record.pausedRemainingMs !== null ||
        record.phaseEndsAt === null
      ) {
        return;
      }

      const nowMs = this.now();
      if (nowMs < record.phaseEndsAt - 10) {
        this.schedulePhaseTimer(runtime);
        return;
      }

      await this.accrueFocusSeconds(runtime, nowMs);
      const next = advancePhaseOnExpiry(this.toTimerState(record), nowMs);
      await this.commitTimerState(runtime, next, nowMs);
    });
  }

  private async commitTimerState(
    runtime: RuntimePod,
    next: TimerState,
    nowMs: number,
  ): Promise<PodSnapshot> {
    const { record } = runtime;
    record.phase = next.phase;
    record.round = next.round;
    record.phaseEndsAt = next.phaseEndsAt;
    record.pausedRemainingMs = next.pausedRemainingMs;

    if (record.phase === 'FOCUS' && record.pausedRemainingMs === null) {
      runtime.focusLastAccruedAt = nowMs;
      if (record.startedAt === null) {
        record.startedAt = nowMs;
      }
    } else {
      runtime.focusLastAccruedAt = null;
    }

    let notesSnapshot: string | undefined;
    if (record.phase === 'COMPLETED') {
      record.endedAt = nowMs;
      this.clearAllTimers(runtime);
      notesSnapshot = await this.callbacks.finalizeYjsPod(record.podId);
      record.notesSnapshot = notesSnapshot;
    } else {
      this.schedulePhaseTimer(runtime);
    }

    await this.store.savePodTimerState({
      podId: record.podId,
      phase: record.phase,
      round: record.round,
      phaseEndsAt: record.phaseEndsAt,
      pausedRemainingMs: record.pausedRemainingMs,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      notesSnapshot,
    });

    const snapshot = this.buildSnapshot(runtime);
    this.callbacks.broadcastPodState(record.podId, snapshot);
    return snapshot;
  }

  private scheduleIdleCheck(runtime: RuntimePod): void {
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = null;
    }
    if (runtime.record.phase === 'COMPLETED') return;

    const connectedHumanCount = Array.from(runtime.connectedSocketsByUser.values()).filter(
      (set) => set.size > 0,
    ).length;

    if (connectedHumanCount > 0) return;

    const podId = runtime.record.podId;
    runtime.idleTimer = setTimeout(() => {
      runtime.idleTimer = null;
      void this.endIdlePod(podId);
    }, this.podIdleMs);
  }

  private async endIdlePod(podId: string): Promise<void> {
    await this.mutex.runExclusive(podId, async () => {
      const runtime = this.pods.get(podId);
      if (!runtime || runtime.record.phase === 'COMPLETED') return;

      const connectedHumanCount = Array.from(runtime.connectedSocketsByUser.values()).filter(
        (set) => set.size > 0,
      ).length;
      if (connectedHumanCount > 0) return;

      const nowMs = this.now();
      await this.accrueFocusSeconds(runtime, nowMs);
      const outcome = applyTimerAction(this.toTimerState(runtime.record), 'END', nowMs);
      if (outcome.ok) {
        await this.commitTimerState(runtime, outcome.state, nowMs);
      }
    });
  }

  private async transferLeadershipIfNeeded(runtime: RuntimePod, departedUserId: string): Promise<void> {
    if (runtime.record.leaderId !== departedUserId) return;
    if (runtime.record.phase === 'COMPLETED') return;

    const candidate = runtime.record.members
      .filter(
        (m) =>
          m.userId !== departedUserId &&
          !m.isSimulated &&
          (runtime.connectedSocketsByUser.get(m.userId)?.size ?? 0) > 0,
      )
      .sort((a, b) => a.joinedAt - b.joinedAt)[0];

    if (!candidate) return;

    const oldLeader = runtime.record.members.find((m) => m.userId === departedUserId);
    if (oldLeader) {
      oldLeader.role = 'MEMBER';
      await this.store.updateMemberRole(runtime.record.podId, oldLeader.userId, 'MEMBER');
    }
    candidate.role = 'LEADER';
    runtime.record.leaderId = candidate.userId;
    await this.store.updateMemberRole(runtime.record.podId, candidate.userId, 'LEADER');
    this.callbacks.broadcastPodState(runtime.record.podId, this.buildSnapshot(runtime));
  }

  public async joinPod(userId: string, podId: string, socketId: string): Promise<Ack<PodSnapshot>> {
    try {
      await this.store.assertMember(userId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = await this.ensureRuntimePod(podId);
      if (!runtime) {
        return fail('POD_NOT_FOUND', 'Pod not found');
      }

      const disconnectTimer = runtime.disconnectTimers.get(userId);
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        runtime.disconnectTimers.delete(userId);
      }

      let sockets = runtime.connectedSocketsByUser.get(userId);
      if (!sockets) {
        sockets = new Set();
        runtime.connectedSocketsByUser.set(userId, sockets);
      }
      sockets.add(socketId);

      let joinedPods = this.socketMembership.get(socketId);
      if (!joinedPods) {
        joinedPods = new Set();
        this.socketMembership.set(socketId, joinedPods);
      }
      joinedPods.add(podId);

      if (runtime.idleTimer) {
        clearTimeout(runtime.idleTimer);
        runtime.idleTimer = null;
      }

      const prevStatus = runtime.presenceByUser.get(userId);
      if (prevStatus !== 'ASKING_GEMINI') {
        runtime.presenceByUser.set(userId, 'IN_FOCUS');
        if (prevStatus !== 'IN_FOCUS') {
          this.callbacks.broadcastPresence(podId, userId, 'IN_FOCUS');
        }
      }

      const snapshot = this.buildSnapshot(runtime);
      return ok(snapshot);
    });
  }

  public async leavePod(
    userId: string,
    podId: string,
    socketId: string,
  ): Promise<Ack<{ left: true }>> {
    try {
      await this.store.assertMember(userId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = this.pods.get(podId);
      if (!runtime) {
        return ok({ left: true });
      }

      const nowMs = this.now();
      await this.accrueFocusSeconds(runtime, nowMs);

      const sockets = runtime.connectedSocketsByUser.get(userId);
      if (sockets) {
        sockets.delete(socketId);
        if (sockets.size === 0) {
          runtime.connectedSocketsByUser.delete(userId);
        }
      }
      this.socketMembership.get(socketId)?.delete(podId);

      if ((runtime.connectedSocketsByUser.get(userId)?.size ?? 0) === 0) {
        const pendingDisconnect = runtime.disconnectTimers.get(userId);
        if (pendingDisconnect) {
          clearTimeout(pendingDisconnect);
          runtime.disconnectTimers.delete(userId);
        }
        runtime.presenceByUser.set(userId, 'DISCONNECTED');
        this.callbacks.broadcastPresence(podId, userId, 'DISCONNECTED');
        await this.transferLeadershipIfNeeded(runtime, userId);
        this.scheduleIdleCheck(runtime);
      }

      return ok({ left: true });
    });
  }

  public async handleSocketDisconnect(userId: string, socketId: string): Promise<void> {
    const joinedPods = this.socketMembership.get(socketId);
    this.socketMembership.delete(socketId);
    if (!joinedPods || joinedPods.size === 0) return;

    for (const podId of joinedPods) {
      await this.mutex.runExclusive(podId, async () => {
        const runtime = this.pods.get(podId);
        if (!runtime) return;

        const nowMs = this.now();
        await this.accrueFocusSeconds(runtime, nowMs);

        const sockets = runtime.connectedSocketsByUser.get(userId);
        if (sockets) {
          sockets.delete(socketId);
          if (sockets.size === 0) {
            runtime.connectedSocketsByUser.delete(userId);
          }
        }

        if ((runtime.connectedSocketsByUser.get(userId)?.size ?? 0) > 0) {
          return;
        }

        // Wait 10s grace before marking DISCONNECTED & failing over LEADER (B6, FR-3.4).
        const existingTimer = runtime.disconnectTimers.get(userId);
        if (existingTimer) clearTimeout(existingTimer);

        const graceTimer = setTimeout(() => {
          runtime.disconnectTimers.delete(userId);
          void this.mutex.runExclusive(podId, async () => {
            const current = this.pods.get(podId);
            if (!current) return;
            if ((current.connectedSocketsByUser.get(userId)?.size ?? 0) > 0) return;

            current.presenceByUser.set(userId, 'DISCONNECTED');
            this.callbacks.broadcastPresence(podId, userId, 'DISCONNECTED');
            await this.transferLeadershipIfNeeded(current, userId);
            this.scheduleIdleCheck(current);
          });
        }, this.disconnectGraceMs);

        runtime.disconnectTimers.set(userId, graceTimer);
      });
    }
  }

  public async startPod(userId: string, podId: string): Promise<Ack<PodSnapshot>> {
    try {
      await this.store.assertLeader(userId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = await this.ensureRuntimePod(podId);
      if (!runtime) {
        return fail('POD_NOT_FOUND', 'Pod not found');
      }

      const nowMs = this.now();
      const outcome = startSprint(this.toTimerState(runtime.record), nowMs);
      if (!outcome.ok) {
        return fail(outcome.code, outcome.message);
      }

      const snapshot = await this.commitTimerState(runtime, outcome.state, nowMs);
      return ok(snapshot);
    });
  }

  public async controlTimer(
    userId: string,
    podId: string,
    action: TimerAction,
  ): Promise<Ack<PodSnapshot>> {
    try {
      await this.store.assertLeader(userId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = await this.ensureRuntimePod(podId);
      if (!runtime) {
        return fail('POD_NOT_FOUND', 'Pod not found');
      }

      const nowMs = this.now();
      await this.accrueFocusSeconds(runtime, nowMs);
      const outcome = applyTimerAction(this.toTimerState(runtime.record), action, nowMs);
      if (!outcome.ok) {
        return fail(outcome.code, outcome.message);
      }

      const snapshot = await this.commitTimerState(runtime, outcome.state, nowMs);
      return ok(snapshot);
    });
  }

  public async setPresence(
    userId: string,
    podId: string,
    status: ClientPresenceStatus,
  ): Promise<Ack<{ updated: true }>> {
    try {
      await this.store.assertMember(userId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = await this.ensureRuntimePod(podId);
      if (!runtime) {
        return fail('POD_NOT_FOUND', 'Pod not found');
      }
      if (runtime.presenceByUser.get(userId) === 'ASKING_GEMINI') {
        runtime.preGeminiStatusByUser.set(userId, status);
        return ok({ updated: true });
      }
      runtime.presenceByUser.set(userId, status);
      this.callbacks.broadcastPresence(podId, userId, status);
      return ok({ updated: true });
    });
  }

  public setServerGeminiStatus(
    podId: string,
    userId: string,
    action: 'ASKING_GEMINI' | 'RESTORE',
  ): void {
    const runtime = this.pods.get(podId);
    if (!runtime) return;

    if (action === 'ASKING_GEMINI') {
      const current = runtime.presenceByUser.get(userId);
      if (current === 'IN_FOCUS' || current === 'TAKING_NOTES') {
        runtime.preGeminiStatusByUser.set(userId, current);
      } else {
        runtime.preGeminiStatusByUser.set(userId, 'IN_FOCUS');
      }
      runtime.presenceByUser.set(userId, 'ASKING_GEMINI');
      this.callbacks.broadcastPresence(podId, userId, 'ASKING_GEMINI');
      return;
    }

    const connected = (runtime.connectedSocketsByUser.get(userId)?.size ?? 0) > 0;
    const restored: PresenceStatus = connected
      ? (runtime.preGeminiStatusByUser.get(userId) ?? 'IN_FOCUS')
      : 'DISCONNECTED';
    runtime.preGeminiStatusByUser.delete(userId);
    runtime.presenceByUser.set(userId, restored);
    this.callbacks.broadcastPresence(podId, userId, restored);
  }

  public async addQuestion(
    userId: string,
    podId: string,
    text: string,
  ): Promise<Ack<QuestionDTO>> {
    try {
      await this.store.assertMember(userId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    const limit = this.rateLimiter.consume(`queue:add:${userId}`, 5, 10_000, this.now());
    if (!limit.allowed) {
      return fail('RATE_LIMITED', 'Too many question requests');
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = await this.ensureRuntimePod(podId);
      if (!runtime) {
        return fail('POD_NOT_FOUND', 'Pod not found');
      }
      if (runtime.record.phase === 'COMPLETED') {
        return fail('INVALID_STATE', 'Cannot add question to a completed pod');
      }

      const result = await this.store.addQuestion({ podId, authorId: userId, text });
      if (!result.ok) {
        return fail(result.code, 'One question per member per pod');
      }

      runtime.record.questions.push(result.question);
      this.callbacks.broadcastQueue(podId, runtime.record.questions);
      return ok(result.question);
    });
  }

  public async resolveQuestion(
    userId: string,
    podId: string,
    questionId: string,
  ): Promise<Ack<{ resolved: true }>> {
    let role: 'LEADER' | 'MEMBER';
    try {
      const membership = await this.store.assertMember(userId, podId);
      role = membership.role;
    } catch (err) {
      return mapAuthzError(err);
    }

    return this.mutex.runExclusive(podId, async () => {
      const runtime = await this.ensureRuntimePod(podId);
      if (!runtime) {
        return fail('POD_NOT_FOUND', 'Pod not found');
      }

      const existing = runtime.record.questions.find((q) => q.id === questionId);
      if (!existing) {
        return fail('VALIDATION_FAILED', 'Question not found in pod');
      }
      if (existing.authorId !== userId && role !== 'LEADER') {
        return fail('FORBIDDEN', 'Only question author or pod leader can resolve');
      }

      const updated = await this.store.resolveQuestion(podId, questionId);
      if (!updated) {
        return fail('VALIDATION_FAILED', 'Question not found in pod');
      }

      existing.resolved = true;
      this.callbacks.broadcastQueue(podId, runtime.record.questions);
      return ok({ resolved: true });
    });
  }

  public applySocraticHint(podId: string, questionId: string, hint: SocraticHint): void {
    const runtime = this.pods.get(podId);
    if (!runtime) return;
    const question = runtime.record.questions.find((q) => q.id === questionId);
    if (question) {
      question.aiHint = hint;
    }
  }

  public async giveEndorsement(
    fromUserId: string,
    podId: string,
    toUserId: string,
  ): Promise<Ack<{ endorsed: true }>> {
    try {
      await this.store.assertMember(fromUserId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    if (fromUserId === toUserId) {
      return fail('VALIDATION_FAILED', 'Cannot endorse yourself');
    }

    try {
      await this.store.assertMember(toUserId, podId);
    } catch (err) {
      return mapAuthzError(err);
    }

    const pod = await this.store.getPod(podId);
    if (!pod) {
      return fail('POD_NOT_FOUND', 'Pod not found');
    }
    if (pod.phase !== 'COMPLETED') {
      return fail('INVALID_STATE', 'Endorsements are allowed only after pod completion');
    }

    await this.store.giveEndorsement({ podId, fromUserId, toUserId });
    return ok({ endorsed: true });
  }

  private clearAllTimers(runtime: RuntimePod): void {
    if (runtime.phaseTimer) {
      clearTimeout(runtime.phaseTimer);
      runtime.phaseTimer = null;
    }
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = null;
    }
    for (const timer of runtime.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    runtime.disconnectTimers.clear();
  }

  public dispose(): void {
    for (const runtime of this.pods.values()) {
      this.clearAllTimers(runtime);
    }
    this.pods.clear();
    this.socketMembership.clear();
  }
}
