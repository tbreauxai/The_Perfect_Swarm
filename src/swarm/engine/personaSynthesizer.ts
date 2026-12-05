/**
 * @file personaSynthesizer.ts
 * @description Auto-Synthesized Domain Specialist Personas.
 * Dynamically infers a structured Domain Profile from the normalized UniversalDataFrame
 * schema and task prompt, synthesizing tailored proposer and adversarial critic directives
 * with strict [ROW_#] citation rules—without overriding caller custom prompts.
 */

import type { UniversalDataFrame, UniversalColumnSchema } from './universalNormalizer.ts';

export type InferredDomainProfile =
    | 'observability_logs'
    | 'financial_timeseries'
    | 'product_cohort_analytics'
    | 'scientific_clinical'
    | 'sports_analytics'
    | 'general_tabular';

export interface SynthesizedSeatPersona {
    seatKey: string;
    role: string;
    specialistTitle: string;
    analyticalFocus: string;
    citationDirective: string;
    criticChecklist: string[];
}

export interface SynthesizedPersonaPlan {
    domainProfile: InferredDomainProfile;
    confidence: number;
    signals: string[];
    datasetLabel: string;
    seatPersonas: Record<string, SynthesizedSeatPersona>;
    sharedDirectiveBlock: string;
}

const DOMAIN_SIGNAL_RULES: Array<{
    domain: InferredDomainProfile;
    columnKeywords: RegExp;
    taskKeywords: RegExp;
    label: string;
}> = [
    {
        domain: 'sports_analytics',
        columnKeywords: /^(?:event_id|spread|moneyline|total|odds|implied_prob|team|home_team|away_team|r_id)$/i,
        taskKeywords: /\b(?:spread|moneyline|parlay|slate|matchup|odds|over\/under|nba|nfl|nhl|mlb|ncaaf|ncaab)\b/i,
        label: 'Sports Slate & Market Analytics'
    },
    {
        domain: 'observability_logs',
        columnKeywords: /(?:latency|p95|p99|status_code|http_status|error|err|trace_id|span_id|service|endpoint|host|pod|cpu|memory|level|severity|duration_ms)/i,
        taskKeywords: /\b(?:latency|error\s*rate|slo|sla|outage|incident|logs?|telemetry|5xx|4xx|timeout|throughput|trace)\b/i,
        label: 'Site Reliability & Observability Telemetry'
    },
    {
        domain: 'financial_timeseries',
        columnKeywords: /(?:revenue|arr|mrr|ebitda|margin|cogs|cost|spend|budget|price|pnl|return|roi|cashflow|arpu|ltv|cac|balance|amount|usd)/i,
        taskKeywords: /\b(?:revenue|margin|profit|forecast|budget|variance|arr|mrr|spend|cost|cac|ltv|financial|quarter|fy\d{2})\b/i,
        label: 'Financial & Quantitative Unit Economics'
    },
    {
        domain: 'scientific_clinical',
        columnKeywords: /(?:patient|subject|cohort|dosage|dose|placebo|treatment|efficacy|adverse|biomarker|p_value|ci_95|hazard|trial|arm|survival|HbA1c|mmHg)/i,
        taskKeywords: /\b(?:clinical|trial|patient|placebo|treatment|dosage|adverse|p-value|significance|efficacy|Control|arm)\b/i,
        label: 'Clinical Biostatistics & Experimental Evidence'
    },
    {
        domain: 'product_cohort_analytics',
        columnKeywords: /(?:churn|retention|dau|mau|wau|session|conversion|cvr|ctr|signup|activation|funnel|cohort|plan|tier|segment|nps)/i,
        taskKeywords: /\b(?:retention|churn|cohort|conversion|funnel|activation|onboarding|engagement|dau|mau|segment|tier)\b/i,
        label: 'Product Growth & Cohort Retention Analytics'
    }
];

export function inferDomainProfile(params: {
    task: string;
    universalFrame?: UniversalDataFrame;
    explicitDomain?: string;
}): { domainProfile: InferredDomainProfile; confidence: number; signals: string[]; datasetLabel: string } {
    const { task, universalFrame, explicitDomain } = params;
    const signals: string[] = [];

    if (universalFrame?.isCompactSlate) {
        return {
            domainProfile: 'sports_analytics',
            confidence: 0.98,
            signals: ['compact_slate_detected'],
            datasetLabel: 'Sports Slate & Market Analytics'
        };
    }

    const explicitLower = String(explicitDomain || '').trim().toLowerCase();
    if (explicitLower) {
        if (/observability|sre|telemetry|logs?|infra/.test(explicitLower)) {
            signals.push(`explicit_domain:${explicitLower}`);
            return { domainProfile: 'observability_logs', confidence: 0.95, signals, datasetLabel: 'Site Reliability & Observability Telemetry' };
        }
        if (/finan|revenue|accounting|treasury|trading|crypto/.test(explicitLower)) {
            signals.push(`explicit_domain:${explicitLower}`);
            return { domainProfile: 'financial_timeseries', confidence: 0.95, signals, datasetLabel: 'Financial & Quantitative Unit Economics' };
        }
        if (/clinical|bio|medical|trial|science|lab/.test(explicitLower)) {
            signals.push(`explicit_domain:${explicitLower}`);
            return { domainProfile: 'scientific_clinical', confidence: 0.95, signals, datasetLabel: 'Clinical Biostatistics & Experimental Evidence' };
        }
        if (/product|cohort|growth|saas|retention|marketing/.test(explicitLower)) {
            signals.push(`explicit_domain:${explicitLower}`);
            return { domainProfile: 'product_cohort_analytics', confidence: 0.95, signals, datasetLabel: 'Product Growth & Cohort Retention Analytics' };
        }
        if (/sports?|nfl|nba|nhl|mlb|ncaaf|ncaab|betting/.test(explicitLower)) {
            signals.push(`explicit_domain:${explicitLower}`);
            return { domainProfile: 'sports_analytics', confidence: 0.95, signals, datasetLabel: 'Sports Slate & Market Analytics' };
        }
    }

    const colNames = (universalFrame?.columns || []).map((c: UniversalColumnSchema) => c.name);
    const taskStr = String(task || '');

    let bestDomain: InferredDomainProfile = 'general_tabular';
    let bestScore = 0;
    let bestLabel = 'General Tabular & Cross-Domain Analytics';
    let bestSignals: string[] = [];

    for (const rule of DOMAIN_SIGNAL_RULES) {
        let score = 0;
        const ruleSignals: string[] = [];
        for (const col of colNames) {
            if (rule.columnKeywords.test(col)) {
                score += 2;
                ruleSignals.push(`col:${col}`);
            }
        }
        const taskMatches = taskStr.match(new RegExp(rule.taskKeywords.source, 'gi')) || [];
        if (taskMatches.length > 0) {
            score += Math.min(4, taskMatches.length * 1.5);
            ruleSignals.push(`task:${taskMatches.slice(0, 2).join(',')}`);
        }
        if (score > bestScore) {
            bestScore = score;
            bestDomain = rule.domain;
            bestLabel = rule.label;
            bestSignals = ruleSignals;
        }
    }

    const confidence = bestScore >= 6 ? 0.92 : bestScore >= 3 ? 0.78 : bestScore >= 1.5 ? 0.62 : 0.5;
    return {
        domainProfile: bestScore >= 2 ? bestDomain : 'general_tabular',
        confidence,
        signals: bestSignals.slice(0, 6),
        datasetLabel: bestScore >= 2 ? bestLabel : 'General Tabular & Cross-Domain Analytics'
    };
}

function buildSeatFocusForDomain(
    domainProfile: InferredDomainProfile,
    role: string,
    frame?: UniversalDataFrame
): Omit<SynthesizedSeatPersona, 'seatKey' | 'role'> {
    const lowerRole = role.toLowerCase();
    const isCritic = /critic|\brisk\b/i.test(lowerRole);
    const isRedTeam = /red[-_]?team/i.test(lowerRole);
    const isQuant = /quant|metric|data|stat/i.test(lowerRole);
    const colSummary = frame && frame.columns.length > 0
        ? `Available columns: ${frame.columns.slice(0, 8).map(c => `${c.name}(${c.type})`).join(', ')}.`
        : '';

    const citationDirective =
        'CITATION CONTRACT: Reference exact record IDs as [ROW_#] (e.g. [ROW_1], [ROW_4]) and cite only verified numbers from the Fact Ledger, pre-computed group-by rollups, or `tabular_query_and_aggregate` tool outputs. Never invent row IDs or interpolate unseen figures.';

    switch (domainProfile) {
        case 'observability_logs':
            return {
                specialistTitle: isCritic
                    ? 'SRE Incident & Root-Cause Auditor'
                    : isQuant
                        ? 'Latency & Error-Rate Quantitative Analyst'
                        : 'Site Reliability & Telemetry Analyst',
                analyticalFocus: isCritic
                    ? `Audit incident claims against exact timestamps and [ROW_#] log entries. Reject any root-cause claim lacking correlation across error codes, service boundaries, or p95 latency spikes. ${colSummary}`
                    : `Isolate error clusters, p95/p99 tail latency regressions, blast-radius services, and temporal onset order across log rows. Use 'tabular_query_and_aggregate' for exact per-service rates. ${colSummary}`,
                citationDirective,
                criticChecklist: [
                    'Every root-cause hypothesis cites exact [ROW_#] log entries and timestamps.',
                    'Distinguish correlation from upstream cascading failures across services.',
                    'Verify tail latency/error counts match deterministic rollups or tool outputs.'
                ]
            };

        case 'financial_timeseries':
            return {
                specialistTitle: isCritic
                    ? 'Financial Audit & Variance Skeptic'
                    : isQuant
                        ? 'Quantitative Unit-Economics Modeler'
                        : 'Financial Variance & Cohort Analyst',
                analyticalFocus: isCritic
                    ? `Audit margin percentages, revenue deltas, and unit-economics ratios against exact denominators. Flag cherry-picked periods, survivorship bias, or ungrounded projections. ${colSummary}`
                    : `Decompose revenue/cost drivers, margin compression, period-over-period growth rates, and segment outliers. Quantify variance impacts precisely with 'tabular_query_and_aggregate'. ${colSummary}`,
                citationDirective,
                criticChecklist: [
                    'All currency totals, growth %, and margins match Fact Ledger / tool calculations.',
                    'No uncorroborated forward projections presented as historical actuals.',
                    'Segment comparisons account for cohort sample size and outliers.'
                ]
            };

        case 'scientific_clinical':
            return {
                specialistTitle: isCritic
                    ? 'Biostatistics & Methodology Reviewer'
                    : isQuant
                        ? 'Quantitative Biostatistician'
                        : 'Clinical Evidence & Outcomes Analyst',
                analyticalFocus: isCritic
                    ? `Scrutinize sample sizes, baseline imbalances between arms, confidence intervals, and adverse event reporting. Reject causal claims not backed by [ROW_#] cohort metrics. ${colSummary}`
                    : `Compare treatment vs. control cohorts, effect sizes, adverse event incidence, and subgroup variance using exact [ROW_#] observations and deterministic stats. ${colSummary}`,
                citationDirective,
                criticChecklist: [
                    'Effect size and subgroup metrics cite exact [ROW_#] rows.',
                    'Distinguish statistical significance from sample-size artifacts.',
                    'Check whether adverse events or missing values alter net efficacy.'
                ]
            };

        case 'product_cohort_analytics':
            return {
                specialistTitle: isCritic
                    ? 'Growth Experiment & Denominator Critic'
                    : isQuant
                        ? 'Cohort Retention & Funnel Quantitative Analyst'
                        : 'Product Growth & Segmentation Analyst',
                analyticalFocus: isCritic
                    ? `Audit funnel drop-offs, retention deltas, and segment lifts for small-sample noise or Simpson's paradox across tiers/channels. ${colSummary}`
                    : `Identify highest-leverage conversion bottlenecks, retention curves across cohorts/tiers, and revenue-weighted segment winners with [ROW_#] proof. ${colSummary}`,
                citationDirective,
                criticChecklist: [
                    'Conversion and retention rates verify exact numerator/denominator counts.',
                    'Check if aggregate averages mask tier or channel mix shifts (Simpson paradox).',
                    'Every recommendation traces to cited [ROW_#] cohort anomalies or rollups.'
                ]
            };

        case 'sports_analytics':
            return {
                specialistTitle: isCritic
                    ? 'Risk & Market Grounding Critic'
                    : 'Quantitative & Market Matchup Analyst',
                analyticalFocus: `Enforce strict R# row binding, verified steam/price tiers, and injury health balance grounding. ${colSummary}`,
                citationDirective: 'Cite exact R# pricing rows and verified tool outputs.',
                criticChecklist: [
                    'Verify R# row locks, team names, and price/steam constraints.',
                    'Reject speculative or ungrounded health claims.'
                ]
            };

        case 'general_tabular':
        default:
            return {
                specialistTitle: isCritic
                    ? 'Evidence & Quantitative Integrity Critic'
                    : isRedTeam
                        ? 'Adversarial Counter-Hypothesis Analyst'
                        : isQuant
                            ? 'Quantitative Aggregation & Anomaly Analyst'
                            : 'Structured Dataset Specialist',
                analyticalFocus: isCritic
                    ? `Verify every numeric figure, ranking, and causal link in specialist claims against [ROW_#] rows, z-score outliers, and group-by rollups. Veto unsupported extrapolations. ${colSummary}`
                    : isRedTeam
                        ? `Challenge consensus explanations with alternative hypotheses backed by edge-case rows [ROW_#], outliers, and confounding segments. ${colSummary}`
                        : `Synthesize primary drivers, group-level disparities, and statistical outliers across normalized [ROW_#] rows using 'tabular_query_and_aggregate'. ${colSummary}`,
                citationDirective,
                criticChecklist: [
                    'All cited [ROW_#] IDs exist in the normalized DataFrame.',
                    'Aggregates (sum, avg, median, p95) match Fact Ledger or tool results.',
                    'Outliers and missing values are explicitly accounted for.'
                ]
            };
    }
}

export function synthesizeDomainPersonas(params: {
    task: string;
    universalFrame?: UniversalDataFrame;
    explicitDomain?: string;
    analysts: Array<{ id?: string; role: string }>;
}): SynthesizedPersonaPlan {
    const inferred = inferDomainProfile({
        task: params.task,
        universalFrame: params.universalFrame,
        explicitDomain: params.explicitDomain
    });

    const seatPersonas: Record<string, SynthesizedSeatPersona> = {};
    for (const analyst of params.analysts) {
        const seatKey = analyst.id || analyst.role;
        const focus = buildSeatFocusForDomain(inferred.domainProfile, analyst.role, params.universalFrame);
        seatPersonas[seatKey] = {
            seatKey,
            role: analyst.role,
            ...focus
        };
    }

    const firstChecklist = Object.values(seatPersonas)[0]?.criticChecklist || [];
    const sharedDirectiveBlock = [
        `=== AUTO-SYNTHESIZED DOMAIN SPECIALIST PROFILE: ${inferred.datasetLabel} (${inferred.domainProfile}) ===`,
        inferred.signals.length > 0 ? `Detected Signals: ${inferred.signals.join(', ')}` : '',
        'Zero-Hallucination Rule: Cite exact [ROW_#] IDs for record claims and rely strictly on Fact Ledger / rollup / tool numbers.',
        firstChecklist.length > 0 ? `Verification Checklist: ${firstChecklist.join(' | ')}` : ''
    ]
        .filter(Boolean)
        .join('\n');

    return {
        domainProfile: inferred.domainProfile,
        confidence: inferred.confidence,
        signals: inferred.signals,
        datasetLabel: inferred.datasetLabel,
        seatPersonas,
        sharedDirectiveBlock
    };
}

export function formatPersonaDirectiveBlock(
    seatPersona: SynthesizedSeatPersona,
    distilledGuardrailsBlock?: string
): string {
    const parts = [
        `=== SPECIALIST PERSONA: ${seatPersona.specialistTitle} ===`,
        `Analytical Focus: ${seatPersona.analyticalFocus}`,
        seatPersona.citationDirective
    ];
    if (seatPersona.criticChecklist.length > 0 && /critic|auditor|reviewer|skeptic/i.test(seatPersona.specialistTitle)) {
        parts.push(`Critic Checklist:\n${seatPersona.criticChecklist.map(c => `- ${c}`).join('\n')}`);
    }
    if (distilledGuardrailsBlock && distilledGuardrailsBlock.trim()) {
        parts.push(distilledGuardrailsBlock.trim());
    }
    return parts.join('\n\n');
}
