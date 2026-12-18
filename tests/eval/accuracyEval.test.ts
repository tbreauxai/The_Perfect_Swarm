import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    EVAL_LEARNING_MORNING_CONTRACT,
    EVAL_OUTPUT_CONTRACT,
    evaluateGate,
    runEvalCase,
    runEvalSuite,
    runLearningPathProbe,
    summarize,
    validateVerdictV1OutputContract,
    type AppEvalResult,
    type EvalCase
} from '../../src/swarm/eval/accuracyEval.ts';

const suiteDir = join(process.cwd(), 'tests/eval');

function loadFixtureCase(file: string, id: string): EvalCase {
    const parsed = JSON.parse(readFileSync(join(suiteDir, 'fixtures', file), 'utf8'));
    const cases: EvalCase[] = Array.isArray(parsed) ? parsed : parsed.cases;
    const found = cases.find((testCase) => testCase.id === id);
    if (!found) throw new Error(`missing fixture case ${id}`);
    return found;
}

describe('accuracy eval runner', () => {
    it('passes every checked-in case and the baseline gate', async () => {
        const { results, apps, gate } = await runEvalSuite(suiteDir);

        expect(results.filter((result) => !result.passed)).toEqual([]);
        expect(apps.map((app) => app.appId).sort()).toEqual(['ainvestor', 'duelodds']);
        expect(apps.every((app) => app.rate === 1)).toBe(true);
        expect(gate).toEqual({ ok: true, failures: [] });
    });

    it('fails when the recorded manager output contract changes', async () => {
        const recorded = loadFixtureCase('duelodds.json', 'duelodds-recorded-wf-1797223398547');
        const changed = {
            ...recorded,
            id: 'changed-output-contract',
            recordedOutcome: {
                ...recorded.recordedOutcome!,
                text: recorded.recordedOutcome!.text.replace('"scorecards":', '"seatCards":')
            }
        };

        const result = await runEvalCase(changed);

        expect(result.passed).toBe(false);
        expect(result.failures.join(' ')).toContain('output contract: manager digest lacks array "scorecards"');
    });

    it('fails when the verdict_v1 output contract drifts and pins the contract keys', () => {
        expect(EVAL_OUTPUT_CONTRACT.managerDigest.requiredKeys).toEqual([
            'ui_title',
            'summary',
            'picks',
            'wageringPass',
            'criticApproved',
            'scorecards'
        ]);
        expect(EVAL_OUTPUT_CONTRACT.verdictV1.requiredKeys).toEqual([
            'picks',
            'vetoedLegs',
            'criticApproved',
            'wageringPass',
            'contractVersion'
        ]);
        expect(EVAL_OUTPUT_CONTRACT.verdictV1.contractVersion).toBe(1);

        const drifted = validateVerdictV1OutputContract({
            picks: [{ row: 'R1' }],
            vetoedLegs: [{ row: 'R2' }],
            criticApproved: true,
            wageringPass: false,
            contractVersion: 2
        });

        expect(drifted.join(' ')).toContain('verdict_v1 contractVersion 2 != 1');
        expect(drifted.join(' ')).toContain('verdict_v1 pick 1 lacks "eventId"');
        expect(drifted.join(' ')).toContain('verdict_v1 vetoedLeg 1 lacks "eventId"');
        expect(drifted.join(' ')).toContain('verdict_v1 vetoedLeg 1 lacks "reason"');
    });

    it('L76: runs morning/learning probes and pins the team-form/pick-correctness/calibration contract', async () => {
        const contextCase = loadFixtureCase('duelodds.json', 'duelodds-morning-pregame-learning-context');
        const calibrationCase = loadFixtureCase('duelodds.json', 'duelodds-learning-calibration-outcomes');
        const contextResult = await runEvalCase(contextCase);
        const calibrationResult = await runEvalCase(calibrationCase);
        expect(contextResult.passed, contextResult.failures.join(' ')).toBe(true);
        expect(calibrationResult.passed, calibrationResult.failures.join(' ')).toBe(true);

        expect(EVAL_LEARNING_MORNING_CONTRACT.morningContext).toMatchObject({
            header: '[SUPABASE LIVE MARKET STEAM & TEAM CALIBRATION HISTORY]',
            teamFormLabel: 'Team Form History',
            pickCorrectnessLabel: 'Model Pick Correctness',
            steamDirection: 'home_steam',
            teamForm: { sampleCount: 2, wins: 1, losses: 1, pushes: 0, avgMargin: 1.5 },
            pickCorrectness: {
                sampleCount: 2,
                wins: 1,
                losses: 1,
                pushes: 0,
                avgBrier: 0.195,
                meanSpreadErrorHomePerspective: 2
            }
        });
        expect(EVAL_LEARNING_MORNING_CONTRACT.calibrationOutcomes).toEqual({
            homeWin: 'win',
            homeLoss: 'loss',
            push: 'push',
            predictionLoss: 'loss',
            predictionWin: 'win'
        });
        expect(EVAL_LEARNING_MORNING_CONTRACT.teamPerformance).toEqual({
            homeWinMargin: 8,
            awayWinFromHomeLossMargin: 5,
            pushMargin: 0
        });

        const brokenContext = await runLearningPathProbe('morning_context', {
            ...EVAL_LEARNING_MORNING_CONTRACT,
            morningContext: {
                ...EVAL_LEARNING_MORNING_CONTRACT.morningContext,
                teamForm: { ...EVAL_LEARNING_MORNING_CONTRACT.morningContext.teamForm, wins: 2 },
                pickCorrectness: { ...EVAL_LEARNING_MORNING_CONTRACT.morningContext.pickCorrectness, avgBrier: 0.5 }
            }
        });
        expect(brokenContext.join(' ')).toContain('learning path: teamForm.wins 1 != 2');
        expect(brokenContext.join(' ')).toContain('learning path: pickCorrectness.avgBrier 0.195 != 0.5');

        const brokenCalibration = await runLearningPathProbe('morning_calibration', {
            ...EVAL_LEARNING_MORNING_CONTRACT,
            calibrationOutcomes: { ...EVAL_LEARNING_MORNING_CONTRACT.calibrationOutcomes, homeWin: 'loss' }
        });
        expect(brokenCalibration.join(' ')).toContain('learning path: calibration home win win != loss');

        const unknown = await runEvalCase({
            ...contextCase,
            id: 'unknown-learning-path',
            expect: { learningPath: 'bogus' as any }
        });
        expect(unknown.passed).toBe(false);
        expect(unknown.failures.join(' ')).toContain('learning path: unknown probe bogus');
    });

    it('keeps a failing case visible when an expectation is wrong', async () => {
        const broken: EvalCase = {
            ...loadFixtureCase('duelodds.json', 'duelodds-dome-no-weather'),
            id: 'broken-case',
            expect: {
                ...loadFixtureCase('duelodds.json', 'duelodds-dome-no-weather').expect,
                requiredToolCalls: ['get_environment_and_weather']
            }
        };

        const result = await runEvalCase(broken);

        expect(result.passed).toBe(false);
        expect(result.failures.join(' ')).toContain('missing required tool get_environment_and_weather');
    });

    it('fails the gate when the rate sits below the baseline', () => {
        const results: AppEvalResult[] = [
            { appId: 'duelodds', passed: 1, total: 2, rate: 0.5 }
        ];

        const gate = evaluateGate(results, { duelodds: { minPassRate: 1 } });

        expect(gate.ok).toBe(false);
        expect(gate.failures[0]).toContain('below 100.0% baseline');
    });

    it('fails closed on a missing baseline and on an empty set', () => {
        expect(evaluateGate([{ appId: 'app-a', passed: 1, total: 1, rate: 1 }], {}).ok).toBe(false);
        expect(evaluateGate([{ appId: 'app-a', passed: 0, total: 0, rate: 0 }], { 'app-a': { minPassRate: 0 } }).ok).toBe(false);
        expect(evaluateGate([{ appId: 'app-a', passed: 1, total: 1, rate: 1 }], { 'app-b': { minPassRate: 1 } }).ok).toBe(false);
    });

    it('summarizes one row per app with its own rate', () => {
        const rows = summarize([
            { id: 'a1', appId: 'app-a', passed: true, failures: [], toolsPlanned: [] },
            { id: 'a2', appId: 'app-a', passed: false, failures: ['x'], toolsPlanned: [] },
            { id: 'b1', appId: 'app-b', passed: true, failures: [], toolsPlanned: [] }
        ]);

        expect(rows).toEqual([
            { appId: 'app-a', passed: 1, total: 2, rate: 0.5 },
            { appId: 'app-b', passed: 1, total: 1, rate: 1 }
        ]);
    });
});
