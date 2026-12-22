import {
  assemblePods,
  MATCH_MIN_WINDOW_MS,
  type Ack,
  type ErrorCode,
  type MatchEnqueuePayload,
  type MatchEnqueueResult,
  type MatchFallbackOfferEvent,
  type MatchFallbackReplyPayload,
  type MatchUpdateEvent,
} from '@syncpod/shared';
import { RateLimiter } from '../rate-limit/token-bucket.js';
import type { RealtimeStore, StoredPodRecord } from '../store/types.js';

interface OpenFallbackOffer {
  offerId: string;
  moduleId: string;
  requestIds: string[];
  userIds: string[];
  acceptedUsers: Set<string>;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface MatchServiceCallbacks {
  emitToUser: <T>(userId: string, event: 'match:update' | 'match:found' | 'match:fallback-offer', payload: T) => void;
  onPodCreated: (pod: StoredPodRecord) => void;
}

export interface MatchServiceOptions {
  store: RealtimeStore;
  callbacks: MatchServiceCallbacks;
  focusDurationSec: number;
  breakDurationSec: number;
  appTimezone: string;
  demoMode: boolean;
  matchIntervalMs?: number;
  fallbackGraceMs?: number;
  fallbackTtlMs?: number;
  now?: () => number;
  rateLimiter?: RateLimiter;
}

function fail<T>(code: ErrorCode, message: string): Ack<T> {
  return { ok: false, error: { code, message } };
}

function ok<T>(data: T): Ack<T> {
  return { ok: true, data };
}

function getEndOfTodayUtcMs(nowMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(new Date(nowMs));
  const getNum = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');

  const hour = getNum('hour') % 24;
  const minute = getNum('minute');
  const second = getNum('second');

  const elapsedTodayMs = (hour * 3600 + minute * 60 + second) * 1000;
  const midnightStartApprox = nowMs - elapsedTodayMs;
  // 23:59:59.999 of the same local calendar day
  return midnightStartApprox + (24 * 3600 * 1000 - 1);
}

/**
 * Authoritative RadarProjection & transactional matchmaking orchestrator (DESIGN B7, D6-D9).
 */
export class MatchService {
  private readonly store: RealtimeStore;
  private readonly callbacks: MatchServiceCallbacks;
  private readonly focusDurationSec: number;
  private readonly breakDurationSec: number;
  private readonly appTimezone: string;
  private readonly demoMode: boolean;
  private readonly fallbackGraceMs: number;
  private readonly fallbackTtlMs: number;
  private readonly now: () => number;
  private readonly rateLimiter: RateLimiter;

  private readonly openOffers = new Map<string, OpenFallbackOffer>();
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private matchRunning = false;
  private offerSeq = 1;

  constructor(options: MatchServiceOptions) {
    this.store = options.store;
    this.callbacks = options.callbacks;
    this.focusDurationSec = options.focusDurationSec;
    this.breakDurationSec = options.breakDurationSec;
    this.appTimezone = options.appTimezone;
    this.demoMode = options.demoMode;
    this.fallbackGraceMs = options.fallbackGraceMs ?? 5 * 60 * 1000;
    this.fallbackTtlMs = options.fallbackTtlMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    this.rateLimiter = options.rateLimiter ?? new RateLimiter();

    const intervalMs = options.matchIntervalMs ?? 5000;
    if (intervalMs > 0) {
      this.intervalHandle = setInterval(() => {
        void this.runMatchCycle();
      }, intervalMs);
    }
  }

  public async enqueue(
    userId: string,
    payload: MatchEnqueuePayload,
  ): Promise<Ack<MatchEnqueueResult>> {
    const rate = this.rateLimiter.consume(`match:enqueue:${userId}`, 5, 10_000, this.now());
    if (!rate.allowed) {
      return fail('RATE_LIMITED', 'Too many matchmaking requests');
    }

    // D9: Reject if user is already member of a non-COMPLETED pod.
    const activePodId = await this.store.getActivePodIdForUser(userId);
    if (activePodId) {
      return fail('ALREADY_IN_POD', activePodId);
    }

    // D6: Reject non-leaf or unknown modules.
    const mod = await this.store.getModuleInfo(payload.moduleId);
    if (!mod || !mod.isLeaf) {
      return fail('VALIDATION_FAILED', 'Selected module must be a leaf module');
    }

    const nowMs = this.now();
    // D6: Validate declared duration >= 25m; clamp recent past windowStart to now without failing network transit jitter.
    if (payload.windowEnd - payload.windowStart < MATCH_MIN_WINDOW_MS) {
      return fail('VALIDATION_FAILED', 'Window must be at least 25 minutes');
    }
    const clampedStart = Math.max(payload.windowStart, nowMs);
    let windowEnd = payload.windowEnd;
    if (windowEnd <= nowMs) {
      return fail('VALIDATION_FAILED', 'Window already ended');
    }
    const transitDeltaMs = clampedStart - payload.windowStart;
    if (transitDeltaMs > 0 && transitDeltaMs <= 30_000 && windowEnd - clampedStart < MATCH_MIN_WINDOW_MS) {
      windowEnd = clampedStart + MATCH_MIN_WINDOW_MS;
    }
    if (windowEnd - clampedStart < MATCH_MIN_WINDOW_MS) {
      return fail('VALIDATION_FAILED', 'Window must be at least 25 minutes');
    }
    const endOfToday = getEndOfTodayUtcMs(nowMs, this.appTimezone);
    // Allow immediate presets (NOW_25M / NEXT_HOUR) near midnight while blocking next-day scheduling (D6).
    const maxAllowedWindowEnd = Math.max(endOfToday, nowMs + 60 * 60 * 1000);
    if (windowEnd > maxAllowedWindowEnd) {
      return fail('VALIDATION_FAILED', 'Window cannot exceed 23:59 today');
    }

    const created = await this.store.createMatchRequest({
      userId,
      moduleId: payload.moduleId,
      urgency: payload.urgency,
      windowStart: new Date(clampedStart),
      windowEnd: new Date(windowEnd),
      now: new Date(nowMs),
    });

    if (!created.ok) {
      return fail('ALREADY_MATCHING', 'User already has an active waiting match request');
    }

    // D7: If a compatible 4th request arrives while a 3-person offer is open for this module, cancel offer.
    for (const offer of Array.from(this.openOffers.values())) {
      if (offer.moduleId === payload.moduleId) {
        this.clearOffer(offer.offerId);
      }
    }

    await this.runMatchCycle();
    return ok({ requestId: created.request.id });
  }

  public async cancel(userId: string): Promise<Ack<{ cancelled: true }>> {
    await this.store.cancelMatchRequest(userId);

    for (const offer of Array.from(this.openOffers.values())) {
      if (offer.userIds.includes(userId)) {
        this.clearOffer(offer.offerId);
      }
    }

    await this.broadcastWaitingUpdates();
    return ok({ cancelled: true });
  }

  public async replyFallbackOffer(
    userId: string,
    payload: MatchFallbackReplyPayload,
  ): Promise<Ack<{ accepted: boolean }>> {
    const offer = this.openOffers.get(payload.offerId);
    if (!offer || !offer.userIds.includes(userId)) {
      return fail('INVALID_STATE', 'Offer is no longer active');
    }

    const nowMs = this.now();
    if (nowMs >= offer.expiresAt) {
      await this.expireOffer(offer.offerId);
      return fail('INVALID_STATE', 'Offer expired');
    }

    const isAccept = 'accept' in payload && payload.accept === true;
    if (!isAccept) {
      // D7: Any decline or extend cancels offer for all 3 and resets graceStartedAt for acting user.
      const idx = offer.userIds.indexOf(userId);
      const reqId = idx >= 0 ? offer.requestIds[idx] : undefined;
      this.clearOffer(offer.offerId);
      if (reqId) {
        await this.store.resetGraceStartedAt([reqId], new Date(nowMs));
      }
      return ok({ accepted: false });
    }

    offer.acceptedUsers.add(userId);

    if (offer.acceptedUsers.size >= offer.userIds.length) {
      this.clearOffer(offer.offerId);
      const pod = await this.store.createPodFromMatchRequests({
        requestIds: offer.requestIds,
        focusDurationSec: this.focusDurationSec,
        breakDurationSec: this.breakDurationSec,
      });
      if (pod) {
        this.callbacks.onPodCreated(pod);
        for (const member of pod.members) {
          this.callbacks.emitToUser(member.userId, 'match:found', { podId: pod.podId });
        }
      }
    }

    return ok({ accepted: true });
  }

  public async fillWithBots(userId: string): Promise<Ack<{ podId: string }>> {
    if (!this.demoMode) {
      return fail('FORBIDDEN', 'Simulated bots are disabled outside DEMO_MODE');
    }

    const pod = await this.store.createBotPodForUser({
      userId,
      focusDurationSec: this.focusDurationSec,
      breakDurationSec: this.breakDurationSec,
    });
    if (!pod) {
      return fail('INVALID_STATE', 'No waiting match request found');
    }

    for (const offer of Array.from(this.openOffers.values())) {
      if (offer.userIds.includes(userId)) {
        this.clearOffer(offer.offerId);
      }
    }

    this.callbacks.onPodCreated(pod);
    this.callbacks.emitToUser(userId, 'match:found', { podId: pod.podId });
    return ok({ podId: pod.podId });
  }

  public async runMatchCycle(): Promise<void> {
    if (this.matchRunning) return;
    this.matchRunning = true;

    try {
      const nowDate = new Date(this.now());
      const waiting = await this.store.listWaitingRequests();
      const { pods, offers } = assemblePods(waiting, nowDate, {
        graceMs: this.fallbackGraceMs,
      });

      // Assemble 4-person pods transactionally.
      for (const requestIds of pods) {
        const pod = await this.store.createPodFromMatchRequests({
          requestIds,
          focusDurationSec: this.focusDurationSec,
          breakDurationSec: this.breakDurationSec,
        });
        if (!pod) continue;
        this.callbacks.onPodCreated(pod);
        for (const member of pod.members) {
          this.callbacks.emitToUser(member.userId, 'match:found', { podId: pod.podId });
        }
      }

      // Emit 3-person fallback offers if not already open for those requests.
      const requestById = new Map(waiting.map((r) => [r.id, r]));
      for (const offerReqIds of offers) {
        const alreadyInOffer = Array.from(this.openOffers.values()).some((o) =>
          o.requestIds.some((id) => offerReqIds.includes(id)),
        );
        if (alreadyInOffer) continue;

        const reqs = offerReqIds
          .map((id) => requestById.get(id))
          .filter((r): r is NonNullable<typeof r> => Boolean(r));
        if (reqs.length !== 3) continue;

        const offerId = `offer-${this.offerSeq++}`;
        const expiresAt = this.now() + this.fallbackTtlMs;
        const userIds = reqs.map((r) => r.userId);
        const timer = setTimeout(() => {
          void this.expireOffer(offerId);
        }, this.fallbackTtlMs);

        this.openOffers.set(offerId, {
          offerId,
          moduleId: reqs[0]!.moduleId,
          requestIds: reqs.map((r) => r.id),
          userIds,
          acceptedUsers: new Set(),
          expiresAt,
          timer,
        });

        const offerEvent: MatchFallbackOfferEvent = {
          offerId,
          count: 3,
          expiresAt,
        };
        for (const uid of userIds) {
          this.callbacks.emitToUser(uid, 'match:fallback-offer', offerEvent);
        }
      }

      await this.broadcastWaitingUpdates();
    } finally {
      this.matchRunning = false;
    }
  }

  private async broadcastWaitingUpdates(): Promise<void> {
    const waiting = await this.store.listWaitingRequests();
    const byModule = new Map<string, string[]>();
    for (const req of waiting) {
      const list = byModule.get(req.moduleId);
      if (list) list.push(req.userId);
      else byModule.set(req.moduleId, [req.userId]);
    }

    for (const userIds of byModule.values()) {
      const update: MatchUpdateEvent = {
        waitingCount: userIds.length,
        seats: Math.min(4, Math.max(1, userIds.length)),
      };
      for (const uid of userIds) {
        this.callbacks.emitToUser(uid, 'match:update', update);
      }
    }
  }

  private async expireOffer(offerId: string): Promise<void> {
    const offer = this.openOffers.get(offerId);
    if (!offer) return;
    this.clearOffer(offerId);

    // D7: Reset graceStartedAt for users who did not accept before timeout.
    const timedOutRequestIds = offer.requestIds.filter(
      (_, idx) => !offer.acceptedUsers.has(offer.userIds[idx]!),
    );
    if (timedOutRequestIds.length > 0) {
      await this.store.resetGraceStartedAt(timedOutRequestIds, new Date(this.now()));
    }
  }

  private clearOffer(offerId: string): void {
    const offer = this.openOffers.get(offerId);
    if (!offer) return;
    clearTimeout(offer.timer);
    this.openOffers.delete(offerId);
  }

  public dispose(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    for (const offer of this.openOffers.values()) {
      clearTimeout(offer.timer);
    }
    this.openOffers.clear();
  }
}
