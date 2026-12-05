/**
 * @file relationalQueryTool.ts
 * @description Sandboxed In-Memory Relational / Group-By Query & Aggregation Engine.
 * Supports deterministic filtering (where), grouping (groupBy), aggregations
 * (count, sum, avg, min, max, median, stddev, p95), post-aggregation having filters,
 * ordering, and bounded limits with zero eval or shell execution.
 */

import type { SwarmTool } from './types.ts';
import {
    normalizeUniversalPayload,
    type UniversalDataRow
} from '../engine/universalNormalizer.ts';

export type WhereOperator =
    | '='
    | '=='
    | '!='
    | '>'
    | '>='
    | '<'
    | '<='
    | 'contains'
    | 'not_contains'
    | 'in';

export interface WhereClause {
    field: string;
    op: WhereOperator;
    value: unknown;
}

export type AggregationOp =
    | 'count'
    | 'sum'
    | 'avg'
    | 'min'
    | 'max'
    | 'median'
    | 'stddev'
    | 'p95';

export interface AggregationSpec {
    field?: string;
    op: AggregationOp;
    as?: string;
}

export interface OrderBySpec {
    field: string;
    direction?: 'asc' | 'desc';
}

export interface RelationalQueryInput {
    data?: unknown;
    rows?: Record<string, unknown>[];
    where?: WhereClause[];
    groupBy?: string | string[];
    aggregations?: AggregationSpec[];
    having?: WhereClause[];
    orderBy?: OrderBySpec | OrderBySpec[];
    limit?: number;
}

export interface RelationalQueryResult {
    matchedRowCount: number;
    totalInputRowCount: number;
    returnedRowCount: number;
    grouped: boolean;
    columns: string[];
    rows: Record<string, unknown>[];
}

const MAX_SCAN_ROWS = 25000;
const MAX_RETURN_ROWS = 500;

let activeTabularRowsSnapshot: Record<string, unknown>[] = [];

export function setActiveTabularDataset(rows: Record<string, unknown>[]): void {
    activeTabularRowsSnapshot = Array.isArray(rows) ? rows.slice(0, MAX_SCAN_ROWS) : [];
}

export function clearActiveTabularDataset(): void {
    activeTabularRowsSnapshot = [];
}

export function getActiveTabularDataset(): Record<string, unknown>[] {
    return activeTabularRowsSnapshot;
}

function round4(n: number): number {
    return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function resolveFieldValue(row: Record<string, unknown>, field: string): unknown {
    if (!row || !field) return undefined;
    if (field in row) return row[field];
    const lowerTarget = field.toLowerCase();
    for (const k of Object.keys(row)) {
        if (k.toLowerCase() === lowerTarget) return row[k];
    }
    return undefined;
}

function toFiniteNumber(val: unknown): number | null {
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    if (typeof val === 'boolean' || val === null || val === undefined) return null;
    const str = String(val).replace(/[$€£¥%,\s]/g, '').trim();
    if (!str) return null;
    const num = Number(str);
    return Number.isFinite(num) ? num : null;
}

function matchesClause(row: Record<string, unknown>, clause: WhereClause): boolean {
    const actual = resolveFieldValue(row, clause.field);
    const expected = clause.value;
    const op = (clause.op || '=') as WhereOperator;

    if (op === 'in') {
        const list = Array.isArray(expected)
            ? expected.map(v => String(v).toLowerCase())
            : String(expected ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        return list.includes(String(actual ?? '').toLowerCase());
    }

    if (op === 'contains') {
        return String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
    }

    if (op === 'not_contains') {
        return !String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
    }

    const numActual = toFiniteNumber(actual);
    const numExpected = toFiniteNumber(expected);

    if (op === '>' || op === '>=' || op === '<' || op === '<=') {
        if (numActual !== null && numExpected !== null) {
            if (op === '>') return numActual > numExpected;
            if (op === '>=') return numActual >= numExpected;
            if (op === '<') return numActual < numExpected;
            return numActual <= numExpected;
        }
        const strA = String(actual ?? '');
        const strB = String(expected ?? '');
        if (op === '>') return strA > strB;
        if (op === '>=') return strA >= strB;
        if (op === '<') return strA < strB;
        return strA <= strB;
    }

    if (op === '!=') {
        if (numActual !== null && numExpected !== null) return numActual !== numExpected;
        return String(actual ?? '').toLowerCase() !== String(expected ?? '').toLowerCase();
    }

    // '=' or '=='
    if (numActual !== null && numExpected !== null) return numActual === numExpected;
    return String(actual ?? '').toLowerCase() === String(expected ?? '').toLowerCase();
}

function computeAggregate(groupRows: Record<string, unknown>[], spec: AggregationSpec): number {
    if (spec.op === 'count') {
        if (!spec.field || spec.field === '*') return groupRows.length;
        return groupRows.filter(r => {
            const v = resolveFieldValue(r, spec.field!);
            return v !== null && v !== undefined && v !== '';
        }).length;
    }

    const fieldName = spec.field || '';
    const nums = groupRows
        .map(r => toFiniteNumber(resolveFieldValue(r, fieldName)))
        .filter((n): n is number => n !== null);

    if (nums.length === 0) return 0;

    switch (spec.op) {
        case 'sum': {
            let s = 0;
            for (const n of nums) s += n;
            return round4(s);
        }
        case 'avg': {
            let s = 0;
            for (const n of nums) s += n;
            return round4(s / nums.length);
        }
        case 'min': {
            let m = nums[0];
            for (const n of nums) if (n < m) m = n;
            return round4(m);
        }
        case 'max': {
            let m = nums[0];
            for (const n of nums) if (n > m) m = n;
            return round4(m);
        }
        case 'median': {
            const sorted = [...nums].sort((a, b) => a - b);
            const mid = Math.floor(sorted.length / 2);
            const med = sorted.length % 2 === 0
                ? (sorted[mid - 1] + sorted[mid]) / 2
                : sorted[mid];
            return round4(med);
        }
        case 'p95': {
            const sorted = [...nums].sort((a, b) => a - b);
            const idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
            return round4(sorted[idx]);
        }
        case 'stddev': {
            if (nums.length <= 1) return 0;
            let sum = 0;
            for (const n of nums) sum += n;
            const mean = sum / nums.length;
            let m2 = 0;
            for (const n of nums) m2 += (n - mean) * (n - mean);
            return round4(Math.sqrt(m2 / nums.length));
        }
        default:
            return 0;
    }
}

function defaultAlias(spec: AggregationSpec): string {
    if (spec.as && spec.as.trim()) return spec.as.trim();
    const fieldPart = spec.field && spec.field !== '*' ? `_${spec.field}` : '';
    return `${spec.op}${fieldPart}`;
}

export function executeRelationalQuery(
    inputRows: Record<string, unknown>[],
    query: Omit<RelationalQueryInput, 'data' | 'rows'>
): RelationalQueryResult {
    const safeRows = (Array.isArray(inputRows) ? inputRows : []).slice(0, MAX_SCAN_ROWS);
    const totalInputRowCount = safeRows.length;

    const whereClauses = Array.isArray(query.where) ? query.where : [];
    const filteredRows = whereClauses.length > 0
        ? safeRows.filter(row => whereClauses.every(clause => matchesClause(row, clause)))
        : safeRows;

    const groupByFields = Array.isArray(query.groupBy)
        ? query.groupBy.map(s => String(s).trim()).filter(Boolean)
        : (typeof query.groupBy === 'string' && query.groupBy.trim() ? [query.groupBy.trim()] : []);

    const aggregations = Array.isArray(query.aggregations) ? query.aggregations : [];
    const isGrouped = groupByFields.length > 0 || aggregations.length > 0;

    let resultRows: Record<string, unknown>[];

    if (isGrouped) {
        if (groupByFields.length === 0) {
            // Global single-row aggregation over filteredRows
            const rowObj: Record<string, unknown> = {};
            for (const agg of aggregations) {
                rowObj[defaultAlias(agg)] = computeAggregate(filteredRows, agg);
            }
            resultRows = [rowObj];
        } else {
            const buckets = new Map<string, { keyValues: Record<string, unknown>; rows: Record<string, unknown>[] }>();
            for (const row of filteredRows) {
                const keyValues: Record<string, unknown> = {};
                const parts: string[] = [];
                for (const gf of groupByFields) {
                    const val = resolveFieldValue(row, gf);
                    const normalized = val === undefined ? null : val;
                    keyValues[gf] = normalized;
                    parts.push(String(normalized ?? '__NULL__'));
                }
                const compositeKey = parts.join('\u0001');
                const existing = buckets.get(compositeKey);
                if (existing) {
                    existing.rows.push(row);
                } else {
                    buckets.set(compositeKey, { keyValues, rows: [row] });
                }
            }

            const effectiveAggs = aggregations.length > 0
                ? aggregations
                : [{ op: 'count' as const, as: 'count' }];

            resultRows = Array.from(buckets.values()).map(bucket => {
                const rowObj: Record<string, unknown> = { ...bucket.keyValues };
                for (const agg of effectiveAggs) {
                    rowObj[defaultAlias(agg)] = computeAggregate(bucket.rows, agg);
                }
                return rowObj;
            });
        }

        const havingClauses = Array.isArray(query.having) ? query.having : [];
        if (havingClauses.length > 0) {
            resultRows = resultRows.filter(r => havingClauses.every(c => matchesClause(r, c)));
        }
    } else {
        resultRows = filteredRows.map(r => ({ ...r }));
    }

    const orderSpecs = Array.isArray(query.orderBy)
        ? query.orderBy
        : (query.orderBy ? [query.orderBy] : []);

    if (orderSpecs.length > 0) {
        resultRows.sort((a, b) => {
            for (const spec of orderSpecs) {
                const dir = spec.direction === 'desc' ? -1 : 1;
                const valA = resolveFieldValue(a, spec.field);
                const valB = resolveFieldValue(b, spec.field);
                const numA = toFiniteNumber(valA);
                const numB = toFiniteNumber(valB);
                if (numA !== null && numB !== null && numA !== numB) {
                    return (numA - numB) * dir;
                }
                const cmp = String(valA ?? '').localeCompare(String(valB ?? ''));
                if (cmp !== 0) return cmp * dir;
            }
            return 0;
        });
    }

    const requestedLimit = typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.floor(query.limit)
        : 50;
    const boundedLimit = Math.max(1, Math.min(MAX_RETURN_ROWS, requestedLimit));
    const limitedRows = resultRows.slice(0, boundedLimit);

    const colSet = new Set<string>();
    for (const r of limitedRows) {
        for (const k of Object.keys(r)) colSet.add(k);
    }

    return {
        matchedRowCount: filteredRows.length,
        totalInputRowCount,
        returnedRowCount: limitedRows.length,
        grouped: isGrouped,
        columns: Array.from(colSet),
        rows: limitedRows
    };
}

function resolveRowsFromToolParams(params: RelationalQueryInput): Record<string, unknown>[] {
    if (Array.isArray(params.rows) && params.rows.length > 0) {
        return params.rows;
    }
    if (params.data !== undefined && params.data !== null && params.data !== '') {
        const frame = normalizeUniversalPayload(params.data, { skipCompactSlate: false, maxRows: MAX_SCAN_ROWS });
        if (frame.rows.length > 0) {
            return frame.rows as UniversalDataRow[];
        }
        if (Array.isArray(params.data)) {
            return params.data as Record<string, unknown>[];
        }
    }
    if (activeTabularRowsSnapshot.length > 0) {
        return activeTabularRowsSnapshot;
    }
    throw new Error('tabular_query_and_aggregate requires non-empty rows or data (JSON, CSV, Markdown table, or structured logs).');
}

export const tabularQueryAndAggregateTool: SwarmTool<RelationalQueryInput, RelationalQueryResult> = {
    name: 'tabular_query_and_aggregate',
    description:
        'Executes sandboxed deterministic relational filtering, multi-column group-by, and statistical aggregations (count, sum, avg, min, max, median, stddev, p95) on structured datasets (JSON, CSV, Markdown tables, or structured logs). Omit data to query the active normalized workflow dataset.',
    parameters: {
        data: {
            type: 'string',
            description: 'Optional dataset payload (JSON array string, CSV, Markdown table, or log lines). If omitted, queries the active normalized dataset.',
            required: false
        },
        rows: {
            type: 'array',
            description: 'Optional pre-parsed array of record objects.',
            required: false
        },
        where: {
            type: 'array',
            description: 'Optional filter conditions: [{ field, op ("="|"!="|">"|">="|"<"|"<="|"contains"|"in"), value }]',
            required: false
        },
        groupBy: {
            type: 'array',
            description: 'Column name or array of column names to group by.',
            required: false
        },
        aggregations: {
            type: 'array',
            description: 'Aggregations to compute: [{ field, op ("count"|"sum"|"avg"|"min"|"max"|"median"|"stddev"|"p95"), as }]',
            required: false
        },
        having: {
            type: 'array',
            description: 'Post-aggregation filter conditions on aggregated columns.',
            required: false
        },
        orderBy: {
            type: 'object',
            description: 'Sort specification: { field, direction: "asc" | "desc" }',
            required: false
        },
        limit: {
            type: 'number',
            description: 'Maximum rows to return (1-500, default 50).',
            required: false
        }
    },
    execute(params: RelationalQueryInput): RelationalQueryResult {
        const rows = resolveRowsFromToolParams(params || {});
        return executeRelationalQuery(rows, params || {});
    }
};
