/**
 * P2: deterministic per-app accuracy eval.
 *
 * Each case is a recorded run: a seed manifest, the lessons it may read, the
 * recorded tool results, and the expected outcome. The replay uses the
 * tenant-scoped registry and never calls a model, the network or Qdrant.
 */
import type { SeedManifest } from '../server/slimPayload.ts';
import { planTriage } from '../engine/triagePlanner.ts';
import { executeTriage } from '../engine/triageExecutor.ts';
import { GameQueryCache } from '../cache/gameQueryCache.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { createToolRegistryForApp, getAppProfile } from '../appProfiles.ts';
import { ManagerResponseSchema } from '../schemas.ts';
import { syncVerdictV1WithFinalAnalysis } from '../tools/criticAudit.ts';
import {
    calibrationOutcomeFromStoredResult,
    fetchPregameLearningContext,
    pickCorrectnessFromStoredResult,
    teamPerformanceFromStoredResult
} from '../morning/supabase.ts';
import { parseRecordedOutcome, type ParsedRecordedOutcome } from './recordedOutcome.ts';

export const EVAL_OUTPUT_CONTRACT = {
    managerDigest: {
        requiredKeys: ['ui_title', 'summary', 'picks', 'wageringPass', 'criticApproved', 'scorecards'] as const,
        rowPattern: /^R\d+$/
    },
    dossier: {
        requiredKeys: ['game_id', 'candidate_id', 'sport', 'market_type', 'sections', 'markdown'] as const
    },
    verdictV1: {
        requiredKeys: ['picks', 'vetoedLegs', 'criticApproved', 'wageringPass', 'contractVersion'] as const,
        pickKeys: ['row', 'eventId', 'side', 'market', 'line'] as const,
        vetoKeys: ['row', 'eventId', 'reason'] as const,
        contractVersion: 1 as const
    }
} as const;

export const EVAL_LEARNING_MORNING_CONTRACT = {
    morningContext: {
        header: '[SUPABASE LIVE MARKET STEAM & TEAM CALIBRATION HISTORY]',
        teamFormLabel: 'Team Form History',
        pickCorrectnessLabel: 'Model Pick Correctness',
        steamDirection: 'home_steam',
        teamForm: {
            sampleCount: 2,
            wins: 1,
            losses: 1,
            pushes: 0,
            avgMargin: 1.5
        },
        pickCorrectness: {
            sampleCount: 2,
            wins: 1,
            losses: 1,
            pushes: 0,
            avgBrier: 0.195,
            meanSpreadErrorHomePerspective: 2
        }
    },
    calibrationOutcomes: {
        homeWin: 'win',
        homeLoss: 'loss',
        push: 'push',
        predictionLoss: 'loss',
        predictionWin: 'win'
    },
    teamPerformance: {
        homeWinMargin: 8,
        awayWinFromHomeLossMargin: 5,
        pushMargin: 0
    }
};

export type LearningPathProbe = 'morning_context' | 'morning_calibration';

export interface RecordedToolResult {
    success: boolean;
    summary: string;
}

export interface RecordedOutcomeEvidence {
    /** Seat key the text came from. */
    seat: string;
    /** Payload field, e.g. `outputDigest`. */
    field: string;
    /** The stored text, verbatim. */
    text: string;
    /** Run-level agreement, stored outside the seat text. */
    agreementLevel: string;
}

export interface RecordedOutcomeExpectation {
    pickCount: number;
    picks: Array<{ market: string; team: string; row?: string }>;
    wageringPass: boolean;
    criticApproved: boolean;
    agreementLevel: string;
}

export interface EvalCase {
    id: string;
    appId: string;
    /** Where the case came from. Kept truthful so a reviewer can trace it. */
    recordedFrom: string;
    /** Required to replay a run. Absent for a recorded-outcome-only case. */
    manifest?: SeedManifest;
    /** Stored outcome text. A case with this does not replay; it asserts the record. */
    recordedOutcome?: RecordedOutcomeEvidence;
    /** Lessons the case's ranker would have seen, when the app may read them. */
    lessons?: string[];
    /** Whether the app's profile allows get_historical_lessons. */
    allowLessonRead?: boolean;
    toolResults?: Record<string, RecordedToolResult>;
    expect: {
        requiredToolCalls?: string[];
        forbiddenToolCalls?: string[];
        lessonsRead?: boolean;
        tenantToolsExclude?: string[];
        forbiddenSuccess?: string[];
        minSections?: number;
        dossierIncludes?: string[];
        /** Asserts the outcome stored in `recordedOutcome` instead of replaying. */
        recordedOutcome?: RecordedOutcomeExpectation;
        /** Runs a deterministic runtime output-contract probe when no replay applies. */
        outputContract?: 'verdict_v1';
        /** Runs a deterministic learning/morning path probe when no replay applies. */
        learningPath?: LearningPathProbe;
    };
}

export interface CaseResult {
    id: string;
    appId: string;
    passed: boolean;
    failures: string[];
    toolsPlanned: string[];
}

export interface AppEvalResult {
    appId: string;
    passed: number;
    total: number;
    rate: number;
}

export interface Baseline {
    minPassRate: number;
}

export interface GateResult {
    ok: boolean;
    failures: string[];
}

export interface EvalSuite {
    cases: EvalCase[];
    baselines: Record<string, Baseline>;
}

interface EvalFsModule {
    readFileSync(path: string, encoding: string): string;
    readdirSync(path: string): string[];
}

interface EvalPathModule {
    join(...parts: string[]): string;
}

function loadNodeBuiltin<T>(name: string): T | null {
    const proc = typeof process !== 'undefined' ? (process as any) : undefined;
    if (!proc || typeof proc.getBuiltinModule !== 'function') return null;
    try {
        return proc.getBuiltinModule(name) as T;
    } catch {
        return null;
    }
}

/** A fetch stub that serves the recorded lessons, or records a forbidden call. */
function createLessonFetch(testCase: EvalCase, manifest: SeedManifest, onNetworkCall: () => void): typeof fetch {
    return (async (url: string | URL | Request) => {
        onNetworkCall();
        if (!testCase.allowLessonRead) throw new Error('eval_network_forbidden');
        const rows = (testCase.lessons || []).map((text, index) => ({
            id: `eval-${testCase.id}-${index}`,
            rule_type: 'routing_rule',
            sport: manifest.sport,
            market_type: manifest.market_type,
            content: text,
            lesson: text,
            tags: []
        }));
        const target = String(url);
        const ruleType = new URL(target).searchParams.get('rule_type');
        return {
            ok: true,
            status: 200,
            json: async () => (ruleType === 'eq.routing_rule' ? rows : [])
        } as any;
    }) as any;
}

function validateManagerOutputContract(parsed: ParsedRecordedOutcome | undefined, text: string): string[] {
    const failures: string[] = [];
    const schemaShape = (ManagerResponseSchema as any).shape || {};
    for (const key of EVAL_OUTPUT_CONTRACT.managerDigest.requiredKeys) {
        if (!(key in schemaShape)) failures.push(`output contract: ManagerResponseSchema lacks "${key}"`);
    }
    if (!/"ui_title"\s*:\s*"[^"]+"/.test(text)) {
        failures.push('output contract: manager digest lacks non-empty string "ui_title"');
    }
    if (!/"summary"\s*:\s*"[^"]*"/.test(text)) {
        failures.push('output contract: manager digest lacks string "summary"');
    }
    if (!/"picks"\s*:\s*\[/.test(text)) {
        failures.push('output contract: manager digest lacks array "picks"');
    }
    if (!/"wageringPass"\s*:\s*(?:true|false)/.test(text)) {
        failures.push('output contract: manager digest lacks boolean "wageringPass"');
    }
    if (!/"criticApproved"\s*:\s*(?:true|false)/.test(text)) {
        failures.push('output contract: manager digest lacks boolean "criticApproved"');
    }
    if (!/"scorecards"\s*:\s*\[/.test(text)) {
        failures.push('output contract: manager digest lacks array "scorecards"');
    }
    if (parsed) {
        if (parsed.picks.length > 0 && parsed.wageringPass !== false) {
            failures.push('output contract: non-empty picks require wageringPass false');
        }
        if (parsed.picks.length === 0 && parsed.wageringPass !== true) {
            failures.push('output contract: empty picks require wageringPass true');
        }
        for (let i = 0; i < parsed.picks.length; i += 1) {
            const pick = parsed.picks[i]!;
            if (!pick.market.trim() || !pick.team.trim()) {
                failures.push(`output contract: pick ${i + 1} needs non-empty market and team`);
            }
            if (pick.row !== undefined && !EVAL_OUTPUT_CONTRACT.managerDigest.rowPattern.test(pick.row)) {
                failures.push(`output contract: pick ${i + 1} row "${pick.row}" is not an R# id`);
            }
        }
    }
    return failures;
}

function validateDossierOutputContract(dossier: any, manifest: SeedManifest): string[] {
    const failures: string[] = [];
    for (const key of EVAL_OUTPUT_CONTRACT.dossier.requiredKeys) {
        if (!dossier || !(key in dossier)) failures.push(`output contract: dossier lacks "${key}"`);
    }
    if (!dossier || typeof dossier !== 'object') return failures;
    if (
        dossier.game_id !== manifest.game_id ||
        dossier.candidate_id !== manifest.candidate_id ||
        dossier.sport !== manifest.sport ||
        dossier.market_type !== manifest.market_type
    ) {
        failures.push('output contract: dossier identity fields do not match the manifest');
    }
    const markdown = typeof dossier.markdown === 'string' ? dossier.markdown : '';
    const expectedHeader = `### Curated Matchup Dossier [${manifest.sport.toUpperCase()} | Game: ${manifest.game_id} | Market: ${manifest.market_type}]`;
    if (!markdown.startsWith(expectedHeader)) {
        failures.push('output contract: dossier markdown lacks the contract header');
    }
    const expectedCandidate = `- Candidate: ${manifest.candidate_id} | Selection: ${manifest.pricing.selection} (Odds: ${manifest.pricing.book_odds}, Fair: ${manifest.pricing.fair_prob}`;
    if (!markdown.includes(expectedCandidate)) {
        failures.push('output contract: dossier markdown lacks the candidate line');
    }
    if (!Array.isArray(dossier.sections)) {
        failures.push('output contract: dossier sections is not an array');
    } else {
        for (const section of dossier.sections) {
            if (!section || typeof section !== 'object' || typeof section.tool !== 'string' || typeof section.success !== 'boolean' || typeof section.summary !== 'string') {
                failures.push('output contract: dossier section lacks tool/success/summary');
                continue;
            }
            if (section.summary.trim() && !markdown.includes(section.summary.trim())) {
                failures.push(`output contract: dossier markdown omits section summary for ${section.tool}`);
            }
        }
    }
    return failures;
}

export function validateVerdictV1OutputContract(verdict: unknown): string[] {
    const failures: string[] = [];
    if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
        return ['output contract: verdict_v1 envelope is missing or not an object'];
    }
    const v = verdict as Record<string, any>;
    for (const key of EVAL_OUTPUT_CONTRACT.verdictV1.requiredKeys) {
        if (!(key in v)) failures.push(`output contract: verdict_v1 lacks "${key}"`);
    }
    if (v.contractVersion !== EVAL_OUTPUT_CONTRACT.verdictV1.contractVersion) {
        failures.push(
            `output contract: verdict_v1 contractVersion ${String(v.contractVersion)} != ${EVAL_OUTPUT_CONTRACT.verdictV1.contractVersion}`
        );
    }
    if (!Array.isArray(v.picks)) failures.push('output contract: verdict_v1.picks is not an array');
    if (!Array.isArray(v.vetoedLegs)) failures.push('output contract: verdict_v1.vetoedLegs is not an array');
    if (typeof v.criticApproved !== 'boolean') failures.push('output contract: verdict_v1.criticApproved is not a boolean');
    if (typeof v.wageringPass !== 'boolean') failures.push('output contract: verdict_v1.wageringPass is not a boolean');
    if (Array.isArray(v.picks)) {
        for (let i = 0; i < v.picks.length; i += 1) {
            const pick = v.picks[i];
            if (!pick || typeof pick !== 'object' || Array.isArray(pick)) {
                failures.push(`output contract: verdict_v1 pick ${i + 1} is not an object`);
                continue;
            }
            for (const key of EVAL_OUTPUT_CONTRACT.verdictV1.pickKeys) {
                if (!(key in pick)) failures.push(`output contract: verdict_v1 pick ${i + 1} lacks "${key}"`);
            }
        }
    }
    if (Array.isArray(v.vetoedLegs)) {
        for (let i = 0; i < v.vetoedLegs.length; i += 1) {
            const leg = v.vetoedLegs[i];
            if (!leg || typeof leg !== 'object' || Array.isArray(leg)) {
                failures.push(`output contract: verdict_v1 vetoedLeg ${i + 1} is not an object`);
                continue;
            }
            for (const key of EVAL_OUTPUT_CONTRACT.verdictV1.vetoKeys) {
                if (!(key in leg)) failures.push(`output contract: verdict_v1 vetoedLeg ${i + 1} lacks "${key}"`);
            }
        }
    }
    return failures;
}

function runVerdictV1ContractProbe(): string[] {
    const sample: any = syncVerdictV1WithFinalAnalysis(
        {
            picks: [{ row: 'R1', eventId: 'eval-game', side: 'Home -1.5', market: 'spread', line: -1.5 }],
            criticApproved: true,
            wageringPass: false,
            verdict_v1: {}
        },
        {
            criticPass1Approved: true,
            vetoedLegs: [{ rowId: 'R2', eventId: 'eval-game', teamAliases: [], reason: 'eval_contract_probe' }]
        }
    );
    const verdict = sample?.verdict_v1;
    const failures = validateVerdictV1OutputContract(verdict);
    if (verdict && typeof verdict === 'object' && Array.isArray(verdict.picks)) {
        if (verdict.picks.length !== 1) failures.push('output contract: verdict_v1 probe pick was dropped');
        if (verdict.criticApproved !== true || verdict.wageringPass !== false) {
            failures.push('output contract: verdict_v1 probe flags changed');
        }
        if (!Array.isArray(verdict.vetoedLegs) || verdict.vetoedLegs.length !== 1) {
            failures.push('output contract: verdict_v1 probe veto was dropped');
        }
    }
    return failures;
}

async function runMorningLearningContextProbe(
    contract: typeof EVAL_LEARNING_MORNING_CONTRACT = EVAL_LEARNING_MORNING_CONTRACT
): Promise<string[]> {
    const failures: string[] = [];
    const cfg = { supabaseUrl: 'https://eval.invalid', supabaseServiceKey: 'eval-service-role-key' };
    const game: any = {
        eventId: 'eval-morning-game',
        sport: 'basketball_nba',
        homeTeam: 'Boston Celtics',
        awayTeam: 'New York Knicks',
        gameDate: '2026-10-24',
        oddsSnapshot: { spread: -6.5, overUnder: 224.5, homeMoneyLine: -250 }
    };
    const fetchFn = (async (url: string | URL | Request) => {
        const target = String(url);
        if (target.includes('line_snapshots?')) {
            return new Response(
                JSON.stringify([
                    { spread: -6.5, total: 224.5, ml_home: -250, is_baseline: false },
                    { spread: -4.5, total: 221.5, ml_home: -190, is_baseline: true }
                ]),
                { status: 200 }
            );
        }
        if (target.includes('game_judgments?status=eq.final')) {
            return new Response(
                JSON.stringify([
                    {
                        home_team: 'Boston Celtics',
                        away_team: 'Miami Heat',
                        win_prob_home: 0.7,
                        fair_spread: -6,
                        result: { outcome: 'loss', home_win: true, home_score: 110, away_score: 102, margin: 8 },
                        brier: 0.09
                    },
                    {
                        home_team: 'Orlando Magic',
                        away_team: 'Boston Celtics',
                        win_prob_home: 0.55,
                        fair_spread: -3,
                        result: { outcome: 'win', home_win: true, home_score: 105, away_score: 100, margin: 5 },
                        brier: 0.3
                    }
                ]),
                { status: 200 }
            );
        }
        return new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;

    const ctx = await fetchPregameLearningContext(cfg, game, fetchFn);
    const expected = contract.morningContext;
    if (ctx.lineMovement?.steamDirection !== expected.steamDirection) {
        failures.push(`learning path: line steam ${String(ctx.lineMovement?.steamDirection)} != ${expected.steamDirection}`);
    }
    for (const key of ['sampleCount', 'wins', 'losses', 'pushes', 'avgMargin'] as const) {
        const actual = ctx.teamHistory ? (ctx.teamHistory as any)[key] : undefined;
        if (actual !== expected.teamForm[key]) {
            failures.push(`learning path: teamForm.${key} ${String(actual)} != ${String(expected.teamForm[key])}`);
        }
    }
    for (const key of ['sampleCount', 'wins', 'losses', 'pushes', 'avgBrier', 'meanSpreadErrorHomePerspective'] as const) {
        const actual = ctx.pickCorrectness ? (ctx.pickCorrectness as any)[key] : undefined;
        if (actual !== expected.pickCorrectness[key]) {
            failures.push(`learning path: pickCorrectness.${key} ${String(actual)} != ${String(expected.pickCorrectness[key])}`);
        }
    }
    const block = ctx.formattedBlock || '';
    if (!block.includes(expected.header)) failures.push('learning path: morning context header missing');
    if (!block.includes(expected.teamFormLabel)) failures.push('learning path: team form block label missing');
    if (!block.includes(expected.pickCorrectnessLabel)) failures.push('learning path: pick correctness block label missing');
    const teamNotes = ctx.teamHistory?.recentNotes ?? [];
    if (teamNotes.some((note) => /Pick=|Brier/.test(note))) {
        failures.push('learning path: team form notes contain pick correctness fields');
    }
    const pickNotes = ctx.pickCorrectness?.recentNotes ?? [];
    if (pickNotes.length > 0 && !pickNotes.every((note) => note.includes('Pick='))) {
        failures.push('learning path: pick correctness notes omit Pick=');
    }
    if (pickNotes.some((note) => note.includes('TeamMargin='))) {
        failures.push('learning path: pick correctness notes contain team form fields');
    }
    return failures;
}

function runMorningCalibrationProbe(
    contract: typeof EVAL_LEARNING_MORNING_CONTRACT = EVAL_LEARNING_MORNING_CONTRACT
): string[] {
    const failures: string[] = [];
    const compare = (name: string, actual: unknown, expected: unknown): void => {
        if (actual !== expected) failures.push(`learning path: ${name} ${String(actual)} != ${String(expected)}`);
    };
    const homeWin = { outcome: 'loss', home_win: true, home_score: 110, away_score: 102, margin: 8 };
    const homeLoss = { outcome: 'win', home_win: false, home_score: 100, away_score: 105, margin: -5 };
    const push = { outcome: 'loss', home_win: false, home_score: 100, away_score: 100, margin: 0 };

    compare('calibration home win', calibrationOutcomeFromStoredResult(homeWin), contract.calibrationOutcomes.homeWin);
    compare('calibration home loss', calibrationOutcomeFromStoredResult(homeLoss), contract.calibrationOutcomes.homeLoss);
    compare('calibration push', calibrationOutcomeFromStoredResult(push), contract.calibrationOutcomes.push);
    compare('prediction loss', pickCorrectnessFromStoredResult(homeWin), contract.calibrationOutcomes.predictionLoss);
    compare('prediction win', pickCorrectnessFromStoredResult(homeLoss), contract.calibrationOutcomes.predictionWin);

    const perfHome = teamPerformanceFromStoredResult(homeWin, true);
    compare('team home win outcome', perfHome?.outcome ?? null, 'win');
    compare('team home win margin', perfHome?.margin ?? null, contract.teamPerformance.homeWinMargin);
    const perfAway = teamPerformanceFromStoredResult(homeLoss, false);
    compare('team away win outcome', perfAway?.outcome ?? null, 'win');
    compare('team away win margin', perfAway?.margin ?? null, contract.teamPerformance.awayWinFromHomeLossMargin);
    const perfPush = teamPerformanceFromStoredResult(push, true);
    compare('team push outcome', perfPush?.outcome ?? null, 'push');
    compare('team push margin', perfPush?.margin ?? null, contract.teamPerformance.pushMargin);

    compare(
        'team-only row pick correctness',
        pickCorrectnessFromStoredResult({ home_win: true, home_score: 110, away_score: 102, margin: 8 }),
        null
    );
    compare('pick-only row team performance', teamPerformanceFromStoredResult({ outcome: 'win' }, true), null);
    return failures;
}

export async function runLearningPathProbe(
    probe: LearningPathProbe,
    contract: typeof EVAL_LEARNING_MORNING_CONTRACT = EVAL_LEARNING_MORNING_CONTRACT
): Promise<string[]> {
    if (probe === 'morning_context') return runMorningLearningContextProbe(contract);
    if (probe === 'morning_calibration') return runMorningCalibrationProbe(contract);
    return [`learning path: unknown probe ${String(probe)}`];
}

/** Compare a stored outcome with the outcome the fixture expects. No model call. */
function runRecordedOutcomeCase(testCase: EvalCase): CaseResult {
    const failures: string[] = [];
    const expected = testCase.expect.recordedOutcome!;
    const evidence = testCase.recordedOutcome;
    if (!evidence) {
        failures.push('expect.recordedOutcome needs recordedOutcome evidence');
    } else {
        const parsed = parseRecordedOutcome(evidence.text);
        failures.push(...validateManagerOutputContract(parsed, evidence.text));
        if (!parsed) {
            failures.push(`recorded ${evidence.seat}.${evidence.field} is not parsable`);
        } else {
            if (parsed.picks.length !== expected.pickCount) {
                failures.push(`recorded ${parsed.picks.length} pick(s), expected ${expected.pickCount}`);
            }
            for (let i = 0; i < Math.max(parsed.picks.length, expected.picks.length); i += 1) {
                const actualPick = parsed.picks[i];
                const expectedPick = expected.picks[i];
                if (!actualPick || !expectedPick) {
                    failures.push(`pick ${i + 1}: recorded ${actualPick ? 'one' : 'none'}, expected ${expectedPick ? 'one' : 'none'}`);
                    continue;
                }
                for (const key of ['market', 'team', 'row'] as const) {
                    if (actualPick[key] !== expectedPick[key]) {
                        failures.push(
                            `pick ${i + 1} ${key} "${actualPick[key] ?? ''}", expected "${expectedPick[key] ?? ''}"`
                        );
                    }
                }
            }
            if (parsed.wageringPass !== expected.wageringPass) {
                failures.push(`wageringPass ${parsed.wageringPass}, expected ${expected.wageringPass}`);
            }
            if (parsed.criticApproved !== expected.criticApproved) {
                failures.push(`criticApproved ${parsed.criticApproved}, expected ${expected.criticApproved}`);
            }
            if (evidence.agreementLevel !== expected.agreementLevel) {
                failures.push(`agreementLevel "${evidence.agreementLevel}", expected "${expected.agreementLevel}"`);
            }
        }
    }
    return { id: testCase.id, appId: testCase.appId, passed: failures.length === 0, failures, toolsPlanned: [] };
}

export async function runEvalCase(testCase: EvalCase): Promise<CaseResult> {
    if (testCase.expect.recordedOutcome) return runRecordedOutcomeCase(testCase);
    if (testCase.expect.learningPath) {
        const failures = await runLearningPathProbe(testCase.expect.learningPath);
        return { id: testCase.id, appId: testCase.appId, passed: failures.length === 0, failures, toolsPlanned: [] };
    }
    if (testCase.expect.outputContract) {
        const failures =
            testCase.expect.outputContract === 'verdict_v1'
                ? runVerdictV1ContractProbe()
                : [`unknown output contract probe ${String(testCase.expect.outputContract)}`];
        return { id: testCase.id, appId: testCase.appId, passed: failures.length === 0, failures, toolsPlanned: [] };
    }

    const failures: string[] = [];
    let networkCalls = 0;
    const manifest = testCase.manifest;
    if (!manifest) {
        return {
            id: testCase.id,
            appId: testCase.appId,
            passed: false,
            failures: ['case has no manifest to replay and no recordedOutcome'],
            toolsPlanned: []
        };
    }

    const plan = await planTriage(manifest, {
        appId: testCase.appId,
        // Present so the lessons tool reaches the stub; the stub is the only
        // "network" and it never leaves the process.
        env: {
            SUPABASE_URL: 'https://eval.invalid',
            SUPABASE_SERVICE_ROLE_KEY: 'eval-service-role-key'
        },
        fetchFn: createLessonFetch(testCase, manifest, () => { networkCalls += 1; })
    });
    const planned = plan.tool_calls.map((call) => call.tool);

    if (testCase.expect.lessonsRead !== undefined) {
        const read = networkCalls > 0;
        if (read !== testCase.expect.lessonsRead) {
            failures.push(`lessons read ${read}, expected ${testCase.expect.lessonsRead}`);
        }
    }
    for (const tool of testCase.expect.requiredToolCalls || []) {
        if (!planned.includes(tool)) failures.push(`missing required tool ${tool}`);
    }
    for (const tool of testCase.expect.forbiddenToolCalls || []) {
        if (planned.includes(tool)) failures.push(`planned forbidden tool ${tool}`);
    }

    const tenantRegistry = createToolRegistryForApp(getAppProfile(testCase.appId));
    const tenantTools = tenantRegistry.list().map((tool) => tool.name);
    for (const tool of testCase.expect.tenantToolsExclude || []) {
        if (tenantTools.includes(tool)) failures.push(`tenant registry holds ${tool}`);
    }

    // The analysis path may only run tools the tenant registry holds.
    const registry = new ToolRegistry();
    for (const [name, result] of Object.entries(testCase.toolResults || {})) {
        if (!tenantRegistry.has(name)) continue;
        registry.register({
            name,
            description: `recorded ${name}`,
            parameters: {},
            execute: async () => result
        });
    }
    const dossier = await executeTriage(plan, manifest, {
        toolRegistry: registry,
        cache: new GameQueryCache({ ttlMs: 1000 }),
        timeoutMs: 500
    });

    const successful = dossier.sections.filter((section) => section.success).map((section) => section.tool);
    for (const tool of testCase.expect.forbiddenSuccess || []) {
        if (successful.includes(tool)) failures.push(`forbidden tool ${tool} succeeded`);
    }
    if (testCase.expect.minSections !== undefined && successful.length < testCase.expect.minSections) {
        failures.push(`${successful.length} section(s), expected at least ${testCase.expect.minSections}`);
    }
    for (const text of testCase.expect.dossierIncludes || []) {
        if (!dossier.markdown.includes(text)) failures.push(`dossier lacks "${text}"`);
    }
    failures.push(...validateDossierOutputContract(dossier, manifest));

    return {
        id: testCase.id,
        appId: testCase.appId,
        passed: failures.length === 0,
        failures,
        toolsPlanned: planned
    };
}

export function summarize(caseResults: CaseResult[]): AppEvalResult[] {
    const byApp = new Map<string, CaseResult[]>();
    for (const result of caseResults) {
        const list = byApp.get(result.appId) || [];
        list.push(result);
        byApp.set(result.appId, list);
    }
    return Array.from(byApp.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([appId, results]) => {
            const passed = results.filter((result) => result.passed).length;
            const total = results.length;
            return { appId, passed, total, rate: total === 0 ? 0 : passed / total };
        });
}

/** Fail closed: a missing baseline, a missing app or an empty set is a failure. */
export function evaluateGate(
    results: AppEvalResult[],
    baselines: Record<string, Baseline>
): GateResult {
    const failures: string[] = [];
    for (const result of results) {
        const baseline = baselines[result.appId];
        if (!baseline) {
            failures.push(`${result.appId}: no baseline`);
            continue;
        }
        if (!Number.isFinite(baseline.minPassRate)) {
            failures.push(`${result.appId}: baseline minPassRate is not a number`);
            continue;
        }
        if (result.total === 0) {
            failures.push(`${result.appId}: empty eval set`);
            continue;
        }
        if (result.rate < baseline.minPassRate) {
            failures.push(
                `${result.appId}: ${(result.rate * 100).toFixed(1)}% below ${(baseline.minPassRate * 100).toFixed(1)}% baseline`
            );
        }
    }
    for (const appId of Object.keys(baselines)) {
        if (!results.some((result) => result.appId === appId)) {
            failures.push(`${appId}: eval set missing`);
        }
    }
    return { ok: failures.length === 0, failures };
}

export function loadEvalSuite(dir?: string): EvalSuite {
    const fs = loadNodeBuiltin<EvalFsModule>('no' + 'de:fs');
    const path = loadNodeBuiltin<EvalPathModule>('no' + 'de:path');
    if (!fs || !path) {
        throw new Error('[accuracyEval] Eval suite loading is not supported in this environment.');
    }
    const cwd = typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '.';
    const suiteDir = dir ?? path.join(cwd, 'tests/eval');
    const fixtureDir = path.join(suiteDir, 'fixtures');
    const baselineDir = path.join(suiteDir, 'baselines');
    const cases: EvalCase[] = [];
    for (const name of fs.readdirSync(fixtureDir).filter((entry) => entry.endsWith('.json')).sort()) {
        const parsed = JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8'));
        const list: EvalCase[] = Array.isArray(parsed) ? parsed : parsed.cases;
        if (!Array.isArray(list)) throw new Error(`eval fixture ${name} has no cases array`);
        cases.push(...list);
    }
    const baselines: Record<string, Baseline> = {};
    for (const name of fs.readdirSync(baselineDir).filter((entry) => entry.endsWith('.json')).sort()) {
        const appId = name.replace(/\.json$/, '');
        baselines[appId] = JSON.parse(fs.readFileSync(path.join(baselineDir, name), 'utf8'));
    }
    return { cases, baselines };
}

export async function runEvalSuite(dir?: string): Promise<{
    suite: EvalSuite;
    results: CaseResult[];
    apps: AppEvalResult[];
    gate: GateResult;
}> {
    const suite = loadEvalSuite(dir);
    const results: CaseResult[] = [];
    for (const testCase of suite.cases) {
        results.push(await runEvalCase(testCase));
    }
    const apps = summarize(results);
    return { suite, results, apps, gate: evaluateGate(apps, suite.baselines) };
}
