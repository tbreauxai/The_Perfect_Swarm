import { beforeEach, describe, expect, it } from 'vitest';
import {
    SpecialistCapabilityProfiler,
    capabilityProfileKey,
    globalSpecialistProfiler
} from '../loadBalancer.ts';
import { computeCalibratedEnsemble, computePerRowCalibratedEnsemble } from './predictionEnsemble.ts';
import { seatCapabilityScorer } from './clusterTopology.ts';
import type { Agent } from '../agent.ts';

const ROLE = 'Quant Proposer';
const APP_A = 'app-a';
const APP_B = 'app-b';
const DEFAULT_SKILL = 0.85;

const analysts = [
    { id: 'a1', role: ROLE, provider: 'gemini', modelName: 'gemini-2.5-pro' },
    { id: 'a2', role: 'Market Reader', provider: 'mistral', modelName: 'mistral-large' }
] as unknown as Agent[];

const reports = [[{ winProbHome: 0.62 }], [{ winProbHome: 0.58 }]];

const rowReports = [
    [{ picks: [{ row: 'R1', eventId: 'nba-1', trueWinProbability: 0.62 }] }],
    [{ picks: [{ row: 'R1', eventId: 'nba-1', trueWinProbability: 0.58 }] }]
];

describe('app-scoped capability profiles (S1)', () => {
    let profiler: SpecialistCapabilityProfiler;

    beforeEach(() => {
        profiler = new SpecialistCapabilityProfiler({ defaultAccuracyWeight: 0.30 });
        globalSpecialistProfiler.reset();
    });

    it('builds one key shape for the writer and every reader', () => {
        expect(capabilityProfileKey(ROLE, APP_A)).toBe(`${APP_A}:${ROLE}`);
        expect(capabilityProfileKey(`  ${ROLE}  `, APP_A)).toBe(`${APP_A}:${ROLE}`);
        expect(capabilityProfileKey(ROLE)).toBe(ROLE);
        expect(capabilityProfileKey(ROLE, 'global')).toBe(ROLE);
        expect(capabilityProfileKey(ROLE, '   ')).toBe(ROLE);
        expect(capabilityProfileKey('   ', APP_A)).toBe('');
    });

    it('moves that seat capability score down for the same app after a graded loss', () => {
        const before = profiler.getCapabilityScore(ROLE, undefined, { appId: APP_A });
        expect(before).toBe(DEFAULT_SKILL);

        profiler.recordAccuracy(ROLE, 'loss', APP_A);

        const after = profiler.getCapabilityScore(ROLE, undefined, { appId: APP_A });
        expect(after).toBeLessThan(before);
        expect(profiler.getProfile(ROLE, APP_A)?.accuracyLosses).toBe(1);
    });

    it('does not read a different app profile', () => {
        profiler.recordAccuracy(ROLE, 'loss', APP_A);

        expect(profiler.getCapabilityScore(ROLE, undefined, { appId: APP_A })).toBe(0);
        expect(profiler.getCapabilityScore(ROLE, undefined, { appId: APP_B })).toBe(DEFAULT_SKILL);
        expect(profiler.getProfile(ROLE, APP_B)).toBeUndefined();
    });

    it('resolves an old bare-key profile without throwing, and only for an unknown app id', () => {
        profiler.recordAccuracy(ROLE, 'win'); // legacy writer shape: no app id

        expect(() => profiler.getCapabilityScore(ROLE)).not.toThrow();
        expect(profiler.getCapabilityScore(ROLE)).toBe(1);
        expect(profiler.getCapabilityScore(ROLE, undefined, { appId: 'global' })).toBe(1);
        expect(profiler.getUcb1Score(ROLE, undefined, 'global')).toBeGreaterThan(0);
        // A known app id never falls back to the legacy bare key.
        expect(profiler.getCapabilityScore(ROLE, undefined, { appId: APP_A })).toBe(DEFAULT_SKILL);
    });

    it('drops measurably below the 0.85 default after 20 recorded losses', () => {
        for (let i = 0; i < 20; i++) profiler.recordAccuracy(ROLE, 'loss', APP_A);

        const score = profiler.getCapabilityScore(ROLE, undefined, { appId: APP_A });
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThan(DEFAULT_SKILL - 0.5);
        expect(profiler.getProfile(ROLE, APP_A)?.accuracyLosses).toBe(20);
    });

    it('ensemble reader sees the app-scoped value', () => {
        for (let i = 0; i < 20; i++) globalSpecialistProfiler.recordAccuracy(ROLE, 'loss', APP_A);

        const cold = computeCalibratedEnsemble(reports, analysts, APP_A);
        const warm = computeCalibratedEnsemble(reports, analysts, APP_B);

        expect(cold.seatWeights[0]!.brierSkillScore).toBeLessThan(warm.seatWeights[0]!.brierSkillScore);
        expect(cold.seatWeights[0]!.normalizedWeight).toBeLessThan(warm.seatWeights[0]!.normalizedWeight);
    });

    it('per-row ensemble reader sees the app-scoped value', () => {
        for (let i = 0; i < 20; i++) globalSpecialistProfiler.recordAccuracy(ROLE, 'loss', APP_A);

        const cold = computePerRowCalibratedEnsemble(rowReports, analysts, APP_A);
        const warm = computePerRowCalibratedEnsemble(rowReports, analysts, APP_B);

        const coldQuant = cold.rows['nba-1::R1']!.seatVotes.find((v) => v.seat === ROLE)!;
        const coldMarket = cold.rows['nba-1::R1']!.seatVotes.find((v) => v.seat === 'Market Reader')!;
        expect(coldQuant.weight).toBeLessThan(coldMarket.weight);

        const warmQuant = warm.rows['nba-1::R1']!.seatVotes.find((v) => v.seat === ROLE)!;
        expect(warmQuant.weight).toBeGreaterThan(coldQuant.weight);
    });

    it('cluster topology reader sees the app-scoped value', () => {
        for (let i = 0; i < 20; i++) globalSpecialistProfiler.recordAccuracy(ROLE, 'loss', APP_A);

        const cold = seatCapabilityScorer(APP_A)(ROLE);
        const warm = seatCapabilityScorer(APP_B)(ROLE);

        expect(cold).toBeLessThan(DEFAULT_SKILL);
        expect(warm).toBe(DEFAULT_SKILL);
        expect(cold).toBeLessThan(warm);
    });
});
