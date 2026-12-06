import {
    AnalystResponseSchema,
    ManagerResponseSchema,
    normalizeTrend,
    normalizeInsightType,
    type AnalystResponse,
    type ManagerResponse
} from '../schemas.ts';
import type { VerificationResult } from '../types.ts';
import { parseJsonSafe, parseJsonSafeWithStatus } from './parseJsonSafe.ts';

const POLICY_PRICE_BAND_REGEXES: RegExp[] = [
    /\bbetween\s+-\d{3,4}(?!\.\d)\s+and\s+\+\d{3,4}(?!\.\d)\b/gi,
    /\b(?:within|inside|in)\s+(?:the\s+|a\s+)?(?:policy\s+|price\s+|odds\s+)?-\d{3,4}(?!\.\d)\s*(?:to|\/|–|—|-)\s*\+\d{3,4}(?!\.\d)(?:\s+(?:window|band|range|corridor|zone|limit|cap|pricing|odds|policy))?\b/gi,
    /(?<![(\dA-Za-z.-])-\d{3,4}(?!\.\d)\s+(?:to|\/)\s+\+\d{3,4}(?!\.\d)\s+(?:window|band|range|corridor|zone|limit|cap|pricing|odds|policy)\b/gi,
    /\b(?:steeper|heavier|juicier|worse|shorter|longer|capped|floor|ceiling|max(?:imum)?|min(?:imum)?)\s+(?:than|at|of)\s+[+-]\d{3,4}(?!\.\d)\b/gi
];

const RANGE_SUFFIX_PRICE_BAND_REGEXES: RegExp[] = [
    /\b(?:within|inside|in)\s+(?:the\s+|a\s+)?(?:policy\s+|price\s+|odds\s+|optimal\s+)?[+-]\d{3,4}(?!\.\d)\s*(?:to|\/|–|—|-)\s*[+-]\d{3,4}(?!\.\d)\s+(?:window|band|range|corridor|zone|limit|cap|pricing|odds|policy|optimal(?:\s+(?:band|range|window))?)\b/gi,
    /(?<![(\dA-Za-z.-])[+-]\d{3,4}(?!\.\d)\s*(?:to|\/|–|—)\s*[+-]\d{3,4}(?!\.\d)\s+(?:window|band|range|corridor|zone|limit|cap|pricing|odds|policy|optimal(?:\s+(?:band|range|window))?)\b/gi
];

const BARE_POLICY_PRICE_BAND_REGEX =
    /(?<![(\dA-Za-z.-])-\d{3,4}(?!\.\d)\s*(?:to|\/)\s*\+\d{3,4}(?!\.\d)\b/gi;

function protectPolicyPriceBands(
    text: string,
    includeBareOppositeSignBand: boolean,
    includeRangeSuffixBand: boolean = false
): { masked: string; tokens: string[] } {
    const tokens: string[] = [];
    const patterns = [
        ...POLICY_PRICE_BAND_REGEXES,
        ...(includeRangeSuffixBand ? RANGE_SUFFIX_PRICE_BAND_REGEXES : []),
        ...(includeBareOppositeSignBand ? [BARE_POLICY_PRICE_BAND_REGEX] : [])
    ];
    let masked = text;
    for (const rx of patterns) {
        masked = masked.replace(rx, (match) => {
            const idx = tokens.push(match) - 1;
            return `__POLICY_PRICE_BAND_${idx}__`;
        });
    }
    return { masked, tokens };
}

function restorePolicyPriceBands(text: string, tokens: string[]): string {
    if (tokens.length === 0) return text;
    return text.replace(/__POLICY_PRICE_BAND_(\d+)__/g, (_m, idxStr) => tokens[Number(idxStr)] ?? '');
}

/**
 * Strips approximate odds, percents, and payouts (e.g. ~65%, ~+650, ~=, "about +650")
 * from model-generated analysis/summary text without replacing them with defaults.
 */
export function stripApproximateOdds(text: string, options?: { allowExactOdds?: boolean }): string {
    if (!text || typeof text !== 'string') return text;
    const { masked, tokens } = protectPolicyPriceBands(text, true, true);
    let out = masked
        .replace(/(?:~=|~|≈)\s*[+-]?\d+(?:\.\d+)?%?/g, '')
        .replace(/~=/g, '')
        .replace(/\b(?:about|approx\.?|approximately|around|roughly)\s*(?:[+-]\d{3,4}|\d+(?:\.\d+)?%|\$\d+(?:\.\d+)?)/gi, '');
    if (!options?.allowExactOdds) {
        out = out
            // Never strip hyphenated game scores (e.g. 112-100, 106-104) or decimal spreads (-9.5, -10.5):
            // require non-digit/non-word/non-decimal immediately before signed 3-4 digit American odds.
            .replace(/(?:\b(?:at|@)\s+[+-]\d{3,4}(?!\.\d)\b|(?<![\dA-Za-z.-])[+-]\d{3,4}(?!\.\d)\b)/gi, '')
            .replace(/\b(?:stake|risk|wager)\s*(?:of\s*)?(?:\d+(?:\.\d+)?\s*u(?:nits?)?|\$\d+(?:\.\d+)?)\b/gi, '')
            .replace(/\b\d+(?:\.\d+)?\s*u(?:nits?)?\b/gi, '')
            .replace(/\bstake\b/gi, '')
            .replace(/\bpayout(?:\s*(?:of|:|=)?\s*\$?\d+(?:\.\d+)?)?\b/gi, '');
    }
    // Clean only inside matched parentheticals so numbered list items like "1) ... 2) DEN -9.5 (R24)"
    // are never corrupted and stripped odds never leave "( -> )" or "(, +4.1pp)" artifacts.
    out = out.replace(/\(([^()]*)\)/g, (_full, inner: string) => {
        const cleanedInner = inner
            .replace(/^\s*(?:(?:->|→|–|—|-(?!\d)|\bto\b|,|\/|;|:)\s*)+/gi, '')
            .replace(/(?:\s*(?:->|→|–|—|(?<!\d)-|\bto\b|,|\/|;|:))+\s*$/gi, '')
            .replace(/,\s*,+/g, ',')
            .replace(/\s{2,}/g, ' ')
            .trim();
        return cleanedInner ? `(${cleanedInner})` : '';
    });
    // 3b. Standalone inline American odds inside parentheticals: e.g. "(R27, -205, price=fair)" -> "(R27, price=fair)"
    // without touching spreads (-5.5), net-diff (+7.9), or R# IDs.
    out = out.replace(
        /\(([^()]*)\)/g,
        (_full, inner: string) => {
            const stripped = inner.replace(
                /(?:^|,\s*)[+-]\d{3,4}(?!\.\d)(?=\s*(?:,|$))/g,
                ''
            );
            return `(${stripped})`;
        }
    );

    out = restorePolicyPriceBands(out, tokens);
    return out
        .replace(/,?\s*\b(?:well\s+)?(?:in|within|inside)\s+the\s+(?:to|\/|–|—|-)\s+(?:range|window|band)\b/gi, '')
        .replace(/,?\s*\bbetween\s+and\b/gi, '')
        .replace(/,\s*,+/g, ',')
        .replace(/\s+([,.;:!?])/g, '$1')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^[,;\s]+|[,;\s]+$/g, '')
        .trim();
}

/**
 * Strips inline American moneyline move parentheticals/ranges like "(-111 to -126)" or
 * "(-111 -> -126, +3.6pp implied)" from Compiler picks/insights/analysis, replacing with
 * qualitative steam wording while leaving spreads (-9.5, -10.5), R# IDs, and scores (112-100) untouched.
 */
export function sanitizeMoneylinePriceMoves(text: string): string {
    if (!text || typeof text !== 'string') return text;

    const { masked, tokens } = protectPolicyPriceBands(text, true);
    const alreadyMentionsSteam = (prefix: string): boolean => /\bsteam\b/i.test(prefix.slice(-64));

    // 1. Parenthetical American ML move ranges: (-111 to -126), (-111 -> -126, +3.6pp implied), (home -111 -> -126)
    let out = masked.replace(
        /\(\s*(?:(?:home|away)\s+)?[+-]\d{3,4}(?!\.\d)\s*(?:->|→|to|–|—)\s*[+-]\d{3,4}(?!\.\d)(?:\s*,\s*([^()]+))?\s*\)/gi,
        (_full, trailingNote: string | undefined, offset: number, fullStr: string) => {
            const prefix = fullStr.slice(0, offset);
            const note = typeof trailingNote === 'string' ? trailingNote.trim() : '';
            const hasSteam = alreadyMentionsSteam(prefix);
            if (hasSteam) {
                return note ? `(${note})` : '';
            }
            return note ? `(favorable ML steam, ${note})` : '(favorable ML steam)';
        }
    );

    // 2. Non-parenthetical spread/vig/price range phrases (Rule 4):
    // e.g. "all spreads between -110 and -118", "between -110 and -118", "priced at -114"
    out = out
        .replace(
            /(?:,\s*|\s*;\s*|\s+with\s+)?\b(?:(?:all|every|the|selected|recommended)\s+)?(?:spreads?|totals?|lines?|legs?|prices?|odds)\s+(?:are\s+)?(?:priced\s+|juiced\s+|listed\s+|available\s+)?between\s+[+-]\d{3,4}(?!\.\d)\s+and\s+[+-]\d{3,4}(?!\.\d)\b/gi,
            ''
        )
        .replace(
            /(?:,\s*|\s+with\s+)?\b(?:priced|juiced|listed|available|offered|set|quoted|trading|sitting)\s+(?:at|@|near|around|between)\s+[+-]\d{3,4}(?!\.\d)(?:\s*(?:and|to|–|—|-)\s*[+-]\d{3,4}(?!\.\d))?\b/gi,
            ''
        )
        .replace(
            /(?:,\s*|\s+with\s+)?\bbetween\s+[+-]\d{3,4}(?!\.\d)\s+and\s+[+-]\d{3,4}(?!\.\d)\b/gi,
            ''
        );

    // 3. Non-parenthetical inline American odds ranges:
    // "from -111 to -126" / "-111 -> -126" -> qualitative steam wording;
    // bare price range "-110 to -118" -> stripped cleanly without touching spreads (-12.5) or scores (121-107).
    out = out.replace(
        /(?:\bfrom\s+)?(?<![\dA-Za-z.-])[+-]\d{3,4}(?!\.\d)\s*(->|→|to)\s*[+-]\d{3,4}(?!\.\d)\b/gi,
        (full, sep: string, offset: number, fullStr: string) => {
            const prefix = fullStr.slice(0, offset);
            const isExplicitMove =
                sep === '->' ||
                sep === '→' ||
                /^from\s+/i.test(full) ||
                /\b(?:mov(?:e|ed|ing)|steam(?:ed|ing)?|shift(?:ed|ing)?|open(?:ed|ing)?|drif(?:t|ted|ting))\s*$/i.test(prefix.slice(-32));
            if (!isExplicitMove) {
                return '';
            }
            return alreadyMentionsSteam(prefix) ? '' : 'favorable ML steam';
        }
    );

    // 3b. Standalone inline American odds inside parentheticals: e.g. "(R27, -205, price=fair)" -> "(R27, price=fair)"
    // without touching spreads (-5.5), net-diff (+7.9), or R# IDs. A parenthetical that holds nothing
    // but a price is part of a selection label (e.g. the slate row "ML Minnesota Wild(-150)"), not
    // price metadata, so it is preserved verbatim.
    out = out.replace(
        /\(([^()]*)\)/g,
        (_full, inner: string) => {
            if (/^\s*[+-]\d{3,4}\s*$/.test(inner)) return `(${inner})`;
            const stripped = inner.replace(
                /(?:^|,\s*)[+-]\d{3,4}(?!\.\d)(?=\s*(?:,|$))/g,
                ''
            );
            return `(${stripped})`;
        }
    );

    out = restorePolicyPriceBands(out, tokens);
    return out
        .replace(/\(\s*\)/g, '')
        .replace(/,\s*([.;:!?])/g, '$1')
        .replace(/;\s*([.;:!?])/g, '$1')
        .replace(/\s+([,.;:!?])/g, '$1')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/**
 * Normalizes a Compiler proposal object in-place (and returns it):
 * 1) Strips inline ML price-move parentheticals like (-111 to -126) across picks, insights, analysis, and summary.
 * 2) Guarantees `summary` is populated from the first abbreviation-safe sentence of `analysis` when omitted.
 */
export function sanitizeCompilerProposalOddsAndSummary<T>(proposal: T): T {
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return proposal;
    const obj = proposal as any;

    if (typeof obj.analysis === 'string' && obj.analysis.trim().length > 0) {
        obj.analysis = sanitizeMoneylinePriceMoves(obj.analysis);
    }
    if (typeof obj.summary === 'string' && obj.summary.trim().length > 0) {
        obj.summary = sanitizeMoneylinePriceMoves(obj.summary);
    }

    if (Array.isArray(obj.picks)) {
        for (const pk of obj.picks) {
            if (!pk || typeof pk !== 'object') continue;
            if (typeof pk.reason === 'string' && pk.reason.trim().length > 0) {
                pk.reason = sanitizeMoneylinePriceMoves(pk.reason);
            }
            if (Array.isArray(pk.reasons)) {
                pk.reasons = pk.reasons
                    .map((r: any) => (typeof r === 'string' ? sanitizeMoneylinePriceMoves(r) : r))
                    .filter((r: any) => (typeof r === 'string' ? r.length > 0 : Boolean(r)));
            }
            if (typeof pk.note === 'string' && pk.note.trim().length > 0) {
                pk.note = sanitizeMoneylinePriceMoves(pk.note);
            }
        }
    }

    if (Array.isArray(obj.insights)) {
        obj.insights = obj.insights.map((ins: any) => {
            if (typeof ins === 'string') return sanitizeMoneylinePriceMoves(ins);
            if (ins && typeof ins === 'object' && typeof ins.message === 'string') {
                return { ...ins, message: sanitizeMoneylinePriceMoves(ins.message) };
            }
            return ins;
        });
    }

    if (Array.isArray(obj.components)) {
        for (const comp of obj.components) {
            if (comp && typeof comp === 'object' && comp.type === 'InsightList' && Array.isArray(comp.props?.insights)) {
                comp.props.insights = comp.props.insights.map((ins: any) => {
                    if (typeof ins === 'string') return sanitizeMoneylinePriceMoves(ins);
                    if (ins && typeof ins === 'object' && typeof ins.message === 'string') {
                        return { ...ins, message: sanitizeMoneylinePriceMoves(ins.message) };
                    }
                    return ins;
                });
            }
        }
    }

    // S1: Normalize any nested or missing-verdict scorecards[] entries to flat { seat, verdict, notes }
    if (Array.isArray(obj.scorecards)) {
        obj.scorecards = normalizeScorecardsArray(obj.scorecards);
    }

    // Always guarantee `summary` is populated when `analysis` is present
    const hasSummary = typeof obj.summary === 'string' && obj.summary.trim().length > 0;
    if (!hasSummary && typeof obj.analysis === 'string' && obj.analysis.trim().length > 0) {
        obj.summary = extractFirstSentenceSafe(obj.analysis.trim(), 220);
    }

    return proposal;
}

function joinScorecardValue(val: unknown): string {
    if (typeof val === 'string') return val.trim();
    if (Array.isArray(val)) {
        return val
            .map((item) => (typeof item === 'string' ? item.trim() : (item && typeof item === 'object' ? String(item.row || item.side || item.pick || '').trim() : String(item || '').trim())))
            .filter(Boolean)
            .join(', ');
    }
    return '';
}

function canonicalizeScorecardVerdict(rawVerdict: unknown): 'approve' | 'veto' | 'partial' | string {
    const v = String(rawVerdict || '').trim().toLowerCase();
    if (!v) return '';
    if (v === 'approve' || v === 'approved' || v === 'accept' || v === 'accepted') return 'approve';
    if (v === 'veto' || v === 'vetoed' || v === 'reject' || v === 'rejected' || v === 'fail' || v === 'failed') return 'veto';
    if (v === 'partial' || v === 'mixed' || v === 'conditional') return 'partial';
    return v;
}

/**
 * Normalizes a single scorecard entry (including nested Cloudflare Llama objects like
 * `{ seat: "Risk Critic", scorecard: { approve: "R2 and R95", veto: "" } }` or missing `verdict`)
 * to a flat `{ seat, verdict: "approve" | "veto" | "partial", notes: "..." }` schema.
 */
export function normalizeScorecardEntry(sc: any): any {
    if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return sc;

    const nested =
        (sc.scorecard && typeof sc.scorecard === 'object' && !Array.isArray(sc.scorecard) ? sc.scorecard : null) ||
        (sc.review && typeof sc.review === 'object' && !Array.isArray(sc.review) ? sc.review : null) ||
        (sc.audit && typeof sc.audit === 'object' && !Array.isArray(sc.audit) ? sc.audit : null);

    if (nested) {
        const { scorecard: _sc, review: _rv, audit: _au, ...rest } = sc;
        const approveStr = joinScorecardValue(nested.approve ?? nested.approved ?? nested.pass);
        const vetoStr = joinScorecardValue(nested.veto ?? nested.vetoed ?? nested.reject ?? nested.rejected);
        const explicitNotes = joinScorecardValue(nested.notes ?? nested.note ?? nested.summary ?? nested.reason ?? sc.notes ?? sc.note ?? sc.summary);

        let verdict = canonicalizeScorecardVerdict(nested.verdict ?? sc.verdict);
        let notes = explicitNotes;

        if (!verdict) {
            if (approveStr && vetoStr) {
                verdict = 'partial';
            } else if (approveStr) {
                verdict = 'approve';
            } else if (vetoStr) {
                verdict = 'veto';
            } else if (nested.criticApproved === false || nested.pass === false || sc.criticApproved === false || sc.pass === false) {
                verdict = 'veto';
            } else if (nested.criticApproved === true || nested.pass === true || sc.criticApproved === true || sc.pass === true) {
                verdict = 'approve';
            } else {
                verdict = 'veto';
            }
        }

        if (!notes) {
            if (approveStr && vetoStr) {
                notes = `Approve: ${approveStr}; Veto: ${vetoStr}`;
            } else if (approveStr) {
                notes = approveStr;
            } else if (vetoStr) {
                notes = vetoStr;
            }
        }

        return {
            ...rest,
            ...(rest.seat || rest.role ? { seat: String(rest.seat || rest.role).trim() } : {}),
            verdict,
            notes
        };
    }

    const hasFlatApproveVeto = sc.approve !== undefined || sc.veto !== undefined;
    const rawVerdict = canonicalizeScorecardVerdict(sc.verdict);
    const hasFlatScorecardNote = sc.scorecard !== undefined;

    if (!rawVerdict && (hasFlatApproveVeto || hasFlatScorecardNote || typeof sc.criticApproved === 'boolean' || typeof sc.pass === 'boolean' || typeof sc.seat === 'string' || typeof sc.role === 'string')) {
        const { approve: _a, veto: _v, scorecard: _scFlat, ...rest } = sc;
        const approveStr = joinScorecardValue(sc.approve);
        const vetoStr = joinScorecardValue(sc.veto);
        const explicitNotes = joinScorecardValue(sc.notes ?? sc.note ?? sc.summary ?? sc.reason ?? sc.scorecard);

        let verdict: string;
        if (approveStr && vetoStr) {
            verdict = 'partial';
        } else if (approveStr) {
            verdict = 'approve';
        } else if (vetoStr) {
            verdict = 'veto';
        } else if (sc.criticApproved === false || sc.pass === false) {
            verdict = 'veto';
        } else if (sc.criticApproved === true || sc.pass === true) {
            verdict = 'approve';
        } else {
            verdict = 'approve';
        }

        const notes = explicitNotes || (approveStr && vetoStr
            ? `Approve: ${approveStr}; Veto: ${vetoStr}`
            : (approveStr || vetoStr || ''));

        return {
            ...rest,
            ...(rest.seat || rest.role ? { seat: String(rest.seat || rest.role).trim() } : {}),
            verdict,
            notes
        };
    }

    if (hasFlatScorecardNote || (rawVerdict && rawVerdict !== sc.verdict)) {
        const { scorecard: flatScorecardVal, ...rest } = sc;
        const notes = joinScorecardValue(sc.notes ?? sc.note ?? sc.summary ?? sc.reason ?? flatScorecardVal);
        return {
            ...rest,
            ...(rawVerdict ? { verdict: rawVerdict } : {}),
            ...(notes || sc.notes !== undefined ? { notes: sc.notes !== undefined && sc.notes !== '' ? sc.notes : notes } : {})
        };
    }

    return sc;
}

/**
 * Normalizes every entry in a Manager/Compiler `scorecards[]` array.
 */
export function normalizeScorecardsArray(scorecards: any[]): any[] {
    if (!Array.isArray(scorecards)) return [];
    return scorecards.map(normalizeScorecardEntry);
}

const DOT_SENTINEL = '\uE000';
const NON_TERMINAL_ABBR_RE = /\b(St|Ft|Mt|Jr|Sr|Dr|Mr|Mrs|Ms|vs|No)\./gi;

/**
 * Splits prose into sentences without breaking on decimals (-10.5, 0.85),
 * multi-letter initials (P.J., A.J.), or sports/city/name abbreviations (St., Mt., Ft., vs.).
 */
export function splitSentencesSafe(text: string): string[] {
    if (!text || typeof text !== 'string') return [];
    const trimmed = text.trim();
    if (!trimmed) return [];

    const protectedText = trimmed
        // Protect decimal numbers, spreads, totals, probabilities (e.g. -10.5, +3.5, 46.5, 0.85)
        .replace(/(?<=\d)\.(?=\d)/g, DOT_SENTINEL)
        // Protect dotted initial chains (e.g. P.J., A.J., D.J., T.J., B.J., U.S.)
        .replace(/(?<![A-Za-z0-9])((?:[A-Za-z]\.){2,})/g, (m) => m.replace(/\./g, DOT_SENTINEL))
        // Protect spaced single-letter initials followed by another initial (e.g. P. J.)
        .replace(/\b([A-Za-z])\.(?=\s+[A-Za-z]\.)/g, `$1${DOT_SENTINEL}`)
        // Protect known sports/city/title/number abbreviations (St., Ft., Mt., Jr., Sr., Dr., vs., No.)
        .replace(NON_TERMINAL_ABBR_RE, `$1${DOT_SENTINEL}`);

    return protectedText
        .split(/(?<=[.!?])\s+|\n+/)
        .map((s) => s.replace(new RegExp(DOT_SENTINEL, 'g'), '.').trim())
        .filter(Boolean);
}

/**
 * Extracts the complete opening sentence (up to ~220 chars on a clean word boundary if oversized)
 * without truncating mid-abbreviation or mid-team-name.
 */
export function extractFirstSentenceSafe(text: string, maxChars: number = 220): string {
    const sentences = splitSentencesSafe(text);
    if (sentences.length === 0) return '';
    const first = sentences[0];
    if (sentences.length === 1 || first.length <= maxChars) {
        return first;
    }
    const minCut = Math.floor(maxChars * 0.6);
    for (const sep of ['. ', '; ', ', ', ' ']) {
        const idx = first.lastIndexOf(sep, maxChars - 3);
        if (idx >= minCut) {
            return `${first.slice(0, idx).trimEnd()}...`;
        }
    }
    return `${first.slice(0, maxChars - 3).trimEnd()}...`;
}
