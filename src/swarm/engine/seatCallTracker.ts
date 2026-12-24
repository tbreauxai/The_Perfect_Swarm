import type { EarlierSeatAnswer, SeatCallTracker } from '../types.ts';

/** Run-scoped tracker for in-flight seat calls and earlier successful answers. */
export class RunSeatCallTracker implements SeatCallTracker {
  private active = new Map<number, { seat: string; provider: string; model: string }>();
  private nextTicket = 1;
  private answers: EarlierSeatAnswer[] = [];

  beginSeatCall(info: { seat: string; provider: string; model: string }): number {
    const ticket = this.nextTicket++;
    this.active.set(ticket, { ...info });
    return ticket;
  }

  endSeatCall(ticket: number): void {
    this.active.delete(ticket);
  }

  inFlightCount(provider?: string): number {
    if (!provider) return this.active.size;
    let count = 0;
    for (const call of this.active.values()) {
      if (call.provider === provider) count += 1;
    }
    return count;
  }

  recordAnswer(info: { provider: string; model: string; elapsedMs: number; gameId?: string; answerSnippet?: string }): void {
    this.answers.push({
      provider: info.provider,
      model: info.model,
      elapsedMs: Math.max(0, Math.round(info.elapsedMs)),
      ...(info.gameId ? { gameId: info.gameId } : {}),
      ...(info.answerSnippet ? { answerSnippet: info.answerSnippet.slice(0, 160) } : {})
    });
  }

  findEarlierAnswer(info: { provider: string; model: string; excludeGameId?: string }): EarlierSeatAnswer | null {
    for (let i = this.answers.length - 1; i >= 0; i--) {
      const answer = this.answers[i]!;
      if (info.excludeGameId && answer.gameId === info.excludeGameId) continue;
      if (answer.provider === info.provider || answer.model === info.model) {
        return { ...answer };
      }
    }
    return null;
  }
}

const contextTrackers = new WeakMap<object, RunSeatCallTracker>();

/** Returns the shared tracker for one run context, creating it on first use. */
export function getContextSeatCallTracker(context: unknown): RunSeatCallTracker {
  if (context && typeof context === 'object') {
    let tracker = contextTrackers.get(context);
    if (!tracker) {
      tracker = new RunSeatCallTracker();
      contextTrackers.set(context, tracker);
    }
    return tracker;
  }
  return new RunSeatCallTracker();
}
