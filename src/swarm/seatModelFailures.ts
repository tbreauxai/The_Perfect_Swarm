/**
 * Run-scoped seat/model failure memory.
 *
 * When a provider/model fails a seat with MAX_TOKENS or EMPTY_COMPLETION, that
 * seat never calls the same provider/model again in the same run. Other seats
 * keep their own chains, so one model failure does not empty a different seat.
 */

type FailureReason = 'max_tokens' | 'empty_completion' | string;

const seatModelFailuresByScope = new WeakMap<object, Map<string, Map<string, FailureReason>>>();

function norm(value?: string): string {
  return String(value || '').trim().toLowerCase();
}

function seatKey(seat?: string): string {
  return norm(seat) || 'seat';
}

function modelKey(provider?: string, model?: string): string {
  return `${norm(provider)}::${norm(model)}`;
}

export function markSeatModelFailed(
  scope: object | undefined | null,
  seat: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  reason: FailureReason
): void {
  if (!scope || typeof scope !== 'object') return;
  let bySeat = seatModelFailuresByScope.get(scope);
  if (!bySeat) {
    bySeat = new Map();
    seatModelFailuresByScope.set(scope, bySeat);
  }
  const seatKeyNorm = seatKey(seat);
  let byModel = bySeat.get(seatKeyNorm);
  if (!byModel) {
    byModel = new Map();
    bySeat.set(seatKeyNorm, byModel);
  }
  byModel.set(modelKey(provider, model), reason);
}

export function getSeatModelFailure(
  scope: object | undefined | null,
  seat: string | undefined,
  provider: string | undefined,
  model: string | undefined
): FailureReason | null {
  if (!scope || typeof scope !== 'object') return null;
  const bySeat = seatModelFailuresByScope.get(scope);
  if (!bySeat) return null;
  return bySeat.get(seatKey(seat))?.get(modelKey(provider, model)) ?? null;
}

export function isSeatModelFailed(
  scope: object | undefined | null,
  seat: string | undefined,
  provider: string | undefined,
  model: string | undefined
): boolean {
  return getSeatModelFailure(scope, seat, provider, model) !== null;
}

export function clearSeatModelFailures(scope: object | undefined | null): void {
  if (!scope || typeof scope !== 'object') return;
  seatModelFailuresByScope.delete(scope);
}
