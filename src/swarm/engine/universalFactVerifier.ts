/**
 * @file universalFactVerifier.ts
 * @description Universal Fact Ledger & Claim-to-Row Citation Verifier.
 * Audits finalAnalysis prose, summaries, insights, and UI metric values against
 * normalized DataFrame ROW_# IDs, Fact Ledger numbers, Deterministic Math Grounding
 * anchors, and deterministic tool outputs. Strips fabricated [ROW_#] references and
 * reports exact grounding coverage metrics via `universalGroundingAudit`.
 */

import type { UniversalDataFrame } from './universalNormalizer.ts';
import type { QuantitativeGroundingReport } from './mathGrounding.ts';

export interface UniversalGroundingAudit {
    applied: boolean;
    domainProfile?: string;
    verifiedRowCitations: string[];
    invalidRowCitations: string[];
    corroboratedNumericClaims: number[];
    uncorroboratedNumericClaims: number[];
    groundingRatio: number;
    sanitizedClaimsCount: number;
}

export interface VerifyUniversalFactsOptions {
    universalFrame?: UniversalDataFrame;
    mathGroundingReport?: QuantitativeGroundingReport;
    toolOutputs?: unknown[];
    domainProfile?: string;
    applySanitization?: boolean;
}

const ROW_CITATION_RE = /\[?(ROW_(\d+))\]?/gi;
const NUMBER_TOKEN_RE = /(?<![A-Za-z0-9_.])[-+]?\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?(?![A-Za-z0-9_])/g;

function extractNumbersFromUnknown(val: unknown, out: Set<number>, depth = 0): void {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === 'number') {
        if (Number.isFinite(val)) out.add(val);
        return;
    }
    if (typeof val === 'string') {
        NUMBER_TOKEN_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = NUMBER_TOKEN_RE.exec(val)) !== null) {
            const raw = m[0].replace(/[$%,]/g, '');
            const num = Number(raw);
            if (Number.isFinite(num)) out.add(num);
        }
        return;
    }
    if (Array.isArray(val)) {
        for (const item of val.slice(0, 500)) {
            extractNumbersFromUnknown(item, out, depth + 1);
        }
        return;
    }
    if (typeof val === 'object') {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            if (k === '_rawIndex' || k === 'processingTimeMs' || k === 'durationMs') continue;
            extractNumbersFromUnknown(v, out, depth + 1);
        }
    }
}

function isIgnorableMetaNumber(n: number, rawToken: string): boolean {
    // Skip calendar years (e.g. 2024, 2025, 2026) and tiny list ordinals (1, 2, 3) when integer
    if (Number.isInteger(n)) {
        if (n >= 1990 && n <= 2035 && !rawToken.includes('%') && !rawToken.includes('$')) return true;
        if (n >= 0 && n <= 5 && !rawToken.includes('%') && !rawToken.includes('$')) return true;
    }
    return false;
}

function isNumberCorroborated(claimNum: number, corroboratedPool: number[]): boolean {
    if (corroboratedPool.length === 0) return true;
    const absClaim = Math.abs(claimNum);
    // Allow 1.5% relative tolerance or 0.05 absolute rounding tolerance
    const tolerance = Math.max(0.05, absClaim * 0.015);

    for (const ref of corroboratedPool) {
        if (Math.abs(claimNum - ref) <= tolerance) return true;
        // Also allow matching percentages expressed as decimals (e.g., 25% vs 0.25)
        if (absClaim > 0 && absClaim <= 100 && Math.abs(claimNum / 100 - ref) <= Math.max(0.005, Math.abs(ref) * 0.02)) {
            return true;
        }
        if (absClaim > 0 && absClaim < 1 && Math.abs(claimNum * 100 - ref) <= Math.max(0.5, Math.abs(ref) * 0.02)) {
            return true;
        }
    }
    return false;
}

function auditAndSanitizeText(
    text: string,
    validRowSet: Set<string>,
    corroboratedPool: number[],
    applySanitization: boolean,
    stats: {
        verifiedRows: Set<string>;
        invalidRows: Set<string>;
        corroboratedNums: Set<number>;
        uncorroboratedNums: Set<number>;
        sanitizedCount: number;
    }
): string {
    if (!text || typeof text !== 'string') return text;

    // 1. Audit & strip invalid [ROW_#] references
    let updated = text.replace(ROW_CITATION_RE, (fullMatch, rowToken: string) => {
        const canonical = rowToken.toUpperCase();
        if (validRowSet.has(canonical)) {
            stats.verifiedRows.add(canonical);
            return fullMatch;
        }
        stats.invalidRows.add(canonical);
        if (applySanitization) {
            stats.sanitizedCount++;
            return '[unverified row reference removed]';
        }
        return fullMatch;
    });

    // 2. Audit numeric tokens (skip tokens immediately attached to ROW_# or ISO timestamps)
    const strippedOfMeta = updated
        .replace(/\bROW_\d+\b/gi, ' ')
        .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?\b/g, ' ');

    NUMBER_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = NUMBER_TOKEN_RE.exec(strippedOfMeta)) !== null) {
        const rawTok = match[0];
        const parsed = Number(rawTok.replace(/[$%,]/g, ''));
        if (!Number.isFinite(parsed) || isIgnorableMetaNumber(parsed, rawTok)) continue;

        if (isNumberCorroborated(parsed, corroboratedPool)) {
            stats.corroboratedNums.add(parsed);
        } else {
            stats.uncorroboratedNums.add(parsed);
        }
    }

    return updated;
}

/**
 * Verifies [ROW_#] citations and numeric claims across `finalAnalysis` against
 * normalized DataFrame rows, Fact Ledger numbers, math grounding, and tool outputs.
 */
export function verifyUniversalFacts(
    finalAnalysis: any,
    options: VerifyUniversalFactsOptions
): UniversalGroundingAudit {
    const frame = options.universalFrame;
    if (!finalAnalysis || typeof finalAnalysis !== 'object' || !frame || frame.isCompactSlate || frame.rowCount === 0) {
        return {
            applied: false,
            verifiedRowCitations: [],
            invalidRowCitations: [],
            corroboratedNumericClaims: [],
            uncorroboratedNumericClaims: [],
            groundingRatio: 1,
            sanitizedClaimsCount: 0
        };
    }

    const applySanitization = options.applySanitization !== false;
    const validRowSet = new Set(frame.factLedger.rowIds.map(id => id.toUpperCase()));
    const corroboratedSet = new Set<number>(frame.factLedger.corroboratedNumbers);

    // Include row indices (1..N) and rowCount/columnCount as valid contextual counts
    corroboratedSet.add(frame.rowCount);
    corroboratedSet.add(frame.columnCount);

    if (options.mathGroundingReport?.corroboratedNumbers) {
        for (const n of options.mathGroundingReport.corroboratedNumbers) {
            if (Number.isFinite(n)) corroboratedSet.add(n);
        }
    }
    if (Array.isArray(options.toolOutputs)) {
        for (const out of options.toolOutputs) {
            extractNumbersFromUnknown(out, corroboratedSet);
        }
    }

    const corroboratedPool = Array.from(corroboratedSet);
    const stats = {
        verifiedRows: new Set<string>(),
        invalidRows: new Set<string>(),
        corroboratedNums: new Set<number>(),
        uncorroboratedNums: new Set<number>(),
        sanitizedCount: 0
    };

    const textKeys = ['summary', 'analysis', 'reason', 'ui_subtitle', 'recommendation'];
    for (const key of textKeys) {
        if (typeof finalAnalysis[key] === 'string') {
            finalAnalysis[key] = auditAndSanitizeText(
                finalAnalysis[key],
                validRowSet,
                corroboratedPool,
                applySanitization,
                stats
            );
        }
    }

    for (const arrKey of ['insights', 'findings', 'recommendations', 'key_findings']) {
        if (Array.isArray(finalAnalysis[arrKey])) {
            finalAnalysis[arrKey] = finalAnalysis[arrKey].map((item: unknown) => {
                if (typeof item === 'string') {
                    return auditAndSanitizeText(item, validRowSet, corroboratedPool, applySanitization, stats);
                }
                if (item && typeof item === 'object') {
                    const cloned = { ...(item as Record<string, unknown>) };
                    for (const subKey of ['summary', 'detail', 'description', 'claim', 'text']) {
                        if (typeof cloned[subKey] === 'string') {
                            cloned[subKey] = auditAndSanitizeText(
                                cloned[subKey] as string,
                                validRowSet,
                                corroboratedPool,
                                applySanitization,
                                stats
                            );
                        }
                    }
                    return cloned;
                }
                return item;
            });
        }
    }

    if (Array.isArray(finalAnalysis.ui_components)) {
        for (const comp of finalAnalysis.ui_components) {
            if (!comp || typeof comp !== 'object') continue;
            const props = comp.props || comp;
            if (props && typeof props === 'object') {
                for (const propKey of ['title', 'subtitle', 'description', 'change', 'value']) {
                    if (typeof props[propKey] === 'string') {
                        props[propKey] = auditAndSanitizeText(
                            props[propKey],
                            validRowSet,
                            corroboratedPool,
                            applySanitization,
                            stats
                        );
                    } else if (typeof props[propKey] === 'number' && Number.isFinite(props[propKey])) {
                        if (!isIgnorableMetaNumber(props[propKey], String(props[propKey]))) {
                            if (isNumberCorroborated(props[propKey], corroboratedPool)) {
                                stats.corroboratedNums.add(props[propKey]);
                            } else {
                                stats.uncorroboratedNums.add(props[propKey]);
                            }
                        }
                    }
                }
            }
        }
    }

    const totalRowChecks = stats.verifiedRows.size + stats.invalidRows.size;
    const totalNumChecks = stats.corroboratedNums.size + stats.uncorroboratedNums.size;
    const totalChecks = totalRowChecks + totalNumChecks;
    const totalValid = stats.verifiedRows.size + stats.corroboratedNums.size;
    const groundingRatio = totalChecks > 0 ? Number((totalValid / totalChecks).toFixed(4)) : 1;

    const audit: UniversalGroundingAudit = {
        applied: true,
        ...(options.domainProfile ? { domainProfile: options.domainProfile } : {}),
        verifiedRowCitations: Array.from(stats.verifiedRows),
        invalidRowCitations: Array.from(stats.invalidRows),
        corroboratedNumericClaims: Array.from(stats.corroboratedNums),
        uncorroboratedNumericClaims: Array.from(stats.uncorroboratedNums),
        groundingRatio,
        sanitizedClaimsCount: stats.sanitizedCount
    };

    finalAnalysis.universalGroundingAudit = audit;
    return audit;
}
