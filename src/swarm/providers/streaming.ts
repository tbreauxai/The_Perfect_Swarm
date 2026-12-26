import { estimateTokens } from '../telemetry.ts';

export const STREAM_FIRST_CHUNK_TIMEOUT_MS = 20_000;
export const STREAM_CHUNK_IDLE_TIMEOUT_MS = 15_000;

export type StreamTimeoutKind = 'first_chunk' | 'chunk_idle' | 'hard_ceiling';

export interface StreamWatchdogMetrics {
  startedAt: number;
  firstChunkAt: number | null;
  firstVisibleAt: number | null;
  lastChunkAt: number | null;
  thoughtChunks: number;
  visibleChunks: number;
  ttftMs: number | null;
  firstVisibleMs: number | null;
  elapsedMs: number;
}

export interface StreamWatchdogOptions {
  providerLabel: string;
  hardTimeoutMs: number;
  firstChunkTimeoutMs?: number;
  chunkIdleTimeoutMs?: number;
  onTimeout?: (kind: StreamTimeoutKind) => void;
}

export function createStreamTimeoutError(
  providerLabel: string,
  kind: StreamTimeoutKind,
  hardTimeoutMs: number,
  firstChunkTimeoutMs = STREAM_FIRST_CHUNK_TIMEOUT_MS,
  chunkIdleTimeoutMs = STREAM_CHUNK_IDLE_TIMEOUT_MS
): Error & Record<string, any> {
  const message = kind === 'first_chunk'
    ? `[TIMEOUT] ${providerLabel} stream first chunk timed out after ${firstChunkTimeoutMs}ms.`
    : kind === 'chunk_idle'
      ? `[TIMEOUT] ${providerLabel} stream idle timed out after ${chunkIdleTimeoutMs}ms without a chunk.`
      : `[TIMEOUT] ${providerLabel} request timed out after ${hardTimeoutMs}ms (aborted).`;
  const err: any = new Error(message);
  err.reason = 'timeout';
  err.timeoutAbort = true;
  err.streamTimeout = true;
  err.streamNoRetryTimeout = kind !== 'hard_ceiling';
  err.streamTimeoutKind = kind;
  return err;
}

/**
 * Three streaming timers: first chunk (20s), chunk idle (15s, reset on every
 * chunk including thinking chunks), and the seat hard ceiling.
 */
export class StreamWatchdog {
  private readonly providerLabel: string;
  private readonly hardTimeoutMs: number;
  private readonly firstChunkTimeoutMs: number;
  private readonly chunkIdleTimeoutMs: number;
  private readonly onTimeout?: (kind: StreamTimeoutKind) => void;
  private firstTimer: any;
  private idleTimer: any;
  private hardTimer: any;
  private firstChunkSeen = false;
  private readonly startedAt = Date.now();
  private firstChunkAt: number | null = null;
  private firstVisibleAt: number | null = null;
  private lastChunkAt: number | null = null;
  private thoughtChunks = 0;
  private visibleChunks = 0;
  private disposed = false;
  private rejectStop!: (err: Error) => void;
  private readonly stopPromise: Promise<never>;

  constructor(options: StreamWatchdogOptions) {
    this.providerLabel = options.providerLabel;
    this.hardTimeoutMs = Math.max(1, options.hardTimeoutMs);
    this.firstChunkTimeoutMs = options.firstChunkTimeoutMs ?? STREAM_FIRST_CHUNK_TIMEOUT_MS;
    this.chunkIdleTimeoutMs = options.chunkIdleTimeoutMs ?? STREAM_CHUNK_IDLE_TIMEOUT_MS;
    this.onTimeout = options.onTimeout;
    this.stopPromise = new Promise<never>((_, reject) => {
      this.rejectStop = reject;
    });
    // Avoid an unhandled rejection when a timeout fires between reads.
    this.stopPromise.catch(() => {});
    this.firstTimer = setTimeout(() => this.fire('first_chunk'), this.firstChunkTimeoutMs);
    this.hardTimer = setTimeout(() => this.fire('hard_ceiling'), this.hardTimeoutMs);
  }

  touch(): void {
    if (this.disposed) return;
    const now = Date.now();
    if (this.firstChunkAt === null) this.firstChunkAt = now;
    this.lastChunkAt = now;
    if (!this.firstChunkSeen) {
      this.firstChunkSeen = true;
      clearTimeout(this.firstTimer);
      this.firstTimer = undefined;
    }
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.fire('chunk_idle'), this.chunkIdleTimeoutMs);
  }

  noteThoughtChunk(): void {
    this.thoughtChunks += 1;
  }

  noteVisibleChunk(): void {
    this.visibleChunks += 1;
    if (this.firstVisibleAt === null) this.firstVisibleAt = Date.now();
  }

  getMetrics(): StreamWatchdogMetrics {
    const end = this.lastChunkAt ?? Date.now();
    return {
      startedAt: this.startedAt,
      firstChunkAt: this.firstChunkAt,
      firstVisibleAt: this.firstVisibleAt,
      lastChunkAt: this.lastChunkAt,
      thoughtChunks: this.thoughtChunks,
      visibleChunks: this.visibleChunks,
      ttftMs: this.firstChunkAt !== null ? Math.max(0, this.firstChunkAt - this.startedAt) : null,
      firstVisibleMs: this.firstVisibleAt !== null ? Math.max(0, this.firstVisibleAt - this.startedAt) : null,
      elapsedMs: Math.max(0, end - this.startedAt),
    };
  }

  race<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, this.stopPromise]);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.firstTimer);
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
  }

  private fire(kind: StreamTimeoutKind): void {
    if (this.disposed) return;
    this.dispose();
    const err = createStreamTimeoutError(
      this.providerLabel,
      kind,
      this.hardTimeoutMs,
      this.firstChunkTimeoutMs,
      this.chunkIdleTimeoutMs
    );
    this.rejectStop(err);
    try {
      this.onTimeout?.(kind);
    } catch {
      // Timeout abort hooks must not mask the timeout error.
    }
  }
}

/** True when visible text starts with a complete, balanced JSON object/array that parses. */
export function isVisibleJsonComplete(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  const start = text.indexOf(trimmed[0]!);
  if (start < 0) return false;
  const stack: string[] = [];
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return false;
      stack.pop();
      if (stack.length === 0) {
        const candidate = text.slice(start, i + 1);
        try {
          JSON.parse(candidate);
          return true;
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

/** True once visible answer tokens (not thought tokens) exceed the caller answer cap. */
export function visibleAnswerCapExceeded(visibleText: string, visibleAnswerCap?: number): boolean {
  if (!visibleAnswerCap || !Number.isFinite(visibleAnswerCap) || visibleAnswerCap <= 0) return false;
  if (!visibleText) return false;
  return estimateTokens(visibleText) > visibleAnswerCap;
}
