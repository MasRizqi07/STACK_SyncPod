import type { PodPhase, TimerAction } from '@syncpod/shared';

export interface TimerState {
  phase: PodPhase;
  round: number;
  phaseEndsAt: number | null;
  pausedRemainingMs: number | null;
  focusDurationSec: number;
  breakDurationSec: number;
  maxRounds: number;
}

export interface TimerTransitionResult {
  ok: true;
  state: TimerState;
  changed: boolean;
}

export interface TimerTransitionError {
  ok: false;
  code: 'INVALID_STATE';
  message: string;
}

export type TimerOutcome = TimerTransitionResult | TimerTransitionError;

export function getPhaseDurationSec(state: TimerState): number {
  return state.phase === 'BREAK' ? state.breakDurationSec : state.focusDurationSec;
}

export function startSprint(state: TimerState, nowMs: number): TimerOutcome {
  if (state.phase !== 'LOBBY') {
    return { ok: false, code: 'INVALID_STATE', message: 'Pod is not in LOBBY phase' };
  }

  return {
    ok: true,
    changed: true,
    state: {
      ...state,
      phase: 'FOCUS',
      round: 1,
      phaseEndsAt: nowMs + state.focusDurationSec * 1000,
      pausedRemainingMs: null,
    },
  };
}

export function advancePhaseOnExpiry(state: TimerState, transitionAtMs: number): TimerState {
  if (state.phase === 'FOCUS') {
    return {
      ...state,
      phase: 'BREAK',
      phaseEndsAt: transitionAtMs + state.breakDurationSec * 1000,
      pausedRemainingMs: null,
    };
  }

  if (state.phase === 'BREAK') {
    if (state.round >= state.maxRounds) {
      return {
        ...state,
        phase: 'COMPLETED',
        phaseEndsAt: null,
        pausedRemainingMs: null,
      };
    }

    return {
      ...state,
      phase: 'FOCUS',
      round: state.round + 1,
      phaseEndsAt: transitionAtMs + state.focusDurationSec * 1000,
      pausedRemainingMs: null,
    };
  }

  return state;
}

export function applyTimerAction(
  state: TimerState,
  action: TimerAction,
  nowMs: number,
): TimerOutcome {
  if (state.phase === 'COMPLETED') {
    return { ok: false, code: 'INVALID_STATE', message: 'Pod is already completed' };
  }

  if (action === 'END') {
    return {
      ok: true,
      changed: true,
      state: {
        ...state,
        phase: 'COMPLETED',
        phaseEndsAt: null,
        pausedRemainingMs: null,
      },
    };
  }

  if (state.phase === 'LOBBY') {
    return { ok: false, code: 'INVALID_STATE', message: 'Cannot control timer in LOBBY phase' };
  }

  if (action === 'PAUSE') {
    if (state.pausedRemainingMs !== null || state.phaseEndsAt === null) {
      return { ok: false, code: 'INVALID_STATE', message: 'Timer is already paused' };
    }
    const remaining = Math.max(0, state.phaseEndsAt - nowMs);
    return {
      ok: true,
      changed: true,
      state: {
        ...state,
        phaseEndsAt: null,
        pausedRemainingMs: remaining,
      },
    };
  }

  if (action === 'RESUME') {
    if (state.pausedRemainingMs === null) {
      return { ok: false, code: 'INVALID_STATE', message: 'Timer is not paused' };
    }
    return {
      ok: true,
      changed: true,
      state: {
        ...state,
        phaseEndsAt: nowMs + state.pausedRemainingMs,
        pausedRemainingMs: null,
      },
    };
  }

  // SKIP advances directly to next phase from nowMs.
  return {
    ok: true,
    changed: true,
    state: advancePhaseOnExpiry(state, nowMs),
  };
}

/**
 * Sequential crash-recovery catch-up (PHASES_3-9.md C1.6a):
 * Advances expired FOCUS/BREAK phases using each phase's prior phaseEndsAt until
 * a future phaseEndsAt or COMPLETED is reached. Does not credit focusedSec for downtime.
 */
export function recoverExpiredTimerState(state: TimerState, nowMs: number): TimerState {
  if (
    (state.phase !== 'FOCUS' && state.phase !== 'BREAK') ||
    state.pausedRemainingMs !== null ||
    state.phaseEndsAt === null
  ) {
    return state;
  }

  let current = state;
  let guard = 0;
  const maxSteps = Math.max(20, state.maxRounds * 3 + 4);

  while (
    (current.phase === 'FOCUS' || current.phase === 'BREAK') &&
    current.phaseEndsAt !== null &&
    current.phaseEndsAt <= nowMs &&
    guard < maxSteps
  ) {
    current = advancePhaseOnExpiry(current, current.phaseEndsAt);
    guard += 1;
  }

  return current;
}
