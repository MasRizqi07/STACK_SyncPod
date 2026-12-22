import type { Urgency } from '../types.js';

export const MATCH_MIN_WINDOW_MS = 25 * 60 * 1000;
export const MATCH_POD_SIZE = 4;
export const MATCH_FALLBACK_SIZE = 3;
export const MATCH_FALLBACK_GRACE_MS = 5 * 60 * 1000;

export interface WaitingRequest {
  id: string;
  userId: string;
  moduleId: string;
  urgency: Urgency;
  windowStart: Date;
  windowEnd: Date;
  graceStartedAt: Date;
  createdAt: Date;
}

export interface AssemblePodsResult {
  pods: string[][];
  offers: string[][];
}

export function isRequestEligibleAt(req: WaitingRequest, now: Date): boolean {
  const nowMs = now.getTime();
  return (
    req.windowStart.getTime() <= nowMs &&
    req.windowEnd.getTime() >= nowMs + MATCH_MIN_WINDOW_MS
  );
}

/**
 * Pure pod assembly matcher per DESIGN.md B7.
 * No I/O and no Date.now(): `now` is passed explicitly for deterministic testing.
 */
export function assemblePods(
  requests: readonly WaitingRequest[],
  now: Date,
  options?: { graceMs?: number },
): AssemblePodsResult {
  const graceMs = options?.graceMs ?? MATCH_FALLBACK_GRACE_MS;
  const nowMs = now.getTime();

  const eligibleByModule = new Map<string, WaitingRequest[]>();
  const seenUsers = new Set<string>();

  const sortedAll = [...requests].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );

  for (const req of sortedAll) {
    if (!isRequestEligibleAt(req, now)) continue;
    if (seenUsers.has(req.userId)) continue;
    seenUsers.add(req.userId);

    const list = eligibleByModule.get(req.moduleId);
    if (list) {
      list.push(req);
    } else {
      eligibleByModule.set(req.moduleId, [req]);
    }
  }

  const pods: string[][] = [];
  const offers: string[][] = [];

  for (const moduleRequests of eligibleByModule.values()) {
    const remaining = [...moduleRequests];

    // Form groups of 4: prioritize matching urgency, then arrival order without blocking cross-urgency pods.
    while (remaining.length >= MATCH_POD_SIZE) {
      const anchor = remaining[0]!;
      const sameUrgency: WaitingRequest[] = [];
      const otherUrgency: WaitingRequest[] = [];

      for (const req of remaining) {
        if (req.urgency === anchor.urgency) {
          sameUrgency.push(req);
        } else {
          otherUrgency.push(req);
        }
      }

      const selected = [...sameUrgency, ...otherUrgency].slice(0, MATCH_POD_SIZE);
      // Keep leader deterministic as oldest createdAt in the formed pod.
      selected.sort(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
      );
      pods.push(selected.map((r) => r.id));

      const selectedIds = new Set(selected.map((r) => r.id));
      for (let i = remaining.length - 1; i >= 0; i -= 1) {
        if (selectedIds.has(remaining[i]!.id)) {
          remaining.splice(i, 1);
        }
      }
    }

    if (remaining.length === MATCH_FALLBACK_SIZE) {
      const oldestGraceMs = Math.min(...remaining.map((r) => r.graceStartedAt.getTime()));
      if (nowMs - oldestGraceMs >= graceMs) {
        remaining.sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
        );
        offers.push(remaining.map((r) => r.id));
      }
    }
  }

  return { pods, offers };
}
