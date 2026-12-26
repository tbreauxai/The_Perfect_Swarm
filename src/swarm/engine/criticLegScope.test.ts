import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SwarmContext } from '../context.ts';
import { buildBlackboard, type Blackboard } from './blackboard.ts';
import { renderCriticPrompt, runScorecardCritic } from './scorecardCritic.ts';
import { renderScorecardManagerPrompt } from './scorecardManager.ts';
import {
    AFTERNOON_CRITIC_LEG_SCOPE_FLAG,
    buildCriticLegScope,
    isAfternoonCriticLegScopeActive,
    isAfternoonCriticLegScopeEnabled,
} from './criticLegScope.ts';
import { executeSwarmWorkflow } from './index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import {
    globalTokenBudgetManager,
    globalSpecialistProfiler,
    globalNodeCapacityManager,
} from '../loadBalancer.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';

const DATA = [
    'event_id=evt-1 | sport=basketball_nba | BOS Celtics @ LAL Lakers | sp -2.5 | ml -150/+130 | tot 221.5 | rows=R1:SPR BOS -2.5(-110),R2:SPR LAL +2.5(-110),R3:TOT O 221.5(-110)',
    'event_id=evt-2 | sport=basketball_nba | NYK Knicks @ MIA Heat | sp -1.5 | ml -120/+100 | tot 215.5 | rows=R4:SPR MIA -1.5(-105),R5:ML NYK(+120)',
    'event_id=evt-3 | sport=americanfootball_nfl | KC Chiefs @ BUF Bills | sp -1.5 | ml -110/-110 | tot 48.5 | rows=R6:SPR BUF -1.5(-105),R7:ML KC(+110)',
].join('\n');

const DOSSIERS = [
    {
        eventId: 'evt-1',
        matchup: 'BOS Celtics @ LAL Lakers',
        sport: 'basketball_nba',
        rows: 'R1:SPR BOS -2.5(-110) | R2:SPR LAL +2.5(-110) | R3:TOT O 221.5(-110)',
        fundamentals: 'Ratings: BOS 4th, LAL 12th. Form: BOS 7-3 L10; LAL 4-6 L10',
        injuries: 'LAL guard OUT | Health Balance: home_advantage',
        market: 'Steam: toward BOS | Line move: BOS -2.5 from -1.5',
        weather: 'dome',
        hasDirectionalSteam: true,
        outCountDiff: 0,
        netMarginGap: 8.3,
    },
    {
        eventId: 'evt-2',
        matchup: 'NYK Knicks @ MIA Heat',
        sport: 'basketball_nba',
        rows: 'R4:SPR MIA -1.5(-105) | R5:ML NYK(+120)',
        fundamentals: 'Ratings: MIA 6th, NYK 9th. Form: MIA 6-4 L10; NYK 5-5 L10',
        injuries: 'NYK forward QUESTIONABLE | Health Balance: home_advantage',
        market: 'Steam: neutral | Line move: MIA -1.5 from -1',
        weather: 'dome',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 2.1,
    },
    {
        eventId: 'evt-3',
        matchup: 'KC Chiefs @ BUF Bills',
        sport: 'americanfootball_nfl',
        rows: 'R6:SPR BUF -1.5(-105) | R7:ML KC(+110)',
        fundamentals: 'Ratings: BUF 2nd, KC 5th. Form: BUF 8-2 L10; KC 6-4 L10',
        injuries: 'KC WR OUT | Health Balance: away_advantage',
        market: 'Steam: toward KC | Line move: BUF -1.5 from -2.5',
        weather: 'Clear 32F wind 12mph',
        hasDirectionalSteam: true,
        outCountDiff: 1,
        netMarginGap: 3.4,
    },
];

const A1_CARD = {
    seat: 'a1',
    role: 'Quant Proposer',
    picks: [{ row: 'R1', note: 'BOS line value' }],
    parlay: { rows: ['R1'], targetFit: 'in' },
    edge: 2,
    key_risk: 'late injury',
    confidence: 0.6,
    status: 'ok',
};
const A2_CARD = {
    seat: 'a2',
    role: 'Market Proposer',
    picks: [{ row: 'R4', note: 'MIA home defense' }],
    parlay: { rows: ['R4'], targetFit: 'in' },
    edge: 1.8,
    key_risk: 'line move',
    confidence: 0.6,
    status: 'ok',
};

function makeBlackboard(): Blackboard {
    const cards = [A1_CARD, A2_CARD];
    return buildBlackboard({
        brief: 'Build a 2-leg parlay from the board',
        data: DATA,
        analysts: cards.map((card) => ({ id: card.seat, role: card.role })) as any,
        allAnalystReports: cards.map((card) => [{ scorecard: card, seat: card.seat, role: card.role }]),
        degraded: [],
        unifiedDossier: DOSSIERS as any,
    });
}

describe('AFTERNOON_CRITIC_LEG_SCOPE flag', () => {
    it('defaults off and turns on only for 1/true', () => {
        expect(AFTERNOON_CRITIC_LEG_SCOPE_FLAG).toBe('AFTERNOON_CRITIC_LEG_SCOPE');
        expect(isAfternoonCriticLegScopeEnabled({})).toBe(false);
        expect(isAfternoonCriticLegScopeEnabled({ [AFTERNOON_CRITIC_LEG_SCOPE_FLAG]: '0' })).toBe(false);
        expect(isAfternoonCriticLegScopeEnabled({ [AFTERNOON_CRITIC_LEG_SCOPE_FLAG]: 'false' })).toBe(false);
        expect(isAfternoonCriticLegScopeEnabled({ [AFTERNOON_CRITIC_LEG_SCOPE_FLAG]: '1' })).toBe(true);
        expect(isAfternoonCriticLegScopeEnabled({ [AFTERNOON_CRITIC_LEG_SCOPE_FLAG]: 'true' })).toBe(true);
    });

    it('is active only with both the request flag and scorecard mode', () => {
        expect(isAfternoonCriticLegScopeActive(undefined, true)).toBe(false);
        expect(isAfternoonCriticLegScopeActive({}, true)).toBe(false);
        expect(isAfternoonCriticLegScopeActive({ afternoonCriticLegScope: false }, true)).toBe(false);
        expect(isAfternoonCriticLegScopeActive({ afternoonCriticLegScope: true }, false)).toBe(false);
        expect(isAfternoonCriticLegScopeActive({ afternoonCriticLegScope: true }, true)).toBe(true);
    });
});

describe('scoped critic prompt (flag on)', () => {
    it('holds only the proposed legs with full dossier, price, and analyst reasons', () => {
        const bb = makeBlackboard();
        const scope = buildCriticLegScope(bb, bb.boardHeaders, bb.boardEntries);
        const prompt = renderCriticPrompt(bb, false, { legScope: scope });

        expect(scope.rowIds).toEqual(['R1', 'R4']);
        expect(prompt).toContain('LEG L1 | Row R1 | Game: BOS Celtics @ LAL Lakers');
        expect(prompt).toContain('LEG L2 | Row R4 | Game: NYK Knicks @ MIA Heat');
        expect(prompt).toContain('Selection: R1 | SPR BOS -2.5(-110) | Price: -110');
        expect(prompt).toContain('Analyst stated reason (a1 / Quant Proposer): BOS line value');
        expect(prompt).toContain('Analyst stated reason (a2 / Market Proposer): MIA home defense');
        expect(prompt).toContain('- Key numbers: R1 SPR BOS -2.5(-110)');
        expect(prompt).toContain('- Ratings / Form: Ratings: BOS 4th, LAL 12th. Form: BOS 7-3 L10');
        expect(prompt).toContain('- Injuries: LAL guard OUT | Health Balance: home_advantage');
        expect(prompt).toContain('- Line move / Market: Steam: toward BOS | Line move: BOS -2.5 from -1.5');
        expect(prompt).toContain('- Weather: dome');
        expect(prompt).not.toContain('KC Chiefs');
        expect(prompt).not.toContain('BUF Bills');
        expect(prompt).not.toContain('evt-3');
        expect(prompt).not.toContain('R6');
        expect(prompt).not.toContain('R7');
        expect(prompt).not.toContain('Full Board (all games');
        expect(prompt).toContain('OUTPUT FORMAT (this overrides any other output format):');
    });

    it('keeps the old full-board prompt when the flag is off', () => {
        const bb = makeBlackboard();
        const prompt = renderCriticPrompt(bb, false);
        expect(prompt).toContain('Full Board (all games; rows, prices, lines, form, injuries, and market movement):');
        expect(prompt).toContain('KC Chiefs');
        expect(prompt).toContain('R7');
        expect(prompt).toContain('R6');
        expect(prompt).toContain('BOS Celtics');
        expect(prompt).toBe(renderCriticPrompt(bb, false, {}));
    });

    it('maps critic row_risks back to each proposed leg and drops risks for other rows', async () => {
        const bb = makeBlackboard();
        let criticPrompt = '';
        const critic = {
            id: 'critic',
            role: 'Scorecard Critic',
            provider: 'openrouter',
            modelName: 'test-model',
            setSystemInstruction: vi.fn(),
            async run(prompt: string) {
                criticPrompt = prompt;
                return JSON.stringify({
                    seat: 'critic',
                    picks: [
                        { row: 'R1', note: 'clean wing' },
                        { row: 'R4', note: 'clean home defense' },
                    ],
                    edge: 1.2,
                    key_risk: 'main risks',
                    confidence: 0.6,
                    status: 'ok',
                    row_risks: [
                        { row: 'R1', key_risk: 'BOS injury risk' },
                        { row: 'R4', key_risk: 'MIA pace risk' },
                        { row: 'R7', key_risk: 'OTHER GAME RISK' },
                    ],
                });
            },
        };
        const entry: any = await runScorecardCritic({
            critic: critic as any,
            blackboard: bb,
            context: new SwarmContext(),
            bypassCache: false,
            criticPromptScope: 'proposed_legs',
        });

        expect(criticPrompt).toContain('LEG L1 | Row R1');
        expect(criticPrompt).toContain('LEG L2 | Row R4');
        expect(criticPrompt).not.toContain('KC Chiefs');
        expect(criticPrompt).not.toContain('R7');
        expect(entry.row_risks).toEqual([
            { row: 'R1', key_risk: 'BOS injury risk' },
            { row: 'R4', key_risk: 'MIA pace risk' },
        ]);
        expect(entry.row_risks.map((r: any) => r.row)).toEqual(['R1', 'R4']);
        expect(JSON.stringify(entry)).not.toContain('OTHER GAME RISK');
    });

    it('round-2 paging carries every proposed leg across pages (no truncation at boundaries)', async () => {
        const headers: string[] = [];
        const entries: any[] = [];
        const picks: any[] = [];
        const proposedRows: string[] = [];
        for (let i = 0; i < 10; i++) {
            const eventId = `evt-page-${i + 1}`;
            const rowA = `R${i * 2 + 1}`;
            const rowB = `R${i * 2 + 2}`;
            // The last header is synthetic (no R ids); its row ids live only in the entry rows.
            headers.push(
                i === 9
                    ? `event_id=${eventId} | sport=basketball_nba | Away Team ${i} @ Home Team ${i} | sp -2.5 | ml -120/+100 | tot 220.5`
                    : `event_id=${eventId} | sport=basketball_nba | Away Team ${i} @ Home Team ${i} | sp -2.5 | ml -120/+100 | tot 220.5 | rows=${rowA}:SPR Home Team ${i} -2.5(-110),${rowB}:ML Away Team ${i}(+120)`
            );
            entries.push({
                eventId,
                matchup: `Away Team ${i} @ Home Team ${i}`,
                sport: 'basketball_nba',
                rows: `${rowA}:SPR Home Team ${i} -2.5(-110) | ${rowB}:ML Away Team ${i}(+120)`,
                fundamentals: `Ratings: Home Team ${i} top 5. Form: 7-3 L10. ${'detail '.repeat(80)}`,
                injuries: `Health Balance: home_advantage ${'injury detail '.repeat(20)}`,
                market: `Steam: neutral | Line move: flat ${'market detail '.repeat(30)}`,
                weather: 'dome',
                hasDirectionalSteam: false,
                outCountDiff: 0,
                netMarginGap: 2.1,
            });
            picks.push({ row: rowA, ...(i === 9 ? {} : { event_id: eventId }), note: `edge ${i}` });
            proposedRows.push(rowA);
        }
        const card = {
            seat: 'a1',
            role: 'Quant Proposer',
            picks,
            parlay: { rows: proposedRows, targetFit: 'in' },
            edge: 2,
            key_risk: 'late injury',
            confidence: 0.6,
            status: 'ok',
        };
        const bb = buildBlackboard({
            brief: 'Audit the proposed afternoon parlay',
            data: headers.join('\n'),
            analysts: [{ id: 'a1', role: 'Quant Proposer' }] as any,
            allAnalystReports: [[{ scorecard: card, seat: 'a1', role: 'Quant Proposer' }]] as any,
            degraded: [],
            unifiedDossier: entries as any,
        });
        const prompts: string[] = [];
        const critic = {
            id: 'critic',
            role: 'Scorecard Critic',
            provider: 'groq',
            modelName: 'openai/gpt-oss-120b',
            setSystemInstruction: vi.fn(),
            async run(prompt: string) {
                prompts.push(prompt);
                const rows = [...new Set([...prompt.matchAll(/Row (R\d+)/g)].map((m) => m[1]!))];
                return JSON.stringify({
                    seat: 'critic',
                    picks: rows.slice(0, 3).map((row) => ({ row, note: 'ok' })),
                    edge: 1,
                    key_risk: 'risk',
                    confidence: 0.5,
                    status: 'ok',
                    row_risks: rows.map((row) => ({ row, key_risk: 'risk' })),
                });
            },
        };
        const entry: any = await runScorecardCritic({
            critic: critic as any,
            blackboard: bb,
            context: new SwarmContext(),
            bypassCache: false,
            criticPromptScope: 'proposed_legs',
        });
        expect(prompts.length).toBeGreaterThan(1);
        const joined = prompts.join('\n');
        for (const row of proposedRows) {
            expect(joined).toContain(`Row ${row}`);
        }
        expect(entry).toBeTruthy();
    });

    it('manager still gets the full board plus the critic risks', async () => {
        const bb = makeBlackboard();
        const critic = {
            id: 'critic',
            role: 'Scorecard Critic',
            provider: 'openrouter',
            modelName: 'test-model',
            setSystemInstruction: vi.fn(),
            async run() {
                return JSON.stringify({
                    seat: 'critic',
                    picks: [{ row: 'R1', note: 'clean' }, { row: 'R4', note: 'clean' }],
                    edge: 1.2,
                    key_risk: 'main risks',
                    confidence: 0.6,
                    status: 'ok',
                    row_risks: [
                        { row: 'R1', key_risk: 'BOS injury risk' },
                        { row: 'R4', key_risk: 'MIA pace risk' },
                    ],
                });
            },
        };
        const entry: any = await runScorecardCritic({
            critic: critic as any,
            blackboard: bb,
            context: new SwarmContext(),
            bypassCache: false,
            criticPromptScope: 'proposed_legs',
        });
        bb.critic = entry;
        const managerPrompt = renderScorecardManagerPrompt(bb);
        expect(managerPrompt).toContain('KC Chiefs');
        expect(managerPrompt).toContain('R7');
        expect(managerPrompt).toContain('BOS Celtics');
        expect(managerPrompt).toContain('BOS injury risk');
        expect(managerPrompt).toContain('MIA pace risk');
        expect(managerPrompt).toContain('Critic scorecard:');
    });
});

describe('afternoon critic leg scope end to end', () => {
    const calls: Record<string, { prompts: string[] }> = {};
    const MANAGER = {
        id: 'manager',
        role: 'Manager Node',
        provider: 'acls-manager-mock',
        apiKey: 'k',
        model: 'm',
    };
    const A1 = {
        id: 'a1',
        role: 'Quant Proposer',
        provider: 'acls-a1-mock',
        apiKey: 'k',
        model: 'm',
    };
    const A2 = {
        id: 'a2',
        role: 'Market Proposer',
        provider: 'acls-a2-mock',
        apiKey: 'k',
        model: 'm',
    };
    const CRITIC = {
        id: 'critic',
        role: 'Scorecard Critic',
        provider: 'acls-critic-mock',
        apiKey: 'k',
        model: 'm',
    };

    const track = (name: string, prompt: string) => {
        calls[name] ||= { prompts: [] };
        calls[name]!.prompts.push(prompt);
    };

    beforeEach(() => {
        for (const key of Object.keys(calls)) delete calls[key];
        globalTokenBudgetManager.reset();
        globalSpecialistProfiler.reset();
        globalNodeCapacityManager.reset();
        globalProviderLimiter.reset();
        vi.stubEnv('GEMINI_API_KEY', '');
        vi.stubEnv('MISTRAL_API_KEY', '');
        vi.stubEnv('GROQ_API_KEY', '');
        vi.stubEnv('OPENROUTER_API_KEY', '');
        ProviderRegistry.register({
            providerName: 'acls-a1-mock',
            async call(o: any) {
                track('a1', o.prompt);
                return JSON.stringify(A1_CARD);
            },
        } as any);
        ProviderRegistry.register({
            providerName: 'acls-a2-mock',
            async call(o: any) {
                track('a2', o.prompt);
                return JSON.stringify(A2_CARD);
            },
        } as any);
        ProviderRegistry.register({
            providerName: 'acls-critic-mock',
            async call(o: any) {
                track('critic', o.prompt);
                return JSON.stringify({
                    seat: 'critic',
                    picks: [{ row: 'R1', note: 'clean' }, { row: 'R4', note: 'clean' }],
                    edge: 1.2,
                    key_risk: 'main risks',
                    confidence: 0.6,
                    status: 'ok',
                    row_risks: [
                        { row: 'R1', key_risk: 'BOS injury risk' },
                        { row: 'R4', key_risk: 'MIA pace risk' },
                    ],
                });
            },
        } as any);
        ProviderRegistry.register({
            providerName: 'acls-manager-mock',
            async call(o: any) {
                track('manager', o.prompt);
                return JSON.stringify({
                    ui_title: 'Parlay',
                    summary: 'Legs R1 + R4.',
                    picks: [
                        { row: 'R1', side: 'BOS', market: 'spread', eventId: 'evt-1' },
                        { row: 'R4', side: 'MIA', market: 'spread', eventId: 'evt-2' },
                    ],
                    wageringPass: false,
                    criticApproved: true,
                    pass: false,
                    components: [],
                });
            },
        } as any);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        globalProviderLimiter.reset();
    });

    const runWorkflow = (afternoonCriticLegScope: boolean) =>
        executeSwarmWorkflow({
            task: 'Build a 2-leg parlay from the board',
            data: DATA,
            forceFullSwarm: true,
            bypassCache: true,
            enableDeepAnalysis: true,
            scorecardMode: true,
            ...(afternoonCriticLegScope ? { afternoonCriticLegScope: true } : {}),
            settings: {
                appId: `afternoon-critic-scope-${afternoonCriticLegScope ? 'on' : 'off'}-${Date.now()}-${Math.random()}`,
                agents: [MANAGER, A1, A2],
                critic: CRITIC,
                disableFallback: true,
            },
        } as any);

    it('Stage C default: critic and manager both scope to proposed games; proposers see the full board', async () => {
        const result: any = await runWorkflow(false);
        const criticPrompt = calls.critic!.prompts[0]!;
        const managerPrompt = calls.manager!.prompts[0]!;

        expect(criticPrompt).toContain('LEG L1 | Row R1 | Game: BOS Celtics @ LAL Lakers');
        expect(criticPrompt).toContain('LEG L2 | Row R4 | Game: NYK Knicks @ MIA Heat');
        expect(criticPrompt).toContain('Analyst stated reason (a1 / Quant Proposer): BOS line value');
        expect(criticPrompt).toContain('Analyst stated reason (a2 / Market Proposer): MIA home defense');
        expect(criticPrompt).not.toContain('KC Chiefs');
        expect(criticPrompt).not.toContain('R7');
        expect(criticPrompt).not.toContain('Full Board (all games');

        expect(result.blackboard.critic.row_risks.map((r: any) => r.row)).toEqual(['R1', 'R4']);
        expect(managerPrompt).not.toContain('KC Chiefs');
        expect(managerPrompt).not.toContain('R7');
        expect(managerPrompt).toContain('BOS injury risk');
        expect(managerPrompt).toContain('MIA pace risk');
        expect(calls.a1!.prompts[0]).toContain('KC Chiefs');
        expect(calls.a2!.prompts[0]).toContain('KC Chiefs');
    });

    it('afternoon flag on: Stage C still scopes critic and manager to proposed games', async () => {
        const result: any = await runWorkflow(true);
        const criticPrompt = calls.critic!.prompts[0]!;
        const managerPrompt = calls.manager!.prompts[0]!;
        expect(criticPrompt).toContain('LEG L1 | Row R1 | Game: BOS Celtics @ LAL Lakers');
        expect(criticPrompt).not.toContain('KC Chiefs');
        expect(criticPrompt).not.toContain('R7');
        expect(managerPrompt).not.toContain('KC Chiefs');
        expect(managerPrompt).not.toContain('R7');
        expect(result.blackboard.critic.row_risks.map((r: any) => r.row)).toEqual(['R1', 'R4']);
    });
});
