import {
    profileData,
    createTokenChunks,
    sketchDataset,
    planAdaptiveProviderShards,
    type DataProfile,
    type DatasetSketch,
    type AdaptiveShardPlan
} from '../profiler.ts';
import {
    globalDomainPreFilter,
    globalTokenWeightProfiler,
    type PreFilterResult,
    type TokenWeightReport
} from '../optimization.ts';
import { globalTaskDecomposer, type TaskDecompositionPlan } from '../coordination.ts';
import { SwarmContext } from '../context.ts';
import { Agent } from '../agent.ts';
import { runDeterministicMathGrounding, type QuantitativeGroundingReport } from './mathGrounding.ts';
import {
    normalizeUniversalPayload,
    formatUniversalFramePromptBlock,
    type UniversalDataFrame
} from './universalNormalizer.ts';
import { setActiveTabularDataset } from '../tools/relationalQueryTool.ts';

export interface ProfilingPipelineParams {
    task: string;
    data?: string;
    analysts: Agent[];
    settings?: any;
    optimizationEnabled: boolean;
    coordinationEnabled: boolean;
    context: SwarmContext;
}

export interface ProfilingPipelineResult {
    effectiveDataPayload: string;
    extractedCalibrationBlock?: string;
    preFilterResult?: PreFilterResult;
    rawInput: string;
    profile: DataProfile;
    tokenWeightReport?: TokenWeightReport;
    workflowDecompositionPlan?: TaskDecompositionPlan;
    chunks: string[];
    originalChunkCount: number;
    maxTokensPerChunk: number;
    totalTokens: number;
    warning?: string;
    datasetSketch?: DatasetSketch;
    adaptiveShardPlan?: AdaptiveShardPlan;
    mathGroundingReport?: QuantitativeGroundingReport;
    universalFrame?: UniversalDataFrame;
    universalFramePromptBlock?: string;
}

/**
 * Separates a prepended `=== SWARM EMPIRICAL WIN CALIBRATION ===` header from the raw slate
 * so `sketchDataset` and `profileData` analyze the actual slate rows rather than calibration bullets.
 */
export function extractCalibrationPrefix(payload: string): { calibrationBlock: string; cleanPayload: string } {
    if (!payload || !payload.includes('=== SWARM EMPIRICAL WIN CALIBRATION ===')) {
        return { calibrationBlock: '', cleanPayload: payload || '' };
    }
    const trimmed = payload.trimStart();
    if (!trimmed.startsWith('=== SWARM EMPIRICAL WIN CALIBRATION ===')) {
        return { calibrationBlock: '', cleanPayload: payload };
    }
    const doubleNewlineMatch = /\r?\n\r?\n/.exec(trimmed);
    if (!doubleNewlineMatch || doubleNewlineMatch.index === undefined) {
        return { calibrationBlock: trimmed, cleanPayload: '' };
    }
    const calibrationBlock = trimmed.slice(0, doubleNewlineMatch.index).trim();
    const cleanPayload = trimmed.slice(doubleNewlineMatch.index + doubleNewlineMatch[0].length).trimStart();
    if (!cleanPayload) {
        return { calibrationBlock: '', cleanPayload: payload };
    }
    return { calibrationBlock, cleanPayload };
}

/**
 * Modular data profiling, pre-filtering, columnar sketching, provider-aware sharding,
 * deterministic math grounding, token budgeting, and task decomposition pipeline.
 */
export function runDataProfilingPipeline(params: ProfilingPipelineParams): ProfilingPipelineResult {
    const { task, data, analysts, settings, optimizationEnabled, coordinationEnabled, context } = params;
    const optSettings = settings?.optimizationSettings;
    const coordinationSettings = settings?.coordinationSettings;

    // 1. Data Profiling & Domain Pre-Filtering (strip prepended calibration brief first so slate rows profile cleanly)
    const { calibrationBlock: extractedCalibrationBlock, cleanPayload: initialCleanData } = extractCalibrationPrefix(data || "");
    let effectiveDataPayload = initialCleanData;
    let preFilterResult: PreFilterResult | undefined;

    if (optimizationEnabled && optSettings?.enablePreFiltering !== false && initialCleanData) {
        preFilterResult = globalDomainPreFilter.filter(initialCleanData);
        if (preFilterResult.tokensSaved > 0) {
            effectiveDataPayload = typeof preFilterResult.filteredData === 'string'
                ? preFilterResult.filteredData
                : JSON.stringify(preFilterResult.filteredData);
            context.addEvent({
                agentRole: 'Domain Pre-Filter',
                action: 'Irrelevant Data Pruned',
                modelName: 'Local/DomainPreFilter',
                prompt: `Pruned ${preFilterResult.prunedFieldsCount} noisy fields & ${preFilterResult.prunedRecordsCount} records, saving ~${preFilterResult.tokensSaved} tokens (${Math.round(preFilterResult.reductionRatio * 100)}% reduction)`,
                output: preFilterResult,
                durationMs: 0
            });
        }
    }

    const { rawInput, profile } = profileData(effectiveDataPayload);
    context.addEvent({
        agentRole: 'System Profiler',
        action: 'Metadata Extracted',
        modelName: 'Local/TypeScript',
        prompt: 'Analyzing payload size...',
        output: profile,
        durationMs: 0
    });

    let tokenWeightReport: TokenWeightReport | undefined;
    if (optimizationEnabled) {
        tokenWeightReport = globalTokenWeightProfiler.profile(effectiveDataPayload, (settings as any)?.historicalBaseline);
        context.addEvent({
            agentRole: 'Token Weight Profiler',
            action: 'Metadata Token Weight Profiling',
            modelName: 'Local/TokenWeightProfiler',
            prompt: `Metadata token weight: ${tokenWeightReport.metadataTokens}/${tokenWeightReport.totalTokens} tokens (${Math.round(tokenWeightReport.metadataWeightRatio * 100)}%). Bloated: ${tokenWeightReport.isBloated}`,
            output: tokenWeightReport,
            durationMs: 0
        });
    }

    // 2. Columnar Pre-Aggregation Sketching & Anomaly Extraction
    const isCompactSlatePayload = Boolean(
        rawInput &&
        (/===\s*COMPACT SLATE/i.test(rawInput) || /\bevent_id=[a-z0-9_-]+\s*\|/i.test(rawInput))
    );
    const enableSketch =
        optSettings?.enablePreAggregationSketch !== false &&
        !isCompactSlatePayload &&
        Boolean(rawInput && rawInput.trim().length > 120);
    let datasetSketch: DatasetSketch | undefined;
    if (enableSketch) {
        const sketchStart = Date.now();
        datasetSketch = sketchDataset(rawInput);
        if (datasetSketch.totalRows >= 3) {
            context.addEvent({
                agentRole: 'System Profiler',
                action: 'Columnar Data Sketch & Anomaly Extraction',
                modelName: 'Local/ColumnarSketcher',
                prompt: `Sketched ${datasetSketch.totalRows.toLocaleString()} rows × ${datasetSketch.columnCount} columns (${datasetSketch.format}) — extracted ${datasetSketch.anomalyRows.length} outlier row(s) and saved ~${datasetSketch.tokensSaved.toLocaleString()} tokens (${Math.round(datasetSketch.compressionRatio * 100)}% compression)`,
                output: {
                    format: datasetSketch.format,
                    totalRows: datasetSketch.totalRows,
                    columnCount: datasetSketch.columnCount,
                    originalTokens: datasetSketch.originalTokens,
                    sketchTokens: datasetSketch.sketchTokens,
                    tokensSaved: datasetSketch.tokensSaved,
                    compressionRatio: datasetSketch.compressionRatio,
                    columns: datasetSketch.columns,
                    correlations: datasetSketch.correlations,
                    anomalyRows: datasetSketch.anomalyRows
                },
                durationMs: Date.now() - sketchStart
            });
        }
    }

    // 2b. Universal Format Normalization & Fact Ledger Extraction.
    // Compact slates keep a marker frame so persona synthesis and guardrail loading
    // can run without turning the slate into ROW_# tabular records.
    let universalFrame: UniversalDataFrame | undefined;
    let universalFramePromptBlock: string | undefined;
    if (rawInput && rawInput.trim().length > 0) {
        const candidateFrame = normalizeUniversalPayload(rawInput, { skipCompactSlate: true });
        if (candidateFrame.isCompactSlate) {
            universalFrame = candidateFrame;
        } else {
            const hasStructuredFrame =
                candidateFrame.rowCount > 0 &&
                (candidateFrame.format !== 'unstructured_text' || candidateFrame.rowCount >= 2);
            if (hasStructuredFrame) {
                universalFrame = candidateFrame;
                setActiveTabularDataset(universalFrame.rows);
                universalFramePromptBlock = formatUniversalFramePromptBlock(universalFrame);
                context.addEvent({
                    agentRole: 'System Profiler',
                    action: 'Universal Format Normalization & Fact Ledger',
                    modelName: 'Local/UniversalNormalizer',
                    prompt: `Normalized ${universalFrame.rowCount} ROW_# record(s) × ${universalFrame.columnCount} column(s) from ${universalFrame.format} (${universalFrame.factLedger.corroboratedNumbers.length} corroborated numbers, ${universalFrame.factLedger.rollups.length} group-by rollup(s))`,
                    output: {
                        format: universalFrame.format,
                        rowCount: universalFrame.rowCount,
                        columnCount: universalFrame.columnCount,
                        primaryKeyColumn: universalFrame.primaryKeyColumn,
                        anomalyRowIds: universalFrame.factLedger.anomalyRowIds,
                        rollupCount: universalFrame.factLedger.rollups.length
                    },
                    durationMs: 0
                });
            }
        }
    }

    // 3. Pre-Execution Deterministic Math & Forecasting Grounding
    const enableMathGrounding = optSettings?.enableMathGrounding !== false;
    let mathGroundingReport: QuantitativeGroundingReport | undefined;
    if (enableMathGrounding && (rawInput || task)) {
        mathGroundingReport = runDeterministicMathGrounding(task, rawInput, datasetSketch);
        if (universalFrame && universalFrame.factLedger.corroboratedNumbers.length > 0) {
            const mergedNums = new Set<number>([
                ...mathGroundingReport.corroboratedNumbers,
                ...universalFrame.factLedger.corroboratedNumbers
            ]);
            mathGroundingReport = {
                ...mathGroundingReport,
                corroboratedNumbers: Array.from(mergedNums)
            };
        }
        if (mathGroundingReport.seriesAnchors.length > 0 || mathGroundingReport.oddsAnchors.length > 0) {
            context.addEvent({
                agentRole: 'Quantitative Grounding Engine',
                action: 'Deterministic Math & Forecast Grounding',
                modelName: 'Local/ForecastingSuite',
                prompt: `Computed deterministic math anchors for ${mathGroundingReport.seriesAnchors.length} numeric series and ${mathGroundingReport.oddsAnchors.length} market odds reference(s)`,
                output: {
                    seriesAnchors: mathGroundingReport.seriesAnchors,
                    oddsAnchors: mathGroundingReport.oddsAnchors,
                    processingTimeMs: mathGroundingReport.processingTimeMs
                },
                durationMs: mathGroundingReport.processingTimeMs
            });
        }
    }

    // 4. Hierarchical Task Decomposition
    let workflowDecompositionPlan: TaskDecompositionPlan | undefined;
    if (coordinationEnabled && coordinationSettings?.hierarchicalDecomposition !== false) {
        const specialistRoles = analysts.map(a => a.role);
        workflowDecompositionPlan = globalTaskDecomposer.decompose(task, specialistRoles);
        context.addEvent({
            agentRole: 'Strategy Coordinator',
            action: 'Hierarchical Task Decomposition',
            modelName: 'Local/HierarchicalTaskDecomposer',
            prompt: `Decomposed macro-task into ${workflowDecompositionPlan.subtasks.length} strategic subtasks across ${workflowDecompositionPlan.executionWaves.length} waves`,
            output: {
                macroTask: workflowDecompositionPlan.macroTask,
                strategySummary: workflowDecompositionPlan.strategySummary,
                subtasksCount: workflowDecompositionPlan.subtasks.length,
                executionWavesCount: workflowDecompositionPlan.executionWaves.length,
                subtasks: workflowDecompositionPlan.subtasks
            },
            durationMs: 0
        });
    }

    // 5. Token Budgeting & Provider-Aware Adaptive Sharding
    const { chunks: rawChunks, originalChunkCount, maxTokensPerChunk, totalTokens, warning } = createTokenChunks(rawInput);

    const enableProviderSharding = optSettings?.enableProviderSharding === true;
    const adaptiveShardPlan = planAdaptiveProviderShards({
        rawInput,
        chunks: rawChunks,
        sketch: datasetSketch,
        analysts: analysts.map(a => ({ id: (a as any).id, role: a.role, provider: a.provider })),
        enablePreAggregationSketch: optSettings?.enablePreAggregationSketch === true && !isCompactSlatePayload,
        enableProviderSharding
    });

    const effectiveChunks = ((optSettings?.enablePreAggregationSketch === true && !isCompactSlatePayload) || enableProviderSharding)
        ? adaptiveShardPlan.shards
        : rawChunks;

    context.addEvent({
        agentRole: 'System Profiler',
        action: 'Token Budgeting',
        modelName: 'Local/TypeScript',
        prompt: `Data exceeds single-pass threshold? ${effectiveChunks.length > 1 ? 'Yes' : 'No'}`,
        output: {
            chunks: effectiveChunks.length,
            originalChunks: originalChunkCount,
            maxTokensPerChunk,
            totalTokens,
            warning,
            adaptiveSharding: {
                sketchUsed: adaptiveShardPlan.sketchUsed,
                tokensSavedBySketching: adaptiveShardPlan.tokensSavedBySketching,
                seatAllocations: adaptiveShardPlan.seatAllocations
            }
        },
        durationMs: 0
    });

    return {
        effectiveDataPayload,
        ...(extractedCalibrationBlock ? { extractedCalibrationBlock } : {}),
        preFilterResult,
        rawInput,
        profile,
        tokenWeightReport,
        workflowDecompositionPlan,
        chunks: effectiveChunks,
        originalChunkCount,
        maxTokensPerChunk,
        totalTokens,
        warning,
        datasetSketch,
        adaptiveShardPlan,
        mathGroundingReport,
        ...(universalFrame ? { universalFrame } : {}),
        ...(universalFramePromptBlock ? { universalFramePromptBlock } : {})
    };
}
