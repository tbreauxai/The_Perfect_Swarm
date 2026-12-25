import { describe, it, expect, vi } from 'vitest';
import {
    findPromptSection,
    MIN_CLUSTER_DIGESTS_KEPT,
    MIN_HISTORICAL_BASELINES_KEPT,
    trimPromptToLimit,
    fitManagerPromptToProviderCeiling
} from '../promptFitPolicy.ts';
import { compileSynthesisPrompt } from './synthesisPipeline.ts';
import { MANAGER_SYSTEM_INSTRUCTION } from './constants.ts';
import { estimateTokens } from '../providers/limiter.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';

function clusterDigestBlock(count: number, repeat: number): string {
    return Array.from({ length: count }, (_, index) => {
        const body = `finding_${index} ` + 'cluster detail '.repeat(repeat);
        return `[Cluster: c${index}] (Specialists: Quant, Market | Token Reduction: 50%)\n• Key Findings: ${body}\n• Anomalies: None\n• Summary: ${body}`;
    }).join('\n\n');
}

function historicalBaselineBlock(count: number, repeat: number): string {
    const lead = `Retrieved ${count} relevant historical baselines from memory:`;
    const items = Array.from({ length: count }, (_, index) => {
        const body = `baseline note ${index + 1} ` + 'history detail '.repeat(repeat);
        return `[Baseline ${index + 1}]: ${body}`;
    }).join('\n');
    return `${lead}\n${items}`;
}

describe('AG5 prompt trimmer memory protection', () => {
    it('keeps a Cluster Digest and a Historical Baseline when a tight prompt must trim memory', () => {
        const prompt = [
            'Task:\nJudge the slate.',
            `Cluster Digests:\n${clusterDigestBlock(3, 30)}`,
            `Historical Baselines:\n${historicalBaselineBlock(3, 30)}`,
            `Analyst Reports:\n${'analyst detail line\n'.repeat(120)}`
        ].join('\n\n');

        const result = trimPromptToLimit(prompt, 900, {
            scope: 'test-tight',
            logger: () => {}
        });

        expect(result.prompt.length).toBeLessThanOrEqual(900);
        expect(result.prompt).toContain('Cluster Digests:');
        expect(result.prompt).toContain('Historical Baselines:');
        expect(result.prompt).toContain('[Cluster: c0]');
        expect(result.prompt).toContain('[Baseline 1]:');
        expect(result.memoryKept.clusterDigests).toBeGreaterThanOrEqual(MIN_CLUSTER_DIGESTS_KEPT);
        expect(result.memoryKept.historicalBaselines).toBeGreaterThanOrEqual(MIN_HISTORICAL_BASELINES_KEPT);
    });

    it('shrinks the two memory classes evenly by per-class quotas', () => {
        const prompt = [
            'Task:\nJudge the slate.',
            `Historical Baselines:\n${historicalBaselineBlock(1, 100)}`,
            `Cluster Digests:\n${clusterDigestBlock(1, 100)}`
        ].join('\n\n');
        const maxChars = prompt.length - 4000;
        const result = trimPromptToLimit(prompt, maxChars, {
            scope: 'test-quota',
            logger: () => {}
        });

        expect(result.prompt.length).toBeLessThanOrEqual(maxChars);
        const historical = findPromptSection(result.prompt, 'Historical Baselines:');
        const cluster = findPromptSection(result.prompt, 'Cluster Digests:');
        expect(historical).toBeDefined();
        expect(cluster).toBeDefined();
        expect(historical!.raw.length).toBeLessThan(3000);
        expect(cluster!.raw.length).toBeLessThan(3000);
        expect(Math.abs(historical!.raw.length - cluster!.raw.length)).toBeLessThanOrEqual(16);
        expect(result.memoryKept.clusterDigests).toBeGreaterThanOrEqual(1);
        expect(result.memoryKept.historicalBaselines).toBeGreaterThanOrEqual(1);
    });

    it('keeps the recent first item from each memory class under a small quota', () => {
        const prompt = [
            'Task:\nJudge the slate.',
            `Cluster Digests:\n${clusterDigestBlock(4, 12)}`,
            `Historical Baselines:\n${historicalBaselineBlock(4, 12)}`,
            `Analyst Reports:\n${'report detail line\n'.repeat(100)}`
        ].join('\n\n');

        const result = trimPromptToLimit(prompt, 240, {
            scope: 'test-keep-one',
            logger: () => {}
        });

        expect(result.prompt.length).toBeLessThanOrEqual(240);
        expect(result.prompt).toContain('Cluster Digests:');
        expect(result.prompt).toContain('Historical Baselines:');
        expect(result.prompt).toContain('[Cluster: c0]');
        expect(result.prompt).toContain('[Baseline 1]:');
        expect(result.memoryKept.clusterDigests).toBe(MIN_CLUSTER_DIGESTS_KEPT);
        expect(result.memoryKept.historicalBaselines).toBe(MIN_HISTORICAL_BASELINES_KEPT);
    });

    it('logs what the trimmer cut and how many characters it freed', () => {
        const duplicateLine =
            'ANALYST_FACT_ALPHA: The home team covers the spread in 62 percent of recent night games.';
        const citedLine =
            'TOOL_EVIDENCE_CITED: The away team has scored first in 8 of the last 10 games.';
        const verboseLine = 'TOOL_VERBOSE: ' + 'the line moved steadily across every book '.repeat(15);
        const staleLine =
            '[MARKET MOVEMENT: nfl-1 | spread] STALE: line and consensus older than 6h - do not use for a pick';
        const prompt = [
            'Task:\nJudge the slate.',
            `Analyst Reports:\n${duplicateLine}\n${citedLine}`,
            `Tool evidence:\n${duplicateLine}\n${staleLine}\n${verboseLine}\nEVIDENCE_NOTE: ${citedLine}`,
            `Cluster Digests:\n${clusterDigestBlock(2, 25)}`,
            `Historical Baselines:\n${historicalBaselineBlock(2, 25)}`
        ].join('\n\n');

        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            trimPromptToLimit(prompt, 500, { scope: 'test-log' });
            const lines = info.mock.calls.map((call) => call.map(String).join(' '));
            const runLine = lines.find((line) => line.includes('[PromptTrimmer] scope=test-log'));
            expect(runLine).toBeDefined();
            expect(runLine).toContain('duplicate_lines=');
            expect(runLine).toContain('stale_lines=');
            expect(runLine).toContain('verbose_evidence=');
            expect(runLine).toContain('already_cited=');
            expect(runLine).toMatch(/memory_clusterDigests=\d+/);
            expect(runLine).toMatch(/memory_historicalBaselines=\d+/);
            expect(runLine).toMatch(/freedChars=\d+/);
        } finally {
            info.mockRestore();
        }
    });

    it('logs a memory class drop with the reason when the budget cannot hold the keep-one minimum', () => {
        const prompt = [
            'Task:\nTiny cap test.',
            'Cluster Digests:\n[Cluster: c1] finding',
            'Historical Baselines:\n[Baseline 1]: baseline lesson'
        ].join('\n\n');
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            const result = trimPromptToLimit(prompt, 20, { scope: 'test-drop' });
            expect(result.prompt.length).toBeLessThanOrEqual(20);
            const lines = info.mock.calls.map((call) => call.map(String).join(' '));
            expect(
                lines.some(
                    (line) =>
                        line.includes('memory_class_dropped') &&
                        line.includes('reason=residual_trim_after_memory_floor')
                )
            ).toBe(true);
        } finally {
            info.mockRestore();
        }
    });

    it('compileSynthesisPrompt keeps both memory classes when the betting prompt cap trims them', () => {
        const manager = new Agent('Executive Manager', 'llama-3.3-70b-versatile', 'groq', 'mock-key');
        const analysts = [
            new Agent('Quant Proposer', 'mock-model', 'groq', 'mock-key'),
            new Agent('Market Proposer', 'mock-model', 'groq', 'mock-key')
        ];
        const hugeDigest = {
            clusterId: 'data-cluster',
            specialistCount: 2,
            specialistRoles: ['Quant Proposer', 'Market Proposer'],
            keyFindings: ['finding ' + 'cluster detail '.repeat(800)],
            anomalies: ['anomaly'],
            summary: 'summary ' + 'cluster context '.repeat(800),
            originalTokensEstimate: 1000,
            compressedTokensEstimate: 400,
            tokenReductionRatio: 0.6
        };
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            const compiled = compileSynthesisPrompt({
                task: 'Evaluate slate',
                rawInput: 'event_id=nba-1 | sport=nba | BOS @ NYK | options: R1 BOS -4.5 (-110)',
                analysts,
                managerAgent: manager,
                allAnalystReports: [[], []],
                clusterDigests: { 'data-cluster': hugeDigest as any },
                historicalContext: historicalBaselineBlock(2, 120),
                context: new SwarmContext(),
                params: { task: 'Evaluate slate', callerAppId: 'duelodds', eventIds: ['nba-1'] } as any,
                bypassCache: true
            });

            expect(compiled.effectiveDynamicPrompt).toContain('Cluster Digests:');
            expect(compiled.effectiveDynamicPrompt).toContain('Historical Baselines:');
            expect(compiled.effectiveDynamicPrompt).toContain('[Cluster: data-cluster]');
            expect(compiled.effectiveDynamicPrompt).toContain('[Baseline 1]:');
            expect(compiled.effectiveDynamicPrompt.length).toBeLessThanOrEqual(18000);
            expect(
                info.mock.calls.some((call) => String(call[0]).includes('[PromptTrimmer] scope=manager_betting'))
            ).toBe(true);
        } finally {
            info.mockRestore();
        }
    });

    it('fitManagerPromptToProviderCeiling keeps both memory classes on a tight Groq prompt', () => {
        const prompt = [
            'Task:\nCompile the slate.',
            `Cluster Digests:\n${clusterDigestBlock(4, 35)}`,
            `Historical Baselines:\n${historicalBaselineBlock(4, 35)}`,
            `Analyst Reports:\n${'analyst report detail '.repeat(1500)}`
        ].join('\n\n');
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            const fitted = fitManagerPromptToProviderCeiling(
                prompt,
                MANAGER_SYSTEM_INSTRUCTION,
                'groq',
                6000 * 4
            );
            expect(estimateTokens(`${MANAGER_SYSTEM_INSTRUCTION}\n${fitted.prompt}`)).toBeLessThanOrEqual(5800);
            expect(fitted.prompt).toContain('Cluster Digests:');
            expect(fitted.prompt).toContain('Historical Baselines:');
            expect(fitted.prompt).toContain('[Cluster: c0]');
            expect(fitted.prompt).toContain('[Baseline 1]:');
            expect(info.mock.calls.some((call) => String(call[0]).includes('[PromptTrimmer]'))).toBe(true);
        } finally {
            info.mockRestore();
        }
    });
});
