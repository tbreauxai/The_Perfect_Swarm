import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
    Agent,
    fitCriticPromptToProvider,
    getCriticPromptLimitInfo,
    resolveCriticPromptLimitCandidates,
    resolveCriticPromptLimitInfo,
} from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import { COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION, COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION, COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION, CRITIC_SCORECARD_SYSTEM_INSTRUCTION } from './constants.ts';
import {
    PROVIDER_LIMITS,
    PROMPT_EXCEEDS_LIMIT_REASON,
    globalProviderLimiter,
} from '../providers/limiter.ts';
import { seatBudget } from '../context/promptBudget.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { GroqAdapter } from '../providers/groq.ts';
import { CloudflareAdapter } from '../providers/cloudflare.ts';
import { OpenRouterAdapter } from '../providers/openrouter.ts';
import { globalTokenBudgetManager } from '../loadBalancer.ts';
import type { UnifiedGameDossierEntry, UnifiedSlateDossier } from './unifiedDossier.ts';
import { SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION } from '../../../scripts/shadow-swarm/prompts.ts';
import { buildCriticVerdictResponseSchema } from '../../../scripts/shadow-swarm/contracts.ts';

const lbStub: any = {
    calculateScore: () => 0,
    executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const SPORTS = [
    ...Array.from({ length: 8 }, () => 'basketball_nba'),
    ...Array.from({ length: 8 }, () => 'college_basketball'),
    ...Array.from({ length: 2 }, () => 'americanfootball_nfl'),
    ...Array.from({ length: 2 }, () => 'icehockey_nhl'),
];

/** Live-shaped 20-game / 131-row slate matching wf-1797501891750. */
function buildLiveShapedFixture() {
    const headers: string[] = [];
    const entries: UnifiedGameDossierEntry[] = [];
    const events: string[] = [];
    let nextRow = 1;
    for (let i = 0; i < 20; i++) {
        const eventId = i < 8
            ? `nba-${40191000 + i}`
            : i < 16
              ? `college-basketball-${40191000 + i}`
              : i < 18
                ? `nfl-${40191000 + i}`
                : `nhl-${40191000 + i}`;
        events.push(eventId);
        const optionCount = i < 11 ? 7 : 6;
        const opts: string[] = [];
        const dossierRows: string[] = [];
        for (let k = 0; k < optionCount; k++) {
            const rowId = `R${nextRow++}`;
            const side = k % 2 === 0 ? `Home Team ${i}` : `Away Team ${i}`;
            const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : k < 6 ? 'TOT' : 'ALT';
            const line = k === 0
                ? '-3.5 (-110)'
                : k === 1
                  ? '+3.5 (-110)'
                  : k === 2
                    ? '(-165)'
                    : k === 3
                      ? '(+140)'
                      : k === 4
                        ? 'O 221.5 (-110)'
                        : k === 5
                          ? 'U 221.5 (-110)'
                          : '+145 (-110)';
            opts.push(`${rowId} ${market} ${side} ${line}`);
            dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
        }
        headers.push(
            `event_id=${eventId} | sport=${SPORTS[i]} | Away Team ${i} @ Home Team ${i} | commence=2026-12-16T02:${String(i).padStart(2, '0')}:00Z | options: ${opts.join(', ')}`
        );
        entries.push({
            eventId,
            matchup: `Away Team ${i} @ Home Team ${i}`,
            sport: SPORTS[i]!,
            rows: dossierRows.join(' | '),
            fundamentals: `[MATCHUP FUNDAMENTALS: ${eventId}]\nHome (Home Team ${i}): W-L 8-2 | PF/PA 118.0 / 109.0 | Net Margin 9.2 | L5: 4-1 WWWLW\nAway (Away Team ${i}): W-L 2-8 | PF/PA 109.0 / 118.0 | Net Margin -9.2 | L5: 1-4 LLLWL`,
            injuries: `[INJURY & ROSTER DELTA: ${eventId}]\nSummary: Away Team ${i} (1 OUT, 1 Q) vs Home Team ${i} (0 OUT, 1 Q) | Health Balance: ${i % 3 === 0 ? 'uncertain_questionable' : 'home_advantage'} | Away key OUTs: G1, F1`,
            market: `[MARKET MOVEMENT: ${eventId} | spread] Open: home Home Team ${i} -3.5 (-110) -> Current: home Home Team ${i} -5.5 (-110) | Delta: -2\nSteam: TOWARD home Home Team ${i} (-3.5 -> -5.5, 2.0 pts) | AGAINST away Away Team ${i} (+3.5 -> +5.5) | Divergence: fanduel_taxed`,
            hasDirectionalSteam: true,
            outCountDiff: 0,
            netMarginGap: 18.4,
        });
    }
    const board = headers.join('\n');
    const dossier: UnifiedSlateDossier = {
        mode: 'two-hop-slate',
        active_event_ids: events,
        sections: events.map(eventId => ({
            tool: 'get_matchup_fundamentals',
            event_id: eventId,
            status: 'ok',
            summary: 'ok',
            tokenCost: 1,
        })),
        tool_call_trace: [],
        entries,
        toolEvidenceItems: [],
        marketToolRecords: [],
        rawToolCallTrace: [],
        coveredEventIds: events,
        tokenEstimate: 0,
        totalDurationMs: 0,
    };
    return { board, dossier, events };
}

describe('L39 critic prompt budget and provider fit', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
    });

    afterEach(() => {
        ProviderRegistry.register(new GroqAdapter());
        ProviderRegistry.register(new CloudflareAdapter());
        ProviderRegistry.register(new OpenRouterAdapter());
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
    });

    it('fits the 20-game/131-row critic prompt to Groq when OpenRouter is circuit-open', async () => {
        const fixture = buildLiveShapedFixture();
        const calls: Array<{ provider: string; prompt: string; system: string; config: any }> = [];
        for (const provider of ['openrouter', 'groq', 'cloudflare']) {
            ProviderRegistry.register({
                providerName: provider,
                async call(opts: any) {
                    calls.push({
                        provider,
                        prompt: opts.prompt,
                        system: opts.systemInstruction || '',
                        config: opts.config || {},
                    });
                    return JSON.stringify({
                        criticApproved: true,
                        wageringPass: false,
                        pass: true,
                        verdict: 'Approved R3, R43, R95 after verifying dossier evidence.',
                        flags: [],
                    });
                },
            } as any);
        }

        // OpenRouter's daily free-model circuit is open in the live pass.
        globalProviderLimiter.openProviderCooldown(
            'openrouter',
            60 * 60 * 1000,
            'openrouter free-models-per-day quota exhausted'
        );

        const critic = new Agent(
            'Risk Critic',
            'nvidia/nemotron-3.5-lightning:free',
            'openrouter',
            'sk-or-test',
            undefined,
            [
                { provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'gsk-test' },
                {
                    provider: 'cloudflare',
                    modelName: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
                    apiKey: 'cf-test',
                },
            ],
            lbStub,
            'critic'
        );
        critic.preserveFallbackOrder = true;

        const context = new SwarmContext();
        const executor = createAnalystExecutor({
            task: "Analyze today's full 20-game slate and build the best parlay",
            chunks: [fixture.board],
            profile: {},
            historicalContext: 'Retrieved lessons: - prior slate lesson about row ids R999 and R998 only.',
            targetAppId: 'duelodds',
            context,
            toolRegistry: new ToolRegistry([]),
            analystClusterMap: new Map(),
            bypassCache: true,
            eventIds: fixture.events,
            triageMode: 'two-hop',
            unifiedDossier: fixture.dossier,
            settings: { agents: [] } as any,
        });

        const picks = [
            { row: 'R3', event_id: fixture.events[0], side: 'Home Team 0 -3.5', reason: 'form' },
            { row: 'R43', event_id: fixture.events[6], side: 'Home Team 6 -3.5', reason: 'form' },
            { row: 'R95', event_id: fixture.events[13], side: 'Home Team 13 -3.5', reason: 'form' },
        ];
        const proposerReports = [
            {
                seat: 'a1',
                role: 'Quant Proposer',
                summary: 'Quant likes R3, R43.',
                analysis: 'Long quant reasoning '.repeat(60),
                picks: picks.slice(0, 2),
                scorecards: [],
                toolEvidenceItems: [],
            },
            {
                seat: 'a2',
                role: 'Market Proposer',
                summary: 'Market likes R95.',
                analysis: 'Long market reasoning '.repeat(60),
                picks: picks.slice(2),
                scorecards: [],
                toolEvidenceItems: [],
            },
        ];
        const summaryText = [
            'Total Proposed Picks To Audit: 3 ("No picks to evaluate" is INVALID)',
            '- [Quant Proposer] Proposed 2 leg(s): R3 Home Team 0 -3.5 — strong L5 form and net margin edge | R43 Home Team 6 -3.5 — aligned health balance and directional steam',
            '- [Market Proposer] Proposed 1 leg(s): R95 Home Team 13 -3.5 — line movement confirms value against public side',
        ].join('\n');

        const res = await executor(critic as any, fixture.board, 0, {
            proposedPicks: picks,
            targetGameIds: [fixture.events[0]!, fixture.events[6]!, fixture.events[13]!],
            summaryText,
            proposerReports,
            knownGaps: [`${fixture.events[0]}: fundamentals [get_matchup_fundamentals]`],
        });
        expect(res).toBeTruthy();

        // Full board exceeds one Groq call: the critic pages the whole slate, using only
        // the configured Groq/Cloudflare chain (TPM overflow may move later pages to Cloudflare).
        expect(calls.length).toBeGreaterThan(1);
        expect(calls[0]!.provider).toBe('groq');
        expect(calls.every(c => c.provider === 'groq' || c.provider === 'cloudflare')).toBe(true);
        const allPrompts = calls.map(c => c.prompt).join('\n');
        for (const call of calls) {
            expect(call.system).toBe(COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
            expect(call.system.length + call.prompt.length).toBeLessThanOrEqual(seatBudget(call.provider).maxPromptChars);
            const callTokens = TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`);
            expect(callTokens).toBeLessThanOrEqual(getCriticPromptLimitInfo(call.provider).maxInputTokens!);
            // L26: reasoning stays disabled on critic calls when the provider supports it.
            if (call.config?.reasoning !== undefined) {
                expect(call.config.reasoning).toEqual({ enabled: false, exclude: true });
            }
        }

        // Full board: every game and every required field appears across the pages.
        for (const eventId of fixture.events) {
            expect(allPrompts).toContain(eventId);
        }
        for (const row of ['R3', 'R43', 'R95']) {
            expect(allPrompts).toContain(row);
        }
        expect(allPrompts).toContain('R3 Home Team 0 -3.5');
        expect(allPrompts).toContain('R43 Home Team 6 -3.5');
        expect(allPrompts).toContain('R95 Home Team 13 -3.5');
        expect(allPrompts).toContain('Game Slate:');
        expect(allPrompts).toContain('Curated Matchup Dossier:');
        expect(allPrompts).toContain('Health Balance:');
        expect(allPrompts).toContain('Divergence:');
        expect(allPrompts).toContain('Fundamentals');
        expect(allPrompts).toContain('Injuries');
        expect(allPrompts).toContain('Market');

        // OpenRouter skip is circuit-open; Groq is not skipped for prompt size.
        const skipEvents = context.events.filter(e => e.action === 'Provider Skipped');
        expect(skipEvents.some(e => (e as any).failover?.fromProvider === 'openrouter')).toBe(true);
        expect(
            skipEvents.some(
                e =>
                    (e as any).failover?.fromProvider === 'groq' &&
                    (e as any).failover?.reason === PROMPT_EXCEEDS_LIMIT_REASON
            )
        ).toBe(false);
    }, 15000);

    it('resolves critic limits from the first usable fallback target', () => {
        globalProviderLimiter.openProviderCooldown('openrouter', 60_000, 'circuit open');
        const limits = resolveCriticPromptLimitInfo({
            provider: 'openrouter',
            modelName: 'nvidia/nemotron-3.5-lightning:free',
            fallbacks: [{ provider: 'groq', modelName: 'openai/gpt-oss-120b' }],
        });
        expect(limits.provider).toBe('groq');
        expect(limits.maxPromptChars).toBe(5600);
        expect(limits.maxInputTokens).toBe(7000);
        expect(limits.tight).toBe(true);
        expect(getCriticPromptLimitInfo('openrouter').maxPromptChars).toBe(22000);
    });

    it('lists every usable critic target so paging can pick a spacious free fallback over a tight one', () => {
        globalProviderLimiter.openProviderCooldown('openrouter', 60_000, 'daily_cap_reached (test)');
        const candidates = resolveCriticPromptLimitCandidates({
            provider: 'openrouter',
            modelName: 'nvidia/nemotron-3.5-lightning:free',
            fallbacks: [
                { provider: 'groq', modelName: 'openai/gpt-oss-20b' },
                { provider: 'gemini', modelName: 'gemini-3.5-flash-lite' },
                { provider: 'gemini', modelName: 'gemini-3.5-flash-lite' },
            ],
        });
        expect(candidates.map((c) => c.provider)).toEqual(['groq', 'gemini']);
        expect(candidates[0]!.maxPromptChars).toBe(5600);
        expect(candidates[1]!.maxPromptChars).toBe(28000);
    });

    it('L39b: single-game scorecard critic gets the scorecard-aligned system and returns an accepted scorecard', async () => {
        const full = buildLiveShapedFixture();
        const eventId = full.events[0]!;
        const singleBoard = full.board.split('\n')[0]!;
        const singleDossier: UnifiedSlateDossier = {
            ...full.dossier,
            active_event_ids: [eventId],
            sections: full.dossier.sections.filter(s => s.event_id === eventId),
            entries: full.dossier.entries.filter(e => e.eventId === eventId),
            coveredEventIds: [eventId],
        };
        const calls: Array<{ provider: string; prompt: string; system: string; config: any }> = [];
        ProviderRegistry.register({
            providerName: 'openrouter',
            async call(opts: any) {
                calls.push({
                    provider: 'openrouter',
                    prompt: opts.prompt,
                    system: opts.systemInstruction || '',
                    config: opts.config || {},
                });
                return JSON.stringify({
                    seat: 'critic',
                    picks: [{ row: 'R1', note: 'form and health edge' }],
                    parlay: { rows: ['R1'], targetFit: 'in' },
                    edge: 1.5,
                    key_risk: 'late scratch risk',
                    confidence: 0.55,
                    status: 'ok',
                });
            },
        } as any);
        const critic = new Agent('Risk Critic', 'critic-model', 'openrouter', 'sk-or-test', undefined, [], lbStub, 'critic');
        const context = new SwarmContext();
        const executor = createAnalystExecutor({
            task: 'Audit this single-game slate',
            chunks: [singleBoard],
            profile: {},
            historicalContext: '',
            targetAppId: 'duelodds',
            context,
            toolRegistry: new ToolRegistry([]),
            analystClusterMap: new Map(),
            bypassCache: true,
            scorecardMode: true,
            eventIds: [eventId],
            triageMode: 'two-hop',
            unifiedDossier: singleDossier,
            settings: { agents: [] } as any,
        });
        const res: any = await executor(critic as any, singleBoard, 0, {
            proposedPicks: [{ row: 'R1', event_id: eventId, side: 'Home Team 0 -3.5', reason: 'form' }],
            targetGameIds: [eventId],
            summaryText: 'Total Proposed Picks To Audit: 1\n- [Quant Proposer] Proposed 1 leg(s): R1 Home Team 0 -3.5 — form and health edge',
            proposerReports: [{
                seat: 'a1',
                role: 'Quant Proposer',
                summary: 'Quant likes R1.',
                analysis: 'Short reasoning.',
                picks: [{ row: 'R1', event_id: eventId, side: 'Home Team 0 -3.5', reason: 'form' }],
                scorecards: [],
                toolEvidenceItems: [],
            }],
            knownGaps: [],
        });
        expect(calls.length).toBe(1);
        expect(calls[0]!.provider).toBe('openrouter');
        expect(calls[0]!.system).toBe(CRITIC_SCORECARD_SYSTEM_INSTRUCTION);
        expect(calls[0]!.system).not.toContain('Output only verdict JSON');
        expect(calls[0]!.prompt).toContain('OUTPUT FORMAT (scorecard mode');
        expect(calls[0]!.prompt.trimEnd().endsWith('JSON only.')).toBe(true);
        expect(res.scorecard).toBeTruthy();
        expect(res.scorecard.picks[0].row).toBe('R1');
        expect(res.scorecard.row_risks).toEqual([{ row: 'R1', key_risk: 'late scratch risk' }]);
        expect(context.events.some(e => e.action === 'Scorecard Invalid (one repair attempt)')).toBe(false);
        expect(context.events.some(e => e.action === 'Scorecard Unstructured (seat degraded)')).toBe(false);
    });

    it('fits a scorecard-mode critic prompt (output contract + picks + dossier) to Groq caps', () => {
        const fixture = buildLiveShapedFixture();
        const proposed = [
            '- [Quant Proposer] Proposed 2 leg(s): R3 Home Team 0 -3.5 | R43 Home Team 6 -3.5',
            '- [Market Proposer] Proposed 1 leg(s): R95 Home Team 13 -3.5',
        ].join('\n');
        const dossierText = fixture.dossier.entries
            .filter(e => ['nba-40191000', 'nba-40191006', 'college-basketball-40191013'].includes(e.eventId))
            .map(e => `=== GAME DOSSIER: ${e.eventId} ===\nRows: ${e.rows}\nInjuries: ${e.injuries}\nMarket: ${e.market}`)
            .join('\n\n');
        const scorecardContract = `\n\nOUTPUT FORMAT (scorecard mode):\n{"seat":"critic","picks":[{"row":"R1","note":"max 60 chars"}],"parlay":{"rows":["R1"],"targetFit":"in"},"key_risk":"max 120 chars","confidence":0.62,"status":"ok"}\nRules\nCite table rows only (R1..Rn)\nMax 8 picks\nJSON only`;
        const hugePrompt = `Task:\n<user_task>\nAudit proposed legs\n</user_task>\n\nProposed Picks (audit these legs):\n${proposed}\n\nGame Slate:\n${fixture.board}\n\nCurated Matchup Dossier:\n${dossierText}\n\nKnown gaps: none\n${scorecardContract}`;

        const fit = fitCriticPromptToProvider(
            'groq',
            hugePrompt,
            COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION
        );
        expect(fit.fits).toBe(true);
        expect(fit.compacted).toBe(true);
        expect(COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION.length + fit.prompt.length).toBeLessThanOrEqual(
            seatBudget('groq').maxPromptChars
        );
        expect(
            TokenEstimator.estimatePayloadTokens(
                `${COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION}\n${fit.prompt}`
            )
        ).toBeLessThanOrEqual(getCriticPromptLimitInfo('groq').maxInputTokens!);
        expect(fit.prompt).toContain('OUTPUT FORMAT (scorecard mode');
        expect(fit.prompt).toContain('R3');
        expect(fit.prompt).toContain('R43');
        expect(fit.prompt).toContain('R95');
        expect(fit.prompt).toContain('Curated Matchup Dossier:');
        expect(fit.prompt).toContain('Health Balance:');
    });

    it('L39c: scorecard-mode pre-send critic compaction swaps to compact system and logs systemSwapped/fits', async () => {
        const fixture = buildLiveShapedFixture();
        const capturedCalls: Array<{ system: string; prompt: string; provider: string }> = [];
        const scorecardReply = JSON.stringify({
            seat: 'critic',
            picks: [{ row: 'R3', note: 'clean' }],
            parlay: { rows: ['R3'], targetFit: 'in' },
            edge: 1.5,
            key_risk: 'late scratch risk',
            confidence: 0.55,
            status: 'ok',
            row_risks: [{ row: 'R3', key_risk: 'late scratch risk' }],
        });
        for (const provider of ['groq', 'cloudflare']) {
            ProviderRegistry.register({
                providerName: provider,
                async call(opts: any) {
                    capturedCalls.push({
                        system: opts.systemInstruction || '',
                        prompt: opts.prompt || '',
                        provider
                    });
                    return scorecardReply;
                },
            } as any);
        }
        const critic = new Agent(
            'Risk Critic',
            'openai/gpt-oss-120b',
            'groq',
            'gsk-test',
            undefined,
            [{ provider: 'cloudflare', modelName: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', apiKey: 'cf-test' }],
            lbStub,
            'critic'
        );
        const context = new SwarmContext();
        const executor = createAnalystExecutor({
            task: 'Audit this 20-game slate',
            chunks: [fixture.board],
            profile: {},
            historicalContext: '',
            targetAppId: 'duelodds',
            context,
            toolRegistry: new ToolRegistry([]),
            analystClusterMap: new Map(),
            bypassCache: true,
            scorecardMode: true,
            eventIds: fixture.events,
            triageMode: 'two-hop',
            unifiedDossier: fixture.dossier,
            settings: { agents: [] } as any,
        });
        const res: any = await executor(critic as any, fixture.board, 0, {
            proposedPicks: [
                { row: 'R3', event_id: fixture.events[1]!, side: 'Home Team 1 -3.5', reason: 'form' },
                { row: 'R43', event_id: fixture.events[6]!, side: 'Home Team 6 -3.5', reason: 'form' },
            ],
            targetGameIds: fixture.events,
            summaryText: 'Total Proposed Picks To Audit: 2\n- [Quant Proposer] Proposed 2 leg(s): R3 Home Team 1 -3.5 | R43 Home Team 6 -3.5',
            proposerReports: [{
                seat: 'a1',
                role: 'Quant Proposer',
                summary: 'Quant likes R3 and R43.',
                analysis: 'Short reasoning.',
                picks: [
                    { row: 'R3', event_id: fixture.events[1]!, side: 'Home Team 1 -3.5', reason: 'form' },
                    { row: 'R43', event_id: fixture.events[6]!, side: 'Home Team 6 -3.5', reason: 'form' },
                ],
                scorecards: [],
                toolEvidenceItems: [],
            }],
            knownGaps: [],
        });
        expect(res.scorecard).toBeTruthy();
        const compactEvent = context.events.find(
            (e: any) => e.action === 'Critic Prompt Compacted for Provider Budget' && e.output?.systemSwapped === true
        ) as any;
        expect(compactEvent).toBeTruthy();
        expect(compactEvent.output.fits).toBe(true);
        expect(compactEvent.output.systemSwapped).toBe(true);
        expect(capturedCalls.length).toBeGreaterThan(1);
        for (const call of capturedCalls) {
            expect([
                COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION,
                COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION
            ]).toContain(call.system);
            expect(call.system.length + call.prompt.length).toBeLessThanOrEqual(seatBudget(call.provider).maxPromptChars);
            const callTokens = TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`);
            expect(callTokens).toBeLessThanOrEqual(getCriticPromptLimitInfo(call.provider).maxInputTokens!);
        }
        const allPrompts = capturedCalls.map(c => c.prompt).join('\n');
        for (const eventId of fixture.events) {
            expect(allPrompts).toContain(eventId);
        }
    }, 15000);

    it('keeps the shadow enumerated verdict system, task rows, and contract under OpenRouter compaction and sends strict schema', async () => {
        const rows = ['R23', 'R47', 'R95', 'R114', 'R115', 'R128'];
        const schema = buildCriticVerdictResponseSchema(rows);
        const calls: Array<{ system: string; prompt: string; config: any; modelName: string }> = [];
        ProviderRegistry.register({
            providerName: 'openrouter',
            async call(opts: any) {
                calls.push({
                    system: opts.systemInstruction || '',
                    prompt: opts.prompt || '',
                    config: opts.config || {},
                    modelName: opts.modelName,
                });
                return JSON.stringify({
                    seat: 'critic',
                    verdicts: rows.map(row => ({ row, verdict: 'approve', note: 'clean leg' })),
                });
            },
        } as any);
        const critic = new Agent('Risk Critic', 'nvidia/nemotron-3.5-lightning:free', 'openrouter', 'sk-or-test');
        critic.id = 'critic';
        const taskLines = rows.map((row, index) =>
            `${index + 1}. row: ${row} | market: spread | side: Home | label: SPR HOME -2.5(-110) | analyst reason: a1: form edge`
        ).join('\n');
        const filler = Array.from({ length: 450 }, () =>
            'event_id=nba-1 | sport=basketball_nba | Away @ Home | rows=R1:SPR HOME -2.5(-110)'
        ).join('\n');
        const prompt = [
            'Task:\n<user_task>\nAudit the slate\n</user_task>',
            `Game Slate:\n${filler}`,
            `Critic task — exact cited rows (enumerated by the server; return one verdict per row in this exact order):\n${taskLines}`,
            'Audit each enumerated row against the full board and the analyst reasons above. Pick one verdict per row.',
            'CRITIC VERDICT OUTPUT FORMAT (this overrides any other output format):\nReply with ONE JSON object and nothing else:\n' +
                `{\"seat\":\"critic\",\"verdicts\":[${rows.map(row => `{\"row\":\"${row}\",\"verdict\":\"approve\",\"note\":\"max 120 chars\"}`).join(',')}]}\n` +
                `Rules:\n- verdicts MUST contain exactly ${rows.length} entries: the rows ${rows.join(', ')}, in the exact same order.\nJSON only.`,
        ].join('\n\n');
        expect(prompt.length).toBeGreaterThan(22000);
        const captures: any[] = [];
        critic.setSystemInstruction(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
        const context = new SwarmContext();
        const result = await critic.run(prompt, context, {
            responseMimeType: 'application/json',
            responseJsonSchema: schema,
            strictJsonSchema: true,
            bypassCache: true,
            groqMode: 'chat',
            maxTokens: 2000,
            onProviderRequest: (capture: any) => captures.push(capture),
        } as any);

        expect(result).toBeTruthy();
        expect(calls.length).toBeGreaterThanOrEqual(1);
        const call = calls[calls.length - 1]!;
        expect(call.modelName).toBe('nvidia/nemotron-3.5-lightning:free');
        expect(call.system).toBe(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
        expect(call.system).not.toBe(COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION);
        expect(call.prompt).toContain('Critic task — exact cited rows');
        for (const row of rows) expect(call.prompt).toContain(`row: ${row}`);
        expect(call.prompt).toContain(
            `verdicts MUST contain exactly ${rows.length} entries: the rows ${rows.join(', ')}, in the exact same order.`
        );
        expect(call.prompt).toContain('CRITIC VERDICT OUTPUT FORMAT');
        expect(call.prompt).not.toMatch(/(?:^|\n)OUTPUT FORMAT \(this overrides any other output format\)/);
        expect(call.config.strictJsonSchema).toBe(true);
        expect(call.config.responseJsonSchema).toEqual(schema);

        const capture = captures[captures.length - 1]!;
        expect(capture.source).toBe('agent');
        expect(capture.model).toBe('nvidia/nemotron-3.5-lightning:free');
        expect(capture.systemPrompt).toBe(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
        expect(capture.userPrompt).toContain('Critic task — exact cited rows');
        expect(capture.responseFormat).toEqual({
            type: 'json_schema',
            json_schema: { name: 'swarm_response', strict: true, schema },
        });
        const compactEvent = context.events.find(
            (e: any) => e.action === 'Critic Prompt Compacted for Provider Budget'
        ) as any;
        expect(compactEvent).toBeTruthy();
        expect(compactEvent.output.systemSwapped).toBe(false);
        expect(compactEvent.output.fits).toBe(true);
    }, 15000);
});
