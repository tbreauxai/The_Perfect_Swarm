import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    EVAL_OUTPUT_CONTRACT,
    evaluateGate,
    runEvalCase,
    runEvalSuite,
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
