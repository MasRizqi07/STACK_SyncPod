import { describe, expect, it } from 'vitest';
import { PodMutex } from '../src/lock/pod-mutex.js';
import {
  advancePhaseOnExpiry,
  applyTimerAction,
  recoverExpiredTimerState,
  startSprint,
  type TimerState,
} from '../src/pod/timer-machine.js';

function makeLobby(overrides: Partial<TimerState> = {}): TimerState {
  return {
    phase: 'LOBBY',
    round: 0,
    phaseEndsAt: null,
    pausedRemainingMs: null,
    focusDurationSec: 60,
    breakDurationSec: 20,
    maxRounds: 4,
    ...overrides,
  };
}

describe('timer state machine (DESIGN B6, C1.6a) and PodMutex (C1.6b)', () => {
  it('transitions LOBBY -> FOCUS -> BREAK -> FOCUS round 2 -> COMPLETED across all B6 rows', () => {
    const t0 = 1_700_000_000_000;
    const started = startSprint(makeLobby(), t0);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.state.phase).toBe('FOCUS');
    expect(started.state.round).toBe(1);
    expect(started.state.phaseEndsAt).toBe(t0 + 60_000);

    // Pause at +15s -> preserves 45s
    const paused = applyTimerAction(started.state, 'PAUSE', t0 + 15_000);
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.state.phaseEndsAt).toBeNull();
    expect(paused.state.pausedRemainingMs).toBe(45_000);

    // Resume after 10s paused -> phaseEndsAt = now + 45s
    const resumed = applyTimerAction(paused.state, 'RESUME', t0 + 25_000);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.state.pausedRemainingMs).toBeNull();
    expect(resumed.state.phaseEndsAt).toBe(t0 + 70_000);

    // Expiry FOCUS -> BREAK
    const brk = advancePhaseOnExpiry(resumed.state, t0 + 70_000);
    expect(brk.phase).toBe('BREAK');
    expect(brk.round).toBe(1);
    expect(brk.phaseEndsAt).toBe(t0 + 90_000);

    // SKIP BREAK -> FOCUS round 2
    const focus2 = applyTimerAction(brk, 'SKIP', t0 + 75_000);
    expect(focus2.ok).toBe(true);
    if (!focus2.ok) return;
    expect(focus2.state.phase).toBe('FOCUS');
    expect(focus2.state.round).toBe(2);

    // END from any non-completed phase -> COMPLETED
    const ended = applyTimerAction(focus2.state, 'END', t0 + 80_000);
    expect(ended.ok).toBe(true);
    if (!ended.ok) return;
    expect(ended.state.phase).toBe('COMPLETED');
    expect(ended.state.phaseEndsAt).toBeNull();

    // Actions after COMPLETED fail with INVALID_STATE
    const afterEnd = applyTimerAction(ended.state, 'PAUSE', t0 + 81_000);
    expect(afterEnd.ok).toBe(false);
  });

  it('recovers sequentially across multiple missed phases during server downtime (C1.6a)', () => {
    const t0 = 1_700_000_000_000;
    const focus1: TimerState = {
      phase: 'FOCUS',
      round: 1,
      phaseEndsAt: t0 + 60_000,
      pausedRemainingMs: null,
      focusDurationSec: 60,
      breakDurationSec: 20,
      maxRounds: 2,
    };

    // Downtime lasted past FOCUS 1 (60s) + BREAK 1 (20s) + 10s into FOCUS 2 -> t0 + 90s
    const recoveredMid = recoverExpiredTimerState(focus1, t0 + 90_000);
    expect(recoveredMid.phase).toBe('FOCUS');
    expect(recoveredMid.round).toBe(2);
    expect(recoveredMid.phaseEndsAt).toBe(t0 + 140_000);

    // Downtime lasted past all rounds (60+20+60+20 = 160s) -> COMPLETED
    const recoveredDone = recoverExpiredTimerState(focus1, t0 + 200_000);
    expect(recoveredDone.phase).toBe('COMPLETED');
    expect(recoveredDone.phaseEndsAt).toBeNull();
  });

  it('serializes concurrent operations per podId using PodMutex (C1.6b)', async () => {
    const mutex = new PodMutex();
    const order: string[] = [];

    await Promise.all([
      mutex.runExclusive('pod-1', async () => {
        order.push('start-1');
        await new Promise((r) => setTimeout(r, 25));
        order.push('end-1');
      }),
      mutex.runExclusive('pod-1', async () => {
        order.push('start-2');
        await new Promise((r) => setTimeout(r, 5));
        order.push('end-2');
      }),
    ]);

    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
    expect(mutex.activeCount()).toBe(0);
  });
});
