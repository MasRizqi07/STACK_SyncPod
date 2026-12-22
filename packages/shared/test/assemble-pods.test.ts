import { describe, expect, it } from 'vitest';
import { assemblePods, type WaitingRequest } from '../src/index.js';

const BASE_NOW = new Date('2026-12-10T10:00:00.000Z');

function makeReq(
  id: string,
  userId: string,
  overrides: Partial<WaitingRequest> = {},
): WaitingRequest {
  return {
    id,
    userId,
    moduleId: 'mod-dijkstra',
    urgency: 'QUIZ_PREP',
    windowStart: new Date(BASE_NOW.getTime() - 60_000),
    windowEnd: new Date(BASE_NOW.getTime() + 30 * 60_000),
    graceStartedAt: new Date(BASE_NOW.getTime() - 60_000),
    createdAt: new Date(BASE_NOW.getTime() - 60_000),
    ...overrides,
  };
}

describe('assemblePods pure matcher (DESIGN B7, B12)', () => {
  it('forms 1 pod of 4 for 4 compatible requests ordered by oldest createdAt', () => {
    const reqs = [
      makeReq('r1', 'u1', { createdAt: new Date(BASE_NOW.getTime() - 4000) }),
      makeReq('r2', 'u2', { createdAt: new Date(BASE_NOW.getTime() - 3000) }),
      makeReq('r3', 'u3', { createdAt: new Date(BASE_NOW.getTime() - 2000) }),
      makeReq('r4', 'u4', { createdAt: new Date(BASE_NOW.getTime() - 1000) }),
    ];
    const result = assemblePods(reqs, BASE_NOW);
    expect(result.pods).toEqual([['r1', 'r2', 'r3', 'r4']]);
    expect(result.offers).toEqual([]);
  });

  it('forms 1 pod of 4 from 5 compatible requests and leaves the newest waiting', () => {
    const reqs = [1, 2, 3, 4, 5].map((n) =>
      makeReq(`r${n}`, `u${n}`, { createdAt: new Date(BASE_NOW.getTime() - (10 - n) * 1000) }),
    );
    const result = assemblePods(reqs, BASE_NOW);
    expect(result.pods).toEqual([['r1', 'r2', 'r3', 'r4']]);
    expect(result.offers).toEqual([]);
  });

  it('does not form a pod across different modules', () => {
    const reqs = [
      makeReq('r1', 'u1', { moduleId: 'mod-dijkstra' }),
      makeReq('r2', 'u2', { moduleId: 'mod-dijkstra' }),
      makeReq('r3', 'u3', { moduleId: 'mod-eigen' }),
      makeReq('r4', 'u4', { moduleId: 'mod-deadlock' }),
    ];
    const result = assemblePods(reqs, BASE_NOW);
    expect(result.pods).toEqual([]);
    expect(result.offers).toEqual([]);
  });

  it('excludes requests with less than 25 minutes remaining or not yet started', () => {
    const reqs = [
      makeReq('r1', 'u1'),
      makeReq('r2', 'u2'),
      makeReq('r3', 'u3'),
      makeReq('r4', 'u4', { windowEnd: new Date(BASE_NOW.getTime() + 24 * 60_000) }),
      makeReq('r5', 'u5', { windowStart: new Date(BASE_NOW.getTime() + 60_000) }),
    ];
    const result = assemblePods(reqs, BASE_NOW);
    expect(result.pods).toEqual([]);
    expect(result.offers).toEqual([]);
  });

  it('prioritizes matching urgency without blocking cross-urgency pods', () => {
    const reqs = [
      makeReq('r1', 'u1', { urgency: 'QUIZ_PREP', createdAt: new Date(BASE_NOW.getTime() - 5000) }),
      makeReq('r2', 'u2', { urgency: 'THEORY_REVIEW', createdAt: new Date(BASE_NOW.getTime() - 4000) }),
      makeReq('r3', 'u3', { urgency: 'QUIZ_PREP', createdAt: new Date(BASE_NOW.getTime() - 3000) }),
      makeReq('r4', 'u4', { urgency: 'QUIZ_PREP', createdAt: new Date(BASE_NOW.getTime() - 2000) }),
      makeReq('r5', 'u5', { urgency: 'QUIZ_PREP', createdAt: new Date(BASE_NOW.getTime() - 1000) }),
    ];
    const result = assemblePods(reqs, BASE_NOW);
    expect(result.pods).toEqual([['r1', 'r3', 'r4', 'r5']]);

    const crossUrgency = reqs.slice(0, 4);
    const crossResult = assemblePods(crossUrgency, BASE_NOW);
    expect(crossResult.pods).toEqual([['r1', 'r2', 'r3', 'r4']]);
  });

  it('emits a 3-person fallback offer when exactly 3 wait >= 5 minutes since graceStartedAt', () => {
    const reqs = [
      makeReq('r1', 'u1', { graceStartedAt: new Date(BASE_NOW.getTime() - 5 * 60_000) }),
      makeReq('r2', 'u2', { graceStartedAt: new Date(BASE_NOW.getTime() - 60_000) }),
      makeReq('r3', 'u3', { graceStartedAt: new Date(BASE_NOW.getTime() - 30_000) }),
    ];
    const result = assemblePods(reqs, BASE_NOW);
    expect(result.pods).toEqual([]);
    expect(result.offers).toEqual([['r1', 'r2', 'r3']]);
  });
});
