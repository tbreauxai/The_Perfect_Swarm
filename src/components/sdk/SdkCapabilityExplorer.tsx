import React, { useEffect, useMemo, useState } from 'react';
import {
  Blocks,
  Check,
  Code2,
  Copy,
  Download,
  Filter,
  Key,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Scale,
  ShieldCheck,
  Trash2,
  Wrench
} from 'lucide-react';
import { authHeaders } from '../../services/appAuthHeaders';
import { parseHttpError } from '../../services/httpError';
import {
  formatCallerScorecardBlock,
  type CallerArchetypeEntry,
  type CallerColdSpotEntry,
  type CallerConfluenceEntry,
  type CallerScorecardPayload
} from '../../swarm/engine/callerScorecards';
import type { SwarmCapabilitiesManifest } from '../../swarm/server/capabilities';
import { UniversalDataWorkbench } from './UniversalDataWorkbench';

interface SdkCapabilityExplorerProps {
  onLoadIntoSwarm: (task: string, data: string) => void;
}

type ExplorerPanel = 'capabilities' | 'universal' | 'scorecards' | 'consensus' | 'sdk';
type SdkSnippetPattern =
  | 'analyze_scorecards'
  | 'async_polling'
  | 'morning_v2'
  | 'feedback_calibration'
  | 'generalized_feedback';

const INITIAL_CONFLUENCE: CallerConfluenceEntry[] = [
  {
    rowId: 'R1',
    eventId: 'nba-20261205-bos-nyk',
    market: 'SPR',
    selection: 'Boston Celtics -3.5 (-110)',
    tier: 'VERIFIED_ANCHOR',
    confluenceScore: 0.86,
    clvDelta: 1.5,
    reason: 'Model fair -5.2 vs market -3.5 + rest edge'
  },
  {
    rowId: 'R4',
    eventId: 'nba-20261205-lal-den',
    market: 'SPR',
    selection: 'Los Angeles Lakers +6.5 (-115)',
    tier: 'BLOCKED_TRAP',
    confluenceScore: 0.24,
    clvDelta: -2.0,
    reason: 'Reverse steam against Lakers with key rotation questionable'
  }
];

const INITIAL_ARCHETYPES: CallerArchetypeEntry[] = [
  {
    sport: 'nba',
    marketType: 'spread',
    description: 'NBA Rest-Advantage Home Favorite Spreads',
    winRatePct: 78.4,
    sampleSize: 37,
    status: 'PROVEN'
  },
  {
    sport: 'nba',
    marketType: 'moneyline',
    description: 'NBA Road B2B Underdogs',
    winRatePct: 38.5,
    sampleSize: 26,
    status: 'QUARANTINED'
  }
];

const INITIAL_COLD_SPOTS: CallerColdSpotEntry[] = [
  {
    sport: 'nhl',
    rule: 'PARLAY_COLD_SPOT',
    description: 'Multi-leg NHL/Cross-sport parlays blocked — keep singles only',
    maxLegs: 1,
    record: '2-11 recent'
  }
];

export const SdkCapabilityExplorer: React.FC<SdkCapabilityExplorerProps> = ({ onLoadIntoSwarm }) => {
  const [panel, setPanel] = useState<ExplorerPanel>('capabilities');

  // Capabilities & OpenAPI State
  const [manifest, setManifest] = useState<SwarmCapabilitiesManifest | null>(null);
  const [openApiSpec, setOpenApiSpec] = useState<Record<string, any> | null>(null);
  const [capLoading, setCapLoading] = useState<boolean>(true);
  const [capError, setCapError] = useState<string | null>(null);
  const [isAuthError, setIsAuthError] = useState<boolean>(false);
  const [endpointFilter, setEndpointFilter] = useState<string>('');
  const [showOpenApiJson, setShowOpenApiJson] = useState<boolean>(false);

  // Scorecard Studio State
  const [confluenceEntries, setConfluenceEntries] = useState<CallerConfluenceEntry[]>(INITIAL_CONFLUENCE);
  const [archetypeEntries, setArchetypeEntries] = useState<CallerArchetypeEntry[]>(INITIAL_ARCHETYPES);
  const [coldSpotGuardrails, setColdSpotGuardrails] = useState<CallerColdSpotEntry[]>(INITIAL_COLD_SPOTS);
  const [scorecardView, setScorecardView] = useState<'json' | 'compact'>('compact');

  // Quick-add form states
  const [newRowId, setNewRowId] = useState('R2');
  const [newEventId, setNewEventId] = useState('nba-20261205-mil-mia');
  const [newSelection, setNewSelection] = useState('Milwaukee Bucks ML (-135)');
  const [newTier, setNewTier] = useState<'VERIFIED_ANCHOR' | 'BLOCKED_TRAP'>('VERIFIED_ANCHOR');
  const [newReason, setNewReason] = useState('Line move from -120 to -135 on sharp liquidity');

  // Consensus Simulator State
  const [simSeats, setSimSeats] = useState<number>(2);
  const [simTotalSeats, setSimTotalSeats] = useState<number>(3);
  const [simLedgerAcc, setSimLedgerAcc] = useState<number>(72);
  const [simFundamentals, setSimFundamentals] = useState<'aligned' | 'neutral' | 'against'>('aligned');
  const [simHealth, setSimHealth] = useState<'aligned' | 'uncertain' | 'against' | 'unavailable'>('aligned');
  const [simSteam, setSimSteam] = useState<'toward' | 'neutral' | 'against'>('toward');
  const [simPriceTier, setSimPriceTier] = useState<'value' | 'fair' | 'taxed'>('value');
  const [simCallerTag, setSimCallerTag] = useState<'VERIFIED_ANCHOR' | 'BLOCKED_TRAP' | 'COLD_SPOT' | 'NONE'>('VERIFIED_ANCHOR');
  const [simConflict, setSimConflict] = useState<boolean>(false);

  // Snippet Generator State
  const [snippetPattern, setSnippetPattern] = useState<SdkSnippetPattern>('analyze_scorecards');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const fetchDiscovery = async () => {
    setCapLoading(true);
    setCapError(null);
    try {
      const [capRes, specRes] = await Promise.all([
        fetch('/api/swarm/capabilities', { headers: authHeaders() }),
        fetch('/api/swarm/openapi.json', { headers: authHeaders() })
      ]);

      if (capRes.status === 401 || specRes.status === 401) {
        setIsAuthError(true);
        setCapError('App token required to query live Swarm discovery endpoints.');
        return;
      }

      if (!capRes.ok) {
        const parsed = await parseHttpError(capRes);
        throw new Error(parsed.message);
      }

      const capData = (await capRes.json()) as SwarmCapabilitiesManifest;
      const specData = specRes.ok ? await specRes.json() : null;
      setIsAuthError(false);
      setManifest(capData);
      setOpenApiSpec(specData);
    } catch (err: any) {
      setCapError(err?.message || 'Failed to load capabilities manifest');
    } finally {
      setCapLoading(false);
    }
  };

  useEffect(() => {
    fetchDiscovery();
  }, []);

  const scorecardPayload: CallerScorecardPayload = useMemo(
    () => ({
      version: '1.0',
      confluenceEntries,
      archetypeEntries,
      coldSpotGuardrails
    }),
    [confluenceEntries, archetypeEntries, coldSpotGuardrails]
  );

  const compactScorecardBlock = useMemo(
    () => formatCallerScorecardBlock(scorecardPayload),
    [scorecardPayload]
  );

  const filteredEndpoints = useMemo(() => {
    if (!manifest) return [];
    const q = endpointFilter.trim().toLowerCase();
    if (!q) return manifest.endpoints;
    return manifest.endpoints.filter(
      (ep) =>
        ep.path.toLowerCase().includes(q) ||
        ep.id.toLowerCase().includes(q) ||
        ep.summary.toLowerCase().includes(q)
    );
  }, [manifest, endpointFilter]);

  const simulatedConsensus = useMemo(() => {
    const ledgerWeight = Math.min(0.9, Math.max(0.35, simLedgerAcc / 100));
    const voteRatio = Math.min(1, simSeats / Math.max(1, simTotalSeats));
    let score = 0.25 + ledgerWeight * 0.2 + voteRatio * 0.2;
    let alignedCount = 0;

    if (simFundamentals === 'aligned') {
      score += 0.14;
      alignedCount++;
    } else if (simFundamentals === 'against') {
      score -= 0.12;
    }

    if (simHealth === 'aligned') {
      score += 0.1;
      alignedCount++;
    } else if (simHealth === 'uncertain') {
      score -= 0.06;
    } else if (simHealth === 'against') {
      score -= 0.14;
    }

    if (simSteam === 'toward') {
      score += 0.14;
      alignedCount++;
    } else if (simSteam === 'against') {
      score -= 0.14;
    }

    if (simPriceTier === 'value') score += 0.08;
    else if (simPriceTier === 'fair') score += 0.04;
    else if (simPriceTier === 'taxed') score -= 0.08;

    if (simConflict) score -= 0.22;

    if (simCallerTag === 'BLOCKED_TRAP') {
      score = Math.min(score, 0.1);
    } else if (simCallerTag === 'VERIFIED_ANCHOR') {
      score += 0.12;
    } else if (simCallerTag === 'COLD_SPOT') {
      score -= 0.08;
    }

    const bounded = Math.min(0.99, Math.max(0.05, Number(score.toFixed(3))));
    const action: 'prioritize' | 'caution' | 'block' =
      simCallerTag === 'BLOCKED_TRAP' || bounded < 0.35 || (simFundamentals === 'against' && simSteam === 'against')
        ? 'block'
        : simConflict || simCallerTag === 'COLD_SPOT' || simPriceTier === 'taxed' || bounded < 0.62
          ? 'caution'
          : 'prioritize';

    return { score: bounded, alignedCount, action };
  }, [
    simSeats,
    simTotalSeats,
    simLedgerAcc,
    simFundamentals,
    simHealth,
    simSteam,
    simPriceTier,
    simCallerTag,
    simConflict
  ]);

  const generatedSnippet = useMemo(() => {
    const scorecardJson = JSON.stringify(scorecardPayload, null, 2);
    if (snippetPattern === 'analyze_scorecards') {
      return `import { SwarmClient } from 'the-perfect-swarm/client';

const swarm = new SwarmClient({
  mode: 'remote',
  appId: 'duelodds',
  serverUrl: process.env.SWARM_URL!,
  apiKey: process.env.SWARM_APP_TOKEN!
});

const callerScorecards = SwarmClient.buildCallerScorecard(${scorecardJson});

const envelope = SwarmClient.buildRetrievalEnvelope({
  purpose: 'parlay',
  groups: [{ sport: 'nba', date: '2026-12-05', eventIds: ['nba-20261205-bos-nyk', 'nba-20261205-lal-den'] }],
  requiredContext: ['game', 'injuries', 'odds', 'form']
});

const response = await swarm.analyze({
  task: 'Select top value single or 2-leg card strictly honoring caller scorecards.',
  enableDeepAnalysis: true,
  callerScorecards,
  retrievalContext: envelope
});

console.log(response.finalAnalysis.consensusBreakdown);
console.log(response.finalAnalysis.scorecardAudit);`;
    }

    if (snippetPattern === 'async_polling') {
      return `import { SwarmClient } from 'the-perfect-swarm/client';

const swarm = new SwarmClient({
  mode: 'remote',
  appId: 'duelodds',
  serverUrl: process.env.SWARM_URL!,
  apiKey: process.env.SWARM_APP_TOKEN!
});

// 1. Submit non-blocking async job (avoids edge HTTP timeouts)
const job = await swarm.analyzeAsync({
  task: 'Deep multi-seat slate synthesis',
  data: slateText,
  enableDeepAnalysis: true,
  callerScorecards: ${scorecardJson}
});

// 2. Poll until completion and retrieve Flight Recorder debug trace
const finalJob = await swarm.pollJob(job.workflowId, {
  intervalMs: 1500,
  timeoutMs: 120000
});

if (finalJob.status === 'done') {
  const debugTrace = await swarm.getRunDebug(job.workflowId);
  console.log('Consensus:', finalJob.result.consensus?.pillarCandidates);
  console.log('Seat timings:', debugTrace?.seatTimings);
}`;
    }

    if (snippetPattern === 'morning_v2') {
      return `import { SwarmClient } from 'the-perfect-swarm/client';

const swarm = new SwarmClient({
  mode: 'remote',
  appId: 'duelodds',
  serverUrl: process.env.SWARM_URL!,
  apiKey: process.env.SWARM_APP_TOKEN!
});

// Inspect runtime capabilities & active free-tier providers first
const capabilities = await swarm.getCapabilities();
console.log('Grounding invariants:', capabilities.groundingInvariants.map((g) => g.id));

// Trigger Morning V2 slate judgment asynchronously
const submission = await swarm.morningAsync({ date: '2026-12-05' });
const batch = await swarm.pollJob(submission.workflowId);
console.log(batch.result);`;
    }

    if (snippetPattern === 'generalized_feedback') {
      return `import { SwarmClient } from 'the-perfect-swarm/client';

const swarm = new SwarmClient({
  mode: 'remote',
  appId: 'ops-copilot',
  serverUrl: process.env.SWARM_URL!,
  apiKey: process.env.SWARM_APP_TOKEN!
});

// 1. Analyze arbitrary JSON / CSV / log payloads (auto-normalized + [ROW_#] verified)
const run = await swarm.analyze({
  task: 'Identify p95 latency root cause and anomalous rows.',
  domain: 'observability_logs',
  data: logPayload
});
console.log('Fact grounding audit:', run.finalAnalysis.universalGroundingAudit);

// 2. Submit generalized rubric/numeric/correction feedback to distill a reusable domain guardrail
const feedbackRes = await swarm.submitFeedback({
  workflowId: run.workflowId!,
  domain: 'observability_logs',
  rubricScore: 0.42,
  numericActual: 2150,
  numericPredicted: 980,
  correctionText: 'Include upstream payment-gateway retries when latency exceeds 1500ms.'
});
console.log('Distilled guardrail:', feedbackRes.distilledGuardrail);`;
    }

    return `import { SwarmClient } from 'the-perfect-swarm/client';

const swarm = new SwarmClient({
  mode: 'remote',
  appId: 'duelodds',
  serverUrl: process.env.SWARM_URL!,
  apiKey: process.env.SWARM_APP_TOKEN!
});

// Record graded outcome (updates Analyst Ledger reliability & probability calibration)
await swarm.submitFeedback({
  workflowId: 'wf-1796150318790',
  outcome: 'win',
  predictedProbability: 0.64,
  closingLineValue: 1.5,
  sportKey: 'nba',
  market: 'spread'
});

// Recalibrate reward weights & inspect updated metrics
await swarm.calibrate({ minSamples: 5, autoApply: true });
const metrics = await swarm.getMetrics();
console.log('Analyst Ledger accuracy:', metrics.analystAccuracy);`;
  }, [snippetPattern, scorecardPayload]);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const handleDownloadOpenApi = () => {
    if (!openApiSpec) return;
    const blob = new Blob([JSON.stringify(openApiSpec, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'perfect-swarm-openapi-3.1.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleAddConfluenceRule = () => {
    if (!newSelection.trim()) return;
    setConfluenceEntries((prev) => [
      ...prev,
      {
        ...(newRowId.trim() ? { rowId: newRowId.trim().toUpperCase() } : {}),
        ...(newEventId.trim() ? { eventId: newEventId.trim() } : {}),
        selection: newSelection.trim(),
        tier: newTier,
        ...(newReason.trim() ? { reason: newReason.trim() } : {})
      }
    ]);
    setNewSelection('');
    setNewReason('');
  };

  const handleLoadIntoActiveSwarm = () => {
    const sampleSlate = [
      'Game: Boston Celtics (20-5) @ New York Knicks (16-9) | event_id=nba-20261205-bos-nyk',
      'Options: R1 Boston Celtics -3.5 (-110) | R2 New York Knicks +3.5 (-110)',
      'Health Balance: Knicks starting PG Questionable (ankle); Celtics 0 OUT, 0 Q',
      'Steam: -3.0 -> -3.5 toward Boston Celtics | Price Tier: fair',
      '',
      'Game: Los Angeles Lakers (13-11, B2B) @ Denver Nuggets (17-7) | event_id=nba-20261205-lal-den',
      'Options: R3 Denver Nuggets -6.5 (-105) | R4 Los Angeles Lakers +6.5 (-115)',
      'Health Balance: Lakers 1 OUT, 2 Q (B2B fatigue) | Nuggets healthy',
      'Steam: Nuggets -5.5 -> -6.5 (reverse steam against Lakers) | Price Tier: taxed on +6.5'
    ].join('\n');

    const fullData = compactScorecardBlock
      ? `${compactScorecardBlock}\n\n${sampleSlate}`
      : sampleSlate;
    const taskPrompt =
      'Evaluate this slate using the supplied caller scorecards, multi-pillar dossier evidence, and consensus weights. Recommend the highest-conviction play and explicitly reject any BLOCKED TRAP or QUARANTINED archetypes.';

    onLoadIntoSwarm(taskPrompt, fullData);
  };

  return (
    <div className="space-y-6">
      {/* Header & Sub-navigation */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-neutral-100 pb-4">
        <div>
          <h2 className="text-xl font-medium text-neutral-900 flex items-center gap-2">
            <Blocks className="w-5 h-5 text-indigo-600" />
            SDK &amp; Capabilities Explorer
          </h2>
          <p className="text-sm text-neutral-500 mt-1">
            Inspect live contracts, author caller scorecards, simulate multi-pillar consensus weights, and copy typed client integrations.
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5 bg-neutral-100 p-1 rounded-xl">
          {[
            { id: 'capabilities', label: 'Capabilities & OpenAPI' },
            { id: 'universal', label: 'Universal Workbench' },
            { id: 'scorecards', label: 'Scorecard Studio' },
            { id: 'consensus', label: 'Consensus Simulator' },
            { id: 'sdk', label: 'SwarmClient SDK' }
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setPanel(item.id as ExplorerPanel)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                panel === item.id
                  ? 'bg-white text-indigo-700 shadow-sm border border-neutral-200'
                  : 'text-neutral-600 hover:text-neutral-900'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* PANEL 1b: Universal Data Normalization & Fact Verification Workbench */}
      {panel === 'universal' && (
        <UniversalDataWorkbench onLoadIntoSwarm={onLoadIntoSwarm} />
      )}

      {/* PANEL 1: Capabilities & OpenAPI */}
      {panel === 'capabilities' && (
        <div className="space-y-6">
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs font-mono text-neutral-500">
              Discovery Endpoints:{' '}
              <span className="text-neutral-800 font-semibold">/api/swarm/capabilities</span> &amp;{' '}
              <span className="text-neutral-800 font-semibold">/api/swarm/openapi.json</span>
            </div>
            <div className="flex items-center gap-2">
              {openApiSpec && (
                <button
                  type="button"
                  onClick={handleDownloadOpenApi}
                  className="text-xs font-medium text-neutral-700 hover:text-neutral-900 bg-neutral-100 hover:bg-neutral-200 px-3 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download OpenAPI JSON
                </button>
              )}
              <button
                type="button"
                onClick={fetchDiscovery}
                disabled={capLoading}
                className="text-xs font-medium text-indigo-600 hover:text-indigo-800 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-3 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${capLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          {isAuthError && (
            <div className="p-4 bg-neutral-50 border border-neutral-200 rounded-xl flex items-start gap-3 text-sm text-neutral-700">
              <Key className="w-5 h-5 text-indigo-600 flex-shrink-0 mt-0.5" />
              <div>
                <div className="font-medium text-neutral-900">App Token Required for Live Server Inspection</div>
                <p className="text-xs text-neutral-500 mt-0.5">
                  Configure your Swarm App Token in Settings to load live provider statuses and endpoints. Scorecard Studio, Consensus Simulator, and SDK Codegen remain fully interactive offline.
                </p>
              </div>
            </div>
          )}

          {capError && !isAuthError && (
            <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700">
              {capError}
            </div>
          )}

          {manifest && (
            <>
              {/* Summary Tiles */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3.5 bg-neutral-50 rounded-xl border border-neutral-200">
                  <div className="text-[11px] uppercase tracking-wider text-neutral-500 font-semibold">Contract Version</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-neutral-900 mt-1">
                    v{manifest.contractVersion}
                  </div>
                </div>
                <div className="p-3.5 bg-neutral-50 rounded-xl border border-neutral-200">
                  <div className="text-[11px] uppercase tracking-wider text-neutral-500 font-semibold">Endpoints</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-neutral-900 mt-1">
                    {manifest.endpoints.length}
                  </div>
                </div>
                <div className="p-3.5 bg-neutral-50 rounded-xl border border-neutral-200">
                  <div className="text-[11px] uppercase tracking-wider text-neutral-500 font-semibold">Grounding Locks</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-emerald-700 mt-1">
                    {manifest.groundingInvariants.length} active
                  </div>
                </div>
                <div className="p-3.5 bg-neutral-50 rounded-xl border border-neutral-200">
                  <div className="text-[11px] uppercase tracking-wider text-neutral-500 font-semibold">Configured Providers</div>
                  <div className="text-lg font-semibold font-mono tabular-nums text-indigo-700 mt-1">
                    {manifest.activeProviders.filter((p) => p.configured).length} / {manifest.activeProviders.length}
                  </div>
                </div>
              </div>

              {/* Active Providers & Grounding Invariants */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl border border-neutral-200 bg-white space-y-3">
                  <h3 className="text-sm font-semibold text-neutral-800 flex items-center gap-2">
                    <Layers className="w-4 h-4 text-indigo-600" />
                    Active LLM Providers
                  </h3>
                  <div className="space-y-2">
                    {manifest.activeProviders.map((prov) => (
                      <div key={prov.provider} className="flex items-center justify-between text-xs py-1 border-b border-neutral-100 last:border-0">
                        <div>
                          <span className="font-semibold text-neutral-800 capitalize">{prov.provider}</span>
                          <span className="ml-2 font-mono text-neutral-500">{prov.defaultModel}</span>
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded-md font-medium ${
                            prov.configured
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-neutral-100 text-neutral-500 border border-neutral-200'
                          }`}
                        >
                          {prov.configured ? 'Configured' : 'Not Set'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="p-4 rounded-xl border border-neutral-200 bg-white space-y-3">
                  <h3 className="text-sm font-semibold text-neutral-800 flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-600" />
                    Enforced Grounding Invariants
                  </h3>
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {manifest.groundingInvariants.map((inv) => (
                      <div key={inv.id} className="text-xs p-2.5 bg-neutral-50 rounded-lg border border-neutral-100">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-neutral-800">{inv.id}</span>
                          <span className="text-[11px] font-medium text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded">
                            {inv.stage}
                          </span>
                        </div>
                        <p className="text-neutral-600 mt-1 leading-relaxed">{inv.description}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Endpoints Table */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold text-neutral-800">API Endpoints</h3>
                  <div className="relative w-64">
                    <Filter className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-2.5" />
                    <input
                      type="text"
                      value={endpointFilter}
                      onChange={(e) => setEndpointFilter(e.target.value)}
                      placeholder="Filter endpoints..."
                      className="w-full pl-8 pr-3 py-1.5 text-xs border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                <div className="border border-neutral-200 rounded-xl overflow-hidden divide-y divide-neutral-100">
                  {filteredEndpoints.map((ep) => (
                    <div key={ep.id} className="p-3 bg-white hover:bg-neutral-50/70 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span
                            className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded ${
                              ep.method === 'POST'
                                ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                                : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            }`}
                          >
                            {ep.method}
                          </span>
                          <code className="text-xs font-mono font-semibold text-neutral-900">{ep.path}</code>
                        </div>
                        <p className="text-xs text-neutral-600 mt-1">{ep.summary}</p>
                      </div>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        {ep.supportsAsync && (
                          <span className="text-[11px] px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                            async
                          </span>
                        )}
                        {ep.streaming && (
                          <span className="text-[11px] px-2 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200">
                            SSE
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Registered Tools */}
              <div className="space-y-2">
                <h3 className="text-sm font-semibold text-neutral-800 flex items-center gap-2">
                  <Wrench className="w-4 h-4 text-neutral-500" />
                  Registered Tool Catalog ({manifest.toolCatalog.length})
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {manifest.toolCatalog.map((tool) => (
                    <div key={tool.name} className="p-3 bg-neutral-50 rounded-xl border border-neutral-200 text-xs">
                      <div className="font-mono font-semibold text-neutral-900">{tool.name}</div>
                      <div className="text-neutral-600 mt-1 line-clamp-2">{tool.description}</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* OpenAPI Preview Toggle */}
              {openApiSpec && (
                <div className="border border-neutral-200 rounded-xl overflow-hidden">
                  <div className="px-4 py-2.5 bg-neutral-50 border-b border-neutral-200 flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setShowOpenApiJson((v) => !v)}
                      className="text-xs font-semibold text-neutral-800 hover:text-indigo-700"
                    >
                      {showOpenApiJson ? 'Hide' : 'Show'} OpenAPI 3.1.0 Specification JSON
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopy('openapi', JSON.stringify(openApiSpec, null, 2))}
                      className="text-xs font-medium text-neutral-600 hover:text-neutral-900 flex items-center gap-1"
                    >
                      {copiedId === 'openapi' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedId === 'openapi' ? 'Copied' : 'Copy JSON'}
                    </button>
                  </div>
                  {showOpenApiJson && (
                    <pre className="p-4 text-[11px] font-mono bg-neutral-900 text-neutral-100 max-h-80 overflow-auto">
                      {JSON.stringify(openApiSpec, null, 2)}
                    </pre>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* PANEL 2: Interactive Caller Scorecard Studio */}
      {panel === 'scorecards' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-indigo-50/70 border border-indigo-200 rounded-xl p-4">
            <div className="text-xs text-indigo-950">
              <div className="font-semibold text-sm">Structured Caller Scorecards &amp; Guardrails</div>
              <p className="text-indigo-800 mt-0.5">
                Rules defined here are deterministically enforced at Stage 1/2 prompt injection and Stage 3 pick verification (`[BLOCKED TRAP - DO NOT BET]`, `[QUARANTINED &lt;55%]`, `[PARLAY COLD SPOT]`).
              </p>
            </div>
            <button
              type="button"
              onClick={handleLoadIntoActiveSwarm}
              className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium rounded-xl flex items-center gap-1.5 flex-shrink-0 transition-colors"
            >
              <Play className="w-3.5 h-3.5" />
              Load into Active Swarm Task
            </button>
          </div>

          {/* Confluence Rules List + Quick Add */}
          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-neutral-800">Confluence &amp; Trap Entries</h3>
            <div className="space-y-2">
              {confluenceEntries.map((entry, idx) => (
                <div
                  key={`${entry.eventId || ''}-${entry.rowId || ''}-${idx}`}
                  className="p-3 rounded-xl border border-neutral-200 bg-neutral-50/60 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`px-2 py-0.5 rounded font-semibold ${
                          entry.tier === 'VERIFIED_ANCHOR'
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-red-100 text-red-800'
                        }`}
                      >
                        {entry.tier}
                      </span>
                      {entry.rowId && <code className="font-mono font-semibold text-neutral-700">{entry.rowId}</code>}
                      {entry.eventId && <code className="font-mono text-neutral-500">{entry.eventId}</code>}
                      <span className="font-medium text-neutral-900">{entry.selection}</span>
                    </div>
                    {entry.reason && <div className="text-neutral-500">{entry.reason}</div>}
                  </div>
                  <button
                    type="button"
                    onClick={() => setConfluenceEntries((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1.5 text-neutral-400 hover:text-red-600 rounded-lg"
                    title="Remove rule"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 p-3 bg-white border border-neutral-200 rounded-xl">
              <input
                type="text"
                value={newRowId}
                onChange={(e) => setNewRowId(e.target.value)}
                placeholder="Row (R2)"
                className="sm:col-span-2 px-2.5 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
              />
              <input
                type="text"
                value={newEventId}
                onChange={(e) => setNewEventId(e.target.value)}
                placeholder="event_id"
                className="sm:col-span-3 px-2.5 py-1.5 text-xs font-mono border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
              />
              <input
                type="text"
                value={newSelection}
                onChange={(e) => setNewSelection(e.target.value)}
                placeholder="Team / line selection"
                className="sm:col-span-3 px-2.5 py-1.5 text-xs border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
              />
              <select
                value={newTier}
                onChange={(e) => setNewTier(e.target.value as 'VERIFIED_ANCHOR' | 'BLOCKED_TRAP')}
                className="sm:col-span-2 px-2 py-1.5 text-xs border border-neutral-300 rounded-lg bg-white outline-none focus:border-indigo-500"
              >
                <option value="VERIFIED_ANCHOR">VERIFIED_ANCHOR</option>
                <option value="BLOCKED_TRAP">BLOCKED_TRAP</option>
              </select>
              <button
                type="button"
                onClick={handleAddConfluenceRule}
                className="sm:col-span-2 px-3 py-1.5 bg-neutral-900 hover:bg-neutral-800 text-white text-xs font-medium rounded-lg flex items-center justify-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Rule
              </button>
              <input
                type="text"
                value={newReason}
                onChange={(e) => setNewReason(e.target.value)}
                placeholder="Optional rationale (e.g., Reverse steam / B2B fatigue)"
                className="sm:col-span-12 px-2.5 py-1.5 text-xs border border-neutral-300 rounded-lg outline-none focus:border-indigo-500"
              />
            </div>
          </div>

          {/* Archetypes & Cold Spots */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-neutral-800">Empirical Archetypes ({archetypeEntries.length})</h3>
              {archetypeEntries.map((arch, idx) => (
                <div key={idx} className="p-3 bg-neutral-50 border border-neutral-200 rounded-xl flex items-center justify-between gap-2 text-xs">
                  <div>
                    <span
                      className={`px-1.5 py-0.5 rounded font-semibold mr-2 ${
                        arch.status === 'QUARANTINED' ? 'bg-red-100 text-red-800' : 'bg-emerald-100 text-emerald-800'
                      }`}
                    >
                      {arch.status}
                    </span>
                    <span className="font-medium text-neutral-800">{arch.description}</span>
                    {arch.winRatePct !== undefined && (
                      <span className="ml-2 font-mono text-neutral-500">{arch.winRatePct}%</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setArchetypeEntries((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-neutral-400 hover:text-red-600 p-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>

            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-neutral-800">Ledger Cold Spot Guardrails ({coldSpotGuardrails.length})</h3>
              {coldSpotGuardrails.map((cs, idx) => (
                <div key={idx} className="p-3 bg-neutral-50 border border-neutral-200 rounded-xl flex items-center justify-between gap-2 text-xs">
                  <div>
                    <span className="px-1.5 py-0.5 rounded font-semibold bg-amber-100 text-amber-800 mr-2">
                      {cs.rule}
                    </span>
                    <span className="font-medium text-neutral-800">{cs.description}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setColdSpotGuardrails((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-neutral-400 hover:text-red-600 p-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Output Preview */}
          <div className="border border-neutral-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 bg-neutral-50 border-b border-neutral-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setScorecardView('compact')}
                  className={`text-xs px-2.5 py-1 rounded-md font-medium ${
                    scorecardView === 'compact' ? 'bg-white text-indigo-700 shadow-sm border border-neutral-200' : 'text-neutral-600'
                  }`}
                >
                  Compact Text Block
                </button>
                <button
                  type="button"
                  onClick={() => setScorecardView('json')}
                  className={`text-xs px-2.5 py-1 rounded-md font-medium ${
                    scorecardView === 'json' ? 'bg-white text-indigo-700 shadow-sm border border-neutral-200' : 'text-neutral-600'
                  }`}
                >
                  Structured JSON (`callerScorecards`)
                </button>
              </div>
              <button
                type="button"
                onClick={() =>
                  handleCopy(
                    'scorecard_preview',
                    scorecardView === 'compact' ? compactScorecardBlock : JSON.stringify(scorecardPayload, null, 2)
                  )
                }
                className="text-xs font-medium text-neutral-600 hover:text-neutral-900 flex items-center gap-1"
              >
                {copiedId === 'scorecard_preview' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === 'scorecard_preview' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="p-4 text-xs font-mono bg-neutral-900 text-neutral-100 overflow-x-auto whitespace-pre-wrap">
              {scorecardView === 'compact'
                ? compactScorecardBlock || '// No scorecard entries active'
                : JSON.stringify(scorecardPayload, null, 2)}
            </pre>
          </div>
        </div>
      )}

      {/* PANEL 3: Multi-Pillar Consensus Weighting Simulator */}
      {panel === 'consensus' && (
        <div className="space-y-6">
          <div className="p-4 bg-neutral-50 border border-neutral-200 rounded-xl text-xs text-neutral-700 flex items-start gap-3">
            <Scale className="w-5 h-5 text-indigo-600 flex-shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-sm text-neutral-900">Multi-Pillar Consensus Weighting Formula</div>
              <p className="mt-0.5 text-neutral-600">
                Simulate how the Swarm scores candidate picks by combining Analyst Ledger reliability, seat agreement ratio, 3-pillar dossier signals (Fundamentals, Health Balance, Steam), price tiers, caller scorecard overrides, and cross-seat conflict penalties.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-6">
            <div className="md:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">
                  Proposing Seats ({simSeats} / {simTotalSeats})
                </label>
                <input
                  type="range"
                  min={1}
                  max={simTotalSeats}
                  value={simSeats}
                  onChange={(e) => setSimSeats(Number(e.target.value))}
                  className="w-full accent-indigo-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">
                  Analyst Ledger Win Rate (<span className="font-mono tabular-nums">{simLedgerAcc}%</span>)
                </label>
                <input
                  type="range"
                  min={35}
                  max={90}
                  value={simLedgerAcc}
                  onChange={(e) => setSimLedgerAcc(Number(e.target.value))}
                  className="w-full accent-indigo-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">Fundamentals Pillar</label>
                <select
                  value={simFundamentals}
                  onChange={(e) => setSimFundamentals(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs border border-neutral-300 rounded-lg bg-white"
                >
                  <option value="aligned">Aligned (+0.14)</option>
                  <option value="neutral">Neutral (0.00)</option>
                  <option value="against">Against (-0.12)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">Health Balance Pillar</label>
                <select
                  value={simHealth}
                  onChange={(e) => setSimHealth(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs border border-neutral-300 rounded-lg bg-white"
                >
                  <option value="aligned">Aligned / Symmetric (+0.10)</option>
                  <option value="unavailable">Unavailable (0.00)</option>
                  <option value="uncertain">Uncertain Questionable (-0.06)</option>
                  <option value="against">Against (-0.14)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">Directional Market Steam</label>
                <select
                  value={simSteam}
                  onChange={(e) => setSimSteam(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs border border-neutral-300 rounded-lg bg-white"
                >
                  <option value="toward">Toward Pick (+0.14)</option>
                  <option value="neutral">Neutral (0.00)</option>
                  <option value="against">Against Pick (-0.14)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">Row Price Tier</label>
                <select
                  value={simPriceTier}
                  onChange={(e) => setSimPriceTier(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs border border-neutral-300 rounded-lg bg-white"
                >
                  <option value="value">Value (+0.08)</option>
                  <option value="fair">Fair (+0.04)</option>
                  <option value="taxed">Taxed (-0.08)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 mb-1">Caller Scorecard Tag</label>
                <select
                  value={simCallerTag}
                  onChange={(e) => setSimCallerTag(e.target.value as any)}
                  className="w-full px-3 py-2 text-xs border border-neutral-300 rounded-lg bg-white"
                >
                  <option value="NONE">None (0.00)</option>
                  <option value="VERIFIED_ANCHOR">VERIFIED_ANCHOR (+0.12)</option>
                  <option value="COLD_SPOT">COLD_SPOT (-0.08)</option>
                  <option value="BLOCKED_TRAP">BLOCKED_TRAP (Cap 0.10)</option>
                </select>
              </div>

              <div className="flex items-end pb-1">
                <label className="flex items-center gap-2 text-xs text-neutral-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={simConflict}
                    onChange={(e) => setSimConflict(e.target.checked)}
                    className="h-4 w-4 accent-indigo-600 rounded"
                  />
                  Opposing Seat Conflict (-0.22)
                </label>
              </div>
            </div>

            {/* Simulated Verdict Card */}
            <div className="md:col-span-5 p-5 bg-white border border-neutral-200 rounded-2xl shadow-sm flex flex-col justify-between space-y-4">
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500">
                  Simulated Consensus Output
                </div>
                <div className="mt-3 flex items-baseline gap-3">
                  <span className="text-4xl font-semibold font-mono tabular-nums text-neutral-900">
                    {simulatedConsensus.score.toFixed(3)}
                  </span>
                  <span className="text-xs text-neutral-500 font-mono tabular-nums">/ 0.990 max</span>
                </div>
                <div className="mt-3 w-full h-2.5 bg-neutral-100 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-200 ${
                      simulatedConsensus.action === 'prioritize'
                        ? 'bg-emerald-500'
                        : simulatedConsensus.action === 'caution'
                          ? 'bg-amber-500'
                          : 'bg-red-500'
                    }`}
                    style={{ width: `${Math.round(simulatedConsensus.score * 100)}%` }}
                  />
                </div>
              </div>

              <div className="space-y-2 text-xs border-t border-neutral-100 pt-3">
                <div className="flex justify-between">
                  <span className="text-neutral-500">Aligned Pillars</span>
                  <span className="font-mono font-semibold text-neutral-900 tabular-nums">
                    {simulatedConsensus.alignedCount} / 3
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-neutral-500">Compiler Action</span>
                  <span
                    className={`px-2.5 py-0.5 rounded-md font-semibold uppercase text-[11px] ${
                      simulatedConsensus.action === 'prioritize'
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : simulatedConsensus.action === 'caution'
                          ? 'bg-amber-50 text-amber-800 border border-amber-200'
                          : 'bg-red-50 text-red-700 border border-red-200'
                    }`}
                  >
                    {simulatedConsensus.action}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* PANEL 4: TypeScript SwarmClient SDK Generator */}
      {panel === 'sdk' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              {[
                { id: 'analyze_scorecards', label: 'Analyze + Scorecards + Envelope' },
                { id: 'generalized_feedback', label: 'Universal Data + Rule Distillation' },
                { id: 'async_polling', label: 'Async Job + Debug Trace' },
                { id: 'morning_v2', label: 'Morning V2 + Discovery' },
                { id: 'feedback_calibration', label: 'Feedback + Calibration' }
              ].map((pat) => (
                <button
                  key={pat.id}
                  type="button"
                  onClick={() => setSnippetPattern(pat.id as SdkSnippetPattern)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                    snippetPattern === pat.id
                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                      : 'bg-white text-neutral-600 border-neutral-200 hover:bg-neutral-50'
                  }`}
                >
                  {pat.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => handleCopy('sdk_snippet', generatedSnippet)}
              className="px-3 py-1.5 bg-neutral-900 hover:bg-neutral-800 text-white rounded-lg text-xs font-medium flex items-center gap-1.5"
            >
              {copiedId === 'sdk_snippet' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedId === 'sdk_snippet' ? 'Copied TypeScript' : 'Copy Snippet'}
            </button>
          </div>

          <div className="border border-neutral-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2 bg-neutral-900 border-b border-neutral-800 flex items-center gap-2 text-xs text-neutral-400 font-mono">
              <Code2 className="w-3.5 h-3.5 text-indigo-400" />
              integration-example.ts
            </div>
            <pre className="p-4 text-xs font-mono bg-neutral-950 text-neutral-100 overflow-x-auto leading-relaxed">
              {generatedSnippet}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
