import type { ValidationOutcome } from './types.ts';
import { repairJson, extractFuzzyFields, extractReasoningTraces } from './repairJson.ts';

export interface ParseJsonSafeResult<T> {
    data: T;
    repaired: boolean;
    reasoningTraces?: string[];
}

/**
 * Parses JSON safely from any input while tracking whether format repair was required
 * and capturing any harvested reasoning traces.
 */
export function parseJsonSafeWithStatus<T = any>(input: unknown, fallback?: T): ParseJsonSafeResult<T> {
    if (typeof input === 'object' && input !== null) {
        return { data: input as T, repaired: false };
    }
    if (typeof input !== 'string') {
        return { data: (fallback !== undefined ? fallback : {}) as T, repaired: true };
    }

    const trimmed = input.trim();
    if (!trimmed) {
        return { data: (fallback !== undefined ? fallback : {}) as T, repaired: true };
    }

    const reasoningTraces = extractReasoningTraces(trimmed);
    const traceResult = reasoningTraces.length > 0 ? { reasoningTraces } : {};

    // Attempt 1: Direct JSON.parse
    try {
        return { data: JSON.parse(trimmed) as T, repaired: false, ...traceResult };
    } catch {
        // continue
    }

    // Attempt 2: Direct outer substring slice
    try {
        const firstObj = trimmed.indexOf('{');
        const lastObj = trimmed.lastIndexOf('}');
        if (firstObj !== -1 && lastObj > firstObj) {
            const sliced = JSON.parse(trimmed.substring(firstObj, lastObj + 1)) as T;
            return { data: sliced, repaired: true, ...traceResult };
        }
    } catch {
        // continue
    }

    // Attempt 3: Resilient JSON repair (if JSON container brackets exist)
    if (trimmed.includes('{') || trimmed.includes('[')) {
        try {
            const repaired = repairJson(trimmed);
            const parsed = JSON.parse(repaired) as T;
            if (parsed && (typeof parsed !== 'object' || Object.keys(parsed).length > 0)) {
                return { data: parsed, repaired: true, ...traceResult };
            }
        } catch {
            // continue
        }
    }

    // Attempt 4: Fuzzy regex extraction
    const fuzzy = extractFuzzyFields(trimmed);
    if (fuzzy && Object.keys(fuzzy).length > 0) {
        return { data: fuzzy as T, repaired: true, ...traceResult };
    }

    return { data: (fallback !== undefined ? fallback : {}) as T, repaired: true, ...traceResult };
}

export interface StrictJsonObjectResult {
    ok: boolean;
    data?: Record<string, any>;
    error?: string;
}

/**
 * Strict JSON-object parser for critic replies. Accepts an object or a raw JSON
 * object string (with an optional single outer code fence). Rejects quoted JSON
 * strings, backslash-corrupted objects, truncated JSON and prose instead of
 * repairing them into something that looks valid.
 */
export function parseStrictJsonObject(input: unknown): StrictJsonObjectResult {
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        return { ok: true, data: input as Record<string, any> };
    }
    if (typeof input !== 'string') {
        return { ok: false, error: 'reply is not a JSON object' };
    }
    let text = input.trim();
    if (!text) return { ok: false, error: 'reply is empty' };
    const fence = text.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\s*```$/i);
    if (fence && fence[1]) text = fence[1].trim();
    if (text.startsWith('"')) {
        return { ok: false, error: 'reply is a quoted JSON string, not a JSON object' };
    }
    if (!text.startsWith('{') || !text.endsWith('}')) {
        return { ok: false, error: 'reply is not a complete JSON object (truncated or prose)' };
    }
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, error: 'reply is not a JSON object' };
        }
        return { ok: true, data: parsed as Record<string, any> };
    } catch {
        return { ok: false, error: 'reply is corrupted JSON' };
    }
}

/**
 * Parses JSON safely from any input (object, string, malformed string, or buffer).
 * Never throws under any circumstances.
 */
export function parseJsonSafe<T = any>(input: unknown, fallback?: T): T {
    return parseJsonSafeWithStatus<T>(input, fallback).data;
}

/**
 * Generic schema guard and auto-repair validator.
 */
export function repairAndValidate<T>(
    input: unknown,
    schema: { safeParse: (data: unknown) => { success: true; data: T } | { success: false; error: any } },
    fallbackFactory?: (raw: any, errors: string[]) => T
): ValidationOutcome<T> {
    const raw = parseJsonSafe(input);
    let repaired = false;

    // 1. Initial validation
    const firstCheck = schema.safeParse(raw);
    if (firstCheck.success) {
        return { success: true, data: firstCheck.data, repaired: false };
    }

    // 2. Intelligent Auto-Coercion
    const coerced: any = Array.isArray(raw) ? [...raw] : { ...raw };

    // Coerce single string into array if array was expected
    for (const key of Object.keys(coerced)) {
        const val = coerced[key];
        if (typeof val === 'string' && (key.endsWith('s') || key === 'insights' || key === 'anomalies' || key === 'components')) {
            if (val.includes('\n')) {
                coerced[key] = val.split('\n').map((l: string) => l.replace(/^[-*•\d.]+\s*/, '').trim()).filter((l: string) => l.length > 0);
                repaired = true;
            }
        }
    }

    const secondCheck = schema.safeParse(coerced);
    if (secondCheck.success) {
        return { success: true, data: secondCheck.data, repaired: true };
    }

    // 3. Fallback Factory
    const scAny = secondCheck as any;
    const errorList = (scAny.error?.issues || scAny.error?.errors || []).map((e: any) => `${e.path?.join('.')}: ${e.message}`);

    if (fallbackFactory) {
        return {
            success: true,
            data: fallbackFactory(raw, errorList),
            repaired: true,
            errors: errorList
        };
    }

    return {
        success: false,
        data: coerced as T,
        repaired: true,
        errors: errorList
    };
}
