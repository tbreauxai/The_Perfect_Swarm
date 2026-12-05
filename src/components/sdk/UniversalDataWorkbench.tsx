import React, { useMemo, useState } from 'react';
import { Database, Play, ShieldCheck, Table2 } from 'lucide-react';
import {
  normalizeUniversalPayload
} from '../../swarm/engine/universalNormalizer';
import {
  executeRelationalQuery,
  type AggregationOp
} from '../../swarm/tools/relationalQueryTool';
import {
  synthesizeDomainPersonas,
  type SynthesizedSeatPersona
} from '../../swarm/engine/personaSynthesizer';
import {
  verifyUniversalFacts
} from '../../swarm/engine/universalFactVerifier';

interface UniversalDataWorkbenchProps {
  onLoadIntoSwarm: (task: string, data: string) => void;
}

type SamplePresetKey = 'telemetry_logs' | 'financial_json' | 'clinical_markdown';

const SAMPLE_PRESETS: Record<
  SamplePresetKey,
  { label: string; task: string; payload: string; defaultDraft: string }
> = {
  telemetry_logs: {
    label: 'SaaS Telemetry Logs',
    task: 'Identify root-cause error clusters, p95 latency spikes across services, and outlier incident rows with exact [ROW_#] citations.',
    payload: [
      '2026-12-05T08:01:10Z ERROR service=checkout-api endpoint=/v1/charge status_code=503 latency_ms=1420 region=us-east retry_count=3',
      '2026-12-05T08:01:22Z ERROR service=checkout-api endpoint=/v1/charge status_code=504 latency_ms=2150 region=us-east retry_count=4',
      '2026-12-05T08:02:05Z WARN service=auth-gateway endpoint=/v1/token status_code=429 latency_ms=185 region=us-west retry_count=1',
      '2026-12-05T08:02:40Z INFO service=billing-worker endpoint=/v1/sync status_code=200 latency_ms=92 region=us-east retry_count=0',
      '2026-12-05T08:03:11Z ERROR service=checkout-api endpoint=/v1/refund status_code=502 latency_ms=980 region=us-east retry_count=2',
      '2026-12-05T08:03:45Z INFO service=auth-gateway endpoint=/v1/token status_code=200 latency_ms=64 region=eu-central retry_count=0'
    ].join('\n'),
    defaultDraft:
      'Checkout failures concentrated on checkout-api ([ROW_1], [ROW_2], [ROW_5]) with peak latency of 2150 ms in [ROW_2]. Uncorroborated phantom spike observed in [ROW_99] at 98421 ms.'
  },
  financial_json: {
    label: 'Financial Cohort JSON',
    task: 'Analyze regional revenue variance, operating margin compression by enterprise tier, and anomalies citing exact [ROW_#] rows.',
    payload: JSON.stringify(
      [
        { account_id: 'ACC-101', region: 'NA', tier: 'Enterprise', revenue_usd: 142000, cost_usd: 41000, margin_pct: 71.1 },
        { account_id: 'ACC-102', region: 'NA', tier: 'Growth', revenue_usd: 38000, cost_usd: 19500, margin_pct: 48.7 },
        { account_id: 'ACC-103', region: 'EMEA', tier: 'Enterprise', revenue_usd: 118500, cost_usd: 39200, margin_pct: 66.9 },
        { account_id: 'ACC-104', region: 'EMEA', tier: 'Growth', revenue_usd: 29400, cost_usd: 22100, margin_pct: 24.8 },
        { account_id: 'ACC-105', region: 'APAC', tier: 'Enterprise', revenue_usd: 96000, cost_usd: 28800, margin_pct: 70.0 },
        { account_id: 'ACC-106', region: 'APAC', tier: 'Growth', revenue_usd: 24100, cost_usd: 14200, margin_pct: 41.1 }
      ],
      null,
      2
    ),
    defaultDraft:
      'Enterprise cohorts led profitability: [ROW_1] delivered 142000 USD at 71.1% margin, while EMEA Growth in [ROW_4] compressed to 24.8%. Compare against speculative 888420 forecast in [ROW_99].'
  },
  clinical_markdown: {
    label: 'Clinical Trial Table',
    task: 'Evaluate treatment efficacy vs placebo across study arms, highlighting effect delta and adverse event rates with [ROW_#] citations.',
    payload: [
      '| trial_arm | patient_cohort | sample_n | efficacy_pct | adverse_rate_pct | p_value |',
      '| --- | --- | --- | --- | --- | --- |',
      '| Drug-50mg | Adult-Stage-2 | 120 | 68.5% | 6.2% | 0.004 |',
      '| Drug-100mg | Adult-Stage-2 | 118 | 74.2% | 11.8% | 0.001 |',
      '| Placebo | Adult-Stage-2 | 115 | 31.0% | 4.3% | 0.420 |',
      '| Drug-50mg | Senior-65plus | 64 | 61.8% | 8.1% | 0.012 |',
      '| Placebo | Senior-65plus | 62 | 29.5% | 5.0% | 0.510 |'
    ].join('\n'),
    defaultDraft:
      'High-dose efficacy reached 74.2% in [ROW_2] vs 31.0% placebo in [ROW_3] (p=0.001). Unverified cohort [ROW_14] showed 99.4% response.'
  }
};

const SYNTH_DEMO_ANALYSTS = [
  { id: 'analyst_1', role: 'Quantitative Analyst' },
  { id: 'analyst_2', role: 'Domain Strategist' },
  { id: 'critic_1', role: 'Risk Critic' }
];

export const UniversalDataWorkbench: React.FC<UniversalDataWorkbenchProps> = ({ onLoadIntoSwarm }) => {
  const [presetKey, setPresetKey] = useState<SamplePresetKey>('telemetry_logs');
  const [taskInput, setTaskInput] = useState<string>(SAMPLE_PRESETS.telemetry_logs.task);
  const [rawInput, setRawInput] = useState<string>(SAMPLE_PRESETS.telemetry_logs.payload);
  const [draftAnswer, setDraftAnswer] = useState<string>(SAMPLE_PRESETS.telemetry_logs.defaultDraft);

  // Interactive Relational Query state
  const [groupByCol, setGroupByCol] = useState<string>('service');
  const [metricCol, setMetricCol] = useState<string>('latency_ms');
  const [aggOp, setAggOp] = useState<AggregationOp>('p95');
  const [whereField, setWhereField] = useState<string>('');
  const [whereVal, setWhereVal] = useState<string>('');

  const frame = useMemo(
    () => normalizeUniversalPayload(rawInput, { skipCompactSlate: false }),
    [rawInput]
  );

  const categoricalCols = useMemo(
    () =>
      frame.columns
        .filter((c) => c.type === 'categorical' || c.type === 'boolean' || c.type === 'identifier')
        .map((c) => c.name),
    [frame.columns]
  );

  const numericCols = useMemo(
    () =>
      frame.columns
        .filter((c) => c.type === 'number' || c.type === 'currency' || c.type === 'percentage')
        .map((c) => c.name),
    [frame.columns]
  );

  const effectiveGroupCol = categoricalCols.includes(groupByCol)
    ? groupByCol
    : categoricalCols[0] || '';
  const effectiveMetricCol = numericCols.includes(metricCol)
    ? metricCol
    : numericCols[0] || '';

  const queryResult = useMemo(() => {
    if (frame.rowCount === 0) return null;
    try {
      return executeRelationalQuery(frame.rows, {
        ...(whereField && whereVal
          ? { where: [{ field: whereField, op: 'contains', value: whereVal }] }
          : {}),
        ...(effectiveGroupCol ? { groupBy: [effectiveGroupCol] } : {}),
        aggregations: [
          { op: 'count', as: 'row_count' },
          ...(effectiveMetricCol
            ? [
                { field: effectiveMetricCol, op: aggOp, as: `${aggOp}_${effectiveMetricCol}` },
                { field: effectiveMetricCol, op: 'avg' as const, as: `avg_${effectiveMetricCol}` }
              ]
            : [])
        ],
        orderBy: effectiveMetricCol
          ? { field: `${aggOp}_${effectiveMetricCol}`, direction: 'desc' }
          : { field: 'row_count', direction: 'desc' },
        limit: 12
      });
    } catch {
      return null;
    }
  }, [frame, whereField, whereVal, effectiveGroupCol, effectiveMetricCol, aggOp]);

  const personaPlan = useMemo(
    () =>
      synthesizeDomainPersonas({
        task: taskInput,
        universalFrame: frame,
        analysts: SYNTH_DEMO_ANALYSTS
      }),
    [taskInput, frame]
  );

  const verificationPreview = useMemo(() => {
    const mockAnalysis = { summary: draftAnswer };
    const audit = verifyUniversalFacts(mockAnalysis, {
      universalFrame: frame,
      toolOutputs: queryResult?.rows,
      domainProfile: personaPlan.domainProfile,
      applySanitization: true
    });
    return {
      sanitizedSummary: mockAnalysis.summary,
      audit
    };
  }, [draftAnswer, frame, queryResult, personaPlan.domainProfile]);

  const handleSelectPreset = (key: SamplePresetKey) => {
    const p = SAMPLE_PRESETS[key];
    setPresetKey(key);
    setTaskInput(p.task);
    setRawInput(p.payload);
    setDraftAnswer(p.defaultDraft);
    setWhereField('');
    setWhereVal('');
  };

  return (
    <div className="space-y-6">
      {/* Top Action Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 p-4 bg-white border border-neutral-200 rounded-xl">
        <div>
          <div className="text-sm font-semibold text-neutral-900 flex items-center gap-2">
            <Database className="w-4 h-4 text-indigo-600" />
            Universal Data Normalization &amp; Zero-Hallucination Workbench
          </div>
          <p className="text-xs text-neutral-500 mt-1">
            Inspect automatic schema inference, sandboxed group-by queries, synthesized specialist personas, and Stage 3 Fact Ledger verification across any data format.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {(Object.keys(SAMPLE_PRESETS) as SamplePresetKey[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => handleSelectPreset(key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors ${
                presetKey === key
                  ? 'bg-neutral-900 text-white border-neutral-900'
                  : 'bg-white text-neutral-700 border-neutral-200 hover:bg-neutral-50'
              }`}
            >
              {SAMPLE_PRESETS[key].label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => onLoadIntoSwarm(taskInput, rawInput)}
            className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <Play className="w-3.5 h-3.5" />
            Load into Active Swarm
          </button>
        </div>
      </div>

      {/* Input & Normalized Metrics */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-6 p-4 bg-white border border-neutral-200 rounded-xl space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-neutral-800">Raw Multi-Format Dataset Input</span>
            <span className="font-mono text-neutral-500">JSON · CSV · Logs · Markdown · KV</span>
          </div>
          <input
            type="text"
            value={taskInput}
            onChange={(e) => setTaskInput(e.target.value)}
            placeholder="Analysis prompt / objective..."
            className="w-full px-3 py-2 text-xs border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
          />
          <textarea
            value={rawInput}
            onChange={(e) => setRawInput(e.target.value)}
            rows={7}
            className="w-full px-3 py-2 text-xs font-mono border border-neutral-300 rounded-lg outline-none focus:border-indigo-500 bg-neutral-50"
          />
        </div>

        <div className="lg:col-span-6 p-4 bg-white border border-neutral-200 rounded-xl space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-neutral-800">Normalized Frame &amp; Inferred Schema</span>
            <span className="font-mono text-indigo-700 font-semibold">
              {frame.format} · {frame.rowCount} rows · {frame.columnCount} cols
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs border border-neutral-200 rounded-lg p-2.5 bg-neutral-50">
            <div>
              <div className="text-[11px] text-neutral-500">Fact Numbers</div>
              <div className="font-mono tabular-nums font-semibold text-neutral-900">
                {frame.factLedger.corroboratedNumbers.length}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-neutral-500">Auto Rollups</div>
              <div className="font-mono tabular-nums font-semibold text-neutral-900">
                {frame.factLedger.rollups.length}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-neutral-500">Outlier Rows</div>
              <div className="font-mono tabular-nums font-semibold text-neutral-900">
                {frame.factLedger.anomalyRowIds.length > 0
                  ? frame.factLedger.anomalyRowIds.join(', ')
                  : '0'}
              </div>
            </div>
          </div>

          <div className="max-h-44 overflow-auto border border-neutral-200 rounded-lg">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600">
                <tr>
                  <th className="px-2.5 py-1.5 font-medium">Column</th>
                  <th className="px-2.5 py-1.5 font-medium">Type</th>
                  <th className="px-2.5 py-1.5 font-medium text-right">Summary Stats</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 font-mono tabular-nums">
                {frame.columns.map((col) => (
                  <tr key={col.name}>
                    <td className="px-2.5 py-1.5 font-semibold text-neutral-900">{col.name}</td>
                    <td className="px-2.5 py-1.5 text-neutral-500">{col.type}</td>
                    <td className="px-2.5 py-1.5 text-right text-neutral-700">
                      {typeof col.mean === 'number'
                        ? `avg=${col.mean} p95=${col.p95}`
                        : `unique=${col.uniqueCount}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Interactive Relational Query Engine & Auto-Persona */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 p-4 bg-white border border-neutral-200 rounded-xl space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-neutral-800 flex items-center gap-1.5">
              <Table2 className="w-4 h-4 text-indigo-600" />
              Sandboxed Relational Query Engine (`tabular_query_and_aggregate`)
            </span>
            {queryResult && (
              <span className="font-mono tabular-nums text-neutral-500">
                matched {queryResult.matchedRowCount}/{queryResult.totalInputRowCount} rows
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Group By</label>
              <select
                value={effectiveGroupCol}
                onChange={(e) => setGroupByCol(e.target.value)}
                className="w-full px-2 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg bg-white"
              >
                <option value="">(none)</option>
                {categoricalCols.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Aggregation</label>
              <select
                value={aggOp}
                onChange={(e) => setAggOp(e.target.value as AggregationOp)}
                className="w-full px-2 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg bg-white"
              >
                {['count', 'sum', 'avg', 'min', 'max', 'median', 'stddev', 'p95'].map((op) => (
                  <option key={op} value={op}>
                    {op}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Metric Column</label>
              <select
                value={effectiveMetricCol}
                onChange={(e) => setMetricCol(e.target.value)}
                className="w-full px-2 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg bg-white"
              >
                {numericCols.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] text-neutral-500 mb-1">Contains Filter</label>
              <div className="flex gap-1">
                <select
                  value={whereField}
                  onChange={(e) => setWhereField(e.target.value)}
                  className="w-1/2 px-1.5 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg bg-white"
                >
                  <option value="">col</option>
                  {frame.columns.map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={whereVal}
                  onChange={(e) => setWhereVal(e.target.value)}
                  placeholder="val..."
                  className="w-1/2 px-2 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
                />
              </div>
            </div>
          </div>

          {queryResult && queryResult.rows.length > 0 && (
            <div className="max-h-44 overflow-auto border border-neutral-200 rounded-lg">
              <table className="w-full text-left text-xs font-mono tabular-nums">
                <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-600">
                  <tr>
                    {queryResult.columns.map((c) => (
                      <th key={c} className="px-2.5 py-1.5 font-medium">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100">
                  {queryResult.rows.map((r, i) => (
                    <tr key={i}>
                      {queryResult.columns.map((c) => (
                        <td key={c} className="px-2.5 py-1.5 text-neutral-800">
                          {r[c] === null || r[c] === undefined ? '-' : String(r[c])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="lg:col-span-5 p-4 bg-white border border-neutral-200 rounded-xl space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-neutral-800">Auto-Synthesized Specialist Personas</span>
            <span className="font-mono text-indigo-700 font-semibold">
              {personaPlan.domainProfile} ({Math.round(personaPlan.confidence * 100)}%)
            </span>
          </div>
          <div className="text-xs text-neutral-600">
            {personaPlan.datasetLabel} · Signals: {personaPlan.signals.join(', ') || 'schema_default'}
          </div>
          <div className="space-y-2">
            {(Object.values(personaPlan.seatPersonas) as SynthesizedSeatPersona[]).map((sp) => (
              <div key={sp.seatKey} className="p-2.5 bg-neutral-50 border border-neutral-200 rounded-lg text-xs">
                <div className="font-semibold text-neutral-900">
                  {sp.role} → {sp.specialistTitle}
                </div>
                <div className="text-neutral-600 mt-0.5 leading-relaxed">{sp.analyticalFocus}</div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Stage 3 Universal Fact Ledger Verifier Preview */}
      <div className="p-4 bg-white border border-neutral-200 rounded-xl space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="text-sm font-semibold text-neutral-800 flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            Stage 3 Fact Ledger &amp; Claim-to-Row Citation Verifier
          </div>
          <div className="text-xs font-mono tabular-nums text-neutral-700">
            Grounding Ratio: <span className="font-semibold">{Math.round(verificationPreview.audit.groundingRatio * 100)}%</span>
            {' · '}Verified Rows: {verificationPreview.audit.verifiedRowCitations.join(', ') || 'none'}
            {' · '}Stripped Invalid Rows: {verificationPreview.audit.invalidRowCitations.join(', ') || 'none'}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <label className="block text-[11px] font-medium text-neutral-600 mb-1">
              Simulated Model Draft (edit or add fake [ROW_#] / uncorroborated numbers)
            </label>
            <textarea
              value={draftAnswer}
              onChange={(e) => setDraftAnswer(e.target.value)}
              rows={3}
              className="w-full px-3 py-2 text-xs font-mono border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-neutral-600 mb-1">
              Verified &amp; Sanitized Output + Uncorroborated Number Audit
            </label>
            <div className="p-2.5 bg-neutral-50 border border-neutral-200 rounded-lg text-xs font-mono text-neutral-800 space-y-1.5">
              <div>{verificationPreview.sanitizedSummary}</div>
              <div className="text-[11px] text-neutral-500 pt-1 border-t border-neutral-200">
                Corroborated Numbers: [{verificationPreview.audit.corroboratedNumericClaims.join(', ')}]
                {' · '}
                Flagged Uncorroborated: [{verificationPreview.audit.uncorroboratedNumericClaims.join(', ') || 'none'}]
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
