/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useRef, useState } from 'react';
import { Loader2, BrainCircuit, FileText, Activity, AlertCircle, Settings, Square } from 'lucide-react';
import { SettingsModal } from './components/SettingsModal';
import { SwarmEventTimeline } from './components/SwarmEventTimeline';
import { AnalysisViewer } from './components/AnalysisViewer';
import { useSwarmSettings } from './hooks/useSwarmSettings';
import { useSwarmExecution } from './hooks/useSwarmExecution';

async function importWithRetry<T>(loader: () => Promise<T>, retries = 3, baseDelayMs = 300): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await loader();
    } catch (err) {
      lastError = err;
      if (attempt < retries - 1) {
        await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

function createRetryableLazy<P extends object>(
  loader: () => Promise<{ default: React.ComponentType<P> }>,
  fallbackLabel = 'module'
) {
  const makeLazy = (onRetry: () => void) =>
    React.lazy(async () => {
      try {
        return await importWithRetry(loader);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err || 'Failed to load module');
        const FallbackComponent: React.FC<P> = () => (
          <div className="p-6 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
              <span>Failed to load {fallbackLabel}: {message}</span>
            </div>
            <button
              type="button"
              onClick={onRetry}
              className="px-3 py-1.5 bg-white border border-red-300 rounded-lg text-xs font-medium text-red-700 hover:bg-red-100 transition-colors"
            >
              Retry
            </button>
          </div>
        );
        return { default: FallbackComponent };
      }
    });

  const RetryableComponent: React.FC<P> = (props) => {
    const [, setRetryCount] = useState(0);
    const lazyRef = useRef<React.LazyExoticComponent<React.ComponentType<P>> | null>(null);
    const triggerRetry = () => {
      lazyRef.current = makeLazy(triggerRetry);
      setRetryCount((c) => c + 1);
    };
    if (!lazyRef.current) {
      lazyRef.current = makeLazy(triggerRetry);
    }
    const LazyComp = lazyRef.current;
    return (
      <React.Suspense fallback={<div className="p-8 text-center text-neutral-500">Loading {fallbackLabel}...</div>}>
        <LazyComp {...props} />
      </React.Suspense>
    );
  };
  return RetryableComponent;
}

const CortexDiagnosticsViewer = createRetryableLazy(
  () => import('./components/CortexDiagnosticsViewer').then(module => ({ default: module.CortexDiagnosticsViewer })),
  'diagnostics'
);
const OptimizationRunner = createRetryableLazy(
  () => import('./components/optimization/OptimizationRunner').then(module => ({ default: module.OptimizationRunner })),
  'optimizer'
);
const SdkCapabilityExplorer = createRetryableLazy(
  () => import('./components/sdk/SdkCapabilityExplorer').then(module => ({ default: module.SdkCapabilityExplorer })),
  'SDK explorer'
);

export default function App() {
  const [activeTab, setActiveTab] = useState<'trace' | 'optimization' | 'sdk'>('trace');
  const [hasOpenedOptimization, setHasOpenedOptimization] = useState(false);
  const [hasOpenedSdk, setHasOpenedSdk] = useState(false);
  const [task, setTask] = useState('');
  const [data, setData] = useState('');

  const {
    settings,
    updateSetting,
    updateAgent,
    applyModelToSettings,
    showSettings,
    setShowSettings,
    envStatus
  } = useSwarmSettings();

  const {
    loading,
    events,
    finalAnalysis,
    progressiveStage,
    error,
    expandedEvents,
    toggleEvent,
    runSwarm,
    cancelSwarm
  } = useSwarmExecution();

  const MAX_DATA_CHARS = 500000;
  const MAX_TASK_CHARS = 20000;

  const isDataOverLimit = data.length > MAX_DATA_CHARS;
  const isTaskOverLimit = task.length > MAX_TASK_CHARS;
  const isOverLimit = isDataOverLimit || isTaskOverLimit;

  const overLimitMessage = isDataOverLimit && isTaskOverLimit
    ? `Raw Data exceeds ${MAX_DATA_CHARS.toLocaleString()} characters and Objective exceeds ${MAX_TASK_CHARS.toLocaleString()} characters.`
    : isDataOverLimit
    ? `Raw Data exceeds maximum allowed size (${MAX_DATA_CHARS.toLocaleString()} characters).`
    : isTaskOverLimit
    ? `Objective exceeds maximum allowed size (${MAX_TASK_CHARS.toLocaleString()} characters).`
    : '';

  const handleRunSwarm = () => {
    if (isOverLimit) return;
    runSwarm(task, data, settings);
  };

  const handleLoadSampleDataset = () => {
    const sampleRows = [
      'week,region,revenue_usd,latency_p99_ms,churn_rate,conversion_prob',
      '2026-W01,NA-East,142500,118,0.021,0.142',
      '2026-W02,NA-East,146800,121,0.020,0.145',
      '2026-W03,NA-East,151200,119,0.019,0.149',
      '2026-W04,NA-East,155900,124,0.020,0.152',
      '2026-W05,NA-East,160400,122,0.018,0.156',
      '2026-W06,NA-East,164100,125,0.019,0.158',
      '2026-W07,NA-East,169300,120,0.017,0.163',
      '2026-W08,NA-East,174800,489,0.068,0.091',
      '2026-W09,NA-East,178200,123,0.018,0.166',
      '2026-W10,NA-East,183600,119,0.017,0.171',
      '2026-W11,NA-East,189100,121,0.016,0.175',
      '2026-W12,NA-East,194500,118,0.016,0.179',
      '2026-W13,NA-East,199800,120,0.015,0.183',
      '2026-W14,NA-East,205400,117,0.015,0.188',
      '2026-W15,NA-East,211000,119,0.014,0.192',
      '2026-W16,NA-East,216900,116,0.014,0.196',
    ].join('\n');
    setData(sampleRows);
    setTask('Forecast revenue_usd for the next 3 weeks, isolate the W08 latency/churn anomaly row, and estimate probability of exceeding $230k revenue.');
    updateSetting('optimizationSettings', {
      ...(settings.optimizationSettings || {}),
      enablePreAggregationSketch: true,
      enableProviderSharding: true,
      enableMathGrounding: true,
    });
  };

  const optSettings = settings.optimizationSettings || {};

  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900 p-8 font-sans">
      <div className="max-w-6xl mx-auto space-y-8">

        <header className="border-b border-neutral-200 pb-6 flex items-start justify-between">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight text-neutral-800 flex items-center gap-3">
              <BrainCircuit className="w-8 h-8 text-indigo-600" />
              AI Swarm Debugger
            </h1>
            <p className="text-neutral-500 mt-2">
              Execute tasks through multiple specialized LLMs and track their logic, inputs, outputs, and errors.
            </p>
          </div>
          <button
            onClick={() => setShowSettings(true)}
            className="p-2 text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100 rounded-xl transition-colors"
            title="Configure Swarm Settings"
          >
            <Settings className="w-6 h-6" />
          </button>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">

          {/* Left Column: Input Form */}
          <div className="lg:col-span-4 space-y-6">
            <div className="bg-white p-6 rounded-2xl shadow-sm border border-neutral-200 sticky top-8">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-medium flex items-center gap-2">
                  <FileText className="w-5 h-5 text-neutral-500" />
                  Input Data & Task
                </h2>
                <button
                  type="button"
                  onClick={handleLoadSampleDataset}
                  className="text-xs font-medium text-indigo-600 hover:text-indigo-800 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-2.5 py-1 rounded-lg transition-colors"
                >
                  Load Quant Sample
                </button>
              </div>

              <div className="space-y-4">
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-sm font-medium text-neutral-700">
                      Raw Data
                    </label>
                    <span className={`text-xs font-mono tabular-nums ${isDataOverLimit ? 'text-red-600 font-semibold' : 'text-neutral-500'}`}>
                      {`${data.length.toLocaleString()} / ${MAX_DATA_CHARS.toLocaleString()}`}
                    </span>
                  </div>
                  <textarea
                    className={`w-full h-48 px-4 py-3 rounded-xl border transition-colors outline-none resize-none font-mono text-sm ${
                      isDataOverLimit
                        ? 'border-red-400 focus:border-red-500 focus:ring-2 focus:ring-red-200'
                        : 'border-neutral-300 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200'
                    }`}
                    placeholder="Paste your raw data here (logs, text, CSV, etc.)..."
                    value={data}
                    onChange={(e) => setData(e.target.value)}
                  />
                </div>

                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-sm font-medium text-neutral-700">
                      Objective / Task
                    </label>
                    <span className={`text-xs font-mono tabular-nums ${isTaskOverLimit ? 'text-red-600 font-semibold' : 'text-neutral-500'}`}>
                      {`${task.length.toLocaleString()} / ${MAX_TASK_CHARS.toLocaleString()}`}
                    </span>
                  </div>
                  <input
                    type="text"
                    className={`w-full px-4 py-3 rounded-xl border transition-colors outline-none ${
                      isTaskOverLimit
                        ? 'border-red-400 focus:border-red-500 focus:ring-2 focus:ring-red-200'
                        : 'border-neutral-300 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200'
                    }`}
                    placeholder="e.g., Extract sentiments."
                    value={task}
                    onChange={(e) => setTask(e.target.value)}
                  />
                </div>

                {/* Large-Data & Quantitative Pipeline Controls */}
                <div className="pt-2 border-t border-neutral-100 space-y-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-500 block">
                    Ingestion & Intelligence Pipeline
                  </span>
                  <div className="grid grid-cols-1 gap-1.5 text-xs">
                    <label className="flex items-center justify-between py-1 px-2 rounded-lg hover:bg-neutral-50 cursor-pointer">
                      <span className="text-neutral-700">Pre-Aggregation Columnar Sketch</span>
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5 accent-indigo-600 rounded"
                        checked={optSettings.enablePreAggregationSketch ?? false}
                        onChange={(e) => updateSetting('optimizationSettings', {
                          ...optSettings,
                          enablePreAggregationSketch: e.target.checked
                        })}
                      />
                    </label>
                    <label className="flex items-center justify-between py-1 px-2 rounded-lg hover:bg-neutral-50 cursor-pointer">
                      <span className="text-neutral-700">Provider-Aware Adaptive Shards</span>
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5 accent-indigo-600 rounded"
                        checked={optSettings.enableProviderSharding ?? false}
                        onChange={(e) => updateSetting('optimizationSettings', {
                          ...optSettings,
                          enableProviderSharding: e.target.checked
                        })}
                      />
                    </label>
                    <label className="flex items-center justify-between py-1 px-2 rounded-lg hover:bg-neutral-50 cursor-pointer">
                      <span className="text-neutral-700">Deterministic Math & Forecast Grounding</span>
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5 accent-indigo-600 rounded"
                        checked={optSettings.enableMathGrounding !== false}
                        onChange={(e) => updateSetting('optimizationSettings', {
                          ...optSettings,
                          enableMathGrounding: e.target.checked
                        })}
                      />
                    </label>
                  </div>
                </div>

                {isOverLimit && (
                  <div className="p-4 bg-red-50 text-red-700 rounded-xl border border-red-100 text-sm flex gap-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0" />
                    <span>{overLimitMessage}</span>
                  </div>
                )}

                {loading ? (
                  <div className="flex gap-2">
                    <button
                      disabled
                      className="flex-1 bg-indigo-600/85 text-white font-medium py-3 rounded-xl flex items-center justify-center gap-2 cursor-wait"
                    >
                      <Loader2 className="w-5 h-5 animate-spin" />
                      Analyzing ({events.length} {events.length === 1 ? 'event' : 'events'})...
                    </button>
                    <button
                      onClick={cancelSwarm}
                      type="button"
                      className="px-4 bg-red-50 hover:bg-red-100 text-red-700 font-medium py-3 rounded-xl transition-colors border border-red-200 flex items-center justify-center gap-1.5"
                      title="Cancel analysis"
                    >
                      <Square className="w-4 h-4 fill-current" />
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={handleRunSwarm}
                    disabled={loading || isOverLimit}
                    type="button"
                    className="w-full bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium py-3 rounded-xl transition-colors flex items-center justify-center gap-2"
                  >
                    Run Swarm
                  </button>
                )}

                {error && (
                  <div className="p-4 bg-red-50 text-red-700 rounded-xl border border-red-100 text-sm flex gap-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0" />
                    <span>{error}</span>
                  </div>
                )}
              </div>
            </div>
            {/* Real-time Diagnostics Widget */}
            <CortexDiagnosticsViewer />
          </div>

          {/* Right Column: Execution Trace and Analysis Output */}
          <div className="lg:col-span-8 space-y-6">
            <div className="flex gap-4 mb-4 border-b border-neutral-200">
              <button
                className={`pb-2 ${activeTab === 'trace' ? 'border-b-2 border-indigo-600 font-semibold text-neutral-900' : 'text-neutral-500 hover:text-neutral-700'}`}
                onClick={() => setActiveTab('trace')}
              >
                Execution Trace
              </button>
              <button
                className={`pb-2 ${activeTab === 'optimization' ? 'border-b-2 border-indigo-600 font-semibold text-neutral-900' : 'text-neutral-500 hover:text-neutral-700'}`}
                onClick={() => {
                  setHasOpenedOptimization(true);
                  setActiveTab('optimization');
                }}
              >
                Optimizer
              </button>
              <button
                className={`pb-2 ${activeTab === 'sdk' ? 'border-b-2 border-indigo-600 font-semibold text-neutral-900' : 'text-neutral-500 hover:text-neutral-700'}`}
                onClick={() => {
                  setHasOpenedSdk(true);
                  setActiveTab('sdk');
                }}
              >
                SDK &amp; Capabilities
              </button>
            </div>

            <div className={activeTab === 'trace' ? 'block' : 'hidden'}>
              {(() => {
                const routerEvent = events.find(e => e.agentRole === 'Model Router');
                const routerDecision = routerEvent ? {
                  complexity: routerEvent.output?.complexity || (routerEvent.action.includes('Fast-Path') ? 'instant' : 'complex'),
                  isFastPath: routerEvent.action.includes('Fast-Path') || routerEvent.output?.fastPath?.eligible === true,
                  reason: routerEvent.output?.reason || (routerEvent.action.includes('Fast-Path') ? 'Single analyst fast-path short-circuit' : 'Full multi-agent swarm synthesis')
                } : null;

                return (events.length > 0 || finalAnalysis || progressiveStage?.digests) ? (
                  <div className="bg-white p-6 rounded-2xl shadow-sm border border-neutral-200">
                    <h2 className="text-xl font-medium flex items-center justify-between border-b border-neutral-100 pb-4 mb-6">
                      <span className="flex items-center gap-2">
                        <Activity className="w-5 h-5 text-indigo-600" />
                        Execution Trace
                      </span>
                      <div className="flex items-center gap-2">
                        {routerDecision && (
                          <span
                            className={`text-xs font-medium px-2.5 py-1 rounded-full border flex items-center gap-1.5 ${
                              routerDecision.isFastPath
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : 'bg-purple-50 text-purple-700 border-purple-200'
                            }`}
                            title={`Model Router: ${routerDecision.reason}`}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-current" />
                            <span>Route: {routerDecision.isFastPath ? '⚡ Fast Path' : '🌐 Full Swarm'}</span>
                            <span className="opacity-70">({routerDecision.complexity})</span>
                          </span>
                        )}
                        {loading && (
                          <span className="text-xs font-normal text-indigo-600 bg-indigo-50 border border-indigo-100 px-2.5 py-1 rounded-full flex items-center gap-1.5 animate-pulse">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            Live Swarm Streaming
                          </span>
                        )}
                      </div>
                    </h2>

                    <SwarmEventTimeline
                      events={events}
                      expandedEvents={expandedEvents}
                      onToggleEvent={toggleEvent}
                    />

                    <AnalysisViewer
                      finalAnalysis={finalAnalysis}
                      interimDigests={progressiveStage?.digests}
                      isSynthesizing={loading && progressiveStage?.stage === 'manager_synthesis'}
                      events={events}
                    />
                  </div>
                ) : loading ? (
                  <div className="bg-white p-6 rounded-2xl shadow-sm border border-neutral-200 h-full flex flex-col items-center justify-center text-center space-y-3 min-h-[400px]">
                    <div className="w-16 h-16 bg-indigo-50 rounded-full flex items-center justify-center mb-2 border border-indigo-100 animate-pulse">
                      <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
                    </div>
                    <h3 className="text-lg font-medium text-neutral-800">
                      Initializing Swarm Execution...
                    </h3>
                    <p className="text-sm text-neutral-500 max-w-sm">
                      Connecting to streaming endpoint, profiling payload, and dispatching analysts in real time.
                    </p>
                  </div>
                ) : (
                  <div className="bg-white p-6 rounded-2xl shadow-sm border border-neutral-200 h-full flex flex-col items-center justify-center text-center space-y-3 min-h-[400px]">
                    <div className="w-16 h-16 bg-neutral-50 rounded-full flex items-center justify-center mb-2 border border-neutral-100">
                      <Activity className="w-8 h-8 text-neutral-300" />
                    </div>
                    <h3 className="text-lg font-medium text-neutral-700">No Traces Yet</h3>
                    <p className="text-sm text-neutral-500 max-w-[250px]">
                      Provide data and a task, then execute the swarm to see the detailed execution log.
                    </p>
                  </div>
                );
              })()}
            </div>

            {(activeTab === 'optimization' || hasOpenedOptimization) && (
              <div className={activeTab === 'optimization' ? 'block bg-white p-6 rounded-2xl shadow-sm border border-neutral-200' : 'hidden'}>
                <OptimizationRunner
                  task={task}
                  data={data}
                  settings={settings}
                  onApplyModelToSettings={applyModelToSettings}
                />
              </div>
            )}

            {(activeTab === 'sdk' || hasOpenedSdk) && (
              <div className={activeTab === 'sdk' ? 'block bg-white p-6 rounded-2xl shadow-sm border border-neutral-200' : 'hidden'}>
                <SdkCapabilityExplorer
                  onLoadIntoSwarm={(nextTask, nextData) => {
                    setTask(nextTask);
                    setData(nextData);
                    setActiveTab('trace');
                  }}
                />
              </div>
            )}
          </div>
        </div>

      </div>

      {/* Settings Modal */}
      <SettingsModal
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onUpdateSetting={updateSetting}
        onUpdateAgent={updateAgent}
        envStatus={envStatus}
      />
    </div>
  );
}
