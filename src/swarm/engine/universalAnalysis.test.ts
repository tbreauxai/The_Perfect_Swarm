import { describe, it, expect, afterEach } from 'vitest';
import {
    normalizeUniversalPayload,
    formatUniversalFramePromptBlock
} from './universalNormalizer.ts';
import {
    executeRelationalQuery,
    tabularQueryAndAggregateTool,
    setActiveTabularDataset,
    clearActiveTabularDataset
} from '../tools/relationalQueryTool.ts';
import { synthesizeDomainPersonas } from './personaSynthesizer.ts';
import { verifyUniversalFacts } from './universalFactVerifier.ts';
import { standardBuiltinTools } from '../tools/builtin.ts';
import { executeSwarmWorkflow } from './index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { MemoryCortex } from '../memory.ts';
import { triggerOfflineFailureReflection, clearDistilledGuardrails } from '../feedback/offlineReflection.ts';

describe('Universal Format Normalizer & Fact Ledger', () => {
    it('normalizes nested JSON arrays into ROW_# DataFrame with dotted columns and rollups', () => {
        const payload = JSON.stringify({
            records: [
                { account: { id: 'A-1', tier: 'Enterprise' }, region: 'NA', revenue_usd: '$120,000', margin: '68.5%' },
                { account: { id: 'A-2', tier: 'Growth' }, region: 'NA', revenue_usd: '$35,000', margin: '44.0%' },
                { account: { id: 'A-3', tier: 'Enterprise' }, region: 'EMEA', revenue_usd: '$95,000', margin: '62.0%' },
                { account: { id: 'A-4', tier: 'Growth' }, region: 'EMEA', revenue_usd: '$28,000', margin: '31.5%' }
            ]
        });

        const frame = normalizeUniversalPayload(payload);
        expect(frame.format).toBe('json_array');
        expect(frame.isCompactSlate).toBe(false);
        expect(frame.rowCount).toBe(4);
        expect(frame.rows[0]?._rowId).toBe('ROW_1');
        expect(frame.rows[0]?.['account.tier']).toBe('Enterprise');
        expect(frame.rows[0]?.revenue_usd).toBe(120000);
        expect(frame.rows[0]?.margin).toBe(68.5);
        expect(frame.factLedger.rowIds).toEqual(['ROW_1', 'ROW_2', 'ROW_3', 'ROW_4']);
        expect(frame.factLedger.corroboratedNumbers).toContain(120000);
        expect(frame.factLedger.rollups.length).toBeGreaterThan(0);

        const promptBlock = formatUniversalFramePromptBlock(frame);
        expect(promptBlock).toContain('[ROW_1]');
        expect(promptBlock).toContain('Pre-Computed Deterministic Group-By Rollups:');
    });

    it('normalizes CSV, Markdown tables, and structured logs accurately', () => {
        const csvInput = [
            'service,region,latency_ms,status_code',
            'api-a,us-east,120,200',
            'api-a,us-east,2450,503',
            'api-b,eu-west,85,200'
        ].join('\n');
        const csvFrame = normalizeUniversalPayload(csvInput);
        expect(csvFrame.format).toBe('csv');
        expect(csvFrame.rowCount).toBe(3);
        expect(csvFrame.rows[1]?.latency_ms).toBe(2450);

        const mdInput = [
            '| trial_arm | efficacy_pct | sample_n |',
            '| --- | --- | --- |',
            '| DrugA | 74.2% | 120 |',
            '| Placebo | 31.0% | 115 |'
        ].join('\n');
        const mdFrame = normalizeUniversalPayload(mdInput);
        expect(mdFrame.format).toBe('markdown_table');
        expect(mdFrame.rowCount).toBe(2);
        expect(mdFrame.rows[0]?.efficacy_pct).toBe(74.2);

        const logInput = [
            '2026-12-05T08:01:00Z ERROR service=checkout status_code=503 latency_ms=1420',
            '2026-12-05T08:01:15Z INFO service=auth status_code=200 latency_ms=42'
        ].join('\n');
        const logFrame = normalizeUniversalPayload(logInput);
        expect(logFrame.format).toBe('structured_logs');
        expect(logFrame.rowCount).toBe(2);
        expect(logFrame.rows[0]?.service).toBe('checkout');
        expect(logFrame.rows[0]?.level).toBe('ERROR');
    });

    it('preserves compact sports slates untouched without overwriting R# binding', () => {
        const slate = [
            '=== COMPACT SLATE ===',
            'Game: Celtics @ Knicks | event_id=nba-20261205-bos-nyk',
            'Options: R1 Celtics -3.5 (-110) | R2 Knicks +3.5 (-110)'
        ].join('\n');
        const frame = normalizeUniversalPayload(slate, { skipCompactSlate: true });
        expect(frame.format).toBe('compact_slate');
        expect(frame.isCompactSlate).toBe(true);
        expect(frame.rowCount).toBe(0);
    });
});

describe('Sandboxed Relational Query Engine (tabular_query_and_aggregate)', () => {
    it('is registered in standardBuiltinTools and computes exact group-by p95/median/stddev', () => {
        expect(standardBuiltinTools.some(t => t.name === 'tabular_query_and_aggregate')).toBe(true);

        const rows = [
            { service: 'checkout', region: 'us', latency_ms: 100 },
            { service: 'checkout', region: 'us', latency_ms: 200 },
            { service: 'checkout', region: 'us', latency_ms: 400 },
            { service: 'checkout', region: 'eu', latency_ms: 1200 },
            { service: 'auth', region: 'us', latency_ms: 40 },
            { service: 'auth', region: 'eu', latency_ms: 60 }
        ];

        const res = executeRelationalQuery(rows, {
            where: [{ field: 'latency_ms', op: '>=', value: 50 }],
            groupBy: ['service'],
            aggregations: [
                { op: 'count', as: 'cnt' },
                { field: 'latency_ms', op: 'avg', as: 'avg_lat' },
                { field: 'latency_ms', op: 'median', as: 'med_lat' },
                { field: 'latency_ms', op: 'p95', as: 'p95_lat' },
                { field: 'latency_ms', op: 'stddev', as: 'sd_lat' }
            ],
            orderBy: { field: 'avg_lat', direction: 'desc' }
        });

        expect(res.matchedRowCount).toBe(5);
        expect(res.returnedRowCount).toBe(2);
        expect(res.rows[0]?.service).toBe('checkout');
        expect(res.rows[0]?.cnt).toBe(4);
        expect(res.rows[0]?.avg_lat).toBe(475);
        expect(res.rows[0]?.med_lat).toBe(300);
        expect(res.rows[1]?.service).toBe('auth');
        expect(res.rows[1]?.cnt).toBe(1);

        // Active dataset fallback works when omitting inline data/rows
        setActiveTabularDataset(rows);
        try {
            const toolOut = tabularQueryAndAggregateTool.execute({
                groupBy: ['region'],
                aggregations: [{ field: 'latency_ms', op: 'max', as: 'max_lat' }],
                orderBy: { field: 'max_lat', direction: 'desc' }
            }) as any;
            expect(toolOut.rows[0].region).toBe('eu');
            expect(toolOut.rows[0].max_lat).toBe(1200);
        } finally {
            clearActiveTabularDataset();
        }
    });
});

describe('Auto-Synthesized Domain Personas & Stage 3 Fact Verifier', () => {
    it('synthesizes observability & financial specialist personas with [ROW_#] directives', () => {
        const logsFrame = normalizeUniversalPayload([
            '2026-12-05T08:01:00Z ERROR service=checkout endpoint=/pay latency_ms=2150 status_code=504',
            '2026-12-05T08:02:00Z INFO service=auth endpoint=/login latency_ms=55 status_code=200'
        ].join('\n'));

        const plan = synthesizeDomainPersonas({
            task: 'Isolate root cause of 504 gateway timeouts and p95 latency spikes.',
            universalFrame: logsFrame,
            analysts: [
                { id: 'a1', role: 'Quantitative Analyst' },
                { id: 'critic', role: 'Risk Critic' }
            ]
        });

        expect(plan.domainProfile).toBe('observability_logs');
        expect(plan.seatPersonas['a1']?.specialistTitle).toContain('Latency & Error-Rate');
        expect(plan.seatPersonas['critic']?.specialistTitle).toContain('SRE');
        expect(plan.seatPersonas['a1']?.citationDirective).toContain('[ROW_#]');
    });

    it('audits and strips fabricated [ROW_#] refs and flags uncorroborated numbers', () => {
        const frame = normalizeUniversalPayload([
            { sku: 'SKU-1', revenue_usd: 14200, units: 120 },
            { sku: 'SKU-2', revenue_usd: 8600, units: 80 }
        ]);

        const finalAnalysis: any = {
            summary: 'Top item [ROW_1] generated 14200 USD across 120 units. Compare to bogus [ROW_99] reporting 999412 USD.',
            insights: ['Secondary cohort [ROW_2] posted 8600 USD.'],
            ui_components: [
                { type: 'MetricCard', props: { title: 'Verified Revenue [ROW_1]', value: 14200 } }
            ]
        };

        const audit = verifyUniversalFacts(finalAnalysis, {
            universalFrame: frame,
            domainProfile: 'financial_timeseries'
        });

        expect(audit.applied).toBe(true);
        expect(audit.verifiedRowCitations).toEqual(['ROW_1', 'ROW_2']);
        expect(audit.invalidRowCitations).toEqual(['ROW_99']);
        expect(audit.sanitizedClaimsCount).toBe(1);
        expect(finalAnalysis.summary).toContain('[unverified row reference removed]');
        expect(finalAnalysis.summary).not.toContain('ROW_99');
        expect(audit.corroboratedNumericClaims).toContain(14200);
        expect(audit.corroboratedNumericClaims).toContain(8600);
        expect(audit.uncorroboratedNumericClaims).toContain(999412);
        expect(audit.groundingRatio).toBeLessThan(1);
        expect(finalAnalysis.universalGroundingAudit).toEqual(audit);
    });
});

describe('L47 compact-slate persona and guardrail loading', () => {
    afterEach(() => {
        clearDistilledGuardrails();
    });

    it('injects the sports persona and reloads stored guardrails for a compact-slate workflow', async () => {
        const appId = 'l47-compact-app';
        clearDistilledGuardrails();
        const cortex = new MemoryCortex({ defaultAppId: appId, isolatedStore: true });
        await triggerOfflineFailureReflection({
            workflowId: 'wf-l47-seed-guardrail',
            originApp: appId,
            outcome: 'loss',
            domain: 'basketball_nba',
            task: 'L47 compact slate task',
            reason: 'L47 missed a late lineup change.',
            cortex,
            agent: {
                async run() {
                    return JSON.stringify({
                        rule: 'L47 guardrail: confirm starting lineups before locking player props.',
                        reason: 'Late lineup news changed the rotation.',
                        triggerCondition: 'domain=basketball_nba lineup changes',
                        verificationCheck: 'Check the official lineup feed before finalizing.',
                        category: 'failure_reflection'
                    });
                }
            }
        });
        // Force the workflow to reload the stored guardrail through MemoryCortex.retrieve.
        clearDistilledGuardrails();

        const calls: Array<{ role: string; system: string; prompt: string }> = [];
        ProviderRegistry.register({
            providerName: 'l47-compact-mock',
            async call(options: any) {
                calls.push({
                    role: String(options.role || ''),
                    system: String(options.systemInstruction || ''),
                    prompt: String(options.prompt || '')
                });
                if (options.role === 'Manager Node') {
                    return JSON.stringify({
                        ui_title: 'Compact slate review',
                        summary: 'Compact slate reviewed.',
                        analysis: 'Compact slate reviewed.',
                        picks: [],
                        pass: true,
                        wageringPass: true,
                        criticApproved: true,
                        components: []
                    });
                }
                return JSON.stringify({
                    insights: ['Compact slate reviewed.'],
                    anomalies: [],
                    summary: 'Compact slate reviewed.',
                    confidence: 0.7
                });
            }
        } as any);

        const compactSlate = [
            '=== COMPACT SLATE ===',
            'event_id=nba-l47 | sport=basketball_nba | Away @ Home | options: R1 ML Home(-110) price=fair, R2 SPR Away +3.5(-110) price=fair'
        ].join('\n');

        const result = await executeSwarmWorkflow({
            task: 'Analyze the compact slate and return a betting card.',
            data: compactSlate,
            originApp: appId,
            callerAppId: appId,
            forceFullSwarm: true,
            bypassCache: true,
            enableDeepAnalysis: false,
            memoryCortex: cortex,
            settings: {
                appId,
                disableFallback: true,
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'l47-compact-mock', model: 'mock-m', apiKey: 'k' },
                    { id: 'a1', role: 'Quant Proposer', provider: 'l47-compact-mock', model: 'mock-m', apiKey: 'k' }
                ]
            }
        });

        expect(result.finalAnalysis).toBeDefined();
        const personaEvent = result.events.find(
            (e: any) => e.agentRole === 'Domain Persona Synthesizer' && e.action === 'Domain Persona & Guardrails Synthesized'
        );
        expect(personaEvent?.output).toMatchObject({
            domainProfile: 'sports_analytics',
            signals: ['compact_slate_detected'],
            distilledGuardrailsCount: 1
        });

        const analystCall = calls.find((c) => c.role === 'Quant Proposer');
        expect(analystCall).toBeDefined();
        expect(analystCall!.system).toContain('=== SPECIALIST PERSONA: Quantitative & Market Matchup Analyst ===');
        expect(analystCall!.system).toContain('=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ===');
        expect(analystCall!.system).toContain('L47 guardrail: confirm starting lineups before locking player props.');
        expect(analystCall!.system).toContain('Check the official lineup feed before finalizing.');
        expect(analystCall!.prompt).toContain('Game Slate:');
        expect(analystCall!.prompt).toContain('event_id=nba-l47');
        expect(analystCall!.prompt).not.toContain('Dataset Context (Universal Normalized Frame):');
    });
});
