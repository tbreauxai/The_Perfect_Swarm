import { describe, it, expect } from 'vitest';
import {
    extractAnalystConsensus,
    extractAnalystInsights,
    renderPromptConsensusBlock,
    type AnalystConsensusDigest
} from './consensusPipeline.ts';
import { Agent } from '../agent.ts';

describe('Consensus Pipeline & Disagreement Arbitration', () => {
    const mockAnalyst1 = new Agent('Performance Analyst', 'mock-model', 'gemini', 'key');
    const mockAnalyst2 = new Agent('Security Analyst', 'mock-model', 'groq', 'key');
    const mockAnalyst3 = new Agent('Reliability Analyst', 'mock-model', 'openrouter', 'key');

    it('handles empty reports gracefully', () => {
        const digest = extractAnalystConsensus([], [], 'Analyze server metrics');
        expect(digest.totalAnalysts).toBe(0);
        expect(digest.consensusScore).toBe(1.0);
        expect(digest.agreementLevel).toBe('strong');
        expect(digest.majorityFindings).toEqual([]);
        expect(digest.dissentingOpinions).toEqual([]);
    });

    it('handles a single analyst report correctly', () => {
        const reports = [
            [{ insights: ['Latency increased by 25% due to DB pool exhaustion', 'Cache hit rate stable at 89%'] }]
        ];
        const digest = extractAnalystConsensus(reports, [mockAnalyst1], 'Check latency');
        expect(digest.totalAnalysts).toBe(1);
        expect(digest.consensusScore).toBe(1.0);
        expect(digest.confidenceScore).toBeGreaterThanOrEqual(0.85);
        expect(digest.majorityFindings.length).toBe(2);
        expect(renderPromptConsensusBlock(digest)).toBe(''); // No inter-analyst prompt block needed for single agent
    });

    it('identifies unanimous and majority findings across multiple specialists', () => {
        const reports = [
            // Analyst 1
            [{
                insights: [
                    'Database query timeout spike observed at 14:00 UTC',
                    'Worker thread pool saturation caused 504 Gateway Timeouts',
                    'Revenue metrics remain constant and unaffected'
                ],
                anomalies: ['Unusual connection spike on postgres port 5432']
            }],
            // Analyst 2
            [{
                insights: [
                    'Database query timeouts spiked near 14:00 UTC',
                    'Worker thread saturation triggered 504 Gateway Timeout errors',
                    'Daily revenue steady and unaffected by database glitch'
                ],
                findings: ['Postgres connection pool maxed at 100 concurrent clients']
            }],
            // Analyst 3
            [{
                insights: [
                    'Database query timeout spike occurred at 14:00 UTC',
                    'Worker thread saturation observed in microservice cluster',
                    'Isolated memory leak anomaly detected in node worker pod 3'
                ]
            }]
        ];

        const digest = extractAnalystConsensus(
            reports,
            [mockAnalyst1, mockAnalyst2, mockAnalyst3],
            'Diagnose system outage at 14:00'
        );

        expect(digest.totalAnalysts).toBe(3);
        expect(digest.consensusScore).toBeGreaterThan(0.60);
        expect(digest.agreementLevel).toBe('strong');
        expect(digest.confidenceScore).toBeGreaterThan(0.80);

        // Verify majority/unanimous findings contain the timeout and thread saturation
        const allAccepted = [...digest.unanimousFindings, ...digest.majorityFindings].join(' ').toLowerCase();
        expect(allAccepted).toContain('database');
        expect(allAccepted).toContain('timeout');
        expect(allAccepted).toContain('worker thread');

        // Verify dissenting opinion captures the memory leak flagged only by Analyst 3
        expect(digest.dissentingOpinions.length).toBeGreaterThan(0);
        const dissentStr = digest.dissentingOpinions.join(' ').toLowerCase();
        expect(dissentStr).toContain('memory leak');

        // Verify rendered prompt block formatting
        const promptBlock = renderPromptConsensusBlock(digest);
        expect(promptBlock).toContain('[Cross-Analyst Consensus & Arbitration');
        expect(promptBlock).toContain('Unanimous Consensus');
        expect(promptBlock).toContain('Directives: Give highest synthesis weight');
    });

    it('detects divergent opinions when analysts reach conflicting conclusions', () => {
        const reports = [
            [{ insights: ['System is completely healthy with 0 errors and optimal latency'] }],
            [{ insights: ['Catastrophic security breach detected with leaked credentials'] }],
            [{ insights: ['Network hardware switch failure in US-East data center'] }]
        ];

        const digest = extractAnalystConsensus(
            reports,
            [mockAnalyst1, mockAnalyst2, mockAnalyst3],
            'System health check'
        );

        expect(digest.totalAnalysts).toBe(3);
        expect(digest.consensusScore).toBeLessThan(0.45);
        expect(digest.agreementLevel).toBe('divergent');
        expect(digest.confidenceScore).toBeLessThanOrEqual(0.60);
    });

    it('extractAnalystInsights parses raw strings and objects safely', () => {
        const mixed = [
            'Single standalone insight string',
            {
                insights: ['Structured insight A', 'Structured insight B'],
                anomalies: ['High CPU spike'],
                findings: ['Normal disk I/O'],
                summary: 'Overall operations stable'
            },
            null,
            undefined
        ];

        const extracted = extractAnalystInsights(mixed);
        expect(extracted).toContain('Single standalone insight string');
        expect(extracted).toContain('Structured insight A');
        expect(extracted).toContain('[Anomaly] High CPU spike');
        expect(extracted).toContain('Normal disk I/O');
        expect(extracted).toContain('Overall operations stable');
    });
    it('injects no_play directive when agreementLevel is divergent and confidence < 0.45', () => {
        const divergentDigest: AnalystConsensusDigest = {
            totalAnalysts: 3,
            consensusScore: 0.15,
            agreementLevel: 'divergent',
            confidenceScore: 0.35,
            unanimousFindings: [],
            majorityFindings: [],
            dissentingOpinions: ['Seat 1 bet Home ML', 'Seat 2 bet Away +4.5', 'Seat 3 bet Under 44.5'],
            summaryText: 'High divergence detected across specialists'
        };

        const block = renderPromptConsensusBlock(divergentDigest);
        expect(block).toContain('High Divergence Warning');
        expect(block).toContain('no_play / pass');
    });
    it('detects contested consensus with high prediction variance and clamps confidence', () => {
        const reports = [
            [{ probability: 0.95, scorecard: { edge: 12.0 }, insights: ['Bullish momentum'] }],
            [{ probability: 0.20, scorecard: { edge: -8.0 }, insights: ['Bearish reversal'] }],
            [{ probability: 0.85, scorecard: { edge: 10.0 }, insights: ['Strong upside'] }]
        ];

        const digest = extractAnalystConsensus(
            reports,
            [mockAnalyst1, mockAnalyst2, mockAnalyst3],
            'Forecast outcome'
        );

        expect(digest.isContested).toBe(true);
        expect(digest.sampleVariance).toBeGreaterThan(0.02);
        expect(digest.sampleStdDev).toBeGreaterThan(0.15);
        expect(digest.confidenceScore).toBeLessThanOrEqual(0.65);

        const promptBlock = renderPromptConsensusBlock(digest);
        expect(promptBlock).toContain('[CONTESTED_CONSENSUS]');
        expect(promptBlock).toContain('High variance detected across specialist predictions');
    });

    it('does not pool probabilities across different events on a multi-game slate', () => {
        const sharedInsight = 'Strong value edge on the slate with clear market support.';
        const reports = [
            [{
                summary: sharedInsight,
                insights: [sharedInsight],
                picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home ML', trueWinProbability: 0.74 }]
            }],
            [{
                summary: sharedInsight,
                insights: [sharedInsight],
                picks: [{ row: 'R1', eventId: 'nba-2', side: 'Away ML', trueWinProbability: 0.52 }]
            }]
        ];
        const digest = extractAnalystConsensus(
            reports,
            [mockAnalyst1, mockAnalyst2],
            'Judge two-game slate'
        );

        expect(digest.isContested).toBe(false);
        expect(digest.sampleStdDev).toBeUndefined();
        expect(digest.sampleVariance).toBeUndefined();
        expect(digest.perRowEnsemble?.rows['nba-1::R1']?.ensembleProb).toBeCloseTo(0.74, 3);
        expect(digest.perRowEnsemble?.rows['nba-2::R1']?.ensembleProb).toBeCloseTo(0.52, 3);

        const promptBlock = renderPromptConsensusBlock(digest);
        expect(promptBlock).toContain('nba-1::R1');
        expect(promptBlock).toContain('nba-2::R1');
        expect(promptBlock).not.toContain('[CONTESTED_CONSENSUS]');
    });

    it('still pools and contests two seats on the same event and row when they differ enough', () => {
        const sharedInsight = 'Strong value edge on the slate with clear market support.';
        const reports = [
            [{
                summary: sharedInsight,
                insights: [sharedInsight],
                picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home ML', trueWinProbability: 0.74 }]
            }],
            [{
                summary: sharedInsight,
                insights: [sharedInsight],
                picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home ML', trueWinProbability: 0.52 }]
            }]
        ];
        const digest = extractAnalystConsensus(
            reports,
            [mockAnalyst1, mockAnalyst2],
            'Judge single game'
        );
        const row = digest.perRowEnsemble?.rows['nba-1::R1'];

        expect(row?.sampleSize).toBe(2);
        expect(row?.ensembleProb).toBeGreaterThan(0.52);
        expect(row?.ensembleProb).toBeLessThan(0.74);
        expect(digest.isContested).toBe(true);
        expect(digest.sampleStdDev).toBeGreaterThan(0.15);
        expect(digest.sampleVariance).toBeGreaterThan(0.02);
        expect(digest.confidenceScore).toBeLessThanOrEqual(0.65);

        const promptBlock = renderPromptConsensusBlock(digest);
        expect(promptBlock).toContain('nba-1::R1');
        expect(promptBlock).toContain('[CONTESTED_CONSENSUS]');
    });

    it('sets agreementLevel to strong when all non-critic seats return picks=[]', () => {
        const quant = new Agent('Quant Proposer', 'm1', 'groq' as any, 'k1');
        const market = new Agent('Market Proposer', 'm2', 'openrouter' as any, 'k2');
        const critic = new Agent('Risk Critic', 'm3', 'groq' as any, 'k3');

        const digest = extractAnalystConsensus(
            [
                [{ summary: 'Passing due to thin edge on Magic', picks: [], insights: [] }],
                [{ summary: 'Passing due to stale lines on Nuggets', picks: [], insights: [] }],
                [{ pass: true, verdict: 'No picks proposed', flags: [] }]
            ],
            [quant, market, critic],
            'Build parlay'
        );

        expect(digest.agreementLevel).toBe('strong');
    });

    it('counts non-critic reports without a picks key as 0 picks in pick workflows without breaking divergent non-pick runs', () => {
        const quant = new Agent('Quant Proposer', 'm1', 'groq' as any, 'k1');
        const market = new Agent('Market Proposer', 'm2', 'openrouter' as any, 'k2');
        const critic = new Agent('Risk Critic', 'm3', 'groq' as any, 'k3');

        // Case 1: one seat returns picks: [], other seat omits picks key
        const mixedZero = extractAnalystConsensus(
            [
                [{ summary: 'Passing on Magic due to thin edge.', picks: [], insights: [] }],
                [{ summary: 'Passing on Nuggets tonight.', insights: ['Stale market'] }],
                [{ pass: true, verdict: 'No picks proposed', flags: [] }]
            ],
            [quant, market, critic],
            'Build parlay'
        );
        expect(mixedZero.agreementLevel).toBe('strong');

        // Case 2: both non-critic seats omit picks key alongside a Risk Critic seat
        const allOmitted = extractAnalystConsensus(
            [
                [{ summary: 'No edge on Magic', insights: ['Thin edge on Orlando Magic ML'] }],
                [{ summary: 'Passing tonight', insights: ['No playable line value in Denver'] }],
                [{ pass: true, verdict: 'Valid pass', flags: [] }]
            ],
            [quant, market, critic],
            'Build parlay'
        );
        expect(allOmitted.agreementLevel).toBe('strong');

        // Case 3: one seat has an active pick while another omits picks -> NOT zero-pick consensus
        const oneActivePick = extractAnalystConsensus(
            [
                [{ summary: 'Magic ML', picks: [{ row: 'R1', side: 'Orlando Magic ML' }], insights: ['Take Orlando Magic ML'] }],
                [{ summary: 'Hold', insights: ['Severe injury concern in Denver frontcourt'] }],
                [{ pass: true, verdict: 'Ok', flags: [] }]
            ],
            [quant, market, critic],
            'Build parlay'
        );
        expect(oneActivePick.agreementLevel).not.toBe('strong');
    });
});