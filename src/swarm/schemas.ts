import { z } from 'zod';

/**
 * Domain-agnostic Analyst insight schema for swarm worker nodes.
 */
export const AnalystResponseSchema = z.object({
  insights: z.array(z.string()).describe("Key analytical insights derived from the data chunk"),
  anomalies: z.array(z.string()).describe("Any anomalies, errors, or unusual patterns detected in the data"),
  summary: z.string().describe("A brief 1-2 sentence summary of the analysis"),
  primaryHypothesis: z.string().optional().describe("Primary predictive or causal hypothesis derived from observations"),
  counterHypothesis: z.string().optional().describe("Counter-hypothesis or alternative explanation that could falsify the primary hypothesis"),
  metadata: z.record(z.string(), z.any()).optional().describe("Contextual analytical metadata including reasoningTraces"),
  _repaired: z.boolean().optional().describe("Flag indicating local format repair occurred without secondary LLM retry"),
  _placeholder: z.boolean().optional().describe("Flag indicating synthesized or placeholder output without actionable insight")
});

/**
 * Normalizes arbitrary trend strings/values into 'up' | 'down' | 'neutral' | undefined.
 */
export function normalizeTrend(val: unknown): 'up' | 'down' | 'neutral' | undefined {
  if (val === undefined || val === null) return undefined;
  const s = String(val).trim().toLowerCase();
  if (!s) return undefined;
  if (['up', 'increasing', 'upward', 'positive', 'rise', 'rising', 'growth', 'bullish', 'high', 'higher'].includes(s) || s.startsWith('+')) {
    return 'up';
  }
  if (['down', 'decreasing', 'downward', 'negative', 'fall', 'falling', 'drop', 'dropping', 'bearish', 'low', 'lower'].includes(s) || s.startsWith('-')) {
    return 'down';
  }
  if (['neutral', 'flat', 'stable', 'same', 'none', 'constant', 'steady', 'even', 'no change', 'unchanged'].includes(s) || s.startsWith('=')) {
    return 'neutral';
  }
  return undefined;
}

/**
 * Normalizes arbitrary insight type strings/values into 'success' | 'warning' | 'info' | 'error'.
 */
export function normalizeInsightType(val: unknown): 'success' | 'warning' | 'info' | 'error' {
  if (val === undefined || val === null) return 'info';
  const s = String(val).trim().toLowerCase();
  if (['success', 'positive', 'good', 'pass', 'passed', 'ok'].includes(s)) {
    return 'success';
  }
  if (['warning', 'warn', 'alert', 'caution', 'medium', 'attention'].includes(s)) {
    return 'warning';
  }
  if (['error', 'danger', 'critical', 'fail', 'failed', 'high', 'severe', 'bug'].includes(s)) {
    return 'error';
  }
  return 'info';
}

/**
 * Manager pick/scorecard records: bounded keys and scalar/string-list values so a
 * maximum-length manager response fits the seat output cap while remaining compact in
 * MANAGER_SYSTEM_INSTRUCTION (which embeds ManagerResponseSchema JSON).
 */
const ManagerRecordValueSchema = z.union([
  z.string().max(500),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string().max(240)).max(8)
]);
const ManagerPickSchema = z.record(z.string().max(80), ManagerRecordValueSchema);
const ManagerScorecardSchema = z.record(
  z.string().max(80),
  z.union([z.string().max(800), z.number(), z.boolean(), z.null(), z.array(z.string().max(240)).max(8)])
);

/**
 * Generative UI synthesis schema for Manager Node dashboards.
 */
export const ManagerResponseSchema = z.object({
  ui_title: z.string().max(120).describe("Dashboard Title (max 120 chars)"),
  summary: z.string().max(1600).optional().describe("Executive synthesis, 4-8 dense sentences (max 1600 chars): the bottom-line call, where analysts disagreed and whose view won with the deciding evidence, key numbers cited, and what would change the call. No generic filler."),
  analysis: z.string().max(4000).optional().describe("Detailed analytical synthesis aligned with summary and picks (max 4000 chars)"),
  picks: z.array(z.union([ManagerPickSchema, z.string().max(120)])).max(8).optional().describe("Top-level recommended wager picks (max 8): [{ row, side, confidence, reasons, reason, reasonSource }]. NEVER put picks only in components/DataTable—top-level 'picks' MUST contain every recommended wager; leave [] ONLY when intentionally passing with wageringPass: true."),
  wageringPass: z.boolean().optional().describe("Set false whenever picks is non-empty; set true ONLY when intentionally passing with picks: []"),
  winProbability: z
    .preprocess((value) => (value === undefined ? null : value), z.union([z.number(), z.string(), z.null()]))
    .describe("Required for any parlay ticket to lock: the Manager's honest estimate (0 to 1) that the selected parlay wins; it is not confidence. Missing or out-of-range values fail the lock with win_probability_missing or win_probability_out_of_range. Use null when passing."),
  criticApproved: z.boolean().optional().describe("Whether the Risk Critic approved the recommended picks"),
  pass: z.boolean().optional(),
  status: z.string().max(40).optional(),
  reason: z.string().max(500).optional(),
  scorecards: z.array(ManagerScorecardSchema).max(30).optional().describe("Per-seat scorecards with flat { seat, verdict, notes } fields (max 30)"),
  metadata: z.record(z.string(), z.any()).optional().describe("Contextual synthesis metadata including reasoningTraces"),
  components: z.array(
    z.discriminatedUnion("type", [
      z.object({
        id: z.string().max(60),
        type: z.literal("MetricCard"),
        props: z.object({
          title: z.string().max(120),
          value: z.preprocess(v => (typeof v === 'number' ? String(v) : v), z.string().max(160)),
          subtitle: z.string().max(240).optional(),
          trend: z.preprocess(normalizeTrend, z.enum(["up", "down", "neutral"]).optional())
        })
      }),
      z.object({
        id: z.string().max(60),
        type: z.literal("InsightList"),
        props: z.object({
          title: z.string().max(120),
          insights: z.array(
            z.object({
              type: z.preprocess(normalizeInsightType, z.enum(["success", "warning", "info", "error"])),
              message: z.string().max(400)
            })
          ).max(8)
        })
      }),
      z.object({
        id: z.string().max(60),
        type: z.literal("DataTable"),
        props: z.object({
          title: z.string().max(120),
          columns: z.array(
            z.object({
              key: z.string().max(60).describe("Column key"),
              header: z.string().max(80).describe("Column header")
            })
          ).max(12),
          rows: z.array(z.record(z.string(), z.any())).max(30)
        })
      })
    ])
  ).max(12).describe("Array of UI components to render the analysis (max 12)"),
  _repaired: z.boolean().optional().describe("Flag indicating local format repair occurred without secondary LLM retry")
});

/**
 * Domain-agnostic generic analysis result schema for non-web / multi-app integration.
 */
export const GenericAnalysisResponseSchema = z.object({
  title: z.string().describe("Descriptive title of the analysis"),
  summary: z.string().describe("Executive summary of findings"),
  insights: z.array(z.string()).describe("Core insights discovered"),
  anomalies: z.array(z.string()).describe("Identified anomalies, outliers, or warnings"),
  metrics: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Key quantitative metrics"),
  recommendations: z.array(z.string()).optional().describe("Recommended next actions"),
  metadata: z.record(z.string(), z.any()).optional().describe("App-specific contextual metadata")
});

export type AnalystResponse = z.infer<typeof AnalystResponseSchema>;
export type ManagerResponse = z.infer<typeof ManagerResponseSchema>;
export type GenericAnalysisResponse = z.infer<typeof GenericAnalysisResponseSchema>;
