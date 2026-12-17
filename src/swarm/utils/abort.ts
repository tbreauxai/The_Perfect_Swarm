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

/** Absolute run deadline attached to a run abort signal, when present. */
export function getSignalDeadlineAt(signal?: AbortSignal | null): number | undefined {
    if (!signal) return undefined;
    const direct = Number((signal as any).deadlineAt);
    if (Number.isFinite(direct) && direct > 0) return direct;
    return undefined;
}

function copySignalDeadline(target: AbortSignal, deadlineAt?: number): AbortSignal {
    if (deadlineAt === undefined) return target;
    try {
        (target as any).deadlineAt = deadlineAt;
    } catch {
        try {
            Object.defineProperty(target, 'deadlineAt', { value: deadlineAt, enumerable: false, configurable: true });
        } catch {
            // Ignore non-extensible AbortSignal implementations.
        }
    }
    return target;
}

/** Combines multiple abort signals into one signal that aborts when any input aborts. */
export function combineSignals(
    ...signals: Array<AbortSignal | undefined | null>
): AbortSignal | undefined {
    const active = signals.filter((s): s is AbortSignal => Boolean(s));
    if (active.length === 0) return undefined;
    if (active.length === 1) return active[0]!;
    const deadlineAt = active.reduce<number | undefined>((earliest, source) => {
        const candidate = getSignalDeadlineAt(source);
        if (candidate === undefined) return earliest;
        return earliest === undefined ? candidate : Math.min(earliest, candidate);
    }, undefined);
    const anyFn = (AbortSignal as any).any;
    if (typeof anyFn === 'function') {
        return copySignalDeadline(anyFn(active) as AbortSignal, deadlineAt);
    }
    const controller = new AbortController();
    const forward = (source: AbortSignal) => {
        if (!controller.signal.aborted) controller.abort((source as any).reason);
    };
    for (const source of active) {
        if (source.aborted) {
            forward(source);
            break;
        }
        source.addEventListener('abort', () => forward(source), { once: true });
    }
    return copySignalDeadline(controller.signal, deadlineAt);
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
