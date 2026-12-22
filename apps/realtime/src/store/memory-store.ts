import { AuthzError } from '@syncpod/db';
import {
  BOT_ACCOUNTS,
  MODULE_CATALOG,
  type ModuleTreeNode,
  type PodPhase,
  type PodRole,
  type QuestionDTO,
  type SocraticHint,
  type Urgency,
  type WaitingRequest,
} from '@syncpod/shared';
import type {
  CreatePodFromRequestsInput,
  RealtimeStore,
  StoredModuleInfo,
  StoredPodMember,
  StoredPodRecord,
} from './types.js';

export interface MemoryUserRecord {
  id: string;
  email: string;
  name: string;
  universityName: string;
  isSimulated?: boolean;
}

/**
 * Deterministic in-memory RealtimeStore mirroring Prisma constraints (partial unique index,
 * unique question per author/pod, unique endorsement) for fast Socket.IO & Yjs integration suites.
 */
export class MemoryRealtimeStore implements RealtimeStore {
  private readonly users = new Map<string, MemoryUserRecord>();
  private readonly modules = new Map<string, StoredModuleInfo>();
  private readonly matchRequests = new Map<string, WaitingRequest & { status: 'WAITING' | 'MATCHED' | 'CANCELLED'; podId?: string }>();
  private readonly pods = new Map<string, StoredPodRecord>();
  private readonly endorsements = new Set<string>();
  private seq = 1;

  constructor(seedUsers: readonly MemoryUserRecord[] = []) {
    // Seed canonical 3-tier syllabus from packages/shared
    const indexNodes = (nodes: readonly ModuleTreeNode[]) => {
      for (const node of nodes) {
        this.modules.set(node.id, {
          id: node.id,
          title: node.title,
          path: [...node.path],
          isLeaf: node.isLeaf,
        });
        if (node.children) {
          indexNodes(node.children);
        }
      }
    };
    indexNodes(MODULE_CATALOG);

    for (const bot of BOT_ACCOUNTS) {
      const botId = bot.email.split('@')[0]!;
      this.users.set(botId, {
        id: botId,
        email: bot.email,
        name: bot.name,
        universityName: bot.universityName,
        isSimulated: true,
      });
    }

    for (const user of seedUsers) {
      this.users.set(user.id, user);
    }
  }

  public registerUser(user: MemoryUserRecord): void {
    this.users.set(user.id, user);
  }

  public seedPod(pod: StoredPodRecord): void {
    this.pods.set(pod.podId, structuredClone(pod));
  }

  private getUser(userId: string): MemoryUserRecord {
    return (
      this.users.get(userId) ?? {
        id: userId,
        email: `${userId}@demo.syncpod.local`,
        name: userId,
        universityName: 'ITATS',
      }
    );
  }

  public async getModuleInfo(moduleId: string): Promise<StoredModuleInfo | null> {
    return this.modules.get(moduleId) ?? null;
  }

  public async getActivePodIdForUser(userId: string): Promise<string | null> {
    for (const pod of this.pods.values()) {
      if (pod.phase !== 'COMPLETED' && pod.members.some((m) => m.userId === userId)) {
        return pod.podId;
      }
    }
    return null;
  }

  public async createMatchRequest(input: {
    userId: string;
    moduleId: string;
    urgency: Urgency;
    windowStart: Date;
    windowEnd: Date;
    now: Date;
  }): Promise<{ ok: true; request: WaitingRequest } | { ok: false; code: 'ALREADY_MATCHING' }> {
    for (const req of this.matchRequests.values()) {
      if (req.userId === input.userId && req.status === 'WAITING') {
        return { ok: false, code: 'ALREADY_MATCHING' };
      }
    }

    const id = `req-${this.seq++}`;
    const record = {
      id,
      userId: input.userId,
      moduleId: input.moduleId,
      urgency: input.urgency,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      graceStartedAt: input.now,
      createdAt: input.now,
      status: 'WAITING' as const,
    };
    this.matchRequests.set(id, record);
    return {
      ok: true,
      request: {
        id: record.id,
        userId: record.userId,
        moduleId: record.moduleId,
        urgency: record.urgency,
        windowStart: record.windowStart,
        windowEnd: record.windowEnd,
        graceStartedAt: record.graceStartedAt,
        createdAt: record.createdAt,
      },
    };
  }

  public async cancelMatchRequest(userId: string): Promise<boolean> {
    let cancelled = false;
    for (const req of this.matchRequests.values()) {
      if (req.userId === userId && req.status === 'WAITING') {
        req.status = 'CANCELLED';
        cancelled = true;
      }
    }
    return cancelled;
  }

  public async listWaitingRequests(): Promise<WaitingRequest[]> {
    return Array.from(this.matchRequests.values())
      .filter((r) => r.status === 'WAITING')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  public async resetGraceStartedAt(requestIds: readonly string[], now: Date): Promise<void> {
    for (const id of requestIds) {
      const req = this.matchRequests.get(id);
      if (req && req.status === 'WAITING') {
        req.graceStartedAt = now;
      }
    }
  }

  public async createPodFromMatchRequests(
    input: CreatePodFromRequestsInput,
  ): Promise<StoredPodRecord | null> {
    const reqs = input.requestIds
      .map((id) => this.matchRequests.get(id))
      .filter((r): r is NonNullable<typeof r> => Boolean(r && r.status === 'WAITING'));

    if (reqs.length !== input.requestIds.length || reqs.length === 0) {
      return null;
    }

    reqs.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const moduleInfo = this.modules.get(reqs[0]!.moduleId);
    if (!moduleInfo) return null;

    const podId = `pod-${String(this.seq++).padStart(3, '0')}`;
    const now = Date.now();
    const members: StoredPodMember[] = reqs.map((req, idx) => {
      const user = this.getUser(req.userId);
      return {
        userId: user.id,
        name: user.name,
        universityName: user.universityName,
        role: idx === 0 ? 'LEADER' : 'MEMBER',
        status: 'IN_FOCUS',
        isSimulated: user.isSimulated,
        focusedSec: 0,
        joinedAt: now + idx,
      };
    });

    const record: StoredPodRecord = {
      podId,
      module: {
        id: moduleInfo.id,
        title: moduleInfo.title,
        path: moduleInfo.path,
      },
      phase: 'LOBBY',
      round: 0,
      phaseEndsAt: null,
      pausedRemainingMs: null,
      focusDurationSec: input.focusDurationSec,
      breakDurationSec: input.breakDurationSec,
      leaderId: members[0]!.userId,
      notesSnapshot: '',
      yjsState: null,
      startedAt: null,
      endedAt: null,
      members,
      questions: [],
    };

    for (const req of reqs) {
      req.status = 'MATCHED';
      req.podId = podId;
    }

    this.pods.set(podId, record);
    return structuredClone(record);
  }

  public async createBotPodForUser(input: {
    userId: string;
    focusDurationSec: number;
    breakDurationSec: number;
  }): Promise<StoredPodRecord | null> {
    const waiting = Array.from(this.matchRequests.values()).find(
      (r) => r.userId === input.userId && r.status === 'WAITING',
    );
    if (!waiting) return null;

    const moduleInfo = this.modules.get(waiting.moduleId);
    if (!moduleInfo) return null;

    const podId = `pod-${String(this.seq++).padStart(3, '0')}`;
    const now = Date.now();
    const user = this.getUser(input.userId);
    const bots = BOT_ACCOUNTS.slice(0, 3).map((b, idx) => {
      const botId = b.email.split('@')[0]!;
      return {
        userId: botId,
        name: b.name,
        universityName: b.universityName,
        role: 'MEMBER' as const,
        status: 'IN_FOCUS' as const,
        isSimulated: true,
        focusedSec: 0,
        joinedAt: now + idx + 1,
      };
    });

    const record: StoredPodRecord = {
      podId,
      module: {
        id: moduleInfo.id,
        title: moduleInfo.title,
        path: moduleInfo.path,
      },
      phase: 'LOBBY',
      round: 0,
      phaseEndsAt: null,
      pausedRemainingMs: null,
      focusDurationSec: input.focusDurationSec,
      breakDurationSec: input.breakDurationSec,
      leaderId: user.id,
      notesSnapshot: '',
      yjsState: null,
      startedAt: null,
      endedAt: null,
      members: [
        {
          userId: user.id,
          name: user.name,
          universityName: user.universityName,
          role: 'LEADER',
          status: 'IN_FOCUS',
          focusedSec: 0,
          joinedAt: now,
        },
        ...bots,
      ],
      questions: [],
    };

    waiting.status = 'MATCHED';
    waiting.podId = podId;
    this.pods.set(podId, record);
    return structuredClone(record);
  }

  public async listActivePods(): Promise<StoredPodRecord[]> {
    return Array.from(this.pods.values())
      .filter((p) => p.phase !== 'COMPLETED')
      .map((p) => structuredClone(p));
  }

  public async getPod(podId: string): Promise<StoredPodRecord | null> {
    const pod = this.pods.get(podId);
    return pod ? structuredClone(pod) : null;
  }

  public async assertMember(userId: string, podId: string): Promise<{ role: PodRole }> {
    const pod = this.pods.get(podId);
    if (!pod) {
      throw new AuthzError('POD_NOT_FOUND', `Pod ${podId} not found`);
    }
    const member = pod.members.find((m) => m.userId === userId);
    if (!member) {
      throw new AuthzError('NOT_A_MEMBER', `User ${userId} is not a member of pod ${podId}`);
    }
    return { role: member.role };
  }

  public async assertLeader(userId: string, podId: string): Promise<void> {
    const { role } = await this.assertMember(userId, podId);
    if (role !== 'LEADER') {
      throw new AuthzError('FORBIDDEN', `User ${userId} is not leader of pod ${podId}`);
    }
  }

  public async savePodTimerState(input: {
    podId: string;
    phase: PodPhase;
    round: number;
    phaseEndsAt: number | null;
    pausedRemainingMs: number | null;
    startedAt?: number | null;
    endedAt?: number | null;
    notesSnapshot?: string;
  }): Promise<void> {
    const pod = this.pods.get(input.podId);
    if (!pod) return;
    pod.phase = input.phase;
    pod.round = input.round;
    pod.phaseEndsAt = input.phaseEndsAt;
    pod.pausedRemainingMs = input.pausedRemainingMs;
    if (input.startedAt !== undefined) pod.startedAt = input.startedAt;
    if (input.endedAt !== undefined) pod.endedAt = input.endedAt;
    if (input.notesSnapshot !== undefined) pod.notesSnapshot = input.notesSnapshot;
  }

  public async updateMemberRole(podId: string, userId: string, role: PodRole): Promise<void> {
    const pod = this.pods.get(podId);
    if (!pod) return;
    const member = pod.members.find((m) => m.userId === userId);
    if (member) {
      member.role = role;
      if (role === 'LEADER') {
        pod.leaderId = userId;
      }
    }
  }

  public async incrementFocusedSec(
    podId: string,
    increments: ReadonlyMap<string, number>,
  ): Promise<void> {
    const pod = this.pods.get(podId);
    if (!pod) return;
    for (const [userId, delta] of increments.entries()) {
      const wholeSec = Math.floor(delta);
      if (wholeSec <= 0) continue;
      const member = pod.members.find((m) => m.userId === userId);
      if (member) {
        member.focusedSec = (member.focusedSec ?? 0) + wholeSec;
      }
    }
  }

  public async saveYjsState(podId: string, yjsState: Uint8Array): Promise<void> {
    const pod = this.pods.get(podId);
    if (pod) {
      pod.yjsState = new Uint8Array(yjsState);
    }
  }

  public async saveNotesSnapshot(podId: string, notesSnapshot: string): Promise<void> {
    const pod = this.pods.get(podId);
    if (pod) {
      pod.notesSnapshot = notesSnapshot;
    }
  }

  public async addQuestion(input: {
    podId: string;
    authorId: string;
    text: string;
  }): Promise<{ ok: true; question: QuestionDTO } | { ok: false; code: 'QUESTION_LIMIT' }> {
    const pod = this.pods.get(input.podId);
    if (!pod) {
      throw new AuthzError('POD_NOT_FOUND', `Pod ${input.podId} not found`);
    }
    if (pod.questions.some((q) => q.authorId === input.authorId)) {
      return { ok: false, code: 'QUESTION_LIMIT' };
    }
    const author = this.getUser(input.authorId);
    const question: QuestionDTO = {
      id: `q-${this.seq++}`,
      podId: input.podId,
      authorId: input.authorId,
      authorName: author.name,
      text: input.text,
      aiHint: null,
      resolved: false,
      createdAt: Date.now(),
    };
    pod.questions.push(question);
    return { ok: true, question: structuredClone(question) };
  }

  public async resolveQuestion(podId: string, questionId: string): Promise<QuestionDTO | null> {
    const pod = this.pods.get(podId);
    if (!pod) return null;
    const question = pod.questions.find((q) => q.id === questionId);
    if (!question) return null;
    question.resolved = true;
    return structuredClone(question);
  }

  public async getQuestion(podId: string, questionId: string): Promise<QuestionDTO | null> {
    const pod = this.pods.get(podId);
    if (!pod) return null;
    const question = pod.questions.find((q) => q.id === questionId);
    return question ? structuredClone(question) : null;
  }

  public async saveQuestionAiHint(questionId: string, hint: SocraticHint): Promise<void> {
    for (const pod of this.pods.values()) {
      const question = pod.questions.find((q) => q.id === questionId);
      if (question) {
        question.aiHint = structuredClone(hint);
        return;
      }
    }
  }

  public async giveEndorsement(input: {
    podId: string;
    fromUserId: string;
    toUserId: string;
  }): Promise<{ ok: true; created: boolean }> {
    const key = `${input.podId}:${input.fromUserId}->${input.toUserId}`;
    if (this.endorsements.has(key)) {
      return { ok: true, created: false };
    }
    this.endorsements.add(key);
    return { ok: true, created: true };
  }

  public async getUserKarma(userId: string): Promise<number> {
    let count = 0;
    for (const key of this.endorsements) {
      if (key.endsWith(`->${userId}`)) {
        count += 1;
      }
    }
    return count;
  }
}
