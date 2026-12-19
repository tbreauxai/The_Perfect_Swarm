import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import {
    TEST_CHALLENGER_TARGET_ENV,
    resolveTestChallengerOverride,
    TWO_SEAT_GEMINI_BACKUP_MODEL,
    TWO_SEAT_GEMINI_MAIN_MODEL,
    TWO_SEAT_PRODUCER_MODEL,
    TWO_SEAT_PRODUCER_CHAIN,
    TWO_SEAT_CHALLENGER_MODEL,
    TWO_SEAT_CHALLENGER_CHAIN,
    TWO_SEAT_CHALLENGER_ROLE,
    TWO_SEAT_PRODUCER_ROLE,
    TWO_SEAT_CHALLENGER_ID,
    TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS,
    executeTwoSeatGeminiPair,
    executeTwoSeatProducerChallenger,
    getTwoSeatAgentConfig,
    isTwoSeatProfileMode,
    resolveTwoSeatChallengerAgent,
    resolveTwoSeatGeminiPairAgent,
    resolveTwoSeatProducerAgent
} from './twoSeatProfiles.ts';

const BOARD = [
    '=== COMPACT SLATE ===',
    'event_id=nba-1 | sport=nba | Celtics @ Knicks | commence=2026-12-19T00:00Z | rows=R1:ML Celtics(-120),R2:ML Knicks(+100),R3:SPR Celtics -1.5(-110),R4:SPR Knicks +1.5(-110),R5:TOT O 215.5(-110),R6:TOT U 215.5(-110)',
    'event_id=nba-2 | sport=nba | Lakers @ Suns | commence=2026-12-19T02:00Z | rows=R7:ML Lakers(+130),R8:ML Suns(-150),R9:SPR Lakers +2.5(-110),R10:SPR Suns -2.5(-110),R11:TOT O 225.5(-110),R12:TOT U 225.5(-110)'
].join('\n');

const ENTRIES: UnifiedGameDossierEntry[] = [
    {
        eventId: 'nba-1',
        matchup: 'Celtics @ Knicks',
        sport: 'nba',
        rows: 'R1:ML Celtics(-120), R2:ML Knicks(+100), R3:SPR Celtics -1.5(-110)',
        fundamentals:
            'Home (NYK): W-L 5-5 | PF/PA 105.1 / 107.2 | Net Margin -1.2 | Season 10-9 (5-5 Home, Diff -1.2) | L5: 2-3 | Away (BOS): W-L 8-2 | PF/PA 112.0 / 105.9 | Net Margin 7.4 | Season 18-5 (8-2 Away, Diff +7.4) | L5: 4-1',
        injuries:
            'Summary: New York Knicks (0 OUT, 1 Q) vs Boston Celtics (0 OUT, 0 Q) | Health Balance: away_advantage',
        market: 'Open: home New York Knicks -1.5 -> Current: home New York Knicks -1.5 | Steam: neutral | Divergence: none',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 8.6
    },
    {
        eventId: 'nba-2',
        matchup: 'Lakers @ Suns',
        sport: 'nba',
        rows: 'R7:ML Lakers(+130), R8:ML Suns(-150)',
        fundamentals:
            'Home (PHX): W-L 6-4 | Net Margin 2.1 | Season 13-8 (6-4 Home, Diff +2.1) | L5: 3-2 | Away (LAL): W-L 4-6 | Net Margin -3.0 | Season 9-12 (4-6 Away, Diff -3.0) | L5: 2-3',
        injuries: 'Summary: Phoenix Suns (0 OUT, 0 Q) vs Los Angeles Lakers (0 OUT, 0 Q) | Health Balance: symmetric',
        market: 'Open: home Phoenix Suns -2.5 -> Current: home Phoenix Suns -2.5 | Steam: neutral | Divergence: none',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: -5.1
    }
];

const MOVED_ENTRIES: UnifiedGameDossierEntry[] = ENTRIES.map((entry) =>
    entry.eventId === 'nba-1'
        ? {
              ...entry,
              market: 'Open: home New York Knicks -1.5 -> Current: home New York Knicks -2.5 | Steam: TOWARD home New York Knicks | Divergence: none',
              hasDirectionalSteam: true
          }
        : entry
);

const PICK_R1 = {
    row: 'R1',
    eventId: 'nba-1',
    side: 'Boston Celtics ML',
    pick: 'Boston Celtics ML (-120)',
    market: 'moneyline',
    confidence: 0.63,
    reason: 'Boston is 8-2 overall with a +7.4 net margin, while New York is 5-5 overall; the line is flat at -1.5.',
    reasons: ['Boston overall 8-2, net +7.4', 'New York overall 5-5, net -1.2'],
    reasonSource: 'Fundamentals|R1'
};

function producerJson() {
    return JSON.stringify({
        ui_title: 'Two-Seat Producer Pick',
        summary: 'Boston is the strongest side on the board.',
        analysis: 'Boston has the better record and net margin.',
        picks: [PICK_R1],
        wageringPass: false,
        pass: false,
        criticApproved: true,
        status: 'ok'
    });
}

    beforeEach(() => {
        globalProviderLimiter.reset();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

describe('two-seat test profiles', () => {
    it('parses both test flags and keeps default off', () => {
        expect(isTwoSeatProfileMode({}, {})).toBeNull();
        expect(isTwoSeatProfileMode({ twoSeatProfile: 'gemini-pair' }, {})).toBe('gemini-pair');
        expect(isTwoSeatProfileMode({}, { twoSeatProfile: 'producer-challenger' })).toBe('producer-challenger');
        expect(isTwoSeatProfileMode({ twoSeatProfile: 'bogus' }, {})).toBeNull();
        expect(getTwoSeatAgentConfig('gemini-pair').model).toBe(TWO_SEAT_GEMINI_MAIN_MODEL);
        expect(getTwoSeatAgentConfig('producer-challenger')).toMatchObject({
            provider: 'nvidia',
            model: TWO_SEAT_PRODUCER_MODEL
        });
    });

    it('configures Gemini main (non-lite) with the working Flash backup in order', () => {
        const resolved = resolveTwoSeatGeminiPairAgent({ geminiApiKey: 'test-gemini-key' });
        expect(TWO_SEAT_GEMINI_MAIN_MODEL).toBe('gemini-3.8-flash');
        expect(TWO_SEAT_GEMINI_MAIN_MODEL).not.toMatch(/lite/i);
        expect(resolved.agent.provider).toBe('gemini');
        expect(resolved.agent.modelName).toBe(TWO_SEAT_GEMINI_MAIN_MODEL);
        expect(resolved.agent.preserveFallbackOrder).toBe(true);
        expect(resolved.agent.getFallbacks()).toEqual([
            expect.objectContaining({
                provider: 'gemini',
                modelName: TWO_SEAT_GEMINI_BACKUP_MODEL,
                apiKey: 'test-gemini-key'
            })
        ]);
    });

    it('records Gemini main timeout and backup failover per seat', async () => {
        const calls: string[] = [];
        vi.spyOn(ProviderRegistry, 'get').mockReturnValue({
            providerName: 'gemini',
            call: vi.fn(async (options: any) => {
                calls.push(options.modelName);
                if (options.modelName === TWO_SEAT_GEMINI_MAIN_MODEL) {
                    throw new Error(`[TIMEOUT] Gemini request timed out after 60000ms.`);
                }
                return JSON.stringify({ summary: 'No play.', analysis: 'Pass.', picks: [], status: 'no_play' });
            })
        } as any);
        const headers = parseGameHeaders(BOARD);
        const context = new SwarmContext();
        const result = await executeTwoSeatGeminiPair({
            task: 'Analyze the board.',
            data: BOARD,
            headers,
            entries: ENTRIES,
            context,
            settings: { geminiApiKey: 'test-gemini-key' },
            bypassCache: true
        });
        expect(calls).toEqual([TWO_SEAT_GEMINI_MAIN_MODEL, TWO_SEAT_GEMINI_BACKUP_MODEL]);
        expect(result.finalAnalysis.twoSeat.profile).toBe('gemini-pair');
        expect(result.finalAnalysis.twoSeat.fallbackUsed).toBe(true);
        expect(result.finalAnalysis.twoSeat.actualModel).toContain(TWO_SEAT_GEMINI_BACKUP_MODEL);
        expect(result.finalAnalysis.twoSeat.seats.main.status).toBe('failed');
        expect(result.finalAnalysis.twoSeat.seats.main.timeouts).toBe(1);
        expect(result.finalAnalysis.twoSeat.seats.main.failovers).toBe(1);
        expect(result.finalAnalysis.twoSeat.seats.backup.status).toBe('ok');
        expect(result.finalAnalysis.twoSeat.seats.backup.failovers).toBe(0);
    });

    it('configures producer chain Super -> Gemini -> Groq -> Cohere -> Ultra last with thinking off and 6144 cap', async () => {
        expect(TWO_SEAT_PRODUCER_CHAIN.map((t) => `${t.provider}/${t.model}`)).toEqual([
            'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);
        const resolved = resolveTwoSeatProducerAgent({
            nvidiaApiKey: 'test-nvidia-key',
            geminiApiKey: 'test-gemini-key',
            groqApiKey: 'test-groq-key',
            cohereApiKey: 'test-cohere-key'
        });
        expect(resolved.agent.provider).toBe('nvidia');
        expect(resolved.agent.modelName).toBe(TWO_SEAT_PRODUCER_MODEL);
        expect(resolved.agent.modelName).not.toMatch(/ultra|550b/i);
        expect(resolved.chain.map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);
        expect(resolved.agent.getFallbacks().map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'gemini/gemini-3.8-flash',
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'nvidia/nvidia/nemotron-3-ultra-550b-a55b'
        ]);

        const { NvidiaAdapter } = await import('../providers/nvidia.ts');
        const adapter = new NvidiaAdapter();
        const bodies: any[] = [];
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
            bodies.push(JSON.parse(opts.body));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ choices: [{ message: { content: '{"picks":[]}' }, finish_reason: 'stop' }] })
            } as any;
        }) as any;
        await adapter.call({
            apiKey: 'nvapi-test-key',
            modelName: TWO_SEAT_PRODUCER_MODEL,
            prompt: 'Return JSON.',
            systemInstruction: 'JSON only.',
            role: 'Two-Seat Producer Manager',
            agentId: 'two-seat-producer',
            config: { responseMimeType: 'application/json', maxTokens: 6144, reasoning: { enabled: false, exclude: true } }
        });
        expect(bodies[0].chat_template_kwargs?.enable_thinking).toBe(false);
        expect(bodies[0].max_tokens).toBe(6144);
    });

    it('configures challenger chain Groq -> Cohere -> Gemini flash-lite -> OpenRouter nemotron -> Mistral and skips missing keys', () => {
        expect(TWO_SEAT_CHALLENGER_CHAIN.map((t) => `${t.provider}/${t.model}`)).toEqual([
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'gemini/gemini-3.5-flash-lite',
            'openrouter/nvidia/nemotron-3.5-lightning:free',
            'mistral/mistral-small-latest'
        ]);
        const full = resolveTwoSeatChallengerAgent({
            groqApiKey: 'test-groq-key',
            cohereApiKey: 'test-cohere-key',
            geminiApiKey: 'test-gemini-key',
            openRouterApiKey: 'test-openrouter-key',
            mistralApiKey: 'test-mistral-key'
        });
        expect(full.chain.map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            'gemini/gemini-3.5-flash-lite',
            'openrouter/nvidia/nemotron-3.5-lightning:free',
            'mistral/mistral-small-latest'
        ]);
        expect(full.agent.provider).toBe('groq');
        expect(full.agent.modelName).toBe(TWO_SEAT_CHALLENGER_MODEL);
        expect(full.agent.preserveFallbackOrder).toBe(true);
        expect(full.agent.getFallbacks().map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'cohere/command-a-03-2025',
            'gemini/gemini-3.5-flash-lite',
            'openrouter/nvidia/nemotron-3.5-lightning:free',
            'mistral/mistral-small-latest'
        ]);
        const partial = resolveTwoSeatChallengerAgent({
            groqApiKey: 'test-groq-key',
            cohereApiKey: 'test-cohere-key'
        });
        expect(partial.chain.map((c) => `${c.provider}/${c.modelName}`)).toEqual([
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025'
        ]);
        expect(partial.testOverride).toBeNull();
    });

    it('test-only challenger target override selects one explicit model and rejects invalid values', () => {
        const prev = process.env[TEST_CHALLENGER_TARGET_ENV];
        try {
            process.env[TEST_CHALLENGER_TARGET_ENV] = 'cohere:command-a-03-2025';
            expect(resolveTestChallengerOverride()).toEqual({ provider: 'cohere', model: 'command-a-03-2025' });
            const resolved = resolveTwoSeatChallengerAgent({
                groqApiKey: 'test-groq-key',
                cohereApiKey: 'test-cohere-key',
                geminiApiKey: 'test-gemini-key',
                openRouterApiKey: 'test-openrouter-key',
                mistralApiKey: 'test-mistral-key'
            });
            expect(resolved.chain.map((c) => `${c.provider}/${c.modelName}`)).toEqual(['cohere/command-a-03-2025']);
            expect(resolved.agent.provider).toBe('cohere');
            expect(resolved.agent.modelName).toBe('command-a-03-2025');
            expect(resolved.agent.getFallbacks()).toEqual([]);
            expect(resolved.testOverride).toEqual({ provider: 'cohere', model: 'command-a-03-2025' });

            process.env[TEST_CHALLENGER_TARGET_ENV] = 'openrouter:nvidia/nemotron-3.5-lightning:free';
            expect(resolveTestChallengerOverride()).toEqual({
                provider: 'openrouter',
                model: 'nvidia/nemotron-3.5-lightning:free'
            });

            process.env[TEST_CHALLENGER_TARGET_ENV] = 'groq:openai/gpt-oss-120b';
            expect(resolveTestChallengerOverride()).toBeNull();
            process.env[TEST_CHALLENGER_TARGET_ENV] = 'not-a-target';
            expect(resolveTestChallengerOverride()).toBeNull();
        } finally {
            if (prev === undefined) delete process.env[TEST_CHALLENGER_TARGET_ENV];
            else process.env[TEST_CHALLENGER_TARGET_ENV] = prev;
        }
    });

    it('producer + challenger: challenger sees full board and picks, flags R1, producer keeps with answer, 1 Groq request', async () => {
        const nvidiaCalls: any[] = [];
        const groqCalls: any[] = [];
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => {
            if (provider === 'groq') {
                return {
                    providerName: 'groq',
                    call: vi.fn(async (options: any) => {
                        groqCalls.push(options);
                        return JSON.stringify({
                            flaws: [
                                {
                                    row: 'R1',
                                    flaw_type: 'misquoted_stat',
                                    detail: 'Check Boston 8-2 vs New York 5-5 overall before finalizing.'
                                }
                            ]
                        });
                    })
                } as any;
            }
            return {
                providerName: 'nvidia',
                call: vi.fn(async (options: any) => {
                    nvidiaCalls.push(options);
                    if (nvidiaCalls.length === 1) return producerJson();
                    return JSON.stringify({
                        ui_title: 'Two-Seat Producer Pick',
                        summary: 'Boston stays after challenger review.',
                        analysis: 'Producer answered the challenger and kept the accurate form read.',
                        decisions: [
                            {
                                row: 'R1',
                                action: 'keep',
                                answer: 'Dossier confirms Boston is 8-2 overall vs New York 5-5 overall; pick stays.'
                            }
                        ],
                        picks: [PICK_R1],
                        wageringPass: false,
                        pass: false,
                        criticApproved: true,
                        status: 'ok'
                    });
                })
            } as any;
        });

        const headers = parseGameHeaders(BOARD);
        const context = new SwarmContext();
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: BOARD,
            headers,
            entries: ENTRIES,
            context,
            settings: { nvidiaApiKey: 'test-nvidia-key', groqApiKey: 'test-groq-key' },
            bypassCache: true
        });

        expect(nvidiaCalls).toHaveLength(2);
        expect(nvidiaCalls[0].role).toBe('Two-Seat Producer Manager');
        expect(nvidiaCalls[0].config?.maxTokens).toBe(6144);
        expect(nvidiaCalls[0].config?.reasoning?.enabled).toBe(false);
        expect(nvidiaCalls[0].prompt).toContain('nba-1');
        expect(nvidiaCalls[0].prompt).toContain('nba-2');

        expect(groqCalls).toHaveLength(1);
        expect(groqCalls[0].modelName).toBe(TWO_SEAT_CHALLENGER_MODEL);
        expect(groqCalls[0].config?.groqMode).toBe('chat');
        expect(groqCalls[0].config?.maxTokens).toBe(TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS);
        expect(groqCalls[0].config?.maxTokensCap).toBe(TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS);
        expect(groqCalls[0].prompt).toContain('Boston Celtics ML (-120)');
        expect(groqCalls[0].prompt).toContain('nba-1');
        expect(groqCalls[0].prompt).toContain('nba-2');

        expect(nvidiaCalls[1].prompt).toContain('misquoted_stat');
        expect(result.finalAnalysis.picks).toHaveLength(1);
        expect(result.finalAnalysis.picks[0].row).toBe('R1');
        const twoSeat = result.finalAnalysis.twoSeat;
        expect(twoSeat.profile).toBe('producer-challenger');
        expect(twoSeat.seats.producer.thinking).toBe('off');
        expect(twoSeat.seats.producer.maxOutputTokens).toBe(6144);
        expect(twoSeat.seats.challenger.picks).toBe(false);
        expect(twoSeat.seats.challenger.called).toBe(true);
        expect(twoSeat.seats.challenger.groqRequestCount).toBe(1);
        expect(twoSeat.challengerGroqRequestCount).toBe(1);
        expect(twoSeat.challengerFlagCount).toBe(1);
        expect(twoSeat.challengerFlaggedRows).toEqual(['R1']);
        expect(twoSeat.decisions).toEqual([
            expect.objectContaining({
                row: 'R1',
                action: 'keep',
                answer: expect.stringContaining('Dossier confirms Boston')
            })
        ]);
        expect(context.events.some((e) => e.action === 'Two-Seat Challenger Review')).toBe(true);
        expect(context.events.some((e) => e.action === 'Two-Seat Producer Revision')).toBe(true);
    });

    it('producer can drop the flagged pick; challenger flags are recorded but no veto', async () => {
        const groqCalls: any[] = [];
        let nvidiaCount = 0;
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => {
            if (provider === 'groq') {
                return {
                    providerName: 'groq',
                    call: vi.fn(async (options: any) => {
                        groqCalls.push(options);
                        return JSON.stringify({
                            flaws: [{ row: 'R1', flaw_type: 'wrong_side_vs_line_move', detail: 'Line moved from -1.5 to -2.5 toward New York, against Boston.' }]
                        });
                    })
                } as any;
            }
            return {
                providerName: 'nvidia',
                call: vi.fn(async () => {
                    nvidiaCount++;
                    if (nvidiaCount === 1) return producerJson();
                    return JSON.stringify({
                        ui_title: 'Two-Seat Producer Pick',
                        summary: 'No play after challenger review.',
                        analysis: 'Producer dropped R1.',
                        decisions: [{ row: 'R1', action: 'drop', answer: 'Line move and form risk make this a pass.' }],
                        picks: [],
                        wageringPass: true,
                        pass: true,
                        criticApproved: false,
                        status: 'no_play'
                    });
                })
            } as any;
        });
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: MOVED_ENTRIES,
            context: new SwarmContext(),
            settings: { nvidiaApiKey: 'test-nvidia-key', groqApiKey: 'test-groq-key' },
            bypassCache: true
        });
        expect(groqCalls).toHaveLength(1);
        expect(groqCalls[0].prompt).toContain('line -1.5->-2.5');
        expect(result.finalAnalysis.picks).toEqual([]);
        expect(result.finalAnalysis.status).toBe('no_play');
        expect(result.finalAnalysis.twoSeat.picksBeforeChallenger).toBe(1);
        expect(result.finalAnalysis.twoSeat.picksAfterChallenger).toBe(0);
        expect(result.finalAnalysis.twoSeat.decisions[0]).toMatchObject({ row: 'R1', action: 'drop' });
        expect(result.finalAnalysis.summary).toContain('No play');
    });

    it('keeps challenger prompt under the Groq 18k cap while including all 37 games', async () => {
        const headers: any[] = [];
        const entries: UnifiedGameDossierEntry[] = [];
        const lines = ['=== COMPACT SLATE ==='];
        for (let i = 1; i <= 37; i++) {
            const id = `mens-college-basketball-${900000 + i}`;
            lines.push(
                `event_id=${id} | sport=basketball_ncaab | Team ${i} Away @ Team ${i} Home | commence=2026-12-19T18:00Z | rows=R${i * 2 - 1}:ML Team ${i} Away(+120),R${i * 2}:ML Team ${i} Home(-140),R${i * 2 + 1}:SPR Team ${i} Away +3.5(-110),R${i * 2 + 2}:SPR Team ${i} Home -3.5(-110),R${i * 2 + 3}:TOT O 145.5(-110),R${i * 2 + 4}:TOT U 145.5(-110)`
            );
            headers.push({
                eventId: id,
                sport: 'basketball_ncaab',
                away: `Team ${i} Away`,
                home: `Team ${i} Home`,
                commence: '2026-12-19T18:00Z',
                options: [
                    { id: `R${i * 2 - 1}`, text: `ML Team ${i} Away(+120)` },
                    { id: `R${i * 2}`, text: `ML Team ${i} Home(-140)` }
                ]
            });
            entries.push({
                eventId: id,
                matchup: `Team ${i} Away @ Team ${i} Home`,
                sport: 'basketball_ncaab',
                rows: `R${i * 2 - 1}:ML Team ${i} Away(+120) | R${i * 2}:ML Team ${i} Home(-140)`,
                fundamentals:
                    `Home (H${i}): W-L 6-4 | PF/PA 75.1 / 72.2 | Net Margin 2.9 | Season 12-8 (6-4 Home, Diff +2.9) | L5: 3-2 | Away (A${i}): W-L 4-6 | PF/PA 71.2 / 74.4 | Net Margin -3.2 | Season 8-12 (4-6 Away, Diff -3.2) | L5: 2-3`,
                injuries:
                    `Summary: Team ${i} Home (1 OUT [impact 1.5: Player One], 0 Q) vs Team ${i} Away (0 OUT, 1 Q) | Health Balance: symmetric`,
                market:
                    'Open: home Team Home -3.5 -> Current: home Team Home -3.5 | Steam: neutral | Divergence: none',
                hasDirectionalSteam: false,
                outCountDiff: 1,
                netMarginGap: 6.1
            });
        }
        const boardData = lines.join('\n');
        const parsedHeaders = parseGameHeaders(boardData);
        expect(parsedHeaders).toHaveLength(37);
        let groqPrompt = '';
        let nvidiaCount = 0;
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => {
            if (provider === 'groq') {
                return {
                    providerName: 'groq',
                    call: vi.fn(async (options: any) => {
                        groqPrompt = options.prompt;
                        return JSON.stringify({ flaws: [] });
                    })
                } as any;
            }
            return {
                providerName: 'nvidia',
                call: vi.fn(async () => {
                    nvidiaCount++;
                    return JSON.stringify({
                        ui_title: 'Two-Seat Producer Pick',
                        summary: 'Team 1 Home is the pick.',
                        analysis: 'Home side has better form.',
                        picks: [
                            {
                                row: 'R2',
                                eventId: 'mens-college-basketball-900001',
                                side: 'Team 1 Home ML',
                                pick: 'Team 1 Home ML (-140)',
                                market: 'moneyline',
                                confidence: 0.6,
                                reason: 'Team 1 Home is 6-4 overall with +2.9 net margin; line is flat at -3.5.',
                                reasons: ['Home 6-4 overall']
                            }
                        ],
                        wageringPass: false,
                        pass: false,
                        criticApproved: true,
                        status: 'ok'
                    });
                })
            } as any;
        });
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: boardData,
            headers: parsedHeaders,
            entries,
            context: new SwarmContext(),
            settings: { nvidiaApiKey: 'test-nvidia-key', groqApiKey: 'test-groq-key' },
            bypassCache: true
        });
        expect(nvidiaCount).toBe(1); // no flaws => no producer revision call
        expect(groqPrompt.length).toBeGreaterThan(0);
        expect(result.finalAnalysis.twoSeat.seats.challenger.error).toBeNull();
        expect(groqPrompt.length).toBeLessThanOrEqual(18_000);
        for (const h of parsedHeaders) expect(groqPrompt).toContain(h.eventId);
        expect(result.finalAnalysis.twoSeat.challengerFlagCount).toBe(0);
        expect(result.finalAnalysis.twoSeat.decisions[0]).toMatchObject({ row: 'R2', action: 'keep' });
    });

    it('challenger steps down on Groq 429 to Cohere and still produces keep/change/drop decisions', async () => {
        const board3 = `${BOARD}\nevent_id=nba-3 | sport=nba | Heat @ Bulls | commence=2026-12-19T03:00Z | rows=R13:ML Heat(+110),R14:ML Bulls(-130)`;
        const entries3: UnifiedGameDossierEntry[] = [
            ...ENTRIES,
            {
                eventId: 'nba-3',
                matchup: 'Heat @ Bulls',
                sport: 'nba',
                rows: 'R13:ML Heat(+110), R14:ML Bulls(-130)',
                fundamentals:
                    'Home (CHI): W-L 7-3 | PF/PA 110.2 / 106.0 | Net Margin 4.2 | Season 14-6 (7-3 Home, Diff +4.2) | L5: 4-1 | Away (MIA): W-L 4-6 | PF/PA 104.8 / 106.3 | Net Margin -1.5 | Season 9-11 (4-6 Away, Diff -1.5) | L5: 2-3',
                injuries: 'Summary: Chicago Bulls (0 OUT, 0 Q) vs Miami Heat (0 OUT, 0 Q) | Health Balance: symmetric',
                market: 'Open: home Chicago Bulls -2.0 -> Current: home Chicago Bulls -2.0 | Steam: neutral | Divergence: none',
                hasDirectionalSteam: false,
                outCountDiff: 0,
                netMarginGap: 5.7
            }
        ];
        const pickR8 = {
            row: 'R8',
            eventId: 'nba-2',
            side: 'Phoenix Suns ML',
            pick: 'Phoenix Suns ML (-150)',
            market: 'moneyline',
            confidence: 0.59,
            reason: 'Suns are 6-4 overall with a +2.1 net margin, while Lakers are 4-6 overall; line is flat at -2.5.',
            reasons: ['Suns overall 6-4, net +2.1'],
            reasonSource: 'Fundamentals|R8'
        };
        const pickR14 = {
            row: 'R14',
            eventId: 'nba-3',
            side: 'Chicago Bulls ML',
            pick: 'Chicago Bulls ML (-130)',
            market: 'moneyline',
            confidence: 0.62,
            reason: 'Bulls are 7-3 overall with a +4.2 net margin, while Heat are 4-6 overall; line is flat at -2.0.',
            reasons: ['Bulls overall 7-3, net +4.2'],
            reasonSource: 'Fundamentals|R14'
        };
        const producer3Json = JSON.stringify({
            ui_title: 'Two-Seat Producer Pick',
            summary: 'Three sides qualify on the board.',
            analysis: 'Each pick has better form and net margin.',
            picks: [PICK_R1, pickR8, pickR14],
            wageringPass: false,
            pass: false,
            criticApproved: true,
            status: 'ok'
        });
        const revisionJson = JSON.stringify({
            ui_title: 'Two-Seat Producer Pick',
            summary: 'Producer kept R1, changed R8, dropped R14.',
            analysis: 'Answered all three challenger flags.',
            decisions: [
                { row: 'R1', action: 'keep', answer: 'Dossier confirms Boston is 8-2 overall; pick stays.' },
                { row: 'R8', action: 'change', answer: 'Suns line-move note addressed; adjusted the pick reason.' },
                { row: 'R14', action: 'drop', answer: 'Heat road-form risk makes this a pass.' }
            ],
            picks: [
                PICK_R1,
                {
                    ...pickR8,
                    confidence: 0.66,
                    reason: 'Suns are 6-4 overall with a +2.1 net margin; adjusted after challenger line-move note.'
                }
            ],
            wageringPass: false,
            pass: false,
            criticApproved: true,
            status: 'ok'
        });
        const calls: Array<{ provider: string; model: string; maxTokens?: number; strictMaxTokens?: boolean; maxTokensCap?: number }> = [];
        let nvidiaCount = 0;
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => ({
            providerName: provider,
            call: vi.fn(async (options: any) => {
                calls.push({
                    provider,
                    model: options.modelName,
                    maxTokens: options.config?.maxTokens,
                    strictMaxTokens: options.config?.strictMaxTokens,
                    maxTokensCap: options.config?.maxTokensCap
                });
                if (provider === 'nvidia') {
                    nvidiaCount += 1;
                    return nvidiaCount === 1 ? producer3Json : revisionJson;
                }
                if (provider === 'groq') {
                    throw new Error('[RATE_LIMIT_429] Groq API rate limit exceeded: requests-per-day (RPD) limit exhausted');
                }
                if (provider === 'cohere') {
                    return JSON.stringify({
                        flaws: [
                            { row: 'R1', flaw_type: 'misquoted_stat', detail: 'Double-check Boston overall record.' },
                            { row: 'R8', flaw_type: 'line_move_ignored', detail: 'Check Suns line movement.' },
                            { row: 'R14', flaw_type: 'risk_missing', detail: 'Heat road form is not addressed.' }
                        ]
                    });
                }
                throw new Error(`unexpected provider ${provider}`);
            })
        }) as any);

        const context = new SwarmContext();
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: board3,
            headers: parseGameHeaders(board3),
            entries: entries3,
            context,
            settings: {
                nvidiaApiKey: 'test-nvidia-key',
                groqApiKey: 'test-groq-key',
                cohereApiKey: 'test-cohere-key'
            },
            bypassCache: true
        });

        expect(calls.map((c) => `${c.provider}/${c.model}`)).toEqual([
            `nvidia/${TWO_SEAT_PRODUCER_MODEL}`,
            'groq/openai/gpt-oss-120b',
            'cohere/command-a-03-2025',
            `nvidia/${TWO_SEAT_PRODUCER_MODEL}`
        ]);
        expect(calls.filter((c) => c.provider === 'groq')).toHaveLength(1);
        expect(calls.filter((c) => c.provider === 'cohere')).toHaveLength(1);
        const cohereCall = calls.find((c) => c.provider === 'cohere');
        expect(cohereCall?.maxTokens).toBe(TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS);
        expect(cohereCall?.maxTokensCap).toBe(TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS);
        expect(cohereCall?.strictMaxTokens).toBe(true);

        const twoSeat = result.finalAnalysis.twoSeat;
        expect(twoSeat.seats.challenger.actualProvider).toBe('cohere');
        expect(twoSeat.seats.challenger.actualModel).toBe('command-a-03-2025');
        expect(twoSeat.seats.challenger.servedBy).toBe('cohere / command-a-03-2025');
        expect(twoSeat.seats.challenger.fallbackUsed).toBe(true);
        expect(twoSeat.seats.challenger.providerAttempts).toEqual({ groq: 1, cohere: 1 });
        expect(twoSeat.seats.challenger.groqRequestCount).toBe(1);
        expect(twoSeat.challengerGroqRequestCount).toBe(1);
        expect(twoSeat.challengerFlagCount).toBe(3);
        expect(twoSeat.challengerFlaggedRows).toEqual(['R1', 'R8', 'R14']);
        expect(twoSeat.challengerActualProvider).toBe('cohere');
        expect(twoSeat.challengerActualModel).toBe('command-a-03-2025');
        expect(twoSeat.challengerFallbackUsed).toBe(true);
        expect(twoSeat.decisions.map((d: any) => ({ row: d.row, action: d.action }))).toEqual([
            { row: 'R1', action: 'keep' },
            { row: 'R8', action: 'change' },
            { row: 'R14', action: 'drop' }
        ]);
        expect(twoSeat.seats.producer.actualProvider).toBe('nvidia');
        expect(twoSeat.seats.producer.servedModel).toBe(TWO_SEAT_PRODUCER_MODEL);
        expect(twoSeat.seats.challenger.producerRevisionProvider).toBe('nvidia');
        expect(context.events.some((e) => e.action === 'Two-Seat Challenger Review' && /cohere/.test(String(e.modelName || '')))).toBe(true);
        expect(context.events.some((e) => e.action === 'Provider Failover Triggered' && /groq/.test(String(e.modelName || '')))).toBe(true);
    });

    it('does not flag wrong_side_vs_line_move when the stored line is flat', async () => {
        const groqCalls: any[] = [];
        let nvidiaCalls = 0;
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => {
            if (provider === 'groq') {
                return {
                    providerName: 'groq',
                    call: vi.fn(async (options: any) => {
                        groqCalls.push(options);
                        return JSON.stringify({
                            flaws: [
                                {
                                    row: 'R1',
                                    flaw_type: 'wrong_side_vs_line_move',
                                    detail: 'Line moved from -1.5 to -1.5 against Boston.'
                                }
                            ]
                        });
                    })
                } as any;
            }
            return {
                providerName: 'nvidia',
                call: vi.fn(async () => {
                    nvidiaCalls += 1;
                    return producerJson();
                })
            } as any;
        });
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: ENTRIES,
            context: new SwarmContext(),
            settings: { nvidiaApiKey: 'test-nvidia-key', groqApiKey: 'test-groq-key' },
            bypassCache: true
        });
        const twoSeat = result.finalAnalysis.twoSeat;
        expect(groqCalls).toHaveLength(1);
        expect(groqCalls[0].prompt).toContain('line flat');
        expect(groqCalls[0].systemInstruction).toContain('flat or unchanged line');
        expect(twoSeat.challengerFlagCount).toBe(0);
        expect(twoSeat.challengerFlaggedRows).toEqual([]);
        expect(twoSeat.seats.challenger.flaws).toEqual([]);
        expect(twoSeat.decisions).toEqual([
            expect.objectContaining({
                row: 'R1',
                action: 'keep',
                answer: expect.stringContaining('no concrete flaws')
            })
        ]);
        expect(nvidiaCalls).toBe(1); // no retained flag -> no producer revision
    });

    it('drops a line-move flag on a real move when the detail omits before/after numbers', async () => {
        let nvidiaCalls = 0;
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => {
            if (provider === 'groq') {
                return {
                    providerName: 'groq',
                    call: vi.fn(async () =>
                        JSON.stringify({
                            flaws: [
                                {
                                    row: 'R1',
                                    flaw_type: 'wrong_side_vs_line_move',
                                    detail: 'Line moved against Boston.'
                                }
                            ]
                        })
                    )
                } as any;
            }
            return {
                providerName: 'nvidia',
                call: vi.fn(async () => {
                    nvidiaCalls += 1;
                    return producerJson();
                })
            } as any;
        });
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: MOVED_ENTRIES,
            context: new SwarmContext(),
            settings: { nvidiaApiKey: 'test-nvidia-key', groqApiKey: 'test-groq-key' },
            bypassCache: true
        });
        expect(result.finalAnalysis.twoSeat.challengerFlagCount).toBe(0);
        expect(result.finalAnalysis.twoSeat.decisions[0]).toMatchObject({ row: 'R1', action: 'keep' });
        expect(nvidiaCalls).toBe(1);
    });

    it('producer completes via Cohere when Super returns 502 and Gemini times out', async () => {
        const calls: Array<{ provider: string; model: string; role?: string }> = [];
        vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: any) => ({
            providerName: provider,
            call: vi.fn(async (options: any) => {
                calls.push({ provider, model: options.modelName, role: options.role });
                if (provider === 'nvidia') throw new Error('[SERVER_ERROR_502] NVIDIA: Bad Gateway');
                if (provider === 'gemini') throw new Error('[TIMEOUT] Gemini request timed out after 75000ms.');
                if (provider === 'cohere') {
                    if (options.role === TWO_SEAT_PRODUCER_ROLE) return producerJson();
                    if (options.role === TWO_SEAT_CHALLENGER_ROLE) return JSON.stringify({ flaws: [] });
                }
                throw new Error(`unexpected provider/role ${provider}/${options.role}`);
            })
        }) as any);
        const result = await executeTwoSeatProducerChallenger({
            task: 'Analyze the board.',
            data: BOARD,
            headers: parseGameHeaders(BOARD),
            entries: ENTRIES,
            context: new SwarmContext(),
            settings: {
                nvidiaApiKey: 'test-nvidia-key',
                geminiApiKey: 'test-gemini-key',
                cohereApiKey: 'test-cohere-key'
            },
            bypassCache: true
        });
        expect(calls.map((c) => `${c.provider}/${c.model}`)).toEqual([
            `nvidia/${TWO_SEAT_PRODUCER_MODEL}`,
            'gemini/gemini-3.8-flash',
            'cohere/command-a-03-2025',
            'cohere/command-a-03-2025'
        ]);
        expect(calls.some((c) => /ultra/i.test(c.model))).toBe(false);
        const twoSeat = result.finalAnalysis.twoSeat;
        expect(twoSeat.seats.producer.actualProvider).toBe('cohere');
        expect(twoSeat.seats.producer.servedModel).toBe('command-a-03-2025');
        expect(twoSeat.producerFallbackUsed).toBe(true);
        expect(twoSeat.seats.challenger.actualProvider).toBe('cohere');
        expect(twoSeat.seats.challenger.error).toBeNull();
        expect(result.finalAnalysis.picks).toHaveLength(1);
        expect(result.finalAnalysis.picks[0].row).toBe('R1');
        expect(twoSeat.decisions[0]).toMatchObject({ row: 'R1', action: 'keep' });
    });

    it('caps Gemini challenger output at 600 tokens even on Gemini 3.x', async () => {
        const { buildGeminiRequestConfig } = await import('../providers/gemini.ts');
        const cfg = buildGeminiRequestConfig('gemini-3.5-flash-lite', {
            apiKey: 'test-gemini-key',
            modelName: 'gemini-3.5-flash-lite',
            prompt: 'Return flags JSON only.',
            role: TWO_SEAT_CHALLENGER_ROLE,
            agentId: TWO_SEAT_CHALLENGER_ID,
            config: {
                responseMimeType: 'application/json',
                maxTokens: TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS,
                strictMaxTokens: true,
                thinkingConfig: { thinkingLevel: 'MINIMAL' }
            }
        });
        expect(cfg.maxOutputTokens).toBe(TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS);
        expect(cfg.strictMaxTokens).toBeUndefined();
        expect(cfg.thinkingConfig).toMatchObject({ thinkingLevel: 'MINIMAL' });
    });
});
