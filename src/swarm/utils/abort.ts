/** Abort helpers shared by the engine, agents and provider adapters. */

export function createAbortError(message = 'Run aborted'): Error {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

export function isAbortError(err: unknown): boolean {
    return Boolean(err && typeof err === 'object' && (err as any).name === 'AbortError');
}

export function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = (signal as any).reason;
    throw createAbortError(typeof reason === 'string' && reason.trim() ? reason : 'Run aborted');
}

/**
 * One signal for a provider call: the caller's abort plus the provider timeout.
 * Falls back to a manual controller where AbortSignal.any is missing.
 */
export function combineAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (!signal) return timeout;
    const anyFn = (AbortSignal as any).any;
    if (typeof anyFn === 'function') {
        return anyFn([signal, timeout]) as AbortSignal;
    }
    const controller = new AbortController();
    const abort = () => {
        if (!controller.signal.aborted) controller.abort((signal as any).reason);
    };
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    timeout.addEventListener('abort', () => {
        if (!controller.signal.aborted) controller.abort();
    }, { once: true });
    return controller.signal;
}
