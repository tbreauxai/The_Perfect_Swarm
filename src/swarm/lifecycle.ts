import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { parseJsonSafe, guardVerificationResult } from './parser.ts';
import type { MemoryCortex } from './memory.ts';
import { recordSeatFeedback, snapshotSeatOutput } from './engine/seatFeedback.ts';
import { runManagerSynthesisCall } from './engine/synthesisPipeline.ts';
import { mergeManagerResponses } from './engine/fullBoardContext.ts';
import { composePagedManagerBoardPrompt, dispatchManagerPagesByProvider, type ManagerPageBoardSpec } from './engine/managerPageDispatch.ts';
import { buildFullBoardEntries } from './engine/fullSlatePaging.ts';
import type { UnifiedGameDossierEntry } from './engine/unifiedDossier.ts';
import { MANAGER_SYSTEM_INSTRUCTION } from './engine/constants.ts';
import { redactForLog, sanitizeCompilerProposalOddsAndSummary } from './parser/responseGuards.ts';
import { getModelCapabilities } from './capabilityRegistry.ts';
import { getSeatFitBounds } from './engine/seatFit.ts';
import { estimateTokens } from './providers/limiter.ts';
import { trimPromptToLimit } from './engine/promptTrimmer.ts';
import { seatBudget } from './context/promptBudget.ts';
import { planDeterministicLegRepair } from './engine/legRepair.ts';
import { formatRunDebugOutputDigest, recordRunDebugSeat, recordRunDebugDrop, recordRunDebugEdit } from './engine/runDebugRecord.ts';
import { parseGameHeaders, renderHeaders, filterPicksByCoverage, type GameHeader } from './context/gameHeaders.ts';
import { filterHeadersByEventIds, resolveSelectedGameIds } from './context/selectedGames.ts';
import {
    isFalseHallucinationCritique,
    mergeScopedToolEvidence,
    resolveDiscussedGameIds
} from './tools/criticEvidence.ts';
import { auditInjuryAttribution, sanitizeMisattributedPicksAndText } from './tools/injuryAttribution.ts';
import {
    auditClaimGrounding,
    dedupeVetoMessages,
    enforceSteamAndPriceGuards,
    extractQuotedVetoedClaims,
    extractVetoedLegTargets,
    mergeVetoedClaims,
    mergeVetoedLegTargets,
    sanitizeContradictedStreakClaims,
    sanitizeUngroundedClaims,
    type VetoedLegTarget
} from './tools/claimGrounding.ts';
import {
    sanitizeRowMismatchedPicks,
    auditMarketCoverageAndRowBinding,
    auditProposerRowLock,
    extractUnvetoedProposerRowSet,
    formatAllowedProposerRowsDirective,
    isProposerRowLockFeedback,
    extractRowOptions,
    isFalseMissingMarketCritique,
    isFalseMissingMoneylineCritique,
    scrubFalseMissingMarketClause,
    type MarketToolRecord
} from './tools/marketRowBinding.ts';
import { syncCompilerProseWithFinalPicks } from './tools/compilerProseSync.ts';
import {
    auditPullBeforePass,
    isEmptyToolSummary,
    mergeToolCallTraceEntries,
    sanitizePullBeforePassClaims,
    type ToolCallStatus,
    type ToolCallTraceEntry
} from './tools/pullBeforePass.ts';
import {
    CRITIC_AUDIT_RULE,
    auditMissingPicksSchemaViolation,
    buildCriticAuditReprompt,
    detectUncitedBlanketCriticVeto,
    isHealthOnlyPickReason,
    evaluateCriticAuditCoverage,
    extractProposedPickSummaries,
    isMissingPicksSchemaViolationFeedback,
    isNoPicksToEvaluateText
} from './tools/criticAudit.ts';
import type { ToolRegistry } from './tools/registry.ts';
import { GameQueryCache } from './cache/gameQueryCache.ts';
import { executeToolWithCacheAndTimeout } from './engine/triageExecutor.ts';
import type { ToolEvidenceItem } from './engine/seatToolLoop.ts';
import { isIndoorLeagueGame } from './tools/dueloddsRpcTools.ts';

import type { VerificationResult } from './types.ts';
export type { VerificationResult };

const VERIFICATION_OUTPUT_CONTRACT = `OUTPUT CONTRACT (mandatory):
Return exactly one JSON object with a top-level boolean "pass" and a string "feedback".
"pass": true means no fatal issues were found; "pass": false means the proposal fails review.
Example passing response: {"pass":true,"feedback":"No fatal issues found."}
Example failing response: {"pass":false,"feedback":"The proposal contains a fatal issue."}
Do not omit "pass" or place it inside another object. Missing the top-level boolean is an automatic failure.`;

export interface LifecycleExecutionResult {
    success: boolean;
    attempts: number;
    finalProposal: any;
    criticFeedback?: string;
    computedRating: number;
    verifiedEventIds?: string[];
    verifiedToolEvidence?: string;
    verifiedMarketToolRecords?: MarketToolRecord[];
    verifiedToolTrace?: ToolCallTraceEntry[];
    vetoedLegs?: VetoedLegTarget[];
    vetoedClaims?: string[];
    accumulatedVetoes?: string[];
    criticAuditFailed?: boolean;
    unauditedLegs?: VetoedLegTarget[];
    hadProposedPicks?: boolean;
}

export interface AnalysisLifecycleOptions {
    toolRegistry?: ToolRegistry;
    queryCache?: GameQueryCache;
    toolOptions?: { env?: Record<string, string | undefined>; fetchFn?: typeof fetch; qdrantClient?: any };
    activeEventIds?: string[];
    memoryCortex?: MemoryCortex;
    appId?: string;
    workflowId?: string;
    domain?: string;
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0) return;
    let index = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
        while (index < items.length) {
            const current = items[index++];
            if (current === undefined) continue;
            await fn(current);
        }
    });
    await Promise.all(workers);
}

function isFailedToolSummary(summary: string): boolean {
    const trimmed = summary.trim();
    if (!trimmed) return true;
    return /^(?:\[[^\]]+\]:?\s*)?Error(?:\s+fetching\b[^:\n]*)?:|^\[Not Fetched\]:|^\[TOOL_(?:ERROR|TIMEOUT):|\b(?:rpc_failed(?:_\d+)?|rpc_network_error|supabase_not_configured|invalid_game_id|unresolved_game_id|status=failed)\b/i.test(trimmed);
}

const REWRITEABLE_GROUNDING_PROSE_FLAGS = new Set([
    'symmetric_injury_misread',
    'taxed_late_steam_chase',
    'neutral_steam_misread',
]);

export function shouldRetryGroundingProseOnAttempt(params: {
    attempt: number;
    maxRetries: number;
    guardFlags: string[];
    hasAllowedProposerRows: boolean;
}): boolean {
    if (params.attempt !== 1 || params.attempt >= params.maxRetries) return false;
    if (!params.hasAllowedProposerRows) return false;
    if (!Array.isArray(params.guardFlags) || params.guardFlags.length === 0) return false;
    return params.guardFlags.every((f) => REWRITEABLE_GROUNDING_PROSE_FLAGS.has(f));
}

export function findFairOrValueRowsForTaxedRetry(params: {
    attempt: number;
    maxRetries: number;
    guardFlags: string[];
    unvetoedRows: string[];
    boardSource: string;
    headers?: any[];
}): Array<{ rowId: string; priceTier: 'fair' | 'value'; text: string }> {
    if (params.attempt !== 1 || params.attempt >= params.maxRetries) return [];
    if (!Array.isArray(params.guardFlags) || !params.guardFlags.includes('all_taxed_parlay_blocked')) return [];
    if (!Array.isArray(params.unvetoedRows) || params.unvetoedRows.length === 0) return [];
    const rowMap = extractRowOptions(params.boardSource ? [params.boardSource] : [], params.headers || []);
    const out: Array<{ rowId: string; priceTier: 'fair' | 'value'; text: string }> = [];
    for (const rawId of params.unvetoedRows) {
        const rid = String(rawId || '').trim().toUpperCase();
        const entry = rowMap.get(rid);
        if (entry && (entry.priceTier === 'fair' || entry.priceTier === 'value')) {
            out.push({ rowId: rid, priceTier: entry.priceTier, text: entry.text });
        }
    }
    return out;
}

export class AnalysisLifecycle {
    private proposer: Agent;
    private critic: Agent;
    private maxRetries: number;
    private toolRegistry?: ToolRegistry;
    private queryCache?: GameQueryCache;
    private toolOptions?: { env?: Record<string, string | undefined>; fetchFn?: typeof fetch; qdrantClient?: any };
    private activeEventIds?: string[];
    private memoryCortex?: MemoryCortex;
    private appId?: string;
    private workflowId?: string;
    private domain?: string;

    constructor(
        proposer: Agent,
        critic: Agent,
        maxRetries: number = 3,
        options?: AnalysisLifecycleOptions
    ) {
        this.proposer = proposer;
        this.critic = critic;
        this.maxRetries = maxRetries;
        this.toolRegistry = options?.toolRegistry;
        this.queryCache = options?.queryCache;
        this.toolOptions = options?.toolOptions;
        this.activeEventIds = options?.activeEventIds;
        this.memoryCortex = options?.memoryCortex;
        this.appId = options?.appId;
        this.workflowId = options?.workflowId;
        this.domain = options?.domain;
    }

    private async recordProposalFeedback(
        context: SwarmContext,
        rawData: any,
        allParsedHeaders: GameHeader[],
        input: {
            kind: 'repair' | 'rewrite' | 'reject';
            source: string;
            reason: string;
            fix: string;
            produced: string;
            attempt?: number;
        }
    ): Promise<void> {
        await recordSeatFeedback({
            cortex: this.memoryCortex,
            context,
            appId: this.appId,
            workflowId: this.workflowId || (context as any)?.id,
            seat: (this.proposer as any).id || this.proposer.role,
            role: this.proposer.role,
            gameId: allParsedHeaders[0]?.eventId || (rawData as any)?.coveredEventIds?.[0],
            gameIds: allParsedHeaders.map(h => h.eventId),
            domain: this.domain,
            ...input
        });
    }

    /**
     * Computes a continuous reinforcement learning rating based on critic verification and attempt count:
     * - Passed on Attempt 1: 0.98 (flawless first-shot execution)
     * - Passed on Attempt 2: 0.88 (successful critic-guided self-correction)
     * - Passed on Attempt 3+: 0.78 (iterative convergence)
     * - Failed after max retries: 0.35 (penalized, prevents poisoning few-shot exemplar cortex)
     */
    static computeReinforcementScore(success: boolean, attempts: number, maxRetries: number = 3): number {
        if (success) {
            if (attempts === 1) return 0.98;
            if (attempts === 2) return 0.88;
            return Math.max(0.70, Number((0.98 - (attempts - 1) * 0.10).toFixed(2)));
        }
        return Math.max(0.20, Number((0.50 - (attempts / maxRetries) * 0.15).toFixed(2)));
    }

    /**
     * Executes the Red Team / Blue Team analysis loop.
     * The proposer generates an analysis/hypothesis.
     * The critic verifies it against the raw data.
     * If the critic finds flaws, the proposer must try again using the critic's feedback.
     */
    async executeAndVerify(
        rawData: any,
        context: SwarmContext,
        proposerPrompt: string,
        criticPrompt: string,
        coveredEventIds?: string[]
    ): Promise<LifecycleExecutionResult> {
        let attempt = 0;
        let currentProposal: any = null;
        let feedback = "";
        let lastCombinedToolSummary = "";
        let lastAttemptCriticAuditFailed = false;
        let lastAttemptUnauditedLegs: VetoedLegTarget[] = [];
        let anyAttemptHadProposedPicks = false;
        let hadProposerRowLockRetry = false;
        const verifiedEventIdsSet = new Set<string>(coveredEventIds || []);
        // L28: only real fundamentals + market data can verify coverage for a game.
        // Empty/failed summaries are gaps, and injury-only data does not cover a game.
        const requiredCoverageTools = new Set(
            ['get_matchup_fundamentals', 'get_market_movement'].filter(
                t => !this.toolRegistry || this.toolRegistry.has(t)
            )
        );
        const coverageToolsByGame = new Map<string, Set<string>>();
        const recordCoverageTool = (tool: string, gId: string) => {
            const cleanTool = String(tool || '').replace(/_v1$/i, '').trim();
            const cleanGame = String(gId || '').trim();
            if (!cleanGame || !requiredCoverageTools.has(cleanTool)) return;
            const tools = coverageToolsByGame.get(cleanGame) || new Set<string>();
            tools.add(cleanTool);
            coverageToolsByGame.set(cleanGame, tools);
            const covered = requiredCoverageTools.size > 1
                ? [...requiredCoverageTools].every(t => tools.has(t))
                : tools.size > 0;
            if (covered) verifiedEventIdsSet.add(cleanGame);
        };
        let accumulatedToolTrace: ToolCallTraceEntry[] = Array.isArray((rawData as any)?.toolCallTrace)
            ? mergeToolCallTraceEntries((rawData as any).toolCallTrace)
            : [];
        const accumulatedMarketRecords: MarketToolRecord[] = Array.isArray((rawData as any)?.marketToolRecords)
            ? [...(rawData as any).marketToolRecords]
            : [];
        const pushUniqueMarketRecord = (rec: MarketToolRecord) => {
            if (!accumulatedMarketRecords.some(existing => existing.eventId === rec.eventId && existing.summary === rec.summary)) {
                accumulatedMarketRecords.push(rec);
            }
        };
        const freshRetryEvidenceParts: string[] = [];

        const initialCriticVetoes: string[] = Array.isArray((rawData as any)?.criticVetoes)
            ? (rawData as any).criticVetoes.filter((x: any): x is string => typeof x === 'string' && x.trim().length > 0)
            : [];
        const accumulatedVetoTexts: string[] = [...initialCriticVetoes];
        const initHeaders: GameHeader[] = Array.isArray((rawData as any)?.allHeaders) && (rawData as any).allHeaders.length > 0
            ? ((rawData as any).allHeaders as GameHeader[])
            : parseGameHeaders((rawData as any)?.fullBoard || rawData);
        const fullBoardPromptPages: string[] = Array.isArray((rawData as any)?.fullBoardPages)
            ? ((rawData as any).fullBoardPages as unknown[]).filter(
                (page): page is string => typeof page === 'string' && page.trim().length > 0
            )
            : [];
        const fullBoardPageSpecs: ManagerPageBoardSpec[] = Array.isArray((rawData as any)?.fullBoardPageSpecs)
            ? ((rawData as any).fullBoardPageSpecs as unknown[]).filter(
                (page): page is ManagerPageBoardSpec =>
                    Boolean(page) && typeof page === 'object' && Array.isArray((page as any).eventIds) && (page as any).eventIds.length > 0
            )
            : [];
        const structuredPageDispatch = fullBoardPageSpecs.length > 1;
        const structuredBaseSharedFrame = typeof (rawData as any)?.fullBoardSharedFrame === 'string'
            ? (rawData as any).fullBoardSharedFrame as string
            : '';
        const structuredFullBoardEntries: UnifiedGameDossierEntry[] = Array.isArray((rawData as any)?.fullBoardEntries)
            ? ((rawData as any).fullBoardEntries as UnifiedGameDossierEntry[])
            : [];
        const initRowMap = extractRowOptions([(rawData as any)?.fullBoard || rawData], initHeaders);
        let accumulatedVetoedLegs: VetoedLegTarget[] = mergeVetoedLegTargets(
            Array.isArray((rawData as any)?.vetoedLegs) ? (rawData as any).vetoedLegs : [],
            extractVetoedLegTargets(initialCriticVetoes, initHeaders, initRowMap)
        );
        let accumulatedVetoedClaims: string[] = mergeVetoedClaims(
            Array.isArray((rawData as any)?.vetoedClaims) ? (rawData as any).vetoedClaims : [],
            extractQuotedVetoedClaims(initialCriticVetoes)
        );

        proposerPrompt = (proposerPrompt || '').replace(/"row"\s*:\s*"R7"/gi, '"row": "<row_id>"');

        const initialAllowedRowsDirective = formatAllowedProposerRowsDirective({
            specialistPicks: (rawData as any)?.specialistPicks,
            analystReports: (rawData as any)?.analystReports,
            vetoedLegs: accumulatedVetoedLegs,
            headers: initHeaders,
            boardSource: (rawData as any)?.fullBoard || rawData
        });
        if (initialAllowedRowsDirective && !/\bALLOWED_PROPOSER_ROWS\s*:/i.test(proposerPrompt)) {
            const insertMatch = /\n\n(?:Analyst Reports:|Tool evidence:|Critic Result:|Historical Baselines:)/i.exec(proposerPrompt);
            if (insertMatch && insertMatch.index !== undefined) {
                proposerPrompt = `${proposerPrompt.slice(0, insertMatch.index)}\n\n${initialAllowedRowsDirective}${proposerPrompt.slice(insertMatch.index)}`;
            } else {
                proposerPrompt = `${proposerPrompt}\n\n${initialAllowedRowsDirective}`;
            }
        }

        const effectiveCoveredEventIds: string[] | undefined =
            coveredEventIds || (Array.isArray(rawData?.coveredEventIds) ? rawData.coveredEventIds : undefined);

        const coverageDirective = effectiveCoveredEventIds && effectiveCoveredEventIds.length > 0
            ? `\n[Specialist Coverage]: Analyst tools only covered the following event ID(s): ${effectiveCoveredEventIds.join(', ')}. Only recommend picks from covered games.`
            : '';
        if (coverageDirective && !proposerPrompt.includes('[Specialist Coverage]')) {
            proposerPrompt = `${proposerPrompt}\n${coverageDirective}`;
        }
        const applyInitialPromptDirectives = (rawPage: string): string => {
            let pagePrompt = (rawPage || '').replace(/"row"\s*:\s*"R7"/gi, '"row": "<row_id>"');
            if (initialAllowedRowsDirective && !/\bALLOWED_PROPOSER_ROWS\s*:/i.test(pagePrompt)) {
                const insertMatch = /\n\n(?:Analyst Reports:|Tool evidence:|Critic Result:|Historical Baselines:)/i.exec(pagePrompt);
                if (insertMatch && insertMatch.index !== undefined) {
                    pagePrompt = `${pagePrompt.slice(0, insertMatch.index)}\n\n${initialAllowedRowsDirective}${pagePrompt.slice(insertMatch.index)}`;
                } else {
                    pagePrompt = `${pagePrompt}\n\n${initialAllowedRowsDirective}`;
                }
            }
            if (coverageDirective && !pagePrompt.includes('[Specialist Coverage]')) {
                pagePrompt = `${pagePrompt}\n${coverageDirective}`;
            }
            return pagePrompt;
        };
        const proposerPagePrompts = fullBoardPromptPages.map(applyInitialPromptDirectives);
        const structuredSharedFrame = structuredPageDispatch
            ? [
                structuredBaseSharedFrame,
                initialAllowedRowsDirective,
                coverageDirective
            ].filter(Boolean).join('\n\n')
            : '';
        const structuredPageHeaders = initHeaders.length > 0
            ? initHeaders
            : parseGameHeaders((rawData as any)?.fullBoard || rawData);
        const structuredPageEntries = buildFullBoardEntries(structuredPageHeaders, structuredFullBoardEntries);

        while (attempt < this.maxRetries) {
            attempt++;
            
            // 1. Proposer executes (incorporating feedback if this is a retry)
            let executePrompt: string;
            let executePagePrompts: string[] | null = !structuredPageDispatch && proposerPagePrompts.length > 1 ? [...proposerPagePrompts] : null;
            let structuredAttemptSharedFrame = structuredSharedFrame;
            if (feedback) {
                const feedbackSummary = feedback.length > 1600 ? `${feedback.slice(0, 1600)}...` : feedback;
                const freshBlock = freshRetryEvidenceParts.length > 0
                    ? `\n\n[Fresh Tool Evidence Pulled Before Retry]:\n${freshRetryEvidenceParts.join('\n\n').slice(0, 2000)}`
                    : '';
                const retryAllowedDirective = formatAllowedProposerRowsDirective({
                    specialistPicks: (rawData as any)?.specialistPicks,
                    analystReports: (rawData as any)?.analystReports,
                    vetoedLegs: accumulatedVetoedLegs,
                    headers: initHeaders,
                    boardSource: (rawData as any)?.fullBoard || rawData
                });
                const allowedRowsDirective = retryAllowedDirective
                    ? `\n\n${retryAllowedDirective}`
                    : '';
                const vetoLines: string[] = [];
                if (accumulatedVetoedLegs.length > 0) {
                    vetoLines.push('- Vetoed legs (DO NOT put back into picks, Recommended Bets, or summary; keep remaining unvetoed proposer legs, or pass if every leg is vetoed):');
                    for (const leg of accumulatedVetoedLegs) {
                        const label = [leg.rowId, leg.teamLabel].filter(Boolean).join(' ') || 'vetoed leg';
                        vetoLines.push(`  * ${label} (${leg.reason})`);
                    }
                }
                if (accumulatedVetoedClaims.length > 0) {
                    vetoLines.push('- Vetoed claims (DO NOT repeat in summary, opening analysis, insights, or pick reasons):');
                    for (const c of accumulatedVetoedClaims) {
                        vetoLines.push(`  * "${c}"`);
                    }
                }
                const vetoBlock = vetoLines.length > 0
                    ? `\n\n[VETOED LEGS & CLAIMS — DO NOT INCLUDE]:\n${vetoLines.join('\n')}`
                    : '';
                const buildRetryGroundingFacts = (): string => {
                    const sourceText = [
                        (rawData as any)?.toolResults || '',
                        lastCombinedToolSummary || '',
                        (rawData as any)?.fullBoard || '',
                        (rawData as any)?.rawBoard || '',
                        proposerPrompt || ''
                    ].filter(Boolean).join('\n');
                    const candidateIds = new Set<string>();
                    const rowMatches = allowedRowsDirective.match(/\bR\d+\b/gi) || [];
                    for (const rid of rowMatches) {
                        const rowEntry = initRowMap.get(rid.toUpperCase());
                        if (rowEntry?.eventId) candidateIds.add(rowEntry.eventId);
                    }
                    const targetHeaders = candidateIds.size > 0
                        ? initHeaders.filter(h => h.eventId && candidateIds.has(h.eventId))
                        : initHeaders.slice(0, 6);
                    if (targetHeaders.length === 0) return '';
                    const lines: string[] = [];
                    for (const h of targetHeaders.slice(0, 6)) {
                        const evId = h.eventId;
                        let healthTag = '';
                        let signalTag = '';
                        if (evId && sourceText) {
                            const evIdx = sourceText.indexOf(evId);
                            const slice = evIdx >= 0 ? sourceText.slice(evIdx, evIdx + 800) : '';
                            const hbMatch = slice.match(/Health\s+Balance:\s*(symmetric|home_advantage|away_advantage|conditional_home_advantage|conditional_away_advantage|uncertain_questionable|single_team_only)(?:\s*\([^)]*\))?/i);
                            if (hbMatch) healthTag = ` | Health Balance: ${hbMatch[1]}`;
                            const msMatch = slice.match(/model_signal\s*=\s*([a-z_]+)|\bmodel_signal:\s*([a-z_]+)/i);
                            if (msMatch) signalTag = ` | model_signal=${msMatch[1] || msMatch[2]}`;
                        }
                        lines.push(`- ${evId}: AWAY=${h.away} | HOME=${h.home}${healthTag}${signalTag}`);
                    }
                    return lines.length > 0
                        ? `\n\n[AUTHORITATIVE LEG GROUNDING FACTS — DO NOT FLIP HOME/AWAY, HEALTH, OR MODEL_SIGNAL]:\n${lines.join('\n')}`.slice(0, 700)
                        : '';
                };
                const groundingFactsBlock = buildRetryGroundingFacts();
                const retrySuffix = `\n\n[Previous Verification Critique & Corrections Required (Attempt ${attempt - 1})]:\n${feedbackSummary}${allowedRowsDirective}${groundingFactsBlock}${vetoBlock}${freshBlock}\n\nCRITICAL RETRY RULES:\n1. Output a clean, standalone final JSON response as if writing it for the first time. NEVER mention "a previous error", "this correction", or prior attempts in your summary or analysis.\n2. Fix any factual misstatements (such as Away vs. Home team status in "Away @ Home" headers, or references to teams not in the selected legs) so they strictly match the Game Slate headers and Analyst Reports.\n3. Do NOT flip an analyst's recommended pick side (keep the analyst's selected row/team/spread) unless the critic identified a fatal injury on that team.\n4. INJURY ATTRIBUTION RULE: Every injury citation must match the team_id or team name in the tool result or board. Never assign a player to the opposing team.\n5. MARKET AND ROW RULES: Cite the exact row ID matching the picked team, market, and line; never assign a row to the opposite team or opposite side.\n6. GROUNDING: Do not cite a score, goals-allowed, or health claim unless it is in a successful tool result. Do not cite a record, L2, or score unless it is in a successful tool result for that team. If key players on that team are OUT, do not call the team relatively healthy. When Health Balance is symmetric (0 OUT, 0 Q), NEVER claim a health/injury advantage, "clean health", or "relatively healthy"; omit health-advantage claims or state "symmetric health (0 OUT, 0 Q)". When model_signal=none or neutral, NEVER claim model_signal support. If you did not call the form tool, do not invent the record. If a tool returned data, do not say fundamentals or market data are missing. A pass is fine. Do not pad it with ungrounded form.\n7. PULL BEFORE PASS: Before saying a game has no fundamentals, injuries, or market data, call the tool for that game.\n8. VETO STICKS: A Critic veto removes that leg permanently. Never put a vetoed leg back into picks. If every leg is vetoed, emit "picks": [] with "wageringPass": true.\n9. SPREAD SIDE: Read the sign from the row or tool (- = favorite, + = underdog); never flip signs (Portland +10.5 is not Portland -10.5.)\n10. ${CRITIC_AUDIT_RULE}\n11. PROPOSER ROW LOCK & REAL reasonSource: Assemble picks strictly from ALLOWED_PROPOSER_ROWS (never invent rows or flip sides, and never pass or set criticApproved=false when valid unvetoed rows exist), and set reasonSource on every pick to a real tool field/name (e.g. "matchup_fundamentals", "market_movement") or slate row ID ("<row_id>") — NEVER "n/a", "none", or "".`;
                executePrompt = `${proposerPrompt}${retrySuffix}`;
                if (executePagePrompts) {
                    executePagePrompts = proposerPagePrompts.map(pagePrompt => `${pagePrompt}${retrySuffix}`);
                }
                if (structuredPageDispatch) {
                    structuredAttemptSharedFrame = `${structuredSharedFrame}\n\n${retrySuffix}`;
                }
            } else {
                executePrompt = proposerPrompt;
            }

            const proposerCaps = getModelCapabilities((this.proposer as any).provider, this.proposer.modelName);
            const proposerBounds = getSeatFitBounds((this.proposer as any).provider, this.proposer.modelName, 'manager');
            if (proposerCaps.chatPromptChars !== undefined) {
                const sysPrefix = typeof this.proposer.getSystemInstruction === 'function'
                    ? (this.proposer.getSystemInstruction() || '')
                    : '';
                const sysLen = sysPrefix.length;
                const adapterTpmCharCap = proposerCaps.chatTpmBudget !== undefined && proposerCaps.minOutputTokens !== undefined
                    ? Math.max(1500, (proposerCaps.chatTpmBudget - proposerCaps.minOutputTokens) * 4 - sysLen - 400)
                    : Number.POSITIVE_INFINITY;
                const safeCharCeiling = Math.min(proposerCaps.chatPromptChars, proposerBounds.maxPromptChars, adapterTpmCharCap);
                const trimToBudget = (text: string, targetPromptLen: number): string => {
                    if (text.length <= targetPromptLen) return text;
                    return trimPromptToLimit(text, targetPromptLen, {
                        scope: 'manager_lifecycle',
                        marker: '\n[context trimmed]',
                        onDropSection: (section) => recordRunDebugDrop((context as any)?.id, 'manager', section),
                        residualTrim: (pruned, limit) => {
                            const critiqueIdx = pruned.indexOf('\n\n[Previous Verification Critique');
                            if (critiqueIdx > 400) {
                                const suffix = pruned.slice(critiqueIdx);
                                const baseBudget = Math.max(300, limit - suffix.length - 30);
                                if (baseBudget >= 300) {
                                    return `${pruned.slice(0, baseBudget)}\n[context trimmed]${suffix}`;
                                }
                            }
                            const allowedIdx = pruned.indexOf('\n\nALLOWED_PROPOSER_ROWS:');
                            if (allowedIdx > 200) {
                                const allowedEnd = pruned.indexOf('\n\n', allowedIdx + 2);
                                const allowedBlock = allowedEnd >= 0 ? pruned.slice(allowedIdx, allowedEnd) : pruned.slice(allowedIdx);
                                if (allowedBlock.length < limit - 250) {
                                    const headBudget = Math.max(200, limit - allowedBlock.length - 30);
                                    return `${pruned.slice(0, headBudget)}\n[context trimmed]${allowedBlock}`;
                                }
                            }
                            return `${pruned.slice(0, Math.max(200, limit - 20))}\n[context trimmed]`;
                        }
                    }).prompt;
                };
                const baseMaxCombinedTokens = proposerCaps.managerMaxTotalTokens;
                const maxCombinedTokens = baseMaxCombinedTokens === undefined
                    ? Number.POSITIVE_INFINITY
                    : Math.min(baseMaxCombinedTokens, feedback ? 3800 : Number.POSITIVE_INFINITY);
                const targetCombinedTokens = baseMaxCombinedTokens === undefined
                    ? Number.POSITIVE_INFINITY
                    : Math.min(maxCombinedTokens, feedback ? 3600 : Math.max(0, baseMaxCombinedTokens - 200));
                if (executePrompt.length > safeCharCeiling) {
                    executePrompt = trimToBudget(executePrompt, safeCharCeiling);
                    recordRunDebugDrop((context as any)?.id, 'manager', 'manager lifecycle prompt char ceiling');
                }
                let guard = 0;
                while (guard++ < 5) {
                    const combined = sysPrefix ? `${sysPrefix}\n${executePrompt}` : executePrompt;
                    const est = estimateTokens(combined);
                    if (est <= maxCombinedTokens || executePrompt.length <= 1000) break;
                    const targetChars = Math.max(800, Math.floor(executePrompt.length * (targetCombinedTokens / Math.max(1, est)) * 0.92));
                    executePrompt = trimToBudget(executePrompt, targetChars);
                    recordRunDebugDrop((context as any)?.id, 'manager', 'manager lifecycle token ceiling');
                }
                if (executePagePrompts && !structuredPageDispatch) {
                    executePagePrompts = executePagePrompts.map(pagePrompt => {
                        let fittedPage = pagePrompt;
                        if (fittedPage.length > safeCharCeiling) {
                            fittedPage = trimToBudget(fittedPage, safeCharCeiling);
                            recordRunDebugDrop((context as any)?.id, 'manager', 'manager lifecycle prompt char ceiling');
                        }
                        let pageGuard = 0;
                        while (pageGuard++ < 5) {
                            const combined = sysPrefix ? `${sysPrefix}\n${fittedPage}` : fittedPage;
                            const est = estimateTokens(combined);
                            if (est <= maxCombinedTokens || fittedPage.length <= 1000) break;
                            const targetChars = Math.max(800, Math.floor(fittedPage.length * (targetCombinedTokens / Math.max(1, est)) * 0.92));
                            fittedPage = trimToBudget(fittedPage, targetChars);
                            recordRunDebugDrop((context as any)?.id, 'manager', 'manager lifecycle token ceiling');
                        }
                        return fittedPage;
                    });
                }
            }

            const promptForLog = executePagePrompts ? executePagePrompts[0]! : executePrompt;
            context.addEvent({
                agentRole: this.proposer.role,
                action: `Executing proposal (Attempt ${attempt})`,
                modelName: this.proposer.modelName,
                prompt: promptForLog,
                ...(executePagePrompts ? { output: { fullBoardParts: executePagePrompts.length } } : {})
            });

            const proposerToolMatch = /(?:^|\n)Tool evidence:\s*\n([\s\S]*?)(?=\n\n(?:Analyst Reports:|Specialist Coverage:)|$)/i.exec(promptForLog);
            const proposerToolCapture = proposerToolMatch?.[1];
            const proposerToolSent = proposerToolCapture !== undefined
                ? proposerToolCapture.trim()
                : (typeof rawData === 'object' && rawData && typeof (rawData as any).toolResults === 'string'
                    ? (rawData as any).toolResults
                    : '');
            recordRunDebugSeat((context as any)?.id, 'manager', {
                role: this.proposer.role,
                provider: String((this.proposer as any).provider || 'unknown'),
                model: this.proposer.modelName,
                promptChars: executePagePrompts
                    ? Math.max(...executePagePrompts.map(pagePrompt => pagePrompt.length))
                    : executePrompt.length,
                limitChars: seatBudget(this.proposer.provider, this.proposer.modelName).maxPromptChars,
                toolResultsSent: proposerToolSent
            });

            const proposalRunConfig = {
                responseMimeType: 'application/json',
                bypassCache: attempt > 1,
                groqMode: 'chat',
                reasoning_effort: 'low'
            };
            const parseProposalReply = (raw: any): any =>
                raw && typeof raw === 'object' && !Array.isArray(raw)
                    ? raw
                    : parseJsonSafe(raw, { rawText: raw, error: "Failed to parse JSON" });
            if (structuredPageDispatch) {
                const managerBaseSystem = typeof (this.proposer as any).getSystemInstruction === 'function'
                    ? ((this.proposer as any).getSystemInstruction() || '')
                    : '';
                const dispatchResult = await dispatchManagerPagesByProvider({
                    managerAgent: this.proposer,
                    context,
                    runConfig: proposalRunConfig,
                    sharedFrame: structuredAttemptSharedFrame,
                    baseSystemInstruction: managerBaseSystem || MANAGER_SYSTEM_INSTRUCTION,
                    pages: fullBoardPageSpecs,
                    allHeaders: structuredPageHeaders,
                    allEntries: structuredPageEntries,
                    composePrompt: composePagedManagerBoardPrompt,
                    runCall: runManagerSynthesisCall,
                    label: 'lifecycle-manager'
                });
                const parsedPages = dispatchResult.responses.map(parseProposalReply);
                const validPages = parsedPages.filter(
                    page => page && typeof page === 'object' && !Array.isArray(page) && typeof page.error !== 'string'
                );
                currentProposal = validPages.length > 0 ? mergeManagerResponses(validPages) : parsedPages[0];
            } else if (executePagePrompts) {
                const parsedPages: any[] = [];
                for (const pagePrompt of executePagePrompts) {
                    const rawPage = await runManagerSynthesisCall(this.proposer, pagePrompt, context, proposalRunConfig);
                    parsedPages.push(parseProposalReply(rawPage));
                }
                const validPages = parsedPages.filter(
                    page => page && typeof page === 'object' && !Array.isArray(page) && typeof page.error !== 'string'
                );
                currentProposal = validPages.length > 0 ? mergeManagerResponses(validPages) : parsedPages[0];
            } else {
                const proposalRaw = await runManagerSynthesisCall(this.proposer, executePrompt, context, proposalRunConfig);
                currentProposal = parseProposalReply(proposalRaw);
            }
            if (currentProposal && typeof currentProposal === 'object') {
                sanitizeCompilerProposalOddsAndSummary(currentProposal);
            }
            const initialPicksSnapshot = Array.isArray(currentProposal?.picks)
                ? [...currentProposal.picks]
                : [];
            recordRunDebugSeat((context as any)?.id, 'manager', {
                outputDigest: formatRunDebugOutputDigest(currentProposal)
            });

            const allParsedHeaders: GameHeader[] = Array.isArray((rawData as any)?.allHeaders) && (rawData as any).allHeaders.length > 0
                ? ((rawData as any).allHeaders as GameHeader[])
                : parseGameHeaders((rawData as any)?.fullBoard || rawData);
            const rawSlateForSync = typeof (rawData as any)?.fullBoard === 'string'
                ? (rawData as any).fullBoard
                : (typeof rawData === 'string' ? rawData : '');

            let coverageRemovedPicks: any[] = [];
            if (effectiveCoveredEventIds && effectiveCoveredEventIds.length > 0 && currentProposal && Array.isArray(currentProposal.picks)) {
                const originalPicksBeforeCoverage = [...currentProposal.picks];
                const originalCount = originalPicksBeforeCoverage.length;
                const allowedCoverageIds = verifiedEventIdsSet.size > 0
                    ? Array.from(verifiedEventIdsSet)
                    : effectiveCoveredEventIds;
                currentProposal.picks = filterPicksByCoverage(currentProposal.picks, allowedCoverageIds, allParsedHeaders);
                if (currentProposal.picks.length < originalCount) {
                    const keptSet = new Set(currentProposal.picks);
                    coverageRemovedPicks = originalPicksBeforeCoverage.filter((pk: any) => !keptSet.has(pk));
                }
                if (currentProposal.picks.length === 0 && originalCount > 0) {
                    currentProposal.ui_title = 'Insufficient data';
                    currentProposal.reason = 'no picks with specialist coverage';
                }
            }
            if (currentProposal && typeof currentProposal === 'object' && Array.isArray(currentProposal.picks)) {
                // P0-2: Run deterministic post-prune cleanup on InsightList/analysis BEFORE verification
                // for coverage-pruned legs and for vetoed legs already removed from picks[] and Selected Wagers
                // (while preserving verification failure if a vetoed leg is still kept in picks[] or Selected Wagers).
                const selectedWagersRowsText = Array.isArray((currentProposal as any).components)
                    ? (currentProposal as any).components
                        .filter((c: any) =>
                            c &&
                            c.type === 'DataTable' &&
                            Array.isArray(c.props?.rows) &&
                            /\b(?:selected|recommended)\s+(?:wagers?|bets?|picks?|plays?)|parlay\s+legs?\b/i.test(String(c.props?.title || ''))
                        )
                        .flatMap((c: any) => c.props.rows)
                        .map((row: any) => (row && typeof row === 'object' ? Object.values(row).join(' ') : ''))
                        .join(' ')
                    : '';
                const activePicksText = currentProposal.picks
                    .map((pk: any) => (typeof pk === 'string' ? pk : [pk?.row, pk?.Row, pk?.rowId, pk?.side, pk?.pick, pk?.selection, pk?.team].filter(Boolean).join(' ')))
                    .join(' ');
                const activeTicketText = `${activePicksText} ${selectedWagersRowsText}`.toLowerCase();
                const alreadyDroppedVetoedLegs = accumulatedVetoedLegs.filter((vLeg) => {
                    if (vLeg.rowId && new RegExp(`\\b${vLeg.rowId}\\b`, 'i').test(activeTicketText)) return false;
                    if (Array.isArray(vLeg.teamAliases) && vLeg.teamAliases.some((a) => a.length >= 2 && new RegExp(`(?<![a-z0-9])${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(activeTicketText))) {
                        return false;
                    }
                    return true;
                });

                syncCompilerProseWithFinalPicks(currentProposal, {
                    initialPicks: initialPicksSnapshot,
                    headers: allParsedHeaders,
                    slateText: rawSlateForSync,
                    ...(alreadyDroppedVetoedLegs.length > 0 ? { vetoedLegs: alreadyDroppedVetoedLegs } : {}),
                    ...(accumulatedVetoTexts.length > 0 ? { vetoTexts: accumulatedVetoTexts } : {})
                });
                sanitizeCompilerProposalOddsAndSummary(currentProposal);
            }

            // 2. Critic verifies
            // S3.3: Strictly scope Verification prompt to <= 3,000 input tokens (~11,600 chars)
            // instead of dumping full 20-game slates (11,457+ tokens).
            const VERIFIER_MAX_PROMPT_CHARS = 11_600;
            const CAP = Math.min(seatBudget(this.critic.provider, this.critic.modelName).maxPromptChars, VERIFIER_MAX_PROMPT_CHARS);
            const PROPOSAL_MAX = Math.min(2600, Math.floor(CAP * 0.32));
            const REMINDER = 'Do not call any tools or code-execution helpers. Reply only {"pass":boolean,"feedback":string}.';

            const toSampleText = (value: unknown): string => {
                if (value === null || value === undefined || value === '') return '';
                if (typeof value === 'string') return value;
                try {
                    return JSON.stringify(value, null, 2);
                } catch {
                    return String(value);
                }
            };

            const proposalText = toSampleText(currentProposal);
            const proposalSample = proposalText.length > PROPOSAL_MAX
                ? `${proposalText.slice(0, PROPOSAL_MAX).trimEnd().replace(/\s+\S*$/, '')}…[truncated]`
                : proposalText;

            const prePassedToolResults = typeof rawData === 'object' && rawData && 'toolResults' in rawData
                ? toSampleText((rawData as any).toolResults)
                : '';
            const prePassedToolItems: ToolEvidenceItem[] =
                typeof rawData === 'object' && rawData && Array.isArray((rawData as any).toolEvidenceItems)
                    ? (rawData as any).toolEvidenceItems
                    : [];
            const normalizeToolKey = (tool: string, gId: string) =>
                `${String(tool || '').trim().replace(/_v1$/i, '')}::${String(gId || '').trim()}`;
            const prePassedDataKeys = new Set<string>();
            for (const item of prePassedToolItems) {
                if (!item || !item.tool || !item.eventId || typeof item.summary !== 'string') continue;
                const sum = item.summary.trim();
                if (!sum || isEmptyToolSummary(sum) || isFailedToolSummary(sum)) continue;
                prePassedDataKeys.add(normalizeToolKey(item.tool, item.eventId));
                recordCoverageTool(item.tool, item.eventId);
            }

            const preAuditBoard = (rawData as any)?.fullBoard || rawData || '';
            const missingPicksAudit = auditMissingPicksSchemaViolation(
                currentProposal,
                allParsedHeaders,
                preAuditBoard
            );
            const hasRawEmptyPicks = Boolean(
                currentProposal &&
                typeof currentProposal === 'object' &&
                Array.isArray((currentProposal as any).picks) &&
                (currentProposal as any).picks.length === 0
            );
            const hasEmptyPicks = hasRawEmptyPicks && missingPicksAudit.pass;
            const selectedGameIds = hasEmptyPicks
                ? []
                : resolveSelectedGameIds([currentProposal], allParsedHeaders);
            const scopedHeaders = selectedGameIds.length > 0
                ? filterHeadersByEventIds(allParsedHeaders, selectedGameIds)
                : allParsedHeaders;

            let rawPulledText = '';
            const pulledItems: ToolEvidenceItem[] = [];
            const pulledMarketRecords = accumulatedMarketRecords;
            const pullRegistry = this.toolRegistry;
            if (pullRegistry && selectedGameIds.length > 0) {
                const criticTools = [
                    'get_market_movement',
                    'get_injury_and_roster_delta',
                    'get_matchup_fundamentals',
                    'get_environment_and_weather'
                ].filter(t => pullRegistry.has(t));
                if (criticTools.length > 0) {
                    const cache = this.queryCache ?? new GameQueryCache();
                    const headerById = new Map<string, GameHeader>(allParsedHeaders.map(h => [h.eventId, h]));
                    const pullCalls: Array<{ tool: string; gId: string }> = [];
                    for (const gId of selectedGameIds) {
                        const hdrForWeather = headerById.get(gId);
                        for (const tool of criticTools) {
                            // P1-2: Never call get_environment_and_weather for indoor leagues (NBA, NHL, NCAAB, WNBA).
                            if (tool === 'get_environment_and_weather' && isIndoorLeagueGame(gId, hdrForWeather?.sport)) {
                                continue;
                            }
                            if (prePassedDataKeys.has(normalizeToolKey(tool, gId))) {
                                recordCoverageTool(tool, gId);
                            } else {
                                pullCalls.push({ tool, gId });
                            }
                        }
                    }
                    await mapLimit(
                        pullCalls,
                        4,
                        async ({ tool, gId }) => {
                            const hdr = headerById.get(gId);
                            const opts = hdr
                                ? {
                                      ...this.toolOptions,
                                      game: {
                                          event_id: hdr.eventId,
                                          ...(hdr.sport ? { sport: hdr.sport } : {}),
                                          home_team: hdr.home,
                                          away_team: hdr.away,
                                          home_team_abbr: hdr.home,
                                          away_team_abbr: hdr.away,
                                          ...(Array.isArray(hdr.options) && hdr.options.length > 0 ? { options: hdr.options } : {})
                                      }
                                  }
                                : this.toolOptions;
                            const params: Record<string, unknown> = tool === 'get_market_movement'
                                ? { game_id: gId, market_type: 'all' }
                                : { game_id: gId };
                            const res = await executeToolWithCacheAndTimeout(
                                { tool, parameters: params },
                                { game_id: gId },
                                pullRegistry,
                                cache,
                                1500,
                                opts
                            );
                            context.addEvent({
                                agentRole: this.critic.role,
                                action: `Executed Tool: ${tool}`,
                                modelName: this.critic.modelName,
                                prompt: JSON.stringify(params),
                                tool,
                                output: res.success ? (res.data ?? res.summary) : { error: res.error },
                                durationMs: res.durationMs ?? 0
                            });
                            const status: ToolCallStatus = !res?.success
                                ? 'error'
                                : ((res as any).empty === true || isEmptyToolSummary(res?.summary || '') ? 'empty' : 'data');
                            accumulatedToolTrace.push({
                                tool,
                                eventId: gId,
                                status,
                                ...(typeof res?.summary === 'string' && res.summary.trim() ? { summary: res.summary.trim() } : {})
                            });
                            if (res?.success === true && typeof res.summary === 'string' && res.summary.trim().length > 0 && status === 'data') {
                                pulledItems.push({
                                    tool,
                                    eventId: gId,
                                    summary: res.summary.trim()
                                });
                                if (tool === 'get_market_movement') {
                                    pushUniqueMarketRecord({
                                        tool,
                                        eventId: gId,
                                        summary: res.summary.trim(),
                                        ...(res.data !== undefined ? { data: res.data } : {}),
                                        ...(Array.isArray((res as any).markets_covered) ? { markets_covered: (res as any).markets_covered } : {})
                                    });
                                }
                                recordCoverageTool(tool, gId);
                            }
                        }
                    );
                    if (pulledItems.length > 0) {
                        rawPulledText = pulledItems.map(i => i.summary).join('\n\n');
                        context.addEvent({
                            agentRole: this.critic.role,
                            action: 'Scoped Critic Tool Pulls',
                            modelName: this.critic.modelName,
                            prompt: `selectedGames=${selectedGameIds.length}`,
                            output: { selectedGameIds, toolsPulled: pulledItems.length }
                        });
                    }
                }
            }

            const { mergedEvidenceText } = mergeScopedToolEvidence({
                prePassedItems: prePassedToolItems,
                pulledItems,
                toolCallTrace: accumulatedToolTrace,
                prePassedEvidenceText: prePassedToolResults,
                freshRetryEvidenceParts,
                selectedGameIds,
                slateSource: (rawData as any)?.fullBoard || rawData
            });
            const toolResults = mergedEvidenceText;
            const rawAnalystReports = typeof rawData === 'object' && rawData && 'analystReports' in rawData
                ? (rawData as any).analystReports
                : undefined;
            const analystReports = Array.isArray(rawAnalystReports)
                ? rawAnalystReports
                    .map((r: any) => {
                        if (typeof r === 'string') return r;
                        if (!r || typeof r !== 'object') return String(r ?? '');
                        const label = r.agent ?? r.seat ?? r.role ?? 'seat';
                        const text = r.summary ?? r.analysis ?? (Array.isArray(r.insights) ? r.insights.join('; ') : undefined);
                        return text ? `[${label}]: ${typeof text === 'string' ? text : toSampleText(text)}` : toSampleText(r);
                    })
                    .filter(Boolean)
                    .join('\n')
                : toSampleText(rawAnalystReports);
            const historicalBaselines = typeof rawData === 'object' && rawData && 'historicalBaselines' in rawData
                ? toSampleText((rawData as any).historicalBaselines)
                : '';
            const fullBoardForVerification = typeof rawData === 'object' && rawData && typeof (rawData as any).fullBoard === 'string'
                ? (rawData as any).fullBoard
                : '';
            const rawBoard = hasEmptyPicks
                ? ''
                : (fullBoardForVerification.trim()
                    ? fullBoardForVerification
                    : (typeof rawData === 'object' && rawData && 'rawBoard' in rawData
                        ? toSampleText((rawData as any).rawBoard)
                        : (typeof rawData === 'string'
                            ? rawData
                            : renderHeaders(scopedHeaders, 1_000_000, Math.max(1, ...scopedHeaders.map(h => (h.options || []).length))))));

            const appComputedCounts = typeof rawData === 'object' && rawData && 'appComputedCounts' in rawData
                ? toSampleText((rawData as any).appComputedCounts)
                : '';

            const countsLine = appComputedCounts ? `\n${appComputedCounts}` : '';
            const retryContextLine = attempt > 1 && feedback
                ? `\n[Prior Critique From Attempt ${attempt - 1}]: ${feedback.slice(0, 280)}\nIf the revised [Proposal] resolved the prior critique and its recommended picks are grounded in the Game Slate and Analyst Reports, return {"pass":true,"feedback":"Verified after revision."}.`
                : '';
            const isExplicitEmptyPicksPass = hasEmptyPicks;
            const emptyPicksNote = isExplicitEmptyPicksPass
                ? '\nNote: If the [Proposal] recommends passing with an empty picks array (picks: []), that is a valid NO-BET / PASS; return {"pass":true,"feedback":"Valid pass / no-bet recommendation."} unless it contains ungrounded claims.'
                : '';
            const promptHeader = `${VERIFICATION_OUTPUT_CONTRACT}\n\n${criticPrompt}${countsLine}${retryContextLine}${emptyPicksNote}\n\nEvaluate the [Proposal] below against the [Tool Evidence] and [Analyst Reports Sample].`;
            let effectiveProposalSample = proposalSample;
            let proposalSection = `\n\n[Proposal]:\n${effectiveProposalSample}`;
            const trailer = `\n\n${REMINDER}`;
            let maxReportBudget = Math.max(0, CAP - (promptHeader.length + proposalSection.length + trailer.length + 2));

            // S3.3: For a 0-pick pass, scope Verification to compact pass summary ONLY (<= 1,800 chars evidence,
            // <= 1,200 chars secondary context) so Verification never burns 11k+ tokens on an entire 20-game slate.
            const scopedToolResults = (() => {
                if (!toolResults) return '';
                const groups = toolResults.split(/\n\n+/).filter(Boolean);
                if (selectedGameIds.length > 0) {
                    const selSet = new Set(selectedGameIds);
                    const matched = groups.filter(g => {
                        const firstLine = g.split(/\r?\n/)[0] || '';
                        for (const id of selSet) {
                            if (firstLine.includes(id)) return true;
                        }
                        return false;
                    });
                    if (matched.length > 0) return matched.join('\n\n');
                }
                if (hasEmptyPicks) {
                    const discussedIds = resolveDiscussedGameIds(currentProposal, allParsedHeaders);
                    if (discussedIds.length === 0) return '';
                    const discSet = new Set(discussedIds);
                    const matched = groups.filter(g => {
                        const firstLine = g.split(/\r?\n/)[0] || '';
                        for (const id of discSet) {
                            if (firstLine.includes(id)) return true;
                        }
                        return false;
                    });
                    return matched.join('\n\n').slice(0, 1800);
                }
                return toolResults;
            })();

            // Keep [Tool Evidence] intact before trimming: give it full priority over secondary text
            // and, if needed under tight provider caps, modestly trim long proposal text before dropping tool evidence.
            const evPrefix = '[Tool Evidence]:\n';
            if (scopedToolResults && evPrefix.length + scopedToolResults.length > maxReportBudget) {
                const shortfall = evPrefix.length + scopedToolResults.length - maxReportBudget;
                const minProposalChars = Math.min(effectiveProposalSample.length, 900);
                if (effectiveProposalSample.length > minProposalChars) {
                    const nextProposalLen = Math.max(minProposalChars, effectiveProposalSample.length - shortfall);
                    const cut = effectiveProposalSample.slice(0, nextProposalLen).trimEnd();
                    effectiveProposalSample = `${cut}…[truncated]`;
                    proposalSection = `\n\n[Proposal]:\n${effectiveProposalSample}`;
                    maxReportBudget = Math.max(0, CAP - (promptHeader.length + proposalSection.length + trailer.length + 2));
                }
            }
            const evidenceBudget = hasEmptyPicks ? Math.min(maxReportBudget, 1800) : maxReportBudget;

            let evidenceSection = '';
            if (scopedToolResults) {
                const fullEv = `${evPrefix}${scopedToolResults}`;
                if (fullEv.length <= evidenceBudget) {
                    evidenceSection = fullEv;
                } else {
                    const groups = scopedToolResults.split(/\n\n+/).filter(Boolean);
                    const protectedIds: string[] = selectedGameIds.length > 0
                        ? selectedGameIds
                        : resolveDiscussedGameIds(currentProposal, allParsedHeaders);
                    const selectedSet = new Set<string>(protectedIds);
                    const isSelectedGroup = (g: string): boolean => {
                        if (selectedSet.size === 0) return false;
                        const firstLine = g.split(/\r?\n/)[0] || '';
                        for (const id of selectedSet) {
                            if (firstLine.includes(id)) return true;
                        }
                        return false;
                    };

                    // 1. Keep protected/discussed game groups first, then drop trailing non-discussed game groups
                    const protectedGroups = groups.filter(isSelectedGroup);
                    const otherGroups = groups.filter(g => !isSelectedGroup(g));
                    let keptGroups = protectedGroups.length > 0 ? [...protectedGroups, ...otherGroups] : [...groups];
                    let droppedCount = 0;
                    while (keptGroups.length > 0) {
                        const lastGroup = keptGroups[keptGroups.length - 1];
                        if (lastGroup === undefined || isSelectedGroup(lastGroup)) break;
                        const suffix = droppedCount > 0 ? `\n\n[evidence truncated: ${droppedCount} games]` : '';
                        const candidate = `${evPrefix}${keptGroups.join('\n\n')}${suffix}`;
                        if (candidate.length <= evidenceBudget) {
                            evidenceSection = candidate;
                            break;
                        }
                        const poppedGroup = keptGroups.pop();
                        if (poppedGroup) {
                            const firstLine = (poppedGroup.split(/\r?\n/)[0] || '').slice(0, 80);
                            recordRunDebugDrop((context as any)?.id, 'verifier', firstLine);
                        }
                        droppedCount++;
                    }
                    if (!evidenceSection && keptGroups.length > 0) {
                        const suffix = droppedCount > 0 ? `\n\n[evidence truncated: ${droppedCount} games]` : '';
                        const candidate = `${evPrefix}${keptGroups.join('\n\n')}${suffix}`;
                        if (candidate.length <= evidenceBudget) {
                            evidenceSection = candidate;
                        }
                    }

                    // 2. If all remaining discussed games still exceed evidenceBudget, compact proportionally
                    //    per game so every discussed game remains represented instead of dropping whole games.
                    if (!evidenceSection && keptGroups.length > 0) {
                        const suffix = droppedCount > 0 ? `\n\n[evidence truncated: ${droppedCount} games]` : '';
                        const bodyBudget = evidenceBudget - evPrefix.length - suffix.length;
                        const sepOverhead = 2 * (keptGroups.length - 1);
                        if (bodyBudget - sepOverhead >= keptGroups.length * 60) {
                            const n = keptGroups.length;
                            const used = new Array<number>(n).fill(0);
                            let remaining = bodyBudget - sepOverhead;
                            let active = keptGroups.map((_, i) => i);
                            while (active.length > 0 && remaining > 0) {
                                const share = Math.floor(remaining / active.length);
                                if (share <= 0) {
                                    for (const i of active) {
                                        if (remaining <= 0) break;
                                        const group = keptGroups[i];
                                        const usedForGroup = used[i];
                                        if (group === undefined || usedForGroup === undefined) continue;
                                        if (usedForGroup < group.length) {
                                            used[i] = usedForGroup + 1;
                                            remaining--;
                                        }
                                    }
                                    break;
                                }
                                let sat = 0;
                                const nextActive: number[] = [];
                                for (const i of active) {
                                    const group = keptGroups[i];
                                    const usedForGroup = used[i];
                                    if (group === undefined || usedForGroup === undefined) continue;
                                    const need = group.length - usedForGroup;
                                    if (need <= share) {
                                        used[i] = usedForGroup + need;
                                        remaining -= need;
                                        sat++;
                                    } else {
                                        nextActive.push(i);
                                    }
                                }
                                if (sat === 0) {
                                    for (const i of active) {
                                        const usedForGroup = used[i];
                                        if (usedForGroup === undefined) continue;
                                        used[i] = usedForGroup + share;
                                        remaining -= share;
                                    }
                                    break;
                                }
                                active = nextActive;
                            }
                            const compacted = keptGroups.map((g, i) => {
                                const cap = used[i];
                                if (cap === undefined || cap >= g.length) return g;
                                return cap > 16 ? `${g.slice(0, cap - 1).trimEnd()}…` : g.slice(0, cap);
                            });
                            const compactedCandidate = `${evPrefix}${compacted.join('\n\n')}${suffix}`;
                            if (compactedCandidate.length <= evidenceBudget) {
                                evidenceSection = compactedCandidate;
                            }
                        }
                    }

                    // 3. Last-resort fallback if evidenceBudget is extremely tiny
                    if (!evidenceSection) {
                        while (keptGroups.length > 0) {
                            const suffix = droppedCount > 0 ? `\n\n[evidence truncated: ${droppedCount} games]` : '';
                            const candidate = `${evPrefix}${keptGroups.join('\n\n')}${suffix}`;
                            if (candidate.length <= evidenceBudget) {
                                evidenceSection = candidate;
                                break;
                            }
                            keptGroups.pop();
                            droppedCount++;
                        }
                    }
                    if (!evidenceSection) {
                        const fallbackMsg = `${evPrefix}[evidence truncated: ${groups.length} games]`;
                        evidenceSection = fallbackMsg.length <= evidenceBudget ? fallbackMsg : '';
                    }
                }
            }

            const secondaryParts = hasEmptyPicks
                ? [analystReports ? `[Analyst Reports Sample]:\n${analystReports.slice(0, 1200)}` : ''].filter(Boolean)
                : [
                    analystReports ? `[Analyst Reports Sample]:\n${analystReports}` : '',
                    historicalBaselines ? `[Historical Baselines & Past Lessons]:\n${historicalBaselines}` : '',
                    rawBoard ? `[Raw Board Sample]:\n${rawBoard}` : ''
                ].filter(Boolean);
            const secondaryText = secondaryParts.join('\n\n');
            const remainingForSecondary = Math.max(
                0,
                Math.min(
                    hasEmptyPicks ? 1200 : maxReportBudget,
                    maxReportBudget - evidenceSection.length - (evidenceSection ? 2 : 0)
                )
            );
            const limitedSecondary = secondaryText && remainingForSecondary > 20
                ? (secondaryText.length > remainingForSecondary
                    ? `${secondaryText.slice(0, Math.max(0, remainingForSecondary - 1)).trimEnd().replace(/\s+\S*$/, '')}…`
                    : secondaryText)
                : '';

            // S1: Pure deterministic TypeScript verification (0 LLM calls, local/deterministic-verifier).
            const verifierStartMs = Date.now();
            const boardSourceForEarlyAudit = (rawData as any)?.fullBoard || rawData || '';
            const proposedLegsThisAttempt = extractProposedPickSummaries(
                currentProposal,
                allParsedHeaders,
                boardSourceForEarlyAudit
            );
            if (proposedLegsThisAttempt.length > 0) {
                anyAttemptHadProposedPicks = true;
            }

            let verification: VerificationResult = {
                pass: true,
                feedback: 'Deterministic verification passed.',
                parseFailed: false
            };

            const isMorningJudgeProposal = Boolean(
                currentProposal &&
                typeof currentProposal === 'object' &&
                ('winProbHome' in currentProposal || 'win_prob_home' in currentProposal)
            );
            const hasBettingContract = Boolean(
                allParsedHeaders.length > 0 ||
                (rawData && typeof rawData === 'object' && (
                    (Array.isArray((rawData as any).specialistPicks) && (rawData as any).specialistPicks.length > 0) ||
                    typeof (rawData as any).criticVerdictApproved === 'boolean' ||
                    (Array.isArray((rawData as any).criticVetoes) && (rawData as any).criticVetoes.length > 0) ||
                    (Array.isArray((rawData as any).vetoedLegs) && (rawData as any).vetoedLegs.length > 0)
                )) ||
                (currentProposal && typeof currentProposal === 'object' && (
                    'picks' in currentProposal ||
                    'wageringPass' in currentProposal ||
                    'criticApproved' in currentProposal ||
                    'winProbHome' in currentProposal ||
                    'win_prob_home' in currentProposal
                )) ||
                /\b(?:PICK\s+OUTPUT\s+CONTRACT|ALLOWED_PROPOSER_ROWS|wageringPass|criticApproved)\b/i.test(String(proposerPrompt || ''))
            );
            if (!currentProposal || typeof currentProposal !== 'object' || Array.isArray(currentProposal)) {
                verification = {
                    pass: false,
                    feedback: 'Schema violation: top-level proposal must be a valid JSON object.',
                    parseFailed: true
                };
            } else if (!isMorningJudgeProposal && hasBettingContract && !('summary' in currentProposal || 'picks' in currentProposal)) {
                const missingKeys = ['summary', 'picks', 'scorecards', 'components', 'criticApproved', 'wageringPass']
                    .filter((k) => !(k in currentProposal));
                if (missingKeys.length >= 4) {
                    verification = {
                        pass: false,
                        feedback: `Schema violation: missing required top-level keys (${missingKeys.join(', ')}).`,
                        parseFailed: false
                    };
                }
            }
            if (
                verification.pass &&
                currentProposal &&
                typeof currentProposal === 'object' &&
                Array.isArray(currentProposal.picks) &&
                currentProposal.picks.length > 0 &&
                currentProposal.wageringPass === true
            ) {
                verification = {
                    pass: false,
                    feedback: 'Schema violation: picks[] is non-empty while wageringPass is true. Set wageringPass: false when recommending picks.',
                    parseFailed: false
                };
            }

            const verifierDurationMs = Math.max(0, Date.now() - verifierStartMs);
            recordRunDebugSeat((context as any)?.id, 'verifier', {
                role: 'verifier',
                provider: 'local',
                model: 'deterministic-verifier',
                promptChars: 0,
                limitChars: CAP,
                toolResultsSent: '',
                outputDigest: formatRunDebugOutputDigest(verification),
                verdict: { pass: Boolean(verification.pass), flags: [] }
            });
            context.addEvent({
                agentRole: 'verifier',
                action: 'Started execution',
                modelName: 'local / deterministic-verifier',
                prompt: ''
            });
            context.addEvent({
                agentRole: 'verifier',
                action: 'Completed execution',
                modelName: 'local / deterministic-verifier',
                prompt: '',
                durationMs: verifierDurationMs
            });

            lastAttemptCriticAuditFailed = false;
            lastAttemptUnauditedLegs = [];

            // Deterministic Critic Check: A claim that cites no field in the game slate or tool results,
            // or attributes an injury to the wrong team (INJURY ATTRIBUTION RULE), is a veto.
            if (currentProposal) {
                const auditMaxOptions = Math.max(1, ...allParsedHeaders.map(header => (header.options || []).length));
                const slateHeaders = fullBoardForVerification.trim()
                    ? fullBoardForVerification
                    : renderHeaders(allParsedHeaders, 1_000_000, auditMaxOptions);
                const toolResultsSummary = toolResults;
                const prePassedItemsText = prePassedToolItems
                    .filter(item => item && typeof item.summary === 'string' && item.summary.trim().length > 0 && !isEmptyToolSummary(item.summary) && !isFailedToolSummary(item.summary))
                    .map(item => {
                        const sum = item.summary.trim();
                        return item.eventId && !sum.includes(item.eventId)
                            ? `EVENT ${item.eventId}\n${sum}`
                            : sum;
                    })
                    .join('\n\n');
                const traceDataText = accumulatedToolTrace
                    .flatMap(e => {
                        if (!e || e.status !== 'data') return [];
                        const summary = e.summary;
                        if (typeof summary !== 'string') return [];
                        const trimmed = summary.trim();
                        return trimmed.length > 0 ? [trimmed] : [];
                    })
                    .join('\n\n');
                const combinedToolSummary = [
                    prePassedItemsText,
                    toolResultsSummary,
                    prePassedToolResults,
                    rawPulledText,
                    traceDataText,
                    ...freshRetryEvidenceParts
                ]
                    .filter(Boolean)
                    .join('\n\n');
                if (combinedToolSummary) {
                    lastCombinedToolSummary = combinedToolSummary;
                }
                const allowedSourceText = `${slateHeaders}\n${combinedToolSummary}`.trim();
                const fallbackBoardText = typeof rawData === 'string'
                    ? rawData
                    : (rawData?.rawBoard || rawData?.dataSample || JSON.stringify(rawData || ''));

                const zeroPickCorrections: string[] = [];
                let missingPicksVetoTriggered = false;
                if (!missingPicksAudit.pass) {
                    missingPicksVetoTriggered = true;
                    verification.pass = false;
                    verification.parseFailed = false;
                    verification.feedback = missingPicksAudit.feedback ||
                        "Schema violation: top-level 'picks' array is missing or empty while summary/analysis/DataTable recommend wagers. Populate top-level 'picks' with exact pick objects for those rows and set wageringPass: false.";
                }
                const injuryEvidence = `${combinedToolSummary}\n${analystReports}`;
                const injurySlate = slateHeaders || fallbackBoardText;
                const injuryAudit = auditInjuryAttribution(
                    currentProposal,
                    injuryEvidence,
                    injurySlate
                );
                let injuryVetoTriggered = false;
                let effectiveInjuryVetoedLegs: VetoedLegTarget[] | undefined;
                if (!injuryAudit.pass) {
                    const proposalPicks = Array.isArray((currentProposal as any)?.picks)
                        ? (currentProposal as any).picks
                        : [];
                    const pickInjuryAudit = proposalPicks.length > 0
                        ? auditInjuryAttribution({ picks: proposalPicks }, injuryEvidence, injurySlate)
                        : { pass: true, violations: [], vetoedLegs: undefined, feedback: undefined };
                    if (proposalPicks.length > 0 && !pickInjuryAudit.pass) {
                        injuryVetoTriggered = true;
                        effectiveInjuryVetoedLegs = pickInjuryAudit.vetoedLegs ?? injuryAudit.vetoedLegs;
                        verification.pass = false;
                        const injMsg = pickInjuryAudit.feedback || injuryAudit.feedback || 'Veto: Proposal attributed an injury to the wrong team.';
                        verification.feedback = !missingPicksVetoTriggered
                            ? injMsg
                            : dedupeVetoMessages([verification.feedback, injMsg]).join(' ') || injMsg;
                    } else if (currentProposal && typeof currentProposal === 'object') {
                        sanitizeMisattributedPicksAndText(currentProposal, injuryEvidence, injurySlate);
                        if (hasEmptyPicks) {
                            zeroPickCorrections.push('removed misattributed injury reference');
                        }
                    }
                }

                const boardSourceForAudit = (rawData as any)?.fullBoard || rawData || slateHeaders || fallbackBoardText;
                const proposalForRowLock =
                    (!Array.isArray((currentProposal as any)?.picks) || (currentProposal as any).picks.length === 0) &&
                    coverageRemovedPicks.length > 0
                        ? { picks: coverageRemovedPicks }
                        : currentProposal;
                const proposerRowLockAudit = auditProposerRowLock(proposalForRowLock, {
                    specialistPicks: (rawData as any)?.specialistPicks,
                    analystReports: (rawData as any)?.analystReports,
                    vetoedLegs: accumulatedVetoedLegs,
                    headers: allParsedHeaders,
                    boardSource: boardSourceForAudit
                });
                let proposerRowLockVetoTriggered = false;
                if (!proposerRowLockAudit.pass && proposerRowLockAudit.unvetoedRows.length > 0) {
                    proposerRowLockVetoTriggered = true;
                    verification.pass = false;
                    const allowedStr = proposerRowLockAudit.unvetoedRows.join(', ');
                    const lockMsg = proposerRowLockAudit.feedback ||
                        `Correction (PROPOSER ROW LOCK): Pick is not in ALLOWED_PROPOSER_ROWS ([${allowedStr}]). Do NOT pass or set criticApproved=false when valid unvetoed rows exist; re-select your picks strictly from ALLOWED_PROPOSER_ROWS.`;
                    verification.feedback = (!missingPicksVetoTriggered && !injuryVetoTriggered)
                        ? lockMsg
                        : dedupeVetoMessages([verification.feedback, lockMsg]).join(' ') || lockMsg;
                } else if (!proposerRowLockAudit.pass && coverageRemovedPicks.length === 0) {
                    proposerRowLockVetoTriggered = true;
                    verification.pass = false;
                    const lockMsg = proposerRowLockAudit.feedback ||
                        'Correction (PROPOSER ROW LOCK): All proposed a1/a2 rows were vetoed (ALLOWED_PROPOSER_ROWS: []). Output "picks": [] with "wageringPass": true.';
                    verification.feedback = (!missingPicksVetoTriggered && !injuryVetoTriggered)
                        ? lockMsg
                        : dedupeVetoMessages([verification.feedback, lockMsg]).join(' ') || lockMsg;
                } else if (hasEmptyPicks && proposerRowLockAudit.unvetoedRows.length > 0) {
                    const distinctApprovedEventIds = new Set(
                        proposerRowLockAudit.unvetoedRows
                            .map((r) => initRowMap.get(String(r).toUpperCase())?.eventId || String(r).toUpperCase())
                            .filter(Boolean)
                    );
                    const criticPoolApproved = (rawData as any)?.criticVerdictApproved !== false;
                    const allowParlayActive =
                        (rawData as any)?.allowParlay === true ||
                        (rawData as any)?.riskProfile === 'optimal' ||
                        /\b(?:parlay|optimal)\b/i.test(proposerPrompt);
                    if ((criticPoolApproved && distinctApprovedEventIds.size >= 2 && allowParlayActive) || hadProposerRowLockRetry) {
                        proposerRowLockVetoTriggered = true;
                        verification.pass = false;
                        const allowedStr = proposerRowLockAudit.unvetoedRows.join(', ');
                        const noPassMsg = distinctApprovedEventIds.size >= 2
                            ? `Correction (PROPOSER ROW LOCK): Risk Critic approved [${allowedStr}] across ${distinctApprovedEventIds.size} distinct games. Do NOT return picks: [] or wageringPass: true claiming missing data; compile the top 2-3 distinct-game legs strictly from ALLOWED_PROPOSER_ROWS ([${allowedStr}]) with wageringPass: false.`
                            : `Correction (PROPOSER ROW LOCK): Empty picks / pass is not in ALLOWED_PROPOSER_ROWS ([${allowedStr}]). Do NOT pass or set criticApproved=false when valid unvetoed rows exist; re-select your picks strictly from ALLOWED_PROPOSER_ROWS.`;
                        verification.feedback = (!missingPicksVetoTriggered && !injuryVetoTriggered)
                            ? noPassMsg
                            : dedupeVetoMessages([verification.feedback, noPassMsg]).join(' ') || noPassMsg;
                    }
                }

                const marketRowAudit = auditMarketCoverageAndRowBinding(
                    currentProposal,
                    combinedToolSummary,
                    boardSourceForAudit,
                    allParsedHeaders,
                    pulledMarketRecords
                );
                let marketVetoTriggered = false;
                if (!marketRowAudit.pass) {
                    if (hasEmptyPicks && typeof currentProposal === 'object') {
                        sanitizeRowMismatchedPicks(currentProposal, boardSourceForAudit, allParsedHeaders, {
                            toolEvidenceText: combinedToolSummary,
                            toolRecords: pulledMarketRecords
                        });
                        zeroPickCorrections.push('adjusted spread/market reference to match slate');
                    } else {
                        marketVetoTriggered = true;
                        verification.pass = false;
                        const mMsg = marketRowAudit.feedback || 'Veto: Row side mismatch or missing market coverage.';
                        verification.feedback = (!missingPicksVetoTriggered && !injuryVetoTriggered && !proposerRowLockVetoTriggered)
                            ? mMsg
                            : dedupeVetoMessages([verification.feedback, mMsg]).join(' ') || mMsg;
                    }
                }

                const auditRowMap = extractRowOptions([boardSourceForAudit], allParsedHeaders);
                const isOptimalVerificationMode =
                    String((rawData as any)?.riskProfile || '').trim().toLowerCase() === 'optimal' ||
                    (rawData as any)?.allowParlay === true ||
                    /\boptimal\b/i.test(String(proposerPrompt || ''));
                const groundingAudit = auditClaimGrounding(
                    currentProposal,
                    combinedToolSummary,
                    boardSourceForAudit,
                    {
                        headers: allParsedHeaders,
                        vetoTexts: accumulatedVetoTexts,
                        vetoedLegs: accumulatedVetoedLegs,
                        vetoedClaims: accumulatedVetoedClaims,
                        skipRowSideCheck: marketVetoTriggered,
                        ...(isOptimalVerificationMode ? { riskProfile: 'optimal', allowParlay: true } : {})
                    }
                );
                let groundingVetoTriggered = false;
                if (!groundingAudit.pass) {
                    if (hasEmptyPicks && typeof currentProposal === 'object') {
                        sanitizeUngroundedClaims(currentProposal, combinedToolSummary, boardSourceForAudit, {
                            headers: allParsedHeaders,
                            vetoTexts: accumulatedVetoTexts,
                            vetoedLegs: accumulatedVetoedLegs,
                            vetoedClaims: groundingAudit.vetoedClaims ?? accumulatedVetoedClaims,
                            stripVetoedLegRecommendations: true
                        });
                        zeroPickCorrections.push('removed ungrounded form or health claim');
                    } else {
                        groundingVetoTriggered = true;
                        verification.pass = false;
                        const gMsg = groundingAudit.feedback || 'Veto (GROUNDING): Ungrounded claim or vetoed leg rewrite.';
                        const mergedFeedback = dedupeVetoMessages(
                            (!injuryVetoTriggered && !marketVetoTriggered && !missingPicksVetoTriggered && !proposerRowLockVetoTriggered)
                                ? [gMsg]
                                : [verification.feedback, gMsg]
                        );
                        verification.feedback = mergedFeedback.join(' ') || gMsg;
                    }
                }

                if (hasEmptyPicks && typeof currentProposal === 'object') {
                    const streakRes = sanitizeContradictedStreakClaims(
                        currentProposal,
                        combinedToolSummary,
                        boardSourceForAudit,
                        { headers: allParsedHeaders }
                    );
                    if (streakRes.corrected) {
                        zeroPickCorrections.push('adjusted streak claim to match recent results');
                    }
                }

                const marketAuditFlags = Array.isArray(marketRowAudit.flags) ? marketRowAudit.flags : [];
                const isRepairableRowSignFlip =
                    marketAuditFlags.includes('spread_side_mismatch') &&
                    !marketAuditFlags.includes('spread_value_mismatch') &&
                    !marketAuditFlags.includes('price_band_misread') &&
                    !marketAuditFlags.some(f => f.startsWith('missing_'));
                const hasPermanentMarketVeto =
                    marketVetoTriggered &&
                    marketAuditFlags.some(
                        f =>
                            (f === 'row_side_mismatch' && !isRepairableRowSignFlip) ||
                            f === 'price_band_misread' ||
                            f.startsWith('missing_')
                    );
                const isRepairableMarketProseMismatch =
                    marketVetoTriggered &&
                    !hasPermanentMarketVeto;

                const isRepairableProposerRowLock =
                    proposerRowLockVetoTriggered &&
                    proposerRowLockAudit.unvetoedRows.length > 0 &&
                    !injuryVetoTriggered &&
                    !groundingVetoTriggered &&
                    !hasPermanentMarketVeto;
                if (proposerRowLockVetoTriggered && proposerRowLockAudit.unvetoedRows.length > 0 && attempt < this.maxRetries) {
                    hadProposerRowLockRetry = true;
                }

                // Merge structured veto targets from deterministic audits immediately into the cumulative ledger
                // (do NOT poison vetoedLegs on Attempt 1 for repairable spread/venue prose mismatches, invalid_reason_source,
                // or PROPOSER ROW LOCK retries when valid unvetoed rows remain).
                accumulatedVetoedLegs = mergeVetoedLegTargets(
                    accumulatedVetoedLegs,
                    effectiveInjuryVetoedLegs,
                    proposerRowLockVetoTriggered && (!isRepairableProposerRowLock || attempt >= this.maxRetries)
                        ? proposerRowLockAudit.rejectedTargets
                        : undefined,
                    marketVetoTriggered && (!isRepairableMarketProseMismatch || attempt >= this.maxRetries)
                        ? marketRowAudit.vetoedLegs
                        : undefined,
                    groundingVetoTriggered ? groundingAudit.vetoedLegs : undefined
                );
                accumulatedVetoedClaims = mergeVetoedClaims(
                    accumulatedVetoedClaims,
                    groundingVetoTriggered ? groundingAudit.vetoedClaims : undefined
                );

                accumulatedToolTrace = mergeToolCallTraceEntries(accumulatedToolTrace);
                const auditRegistry = this.toolRegistry;
                const availableSportsTools = auditRegistry
                    ? ['get_matchup_fundamentals', 'get_injury_and_roster_delta', 'get_market_movement'].filter(t => auditRegistry.has(t))
                    : [];
                const effectiveActiveEventIds = Array.isArray(rawData?.activeEventIds)
                    ? rawData.activeEventIds
                    : this.activeEventIds;
                const pullAudit = auditPullBeforePass(
                    currentProposal,
                    combinedToolSummary,
                    boardSourceForAudit,
                    {
                        headers: allParsedHeaders,
                        toolCallTrace: accumulatedToolTrace,
                        availableTools: availableSportsTools,
                        marketToolRecords: pulledMarketRecords,
                        ...(Array.isArray(effectiveActiveEventIds) ? { activeEventIds: effectiveActiveEventIds } : {})
                    }
                );
                let pullVetoTriggered = false;
                if (!pullAudit.pass && hasEmptyPicks && typeof currentProposal === 'object') {
                    const beforePullSanitize = JSON.stringify(currentProposal);
                    sanitizePullBeforePassClaims(currentProposal, combinedToolSummary, boardSourceForAudit, {
                        headers: allParsedHeaders,
                        toolCallTrace: accumulatedToolTrace,
                        availableTools: availableSportsTools,
                        marketToolRecords: pulledMarketRecords,
                        ...(Array.isArray(effectiveActiveEventIds) ? { activeEventIds: effectiveActiveEventIds } : {})
                    });
                    if (JSON.stringify(currentProposal) !== beforePullSanitize) {
                        zeroPickCorrections.push('removed inaccurate missing-data statement');
                    }
                } else if (!pullAudit.pass) {
                    pullVetoTriggered = true;
                    let newlyPulledCount = 0;
                    const auditPullRegistry = this.toolRegistry;
                    if (auditPullRegistry && pullAudit.unqueriedGameIds.length > 0) {
                        const cache = this.queryCache ?? new GameQueryCache();
                        const headerById = new Map<string, GameHeader>(allParsedHeaders.map(h => [h.eventId, h]));
                        const missingCalls: Array<{ tool: string; gId: string }> = [];
                        for (const gId of pullAudit.unqueriedGameIds.slice(0, 8)) {
                            const toolsForGame = pullAudit.missingToolsByGame[gId] || availableSportsTools;
                            for (const tool of toolsForGame) {
                                if (auditPullRegistry.has(tool) && !prePassedDataKeys.has(normalizeToolKey(tool, gId))) {
                                    missingCalls.push({ tool, gId });
                                }
                            }
                        }
                        if (missingCalls.length > 0) {
                            const newlyPulled: string[] = [];
                            await mapLimit(
                                missingCalls,
                                4,
                                async ({ tool, gId }) => {
                                    const hdr = headerById.get(gId);
                                    const opts = hdr
                                        ? {
                                              ...this.toolOptions,
                                              game: {
                                                  event_id: hdr.eventId,
                                                  ...(hdr.sport ? { sport: hdr.sport } : {}),
                                                  home_team: hdr.home,
                                                  away_team: hdr.away,
                                                  home_team_abbr: hdr.home,
                                                  away_team_abbr: hdr.away,
                                                  ...(Array.isArray(hdr.options) && hdr.options.length > 0 ? { options: hdr.options } : {})
                                              }
                                          }
                                        : this.toolOptions;
                                    const params: Record<string, unknown> = tool === 'get_market_movement'
                                        ? { game_id: gId, market_type: 'all' }
                                        : { game_id: gId };
                                    const res = await executeToolWithCacheAndTimeout(
                                        { tool, parameters: params },
                                        { game_id: gId },
                                        auditPullRegistry,
                                        cache,
                                        1500,
                                        opts
                                    );
                                    context.addEvent({
                                        agentRole: this.critic.role,
                                        action: `Executed Tool: ${tool}`,
                                        modelName: this.critic.modelName,
                                        prompt: JSON.stringify(params),
                                        tool,
                                        output: res.success ? (res.data ?? res.summary) : { error: res.error },
                                        durationMs: res.durationMs ?? 0
                                    });
                                    const status: ToolCallStatus = !res?.success
                                        ? 'error'
                                        : ((res as any).empty === true || isEmptyToolSummary(res?.summary || '') ? 'empty' : 'data');
                                    accumulatedToolTrace.push({
                                        tool,
                                        eventId: gId,
                                        status,
                                        ...(typeof res?.summary === 'string' && res.summary.trim() ? { summary: res.summary.trim() } : {})
                                    });
                                    if (res?.success === true && typeof res.summary === 'string' && res.summary.trim().length > 0 && status === 'data') {
                                        const cleanSum = res.summary.trim();
                                        newlyPulled.push(cleanSum);
                                        recordCoverageTool(tool, gId);
                                        if (tool === 'get_market_movement') {
                                            pushUniqueMarketRecord({
                                                tool,
                                                eventId: gId,
                                                summary: cleanSum,
                                                ...(res.data !== undefined ? { data: res.data } : {}),
                                                ...(Array.isArray((res as any).markets_covered) ? { markets_covered: (res as any).markets_covered } : {})
                                            });
                                        }
                                    }
                                }
                            );
                            accumulatedToolTrace = mergeToolCallTraceEntries(accumulatedToolTrace);
                            if (newlyPulled.length > 0) {
                                newlyPulledCount = newlyPulled.length;
                                freshRetryEvidenceParts.push(...newlyPulled);
                                lastCombinedToolSummary = [lastCombinedToolSummary, ...newlyPulled].filter(Boolean).join('\n\n');
                            }
                        }
                    }
                    verification.pass = false;
                    const pMsg = pullAudit.feedback || 'Veto (PULL BEFORE PASS): Tools must be called before passing or claiming missing data.';
                    const pullNote = newlyPulledCount > 0
                        ? ' Missing tools were just pulled; use the [Fresh Tool Evidence Pulled Before Retry] above.'
                        : '';
                    const allPriorPassed = !injuryVetoTriggered && !marketVetoTriggered && !groundingVetoTriggered && !missingPicksVetoTriggered && !proposerRowLockVetoTriggered;
                    verification.feedback = allPriorPassed
                        ? `${pMsg}${pullNote}`
                        : [verification.feedback, `${pMsg}${pullNote}`].filter(Boolean).join(' ');
                } else if (
                    !missingPicksVetoTriggered &&
                    !proposerRowLockVetoTriggered &&
                    !injuryVetoTriggered &&
                    !marketVetoTriggered &&
                    !groundingVetoTriggered &&
                    !pullVetoTriggered &&
                    (
                        isFalseMissingMoneylineCritique(
                            verification.feedback,
                            currentProposal,
                            combinedToolSummary,
                            boardSourceForAudit,
                            allParsedHeaders,
                            pulledMarketRecords
                        ) ||
                        isFalseMissingMarketCritique(
                            verification.feedback,
                            currentProposal,
                            combinedToolSummary,
                            boardSourceForAudit,
                            allParsedHeaders,
                            pulledMarketRecords
                        )
                    )
                ) {
                    const scrubbed = scrubFalseMissingMarketClause(verification.feedback || '');
                    const prevFb = verification.feedback || '';
                    verification.pass = true;
                    verification.feedback = scrubbed || 'Verified: market coverage confirmed by market tool result.';
                    recordRunDebugEdit((context as any)?.id, 'verifier', {
                        check: 'isFalseMissingMarketCritique',
                        before: prevFb,
                        after: verification.feedback,
                        reason: 'Market covered by tool result (Steam: neutral / single_book are valid movement results)'
                    });
                } else if (
                    !verification.pass &&
                    !missingPicksVetoTriggered &&
                    !proposerRowLockVetoTriggered &&
                    !injuryVetoTriggered &&
                    !marketVetoTriggered &&
                    !groundingVetoTriggered &&
                    !pullVetoTriggered &&
                    isFalseHallucinationCritique(
                        verification.feedback,
                        currentProposal,
                        combinedToolSummary,
                        {
                            headers: allParsedHeaders,
                            toolCallTrace: accumulatedToolTrace,
                            marketToolRecords: pulledMarketRecords,
                            slateText: typeof boardSourceForAudit === 'string' ? boardSourceForAudit : slateHeaders
                        }
                    )
                ) {
                    const originalFeedback = verification.feedback;
                    verification.pass = true;
                    verification.feedback = 'Verified: cited injury, market, or form claims confirmed by successful run tool trace.';
                    context.addEvent({
                        agentRole: this.critic.role,
                        action: 'Dismissed False Hallucination Veto',
                        modelName: this.critic.modelName,
                        prompt: `attempt=${attempt}`,
                        output: { dismissedFeedback: originalFeedback }
                    });
                } else if (
                    !verification.pass &&
                    !missingPicksVetoTriggered &&
                    !proposerRowLockVetoTriggered &&
                    !injuryVetoTriggered &&
                    !marketVetoTriggered &&
                    !groundingVetoTriggered &&
                    !pullVetoTriggered
                ) {
                    const blanketCheck = detectUncitedBlanketCriticVeto({
                        report: { pass: verification.pass, feedback: verification.feedback },
                        vetoedLegs: accumulatedVetoedLegs,
                        vetoedClaims: accumulatedVetoedClaims,
                        hasDeterministicFailures:
                            Boolean(verification.parseFailed) ||
                            /^Schema violation:/i.test(String(verification.feedback || ''))
                    });
                    if (blanketCheck.isUncitedBlanketVeto) {
                        const prevFb = verification.feedback || '';
                        console.warn(
                            `[LifecycleVerifier] Blanket uncited veto (${blanketCheck.reason}) with 0 cited legs and 0 deterministic failures; failing closed as NO PLAY: ${prevFb.slice(0, 220)}`
                        );
                        verification.pass = false;
                        verification.feedback = /\bno\s+fatal\b/i.test(prevFb)
                            ? `${prevFb} Failing closed with NO PLAY because no row-specific veto exception was cited.`
                            : 'NO PLAY: Risk Critic issued a blanket veto without citing a specific row; failing closed.';
                        recordRunDebugEdit((context as any)?.id, 'verifier', {
                            check: 'detectUncitedBlanketCriticVeto',
                            before: prevFb,
                            after: verification.feedback,
                            reason: blanketCheck.reason || 'uncited_blanket_veto_zero_legs'
                        });
                    }
                }

                if (
                    hasEmptyPicks &&
                    zeroPickCorrections.length > 0 &&
                    typeof currentProposal === 'object' &&
                    !proposerRowLockVetoTriggered
                ) {
                    const beforeCorrections = snapshotSeatOutput(currentProposal);
                    const uniqueCorrections = Array.from(new Set(zeroPickCorrections));
                    const correctionsText = `Corrections: ${uniqueCorrections.join('; ')}.`;
                    const curSummary = typeof (currentProposal as any).summary === 'string'
                        ? (currentProposal as any).summary.trim()
                        : '';
                    (currentProposal as any).summary = curSummary
                        ? `${curSummary}\n\n${correctionsText}`
                        : correctionsText;
                    if (typeof (currentProposal as any).analysis === 'string') {
                        const curAnalysis = (currentProposal as any).analysis.trim();
                        if (curAnalysis && curAnalysis !== curSummary && !curAnalysis.includes('Corrections:')) {
                            (currentProposal as any).analysis = `${curAnalysis}\n\n${correctionsText}`;
                        } else if (!curAnalysis) {
                            (currentProposal as any).analysis = correctionsText;
                        }
                    }
                    verification.pass = true;
                    verification.feedback = `Verified pass after deterministic corrections: ${uniqueCorrections.join('; ')}.`;
                    await this.recordProposalFeedback(context, rawData, allParsedHeaders, {
                        kind: 'rewrite',
                        source: 'lifecycle_deterministic_corrections',
                        reason: `proposal needed deterministic corrections: ${uniqueCorrections.join('; ')}`,
                        fix: 'appended deterministic correction notes to proposal summary',
                        produced: beforeCorrections,
                        attempt
                    });
                }

                if (
                    !verification.pass &&
                    !missingPicksVetoTriggered &&
                    !hasEmptyPicks &&
                    currentProposal &&
                    typeof currentProposal === 'object' &&
                    Array.isArray((currentProposal as any).picks) &&
                    (currentProposal as any).picks.length > 0
                ) {
                    const combinedRejectedTargets = mergeVetoedLegTargets(
                        accumulatedVetoedLegs,
                        marketRowAudit?.vetoedLegs,
                        groundingAudit?.vetoedLegs,
                        proposerRowLockAudit?.rejectedTargets
                    );
                    if (combinedRejectedTargets.length > 0) {
                        const rawMinLegs = (rawData as any)?.ticketSpec?.legs?.min
                            ?? (rawData as any)?.minLegs;
                        const repairMinLegs = typeof rawMinLegs === 'object'
                            ? Number(rawMinLegs?.value)
                            : Number(rawMinLegs);
                        const repairPlan = planDeterministicLegRepair({
                            picks: (currentProposal as any).picks,
                            rejectedTargets: combinedRejectedTargets,
                            allowedRows: proposerRowLockAudit?.unvetoedRows,
                            headers: allParsedHeaders,
                            ...(Number.isFinite(repairMinLegs) && repairMinLegs > 0 ? { minLegs: repairMinLegs } : {}),
                            ...(Array.isArray((rawData as any)?.swapCandidates) ? { swapCandidates: (rawData as any).swapCandidates } : {})
                        });
                        if (
                            repairPlan.outcome === 'drop_to_parlay' ||
                            repairPlan.outcome === 'downgrade_single'
                        ) {
                            const beforeLegRepair = snapshotSeatOutput(currentProposal);
                            (currentProposal as any).picks = repairPlan.survivingPicks;
                            (currentProposal as any).wageringPass = false;
                            if (repairPlan.outcome === 'downgrade_single') {
                                (currentProposal as any).isParlay = false;
                                (currentProposal as any).downgradedToSingle = true;
                            }
                            sanitizeRowMismatchedPicks(currentProposal, boardSourceForAudit, allParsedHeaders, {
                                toolEvidenceText: combinedToolSummary,
                                toolRecords: pulledMarketRecords
                            });
                            sanitizeMisattributedPicksAndText(currentProposal, injuryEvidence, injurySlate);
                            sanitizeUngroundedClaims(currentProposal, combinedToolSummary, boardSourceForAudit, {
                                headers: allParsedHeaders,
                                vetoTexts: accumulatedVetoTexts,
                                vetoedLegs: combinedRejectedTargets,
                                vetoedClaims: accumulatedVetoedClaims,
                                stripVetoedLegRecommendations: true
                            });
                            if (Array.isArray((currentProposal as any).picks) && (currentProposal as any).picks.length > 0) {
                                verification.pass = true;
                                verification.feedback = `Deterministic leg repair applied (${repairPlan.outcome}).`;
                                await this.recordProposalFeedback(context, rawData, allParsedHeaders, {
                                    kind: 'repair',
                                    source: 'lifecycle_leg_repair',
                                    reason: `pick legs hit vetoed or mismatched targets (${repairPlan.outcome})`,
                                    fix: `dropped invalid legs to ${repairPlan.survivingPicks.length} surviving picks and re-sanitized prose`,
                                    produced: beforeLegRepair,
                                    attempt
                                });
                            }
                        }
                    }
                }

                if (
                    !verification.pass &&
                    groundingVetoTriggered &&
                    !missingPicksVetoTriggered &&
                    !proposerRowLockVetoTriggered &&
                    !injuryVetoTriggered &&
                    !marketVetoTriggered &&
                    !pullVetoTriggered &&
                    currentProposal &&
                    typeof currentProposal === 'object' &&
                    Array.isArray((currentProposal as any).picks) &&
                    (currentProposal as any).picks.length > 0
                ) {
                    const guardFlags = Array.isArray(groundingAudit.flags) ? groundingAudit.flags : [];
                    const hasSteamOrPriceFlag = guardFlags.some(
                        f => f === 'neutral_steam_misread' || f === 'taxed_late_steam_chase' || f === 'all_taxed_parlay_blocked' || f === 'contra_market_signal' || f === 'contra_injury_signal'
                    );
                    if (hasSteamOrPriceFlag) {
                        const fairOrValueRetryRows = findFairOrValueRowsForTaxedRetry({
                            attempt,
                            maxRetries: this.maxRetries,
                            guardFlags,
                            unvetoedRows: proposerRowLockAudit?.unvetoedRows || [],
                            boardSource: boardSourceForAudit,
                            headers: allParsedHeaders,
                        });
                        if (fairOrValueRetryRows.length > 0) {
                            const fairIds = fairOrValueRetryRows.map((r) => r.rowId).join(', ');
                            const fairLabels = fairOrValueRetryRows
                                .map((r) => `${r.rowId} (${r.text} | price=${r.priceTier})`)
                                .join('; ');
                            verification.pass = false;
                            verification.feedback =
                                `Veto (TAXED STACKING RETRY - Attempt 1): You stacked multiple price=taxed legs instead of selecting available price=fair/value proposer rows (${fairLabels}). ` +
                                `Swap a price=taxed leg for ${fairIds} from ALLOWED_PROPOSER_ROWS on Attempt 2.`;
                        } else {
                            const initialGuardPicks = [...(currentProposal as any).picks];
                            const guardRes = enforceSteamAndPriceGuards(
                                currentProposal,
                                combinedToolSummary,
                                boardSourceForAudit,
                                {
                                    headers: allParsedHeaders,
                                    vetoTexts: accumulatedVetoTexts,
                                    vetoedLegs: accumulatedVetoedLegs,
                                    vetoedClaims: accumulatedVetoedClaims
                                }
                            );
                            if (guardRes.applied) {
                                const hasAllowedProposerRows =
                                    !proposerRowLockAudit || proposerRowLockAudit.unvetoedRows.length > 0;
                                const allowAttempt2ProseRetry =
                                    guardRes.outcome === 'failed_closed_pass' &&
                                    shouldRetryGroundingProseOnAttempt({
                                        attempt,
                                        maxRetries: this.maxRetries,
                                        guardFlags,
                                        hasAllowedProposerRows,
                                    });
                                if (allowAttempt2ProseRetry) {
                                    const keptRowsLabel =
                                        proposerRowLockAudit?.unvetoedRows?.filter(Boolean).join(', ') ||
                                        initialGuardPicks.map((p: any) => p?.row || p?.id).filter(Boolean).join(', ') ||
                                        'valid proposer rows';
                                    verification.pass = false;
                                    verification.feedback =
                                        `Veto (GROUNDING PROSE RETRY - Attempt 1): ${groundingAudit.feedback || verification.feedback || guardFlags.join(', ')}. ` +
                                        `Keep valid proposer rows (${keptRowsLabel}) and rewrite the rationale to remove the ungrounded health/steam claim; cite only verified form/rest/margin or model_signal pillars.`;
                                } else {
                                    if (guardRes.droppedLegs.length > 0) {
                                        accumulatedVetoedLegs = mergeVetoedLegTargets(accumulatedVetoedLegs, guardRes.droppedLegs);
                                    }
                                    if (guardRes.outcome === 'failed_closed_pass') {
                                        if (groundingAudit.feedback && !accumulatedVetoTexts.includes(groundingAudit.feedback)) {
                                            accumulatedVetoTexts.push(groundingAudit.feedback);
                                        }
                                        verification.pass = true;
                                        verification.feedback =
                                            'Deterministic steam/price guard failed closed to pass (0 cleanly grounded legs).';
                                    } else {
                                        syncCompilerProseWithFinalPicks(currentProposal, {
                                            initialPicks: initialGuardPicks,
                                            headers: allParsedHeaders,
                                            slateText: boardSourceForAudit,
                                            vetoedLegs: guardRes.droppedLegs
                                        });
                                        const recheck = auditClaimGrounding(currentProposal, combinedToolSummary, boardSourceForAudit, {
                                            headers: allParsedHeaders,
                                            vetoTexts: accumulatedVetoTexts,
                                            vetoedLegs: accumulatedVetoedLegs,
                                            vetoedClaims: accumulatedVetoedClaims,
                                            ...(isOptimalVerificationMode ? { riskProfile: 'optimal', allowParlay: true } : {})
                                        });
                                        if (recheck.pass) {
                                            verification.pass = true;
                                            verification.feedback = `Deterministic steam/price guard applied (${guardRes.outcome}).`;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if (
                    attempt > 1 &&
                    verification.pass &&
                    currentProposal &&
                    typeof currentProposal === 'object' &&
                    Array.isArray((currentProposal as any).picks) &&
                    (currentProposal as any).picks.length > 0 &&
                    (currentProposal as any).picks.every((pk: any) => isHealthOnlyPickReason(pk))
                ) {
                    verification.pass = false;
                    verification.feedback =
                        'Veto (GROUNDING): Retry rejected because all remaining pick reasons are health-only claims without form, steam, or EV rationale.';
                }

                if (verification.pass) {
                    const verificationSource = (allowedSourceText || fallbackBoardText).toLowerCase();

                    const candidateClaims = Array.isArray(currentProposal.arguments)
                        ? currentProposal.arguments
                        : (Array.isArray(currentProposal.claims) ? currentProposal.claims : []);

                    if (candidateClaims.length > 0 && verificationSource) {
                        for (const arg of candidateClaims) {
                            const claimSupporting = typeof arg === 'object' && arg !== null
                                ? (arg.supportingData || arg.field || arg.claim || '')
                                : String(arg);
                            if (!claimSupporting || !claimSupporting.trim()) {
                                verification.pass = false;
                                verification.feedback = 'Veto: Claim cites no field in the source data.';
                                break;
                            }
                            const tokens = String(claimSupporting).toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
                            const citesField = tokens.some(tok => verificationSource.includes(tok));
                            if (!citesField && tokens.length > 0) {
                                verification.pass = false;
                                verification.feedback = `Veto: Claim "${String(claimSupporting).slice(0, 80)}" cites no field in the source data.`;
                                break;
                            }
                        }
                    }
                }
                if (proposedLegsThisAttempt.length > 0 && isNoPicksToEvaluateText(verification.feedback)) {
                    verification.feedback = verification.pass
                        ? 'Verified proposed picks against tool evidence and slate rows.'
                        : 'Veto (CRITIC AUDIT): Proposed picks failed verification.';
                }

                if (!verification.pass && verification.feedback) {
                    const isMissingPicksOnlyFeedback =
                        missingPicksVetoTriggered &&
                        isMissingPicksSchemaViolationFeedback(verification.feedback) &&
                        !proposerRowLockVetoTriggered &&
                        !injuryVetoTriggered &&
                        !groundingVetoTriggered &&
                        !pullVetoTriggered &&
                        !hasPermanentMarketVeto;

                    const isRepairableProposerRowLockRetry =
                        isRepairableProposerRowLock &&
                        !pullVetoTriggered;

                    const isRepairableReasonSourceOnly =
                        attempt < this.maxRetries &&
                        marketVetoTriggered &&
                        marketAuditFlags.includes('invalid_reason_source') &&
                        !proposerRowLockVetoTriggered &&
                        !injuryVetoTriggered &&
                        !groundingVetoTriggered &&
                        !pullVetoTriggered &&
                        !hasPermanentMarketVeto;

                    const isRepairableProseOnlyFeedback =
                        attempt < this.maxRetries &&
                        !injuryVetoTriggered &&
                        !groundingVetoTriggered &&
                        !pullVetoTriggered &&
                        !hasPermanentMarketVeto &&
                        (isMissingPicksOnlyFeedback ||
                            isRepairableProposerRowLockRetry ||
                            isRepairableReasonSourceOnly ||
                            /\b(?:spread(?:\s+(?:value|sign|side))?|venue|role)\s+mismatch\b|described\s+as\s+(?:home|away|road)/i.test(verification.feedback) ||
                            isRepairableRowSignFlip) &&
                        !/\b(?:contra_steam_misread|symmetric_injury_misread|sharp_contra_steam|missing_(?:moneyline|total|spread)_coverage)\b/i.test(verification.feedback) &&
                        !(marketAuditFlags.includes('row_side_mismatch') && !isRepairableRowSignFlip);

                    if (!isRepairableProseOnlyFeedback && !isMissingPicksOnlyFeedback && !isRepairableProposerRowLockRetry) {
                        const nonSchemaFeedback = verification.feedback
                            .replace(/Schema violation:\s*top-level 'picks' array is missing or empty[\s\S]*?(?:set wageringPass:\s*false\.|$)/gi, '')
                            .trim();
                        const nonLockFeedback = proposerRowLockAudit.unvetoedRows.length > 0 && isProposerRowLockFeedback(nonSchemaFeedback) && nonSchemaFeedback.split(/\n+/).every(line => isProposerRowLockFeedback(line.trim()))
                            ? ''
                            : nonSchemaFeedback;
                        if (nonLockFeedback && !accumulatedVetoTexts.includes(verification.feedback)) {
                            accumulatedVetoTexts.push(verification.feedback);
                        }
                        if (nonLockFeedback) {
                            accumulatedVetoedLegs = mergeVetoedLegTargets(
                                accumulatedVetoedLegs,
                                extractVetoedLegTargets([nonLockFeedback], allParsedHeaders, auditRowMap)
                            );
                            accumulatedVetoedClaims = mergeVetoedClaims(
                                accumulatedVetoedClaims,
                                extractQuotedVetoedClaims([nonLockFeedback])
                            );
                        }
                    }
                }

                const verifierFlags = Array.from(
                    new Set<string>([
                        ...(missingPicksVetoTriggered ? ['missing_picks_array'] : []),
                        ...(proposerRowLockVetoTriggered ? (proposerRowLockAudit.flags || ['proposer_row_lock']) : []),
                        ...(injuryVetoTriggered ? ['injury_misattribution'] : []),
                        ...(marketVetoTriggered ? (marketRowAudit.flags || ['market_row_mismatch']) : []),
                        ...(groundingVetoTriggered ? (groundingAudit.flags || ['ungrounded_claim']) : []),
                        ...(pullVetoTriggered ? (pullAudit.flags || ['pull_before_pass']) : [])
                    ])
                );
                recordRunDebugSeat((context as any)?.id, 'verifier', {
                    outputDigest: formatRunDebugOutputDigest({
                        pass: verification.pass,
                        feedback: verification.feedback
                    }),
                    verdict: {
                        pass: Boolean(verification.pass),
                        flags: verifierFlags
                    }
                });
            }

            // 3. Pass/Fail evaluation
            if (verification.pass) {
                const computedRating = AnalysisLifecycle.computeReinforcementScore(true, attempt, this.maxRetries);
                context.addEvent({
                    agentRole: 'verifier',
                    action: `Verification PASSED on attempt ${attempt} (RLAIF Rating: ${(computedRating * 100).toFixed(0)}%).`,
                    modelName: 'local / deterministic-verifier',
                    prompt: "[Internal Verification Result]",
                    output: { attempts: attempt, computedRating, feedback: verification.feedback }
                });
                return {
                    success: true,
                    attempts: attempt,
                    finalProposal: currentProposal,
                    criticFeedback: verification.feedback,
                    computedRating,
                    verifiedEventIds: Array.from(verifiedEventIdsSet),
                    ...(lastCombinedToolSummary ? { verifiedToolEvidence: lastCombinedToolSummary } : {}),
                    ...(accumulatedMarketRecords.length > 0 ? { verifiedMarketToolRecords: accumulatedMarketRecords } : {}),
                    ...(accumulatedToolTrace.length > 0 ? { verifiedToolTrace: mergeToolCallTraceEntries(accumulatedToolTrace) } : {}),
                    ...(accumulatedVetoedLegs.length > 0 ? { vetoedLegs: accumulatedVetoedLegs } : {}),
                    ...(accumulatedVetoedClaims.length > 0 ? { vetoedClaims: accumulatedVetoedClaims } : {}),
                    ...(accumulatedVetoTexts.length > 0 ? { accumulatedVetoes: accumulatedVetoTexts } : {}),
                    criticAuditFailed: false,
                    ...(anyAttemptHadProposedPicks ? { hadProposedPicks: true } : {})
                };
            } else {
                feedback = verification.feedback || "Proposal failed verification without specific feedback.";
                context.addEvent({
                    agentRole: 'verifier',
                    action: `Verification FAILED on attempt ${attempt}. Feedback: ${feedback}`,
                    modelName: 'local / deterministic-verifier',
                    prompt: "[Internal Verification Result]"
                });
                await recordSeatFeedback({
                    cortex: this.memoryCortex,
                    context,
                    appId: this.appId,
                    workflowId: this.workflowId || (context as any)?.id,
                    seat: (this.proposer as any).id || this.proposer.role,
                    role: this.proposer.role,
                    gameId: allParsedHeaders[0]?.eventId || (rawData as any)?.coveredEventIds?.[0],
                    gameIds: allParsedHeaders.map(h => h.eventId),
                    domain: this.domain,
                    kind: 'reject',
                    source: 'lifecycle_verifier',
                    reason: feedback,
                    fix: attempt < this.maxRetries
                        ? `retry attempt ${attempt + 1} must use this verifier feedback`
                        : 'retries exhausted; proposal marked unverified and passed',
                    produced: snapshotSeatOutput(currentProposal),
                    attempt
                });
            }
        }

        // If we exhaust retries without passing
        const computedRating = AnalysisLifecycle.computeReinforcementScore(false, attempt, this.maxRetries);
        context.addEvent({
            agentRole: 'system',
            action: `Exhausted ${this.maxRetries} retries. Proposer failed to pass verification (RLAIF Rating: ${(computedRating * 100).toFixed(0)}%).`,
            modelName: 'system',
            prompt: "[System Error]",
            output: { attempts: attempt, computedRating, feedback }
        });
        
        return {
            success: false,
            attempts: attempt,
            finalProposal: currentProposal,
            criticFeedback: feedback,
            computedRating,
            verifiedEventIds: Array.from(verifiedEventIdsSet),
            ...(lastCombinedToolSummary ? { verifiedToolEvidence: lastCombinedToolSummary } : {}),
            ...(accumulatedMarketRecords.length > 0 ? { verifiedMarketToolRecords: accumulatedMarketRecords } : {}),
            ...(accumulatedToolTrace.length > 0 ? { verifiedToolTrace: mergeToolCallTraceEntries(accumulatedToolTrace) } : {}),
            ...(accumulatedVetoedLegs.length > 0 ? { vetoedLegs: accumulatedVetoedLegs } : {}),
            ...(accumulatedVetoedClaims.length > 0 ? { vetoedClaims: accumulatedVetoedClaims } : {}),
            ...(accumulatedVetoTexts.length > 0 ? { accumulatedVetoes: accumulatedVetoTexts } : {}),
            ...(lastAttemptCriticAuditFailed ? { criticAuditFailed: true } : {}),
            ...(lastAttemptUnauditedLegs.length > 0 ? { unauditedLegs: lastAttemptUnauditedLegs } : {}),
            ...(anyAttemptHadProposedPicks ? { hadProposedPicks: true } : {})
        };
    }
}
