/**
 * Seat-level runtime rules that apply to every provider:
 * call/seat deadlines, offline deadlines, and end-of-run stage reserves.
 * Provider values live in `providers/profiles/`.
 */

export type SeatOutputClass =
  | 'analyst'
  | 'critic'
  | 'manager'
  | 'grader'
  | 'prompt_generator'
  | 'default';

export interface SeatRuntimeBudget {
  seatClass: SeatOutputClass;
  /** Per provider-target call deadline for this seat. */
  callDeadlineMs: number;
  /** Total deadline for the whole seat across targets/pages. */
  seatDeadlineMs: number;
}

export const ANALYST_CALL_DEADLINE_MS = 45_000;
export const ANALYST_SEAT_DEADLINE_MS = 150_000;
export const CRITIC_CALL_DEADLINE_MS = 150_000;
export const CRITIC_SEAT_DEADLINE_MS = 330_000;
export const MANAGER_CALL_DEADLINE_MS = 75_000;
export const MANAGER_SEAT_DEADLINE_MS = 150_000;

export const SEAT_RUNTIME_BUDGETS: Record<SeatOutputClass, SeatRuntimeBudget> = {
  analyst: {
    seatClass: 'analyst',
    callDeadlineMs: ANALYST_CALL_DEADLINE_MS,
    seatDeadlineMs: ANALYST_SEAT_DEADLINE_MS,
  },
  critic: {
    seatClass: 'critic',
    callDeadlineMs: CRITIC_CALL_DEADLINE_MS,
    seatDeadlineMs: CRITIC_SEAT_DEADLINE_MS,
  },
  manager: {
    seatClass: 'manager',
    callDeadlineMs: MANAGER_CALL_DEADLINE_MS,
    seatDeadlineMs: MANAGER_SEAT_DEADLINE_MS,
  },
  grader: {
    seatClass: 'grader',
    callDeadlineMs: 90_000,
    seatDeadlineMs: 210_000,
  },
  prompt_generator: {
    seatClass: 'prompt_generator',
    callDeadlineMs: 30_000,
    seatDeadlineMs: 90_000,
  },
  default: {
    seatClass: 'default',
    callDeadlineMs: 30_000,
    seatDeadlineMs: 90_000,
  },
};

/** Global limiter call timeout. */
export const DEFAULT_PROVIDER_CALL_TIMEOUT_MS = 25_000;

/** Seat-loop offline deadlines and end-of-run reserves (ms). */
export const OFFLINE_CALL_DEADLINE_MS = 90_000;
export const OFFLINE_SEAT_DEADLINE_MS = 210_000;
export const RUN_CRITIC_STAGE_RESERVE_MS = 60_000;
export const RUN_AGGREGATION_RESERVE_MS = 60_000;

export function classifySeatOutputClass(role?: string, id?: string): SeatOutputClass {
  const r = String(role ?? '').trim().toLowerCase();
  const seat = String(id ?? '').trim().toLowerCase();
  if (r.includes('grader') || r.includes('grading')) return 'grader';
  if (r.includes('prompt generator')) return 'prompt_generator';
  if (
    seat === 'manager' ||
    seat.includes('manager') ||
    r.includes('manager') ||
    r.includes('compiler') ||
    r.includes('godview') ||
    r.includes('judge')
  ) {
    return 'manager';
  }
  if (
    seat === 'critic' ||
    seat.includes('critic') ||
    r.includes('critic') ||
    r.includes('risk') ||
    r.includes('verifier') ||
    r.includes('verification')
  ) {
    return 'critic';
  }
  if (
    seat === 'a1' ||
    seat === 'a2' ||
    r.includes('analyst') ||
    r.includes('proposer') ||
    r.includes('quant') ||
    r.includes('market')
  ) {
    return 'analyst';
  }
  return 'default';
}

export function getSeatRuntimeBudget(role?: string, id?: string): SeatRuntimeBudget {
  return { ...SEAT_RUNTIME_BUDGETS[classifySeatOutputClass(role, id)] };
}
