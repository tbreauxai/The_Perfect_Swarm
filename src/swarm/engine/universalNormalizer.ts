/**
 * @file universalNormalizer.ts
 * @description Universal Format Normalizer & Fact Ledger Builder.
 * Detects and normalizes arbitrary input formats (JSON arrays, nested JSON, CSV/TSV,
 * Markdown tables, structured logs, key-value blocks, compact sports slates, and raw text)
 * into a unified typed DataFrame with canonical ROW_1..ROW_N IDs, inferred column schemas,
 * statistical summaries, outlier flags, and deterministic group-by rollups.
 */

export type UniversalDataFormat =
    | 'compact_slate'
    | 'json_array'
    | 'nested_json'
    | 'csv'
    | 'tsv'
    | 'markdown_table'
    | 'structured_logs'
    | 'key_value'
    | 'unstructured_text';

export type InferredColumnType =
    | 'number'
    | 'currency'
    | 'percentage'
    | 'timestamp'
    | 'identifier'
    | 'categorical'
    | 'boolean'
    | 'text';

export interface UniversalColumnSchema {
    name: string;
    type: InferredColumnType;
    nonNullCount: number;
    nullCount: number;
    uniqueCount: number;
    isPrimaryKeyCandidate?: boolean;
    min?: number;
    max?: number;
    mean?: number;
    median?: number;
    stdDev?: number;
    p95?: number;
    topValues?: Array<{ value: string; count: number }>;
    anomalyRowIds?: string[];
}

export type UniversalCellValue = string | number | boolean | null;

export interface UniversalDataRow {
    _rowId: string;
    _rawIndex: number;
    [key: string]: UniversalCellValue;
}

export interface UniversalRollupRow {
    groupKey: string;
    groupValue: string;
    count: number;
    metrics: Record<string, {
        sum: number;
        avg: number;
        min: number;
        max: number;
        p95: number;
    }>;
}

export interface UniversalRollupSummary {
    groupByColumn: string;
    metricColumns: string[];
    groups: UniversalRollupRow[];
}

export interface UniversalFactEntry {
    rowId: string;
    column: string;
    value: string | number | boolean;
}

export interface UniversalFactLedger {
    rowIds: string[];
    rowMap: Record<string, UniversalDataRow>;
    corroboratedNumbers: number[];
    factEntries: UniversalFactEntry[];
    rollups: UniversalRollupSummary[];
    anomalyRowIds: string[];
}

export interface UniversalDataFrame {
    format: UniversalDataFormat;
    isCompactSlate: boolean;
    rowCount: number;
    columnCount: number;
    columns: UniversalColumnSchema[];
    rows: UniversalDataRow[];
    factLedger: UniversalFactLedger;
    primaryKeyColumn?: string;
    warnings: string[];
}

export interface NormalizeUniversalOptions {
    maxRows?: number;
    maxFactEntries?: number;
    skipCompactSlate?: boolean;
}

const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_MAX_FACT_ENTRIES = 2500;
const ISO_OR_DATE_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}\/\d{1,2}\/\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)$/;
const CURRENCY_RE = /^[+-]?[$€£¥]\s*[\d,]+(?:\.\d+)?$/;
const PERCENT_RE = /^[+-]?\d+(?:\.\d+)?%$/;
const COMPACT_SLATE_RE = /(?:===\s*COMPACT SLATE|\bevent_id=[a-z0-9_-]+\s*\||\bR\d+\s*\|\s*(?:SPREAD|MONEYLINE|ML|TOTAL)\b)/i;

function round4(n: number): number {
    return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function tryParseScalar(raw: unknown): { value: UniversalCellValue; hint?: 'currency' | 'percentage' | 'timestamp' } {
    if (raw === null || raw === undefined) return { value: null };
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? { value: raw } : { value: null };
    }
    if (typeof raw === 'boolean') {
        return { value: raw };
    }
    const str = String(raw).trim();
    if (!str || str === '-' || /^(?:null|undefined|n\/a|na|nan)$/i.test(str)) {
        return { value: null };
    }
    if (/^(?:true|false)$/i.test(str)) {
        return { value: str.toLowerCase() === 'true' };
    }
    if (CURRENCY_RE.test(str)) {
        const cleaned = Number(str.replace(/[$€£¥,\s]/g, ''));
        if (Number.isFinite(cleaned)) return { value: cleaned, hint: 'currency' };
    }
    if (PERCENT_RE.test(str)) {
        const cleaned = Number(str.slice(0, -1));
        if (Number.isFinite(cleaned)) return { value: cleaned, hint: 'percentage' };
    }
    // Plain number or comma-formatted integer/decimal
    if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(str)) {
        const cleaned = Number(str.replace(/,/g, ''));
        if (Number.isFinite(cleaned)) return { value: cleaned };
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(str)) {
        // Guard long zero-padded IDs like "00123" from becoming numeric
        if (/^0\d+$/.test(str) && !str.includes('.')) {
            return { value: str };
        }
        const cleaned = Number(str);
        if (Number.isFinite(cleaned)) return { value: cleaned };
    }
    if (ISO_OR_DATE_RE.test(str)) {
        return { value: str, hint: 'timestamp' };
    }
    return { value: str };
}

function flattenObject(obj: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}, depth = 0): Record<string, unknown> {
    if (!obj || typeof obj !== 'object' || depth > 4) return out;
    for (const [key, val] of Object.entries(obj)) {
        const cleanKey = key.trim();
        if (!cleanKey) continue;
        const fullKey = prefix ? `${prefix}.${cleanKey}` : cleanKey;
        if (val === null || val === undefined) {
            out[fullKey] = null;
        } else if (Array.isArray(val)) {
            if (val.length === 0) {
                out[fullKey] = null;
            } else if (val.every(v => v === null || typeof v !== 'object')) {
                out[fullKey] = val.join(', ');
            } else {
                out[fullKey] = JSON.stringify(val);
            }
        } else if (typeof val === 'object') {
            flattenObject(val as Record<string, unknown>, fullKey, out, depth + 1);
        } else {
            out[fullKey] = val;
        }
    }
    return out;
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === delimiter && !inQuotes) {
            cells.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    cells.push(current.trim());
    return cells;
}

function parseJsonPayload(trimmed: string): { format: 'json_array' | 'nested_json'; records: Record<string, unknown>[] } | null {
    if (!(trimmed.startsWith('[') || trimmed.startsWith('{'))) return null;
    try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
            const records = parsed.map((item, idx) =>
                item && typeof item === 'object' && !Array.isArray(item)
                    ? flattenObject(item as Record<string, unknown>)
                    : { index: idx, value: item }
            );
            return { format: 'json_array', records };
        }
        if (parsed && typeof parsed === 'object') {
            const entries = Object.entries(parsed as Record<string, unknown>);
            // Prefer largest array-of-objects envelope property (e.g. { data: [...], records: [...] })
            let bestArray: unknown[] | null = null;
            for (const [, val] of entries) {
                if (Array.isArray(val) && val.length > 0 && val.every(x => x && typeof x === 'object')) {
                    if (!bestArray || val.length > bestArray.length) {
                        bestArray = val;
                    }
                }
            }
            if (bestArray) {
                const records = bestArray.map((item) => flattenObject(item as Record<string, unknown>));
                return { format: 'json_array', records };
            }
            // Nested object with nested section objects -> row per section if sub-values are objects
            const nestedObjectEntries = entries.filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
            if (nestedObjectEntries.length >= 2 && nestedObjectEntries.length === entries.length) {
                const records = nestedObjectEntries.map(([sectionKey, sectionVal]) =>
                    flattenObject({ _section: sectionKey, ...(sectionVal as Record<string, unknown>) })
                );
                return { format: 'nested_json', records };
            }
            return { format: 'nested_json', records: [flattenObject(parsed as Record<string, unknown>)] };
        }
    } catch {
        return null;
    }
    return null;
}

function parseMarkdownTable(lines: string[]): Record<string, unknown>[] | null {
    // Look for header line followed by | --- | --- | separator line
    for (let i = 0; i < lines.length - 1; i++) {
        const headerLine = lines[i]?.trim();
        const sepLine = lines[i + 1]?.trim();
        if (!headerLine || !sepLine) continue;
        if (!headerLine.includes('|')) continue;
        if (!/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(sepLine)) continue;
        const headers = headerLine.replace(/^\|/, '').replace(/\|$/, '').split('|').map(h => h.trim()).filter(Boolean);
        if (headers.length < 2) continue;

        const records: Record<string, unknown>[] = [];
        for (let r = i + 2; r < lines.length; r++) {
            const rowLine = lines[r]?.trim();
            if (!rowLine || !rowLine.includes('|')) {
                if (records.length > 0) break;
                continue;
            }
            const rawCells = rowLine.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
            const rec: Record<string, unknown> = {};
            for (const [c, header] of headers.entries()) {
                rec[header] = rawCells[c] ?? null;
            }
            records.push(rec);
        }
        if (records.length > 0) return records;
    }
    return null;
}

function parseCsvOrTsv(lines: string[]): { format: 'csv' | 'tsv'; records: Record<string, unknown>[] } | null {
    if (lines.length < 2) return null;
    const first = lines[0];
    if (first === undefined) return null;
    const tabCount = (first.match(/\t/g) || []).length;
    const commaCount = splitDelimitedLine(first, ',').length - 1;
    let delimiter: '\t' | ',' | null = null;
    let format: 'csv' | 'tsv' = 'csv';

    if (tabCount >= 1) {
        delimiter = '\t';
        format = 'tsv';
    } else if (commaCount >= 1) {
        delimiter = ',';
        format = 'csv';
    }
    if (!delimiter) return null;

    const headers = splitDelimitedLine(first, delimiter).map((h, i) => h || `col_${i + 1}`);
    if (headers.length < 2) return null;

    // Require majority of lines to match approximate column count
    let matchingLines = 0;
    const sampleCheck = lines.slice(1, Math.min(lines.length, 25));
    for (const line of sampleCheck) {
        const count = splitDelimitedLine(line, delimiter).length;
        if (Math.abs(count - headers.length) <= 1) matchingLines++;
    }
    if (sampleCheck.length === 0 || matchingLines / sampleCheck.length < 0.6) return null;

    const records: Record<string, unknown>[] = [];
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i]?.trim();
        if (!line) continue;
        const cells = splitDelimitedLine(line, delimiter);
        const rec: Record<string, unknown> = {};
        for (const [c, header] of headers.entries()) {
            rec[header] = cells[c] ?? null;
        }
        records.push(rec);
    }
    return records.length > 0 ? { format, records } : null;
}

function parseStructuredLogs(lines: string[]): Record<string, unknown>[] | null {
    if (lines.length === 0) return null;

    // 1. NDJSON / JSON-lines
    const jsonLinesRecords: Record<string, unknown>[] = [];
    let jsonMatchCount = 0;
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    jsonMatchCount++;
                    jsonLinesRecords.push(flattenObject(parsed as Record<string, unknown>));
                }
            } catch {
                // ignore malformed log line
            }
        }
    }
    if (jsonMatchCount >= 2 && jsonMatchCount / Math.min(lines.length, 50) >= 0.5) {
        return jsonLinesRecords;
    }

    // 2. Timestamped / key=value telemetry logs
    // Bound the key length so long unbroken lines cannot trigger quadratic regex backtracking.
    const KV_PAIR_RE = /([a-zA-Z0-9_.-]{1,64})=("[^"]*"|'[^']*'|[^\s|,;]+)/g;
    const LOG_LINE_RE = /^(?:\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s+)?(?:\[?(DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\]?\s+)?(.*)$/i;

    const parsedLogs: Record<string, unknown>[] = [];
    let structuredCount = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = LOG_LINE_RE.exec(line);
        const ts = m?.[1];
        const level = m?.[2]?.toUpperCase();
        const body = (m?.[3] || line).trim();

        const kvPairs: Array<[string, string]> = [];
        if (body.includes('=')) {
            let kvMatch: RegExpExecArray | null;
            KV_PAIR_RE.lastIndex = 0;
            while ((kvMatch = KV_PAIR_RE.exec(body)) !== null) {
                const rawKey = kvMatch[1];
                const rawValue = kvMatch[2];
                if (!rawKey || rawValue === undefined) continue;
                kvPairs.push([rawKey.trim(), rawValue.replace(/^['"]|['"]$/g, '').trim()]);
            }
        }

        if (kvPairs.length >= 2 || (ts && level) || (ts && kvPairs.length >= 1)) {
            structuredCount++;
            const rec: Record<string, unknown> = {};
            if (ts) rec.timestamp = ts;
            if (level) rec.level = level;
            let remainder = body;
            for (const [k, v] of kvPairs) {
                rec[k] = v;
                remainder = remainder.replace(new RegExp(`${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=(?:"[^"]*"|'[^']*'|[^\\s|,;]+)`), '');
            }
            const cleanMsg = remainder.replace(/^[\s|:-]+|[\s|:-]+$/g, '').trim();
            if (cleanMsg && !rec.message) {
                rec.message = cleanMsg;
            }
            parsedLogs.push(rec);
        }
    }

    if (structuredCount >= 2 && structuredCount / lines.length >= 0.4) {
        return parsedLogs;
    }
    return null;
}

function parseKeyValueBlocks(rawText: string): Record<string, unknown>[] | null {
    const blocks = rawText.split(/\r?\n\s*(?:---+|===+)?\s*\r?\n/).map(b => b.trim()).filter(Boolean);
    const records: Record<string, unknown>[] = [];

    for (const block of blocks) {
        const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const rec: Record<string, unknown> = {};
        let kvHits = 0;
        for (const line of lines) {
            const m = /^([a-zA-Z0-9_ .-]{1,40})\s*:\s*(.+)$/.exec(line);
            const key = m?.[1];
            const value = m?.[2];
            if (key && value !== undefined && !/^https?$/i.test(key)) {
                rec[key.trim()] = value.trim();
                kvHits++;
            }
        }
        if (kvHits >= 2) {
            records.push(rec);
        }
    }
    return records.length > 0 ? records : null;
}

function parseUnstructuredText(rawText: string): Record<string, unknown>[] {
    const lines = rawText
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);
    if (lines.length === 0) return [];
    return lines.map((line) => {
        const nums = (line.match(/[-+]?\d+(?:\.\d+)?/g) || [])
            .map(Number)
            .filter(Number.isFinite);
        return {
            text: line,
            char_length: line.length,
            ...(nums.length > 0 ? { primary_number: nums[0] } : {})
        };
    });
}

function computeNumericColumnStats(values: Array<{ rowId: string; val: number }>) {
    if (values.length === 0) return {};
    const sorted = values.map(v => v.val).sort((a, b) => a - b);
    const count = sorted.length;
    let sum = 0;
    for (const n of sorted) sum += n;
    const mean = sum / count;
    const mid = Math.floor(count / 2);
    let median = 0;
    if (count % 2 === 0) {
        const lower = sorted[mid - 1];
        const upper = sorted[mid];
        if (lower !== undefined && upper !== undefined) median = (lower + upper) / 2;
    } else {
        const middle = sorted[mid];
        if (middle !== undefined) median = middle;
    }
    let m2 = 0;
    for (const n of sorted) m2 += (n - mean) * (n - mean);
    const stdDev = count > 1 ? Math.sqrt(m2 / count) : 0;
    const p95Idx = Math.min(count - 1, Math.floor(0.95 * (count - 1)));
    const p95 = sorted[p95Idx] ?? 0;

    const anomalyRowIds: string[] = [];
    if (count >= 4 && stdDev > 0) {
        for (const item of values) {
            if (Math.abs(item.val - mean) / stdDev >= 2.5) {
                anomalyRowIds.push(item.rowId);
            }
        }
    }

    return {
        min: round4(sorted[0] ?? 0),
        max: round4(sorted[count - 1] ?? 0),
        mean: round4(mean),
        median: round4(median),
        stdDev: round4(stdDev),
        p95: round4(p95),
        anomalyRowIds
    };
}

function inferColumnSchema(
    colName: string,
    rows: UniversalDataRow[],
    colHints: Map<string, Set<string>>
): UniversalColumnSchema {
    let nonNullCount = 0;
    let nullCount = 0;
    let numCount = 0;
    let boolCount = 0;
    let tsCount = 0;
    const uniqueSet = new Set<string>();
    const freqMap = new Map<string, number>();
    const numEntries: Array<{ rowId: string; val: number }> = [];

    for (const row of rows) {
        const val = row[colName];
        if (val === null || val === undefined || val === '') {
            nullCount++;
            continue;
        }
        nonNullCount++;
        const strVal = String(val);
        uniqueSet.add(strVal);
        freqMap.set(strVal, (freqMap.get(strVal) || 0) + 1);

        if (typeof val === 'number' && Number.isFinite(val)) {
            numCount++;
            numEntries.push({ rowId: row._rowId, val });
        } else if (typeof val === 'boolean') {
            boolCount++;
        } else if (ISO_OR_DATE_RE.test(strVal)) {
            tsCount++;
        }
    }

    const hints = colHints.get(colName);
    let type: InferredColumnType = 'text';

    const lowerCol = colName.toLowerCase();
    const isIdNamed = /(?:^id$|_id$|uuid|event_id|request_id|trace_id|user_id|session_id|order_id|sku|code)$/i.test(lowerCol);

    if (nonNullCount > 0) {
        if (numCount / nonNullCount >= 0.8) {
            if (hints?.has('currency') || /(?:price|cost|rev|revenue|spend|budget|amount|arr|mrr|salary|usd|fee|margin_usd)/i.test(lowerCol)) {
                type = 'currency';
            } else if (hints?.has('percentage') || /(?:pct|percent|rate|ratio|margin|ctr|cvr|share|prob)/i.test(lowerCol)) {
                type = 'percentage';
            } else if (isIdNamed && uniqueSet.size === nonNullCount) {
                type = 'identifier';
            } else {
                type = 'number';
            }
        } else if (boolCount / nonNullCount >= 0.8) {
            type = 'boolean';
        } else if (hints?.has('timestamp') || tsCount / nonNullCount >= 0.7 || /(?:timestamp|date|time|created_at|updated_at|_ts)$/i.test(lowerCol)) {
            type = 'timestamp';
        } else if (isIdNamed || (uniqueSet.size === nonNullCount && nonNullCount >= 3 && nonNullCount === rows.length && lowerCol.includes('id'))) {
            type = 'identifier';
        } else if (uniqueSet.size <= Math.max(12, Math.floor(nonNullCount * 0.45))) {
            type = 'categorical';
        } else {
            type = 'text';
        }
    }

    const isNumericType = type === 'number' || type === 'currency' || type === 'percentage';
    const numericStats = isNumericType ? computeNumericColumnStats(numEntries) : {};

    const topValues = !isNumericType
        ? Array.from(freqMap.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([value, count]) => ({ value, count }))
        : undefined;

    const isPrimaryKeyCandidate =
        (type === 'identifier' || isIdNamed) &&
        nonNullCount === rows.length &&
        uniqueSet.size === rows.length &&
        rows.length > 0;

    return {
        name: colName,
        type,
        nonNullCount,
        nullCount,
        uniqueCount: uniqueSet.size,
        ...(isPrimaryKeyCandidate ? { isPrimaryKeyCandidate: true } : {}),
        ...numericStats,
        ...(topValues && topValues.length > 0 ? { topValues } : {})
    };
}

function computeDefaultRollups(
    rows: UniversalDataRow[],
    columns: UniversalColumnSchema[]
): UniversalRollupSummary[] {
    if (rows.length < 2) return [];

    const categoricalCols = columns
        .filter(c => (c.type === 'categorical' || c.type === 'boolean') && c.uniqueCount >= 2 && c.uniqueCount <= 12)
        .sort((a, b) => a.uniqueCount - b.uniqueCount)
        .slice(0, 2);

    const numericCols = columns
        .filter(c => c.type === 'number' || c.type === 'currency' || c.type === 'percentage')
        .slice(0, 4);

    if (categoricalCols.length === 0 || numericCols.length === 0) return [];

    const rollups: UniversalRollupSummary[] = [];

    for (const catCol of categoricalCols) {
        const grouped = new Map<string, UniversalDataRow[]>();
        for (const row of rows) {
            const key = row[catCol.name] === null || row[catCol.name] === undefined
                ? '(null)'
                : String(row[catCol.name]);
            const list = grouped.get(key) || [];
            list.push(row);
            grouped.set(key, list);
        }

        const groups: UniversalRollupRow[] = [];
        for (const [groupValue, groupRows] of grouped.entries()) {
            const metrics: UniversalRollupRow['metrics'] = {};
            for (const numCol of numericCols) {
                const nums = groupRows
                    .map(r => r[numCol.name])
                    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
                    .sort((a, b) => a - b);
                if (nums.length === 0) continue;
                let sum = 0;
                for (const n of nums) sum += n;
                const p95Idx = Math.min(nums.length - 1, Math.floor(0.95 * (nums.length - 1)));
                metrics[numCol.name] = {
                    sum: round4(sum),
                    avg: round4(sum / nums.length),
                    min: round4(nums[0] ?? 0),
                    max: round4(nums[nums.length - 1] ?? 0),
                    p95: round4(nums[p95Idx] ?? 0)
                };
            }
            groups.push({
                groupKey: catCol.name,
                groupValue,
                count: groupRows.length,
                metrics
            });
        }

        groups.sort((a, b) => b.count - a.count);
        rollups.push({
            groupByColumn: catCol.name,
            metricColumns: numericCols.map(c => c.name),
            groups: groups.slice(0, 12)
        });
    }

    return rollups;
}

export function buildUniversalFactLedger(
    rows: UniversalDataRow[],
    columns: UniversalColumnSchema[],
    rollups: UniversalRollupSummary[],
    maxFactEntries = DEFAULT_MAX_FACT_ENTRIES
): UniversalFactLedger {
    const rowIds = rows.map(r => r._rowId);
    const rowMap: Record<string, UniversalDataRow> = {};
    const numSet = new Set<number>();
    const factEntries: UniversalFactEntry[] = [];
    const anomalySet = new Set<string>();

    for (const col of columns) {
        if (typeof col.min === 'number') numSet.add(col.min);
        if (typeof col.max === 'number') numSet.add(col.max);
        if (typeof col.mean === 'number') numSet.add(col.mean);
        if (typeof col.median === 'number') numSet.add(col.median);
        if (typeof col.stdDev === 'number') numSet.add(col.stdDev);
        if (typeof col.p95 === 'number') numSet.add(col.p95);
        for (const aid of col.anomalyRowIds || []) anomalySet.add(aid);
    }

    for (const rollup of rollups) {
        for (const grp of rollup.groups) {
            numSet.add(grp.count);
            for (const stat of Object.values(grp.metrics)) {
                numSet.add(stat.sum);
                numSet.add(stat.avg);
                numSet.add(stat.min);
                numSet.add(stat.max);
                numSet.add(stat.p95);
            }
        }
    }

    for (const row of rows) {
        rowMap[row._rowId] = row;
        for (const col of columns) {
            const val = row[col.name];
            if (val === null || val === undefined) continue;
            if (typeof val === 'number' && Number.isFinite(val)) {
                numSet.add(val);
            }
            if (factEntries.length < maxFactEntries) {
                factEntries.push({
                    rowId: row._rowId,
                    column: col.name,
                    value: val
                });
            }
        }
    }

    return {
        rowIds,
        rowMap,
        corroboratedNumbers: Array.from(numSet),
        factEntries,
        rollups,
        anomalyRowIds: Array.from(anomalySet)
    };
}

/**
 * Normalizes arbitrary payload text or pre-parsed array/object into a UniversalDataFrame.
 */
export function normalizeUniversalPayload(
    rawInput: unknown,
    options: NormalizeUniversalOptions = {}
): UniversalDataFrame {
    const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    const maxFactEntries = options.maxFactEntries ?? DEFAULT_MAX_FACT_ENTRIES;
    const warnings: string[] = [];

    if (rawInput === null || rawInput === undefined || (typeof rawInput === 'string' && rawInput.trim() === '')) {
        return {
            format: 'unstructured_text',
            isCompactSlate: false,
            rowCount: 0,
            columnCount: 0,
            columns: [],
            rows: [],
            factLedger: {
                rowIds: [],
                rowMap: {},
                corroboratedNumbers: [],
                factEntries: [],
                rollups: [],
                anomalyRowIds: []
            },
            warnings: ['Empty input payload']
        };
    }

    // Handle direct array/object inputs cleanly
    let rawText = '';
    let directRecords: { format: UniversalDataFormat; records: Record<string, unknown>[] } | null = null;
    if (Array.isArray(rawInput)) {
        directRecords = {
            format: 'json_array',
            records: rawInput.map((item, idx) =>
                item && typeof item === 'object' && !Array.isArray(item)
                    ? flattenObject(item as Record<string, unknown>)
                    : { index: idx, value: item }
            )
        };
    } else if (typeof rawInput === 'object') {
        rawText = JSON.stringify(rawInput);
        const parsed = parseJsonPayload(rawText);
        if (parsed) directRecords = parsed;
    } else {
        rawText = String(rawInput);
    }

    const isCompactSlate = Boolean(rawText && COMPACT_SLATE_RE.test(rawText));
    if (isCompactSlate && options.skipCompactSlate !== false) {
        return {
            format: 'compact_slate',
            isCompactSlate: true,
            rowCount: 0,
            columnCount: 0,
            columns: [],
            rows: [],
            factLedger: {
                rowIds: [],
                rowMap: {},
                corroboratedNumbers: [],
                factEntries: [],
                rollups: [],
                anomalyRowIds: []
            },
            warnings: []
        };
    }

    let format: UniversalDataFormat = 'unstructured_text';
    let rawRecords: Record<string, unknown>[] = [];

    if (directRecords) {
        format = directRecords.format;
        rawRecords = directRecords.records;
    } else {
        const trimmed = rawText.trim();
        const lines = trimmed.split(/\r?\n/).filter(l => l.trim().length > 0);

        const jsonRes = parseJsonPayload(trimmed);
        if (jsonRes) {
            format = jsonRes.format;
            rawRecords = jsonRes.records;
        } else {
            const mdRes = parseMarkdownTable(lines);
            if (mdRes) {
                format = 'markdown_table';
                rawRecords = mdRes;
            } else {
                const csvRes = parseCsvOrTsv(lines);
                if (csvRes) {
                    format = csvRes.format;
                    rawRecords = csvRes.records;
                } else {
                    const logRes = parseStructuredLogs(lines);
                    if (logRes) {
                        format = 'structured_logs';
                        rawRecords = logRes;
                    } else {
                        const kvRes = parseKeyValueBlocks(trimmed);
                        if (kvRes) {
                            format = 'key_value';
                            rawRecords = kvRes;
                        } else {
                            format = 'unstructured_text';
                            rawRecords = parseUnstructuredText(trimmed);
                        }
                    }
                }
            }
        }
    }

    if (rawRecords.length > maxRows) {
        warnings.push(`Input truncated from ${rawRecords.length} to ${maxRows} rows.`);
        rawRecords = rawRecords.slice(0, maxRows);
    }

    // Collect ordered column names across records
    const columnNames: string[] = [];
    const seenCols = new Set<string>();
    for (const rec of rawRecords) {
        for (const k of Object.keys(rec)) {
            if (!seenCols.has(k) && k !== '_rowId' && k !== '_rawIndex') {
                seenCols.add(k);
                columnNames.push(k);
            }
        }
    }

    const colHints = new Map<string, Set<string>>();
    const rows: UniversalDataRow[] = rawRecords.map((rec, idx) => {
        const row: UniversalDataRow = {
            _rowId: `ROW_${idx + 1}`,
            _rawIndex: idx
        };
        for (const colName of columnNames) {
            const parsed = tryParseScalar(rec[colName]);
            row[colName] = parsed.value;
            if (parsed.hint) {
                const hintSet = colHints.get(colName) || new Set<string>();
                hintSet.add(parsed.hint);
                colHints.set(colName, hintSet);
            }
        }
        return row;
    });

    const columns = columnNames.map(colName => inferColumnSchema(colName, rows, colHints));
    const primaryKeyColumn = columns.find(c => c.isPrimaryKeyCandidate)?.name;
    const rollups = computeDefaultRollups(rows, columns);
    const factLedger = buildUniversalFactLedger(rows, columns, rollups, maxFactEntries);

    return {
        format,
        isCompactSlate,
        rowCount: rows.length,
        columnCount: columns.length,
        columns,
        rows,
        factLedger,
        ...(primaryKeyColumn ? { primaryKeyColumn } : {}),
        warnings
    };
}

/**
 * Renders a concise, deterministic prompt block containing schema, rollups, anomalies,
 * and ROW_1..ROW_N indexed sample records for Stage 1/2/3 citation grounding.
 */
export function formatUniversalFramePromptBlock(
    frame: UniversalDataFrame,
    maxChars = 4200
): string {
    if (!frame || frame.isCompactSlate || frame.rowCount === 0) {
        return '';
    }

    const lines: string[] = [];
    lines.push(`=== UNIVERSAL NORMALIZED DATAFRAME (${frame.format.toUpperCase()}, ${frame.rowCount} rows × ${frame.columnCount} cols) ===`);
    if (frame.primaryKeyColumn) {
        lines.push(`Primary Key Candidate: ${frame.primaryKeyColumn}`);
    }

    lines.push('Schema & Exact Column Stats:');
    for (const col of frame.columns.slice(0, 14)) {
        const parts: string[] = [`- ${col.name} (${col.type}, nonNull=${col.nonNullCount}/${frame.rowCount}, unique=${col.uniqueCount})`];
        if (typeof col.mean === 'number') {
            parts.push(`min=${col.min}, max=${col.max}, mean=${col.mean}, median=${col.median}, sd=${col.stdDev}, p95=${col.p95}`);
        } else if (col.topValues && col.topValues.length > 0) {
            parts.push(`top=[${col.topValues.slice(0, 3).map(v => `${v.value}:${v.count}`).join(', ')}]`);
        }
        if (col.anomalyRowIds && col.anomalyRowIds.length > 0) {
            parts.push(`outliers=${col.anomalyRowIds.slice(0, 5).join(',')}`);
        }
        lines.push(parts.join(' | '));
    }

    if (frame.factLedger.rollups.length > 0) {
        lines.push('');
        lines.push('Pre-Computed Deterministic Group-By Rollups:');
        for (const rollup of frame.factLedger.rollups.slice(0, 2)) {
            lines.push(`• Grouped by '${rollup.groupByColumn}':`);
            for (const grp of rollup.groups.slice(0, 6)) {
                const metricStr = Object.entries(grp.metrics)
                    .slice(0, 3)
                    .map(([col, s]) => `${col}(sum=${s.sum}, avg=${s.avg}, min=${s.min}, max=${s.max}, p95=${s.p95})`)
                    .join('; ');
                lines.push(`  - ${grp.groupValue} (n=${grp.count})${metricStr ? `: ${metricStr}` : ''}`);
            }
        }
    }

    lines.push('');
    lines.push('Indexed Rows (cite exact [ROW_#] identifiers in claims):');
    const sampleRows = frame.rows.slice(0, 15);
    for (const row of sampleRows) {
        const previewPairs = frame.columns
            .slice(0, 10)
            .map(c => `${c.name}=${row[c.name] === null ? 'null' : JSON.stringify(row[c.name])}`)
            .join(', ');
        lines.push(`[${row._rowId}] ${previewPairs}`);
    }
    if (frame.rowCount > sampleRows.length) {
        lines.push(`... (${frame.rowCount - sampleRows.length} additional rows indexed; use tool 'tabular_query_and_aggregate' for exact filtered queries)`);
    }

    const joined = lines.join('\n');
    if (joined.length <= maxChars) return joined;
    return `${joined.slice(0, Math.max(200, maxChars - 36)).trimEnd()}\n[universal dataframe block trimmed]`;
}
