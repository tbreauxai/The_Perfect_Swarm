import type { Agent } from "../agent.ts";
import type { SwarmContext } from "../context.ts";
import type { SwarmEngineSettings } from "../types.ts";
import { CriticScorecardSchema, type CriticScorecard } from "../types.ts";
import type { SwarmStagePayload } from "./types.ts";
import {
  renderScorecardLines,
  renderCitedRows,
  type Blackboard,
} from "./blackboard.ts";
import { runScorecardSeat, scorecardV2, validateScorecard } from "./scorecard.ts";
import { clearDegradedWhere, recordDegraded } from "./partialResult.ts";
import { isCriticSeatLabel } from "../tools/criticAudit.ts";
import { partitionTaskAndContract, formatUserTaskSection } from "./analystExecution.ts";

/** The critic's seat id on the blackboard and in degraded[] (also when an analyst is borrowed as critic). */
export const CRITIC_SEAT = "critic";
/** A critic scorecard carries one key_risk per cited row (<= 30 rows), so it gets more room than an analyst. */
export const SCORECARD_CRITIC_MAX_TOKENS = 2000;

export const SCORECARD_CRITIC_SYSTEM_INSTRUCTION =
  "You are the Swarm Scorecard Critic. You audit analyst scorecards against the cited table rows only. " +
  "Name the single biggest risk for every cited row. Never invent rows or numbers. " +
  "Reply with ONE scorecard JSON object matching the OUTPUT FORMAT in the prompt (seat, picks, edge when requested, key_risk, confidence, status, row_risks). " +
  "Do not reply with verdict-shaped JSON (criticApproved/pass/verdict). Output strict JSON only.";

/** Same pick order as the deep-analysis critic: dedicated critic, then a cross-provider analyst, then the first analyst. */
export function selectScorecardCritic(
  managerAgent: Agent,
  analysts: Agent[],
  dedicatedCriticAgent: Agent | null,
): Agent | null {
  return (
    dedicatedCriticAgent ||
    analysts.find((a) => a.provider !== managerAgent.provider) ||
    analysts[0] ||
    null
  );
}

/** R2-S4: the critic sees the brief, the scorecards and citedRows ONLY (never the full board / data). */
export function renderCriticPrompt(bb: Blackboard, v2: boolean = scorecardV2()): string {
  const { userTask, contractBlock } = partitionTaskAndContract(bb.brief);
  const contractNote = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : "";
  const controlPlaneBlock = String(bb.controlPlanePromptBlock || '').trim();
  const controlPlaneSection = controlPlaneBlock ? `\n\n${controlPlaneBlock}` : "";
  return `${formatUserTaskSection(userTask)}${contractNote}${controlPlaneSection}

Analyst scorecards (one JSON per seat, rows are table row ids):
${renderScorecardLines(bb.scorecards)}

Cited rows (the only table lines you get):
${renderCitedRows(bb)}

Audit the analysts' picks against these rows. Give your own scorecard plus one key_risk (max 120 chars) per cited row. Prefer "status":"ok" and cite the clean playable legs; use "status":"no_play" with "picks":[] only when no cited leg is playable (never a blanket no_play when a cited leg is clean).

OUTPUT FORMAT (this overrides any other output format):
Reply with ONE JSON object and nothing else:
${v2
  ? `{"seat":"${CRITIC_SEAT}","picks":[{"row":"R12","note":"max 60 chars"}],"key_risk":"max 120 chars","confidence":0.55,"status":"ok","row_risks":[{"row":"R12","key_risk":"max 120 chars"}]}
Rules: rows ONLY from Cited rows, at most 8 picks, at most 30 row_risks, no "edge" (code computes it), "confidence" 0 to 1, "status" is "ok" or "no_play".`
  : `{"seat":"${CRITIC_SEAT}","picks":[{"row":"R12","note":"max 60 chars"}],"edge":1.5,"key_risk":"max 120 chars","confidence":0.55,"status":"ok","row_risks":[{"row":"R12","key_risk":"max 120 chars"}]}
Rules: rows ONLY from Cited rows, at most 8 picks, at most 30 row_risks, "edge" in percent, "confidence" 0 to 1, "status" is "ok" or "no_play".`}
JSON only.`;
}

export type CriticBlackboardEntry = NonNullable<Blackboard["critic"]>;

/** True for critic seat ids/roles, including analyst-list critics that run an early scorecard pass. */
export function isCriticScorecardLabel(label: unknown): boolean {
  const text = String(label ?? "").trim();
  return Boolean(text) && (isCriticSeatLabel(text) || /critic|\brisk\b/i.test(text));
}

/** True when a blackboard scorecard entry belongs to a critic seat. */
export function isCriticScorecardEntry(sc: any): boolean {
  if (!sc || typeof sc !== "object") return false;
  return isCriticScorecardLabel(sc.seat) || isCriticScorecardLabel(sc.role);
}

/**
 * Runs the critic once (one repair attempt on invalid output, then unstructured).
 * A critic that fails outright is marked degraded and the run continues without it (PS1).
 */
export async function runScorecardCritic(p: {
  critic: Agent;
  blackboard: Blackboard;
  context: SwarmContext;
  bypassCache: boolean;
  settings?: SwarmEngineSettings;
  onStage?: (stagePayload: SwarmStagePayload) => void;
  /** Analyst roster, used to recognize an early critic seat that may have been marked degraded. */
  analysts?: Agent[];
}): Promise<CriticBlackboardEntry | undefined> {
  const { critic, blackboard, context, bypassCache, onStage } = p;
  critic.setSystemInstruction(SCORECARD_CRITIC_SYSTEM_INSTRUCTION);
  // A critic seat in the analyst roster can run an early scorecard pass. The stage-2
  // critic scorecard supersedes that entry, so keep the stale signal out of the critic prompt.
  const supersededCriticLabels = new Set<string>([CRITIC_SEAT]);
  const addCriticSeatLabels = (seat?: unknown, role?: unknown) => {
    const seatText = String(seat ?? "").trim();
    const roleText = String(role ?? "").trim();
    if (isCriticScorecardLabel(seatText) || isCriticScorecardLabel(roleText)) {
      if (seatText) supersededCriticLabels.add(seatText);
      if (roleText) supersededCriticLabels.add(roleText);
    }
  };
  addCriticSeatLabels((critic as any).id, critic.role);
  for (const analyst of p.analysts || []) addCriticSeatLabels((analyst as any)?.id, analyst?.role);
  for (const sc of blackboard.scorecards) {
    if (isCriticScorecardEntry(sc)) addCriticSeatLabels((sc as any).seat, (sc as any).role);
  }
  const isSupersededCriticLabel = (label: string) =>
    supersededCriticLabels.has(label) || isCriticScorecardLabel(label);
  const criticPromptBlackboard: Blackboard =
    blackboard.scorecards.some(isCriticScorecardEntry) ||
    blackboard.degraded.some((s) => isSupersededCriticLabel(String(s)))
      ? {
          ...blackboard,
          scorecards: blackboard.scorecards.filter((sc) => !isCriticScorecardEntry(sc)),
          degraded: blackboard.degraded.filter((s) => !isSupersededCriticLabel(String(s))),
        }
      : blackboard;
  let entry: CriticBlackboardEntry | undefined;
  const findValidEarlyCriticScorecard = (): CriticScorecard | undefined => {
    for (const sc of blackboard.scorecards) {
      if (!isCriticScorecardEntry(sc) || (sc as any).unstructured) continue;
      const { role: _role, chunk: _chunk, unstructured: _u, ...card } = sc as any;
      const validated = validateScorecard<CriticScorecard>(
        card,
        CRITIC_SEAT,
        CriticScorecardSchema,
        scorecardV2(),
        true
      );
      if (validated.ok && validated.scorecard) return validated.scorecard;
    }
    return undefined;
  };
  const reuseEarlyCriticScorecard = (early: CriticScorecard) => {
    entry = early;
    blackboard.scorecards = blackboard.scorecards.filter((sc) => !isCriticScorecardEntry(sc));
    blackboard.degraded = blackboard.degraded.filter((s) => !isSupersededCriticLabel(String(s)));
    clearDegradedWhere(context, isSupersededCriticLabel);
    context.addEvent({
      agentRole: critic.role,
      action: "Critic Scorecard Reused from Early Pass",
      modelName: `${critic.provider} / ${critic.modelName}`,
      prompt: "Stage-2 critic produced no valid scorecard; preserved the valid early critic scorecard.",
      output: { seat: CRITIC_SEAT, rowRisks: early.row_risks?.length || 0 },
      durationMs: 0,
    });
  };
  try {
    const result = await runScorecardSeat<CriticScorecard>({
      agent: critic,
      seat: CRITIC_SEAT,
      prompt: renderCriticPrompt(criticPromptBlackboard),
      context,
      runConfig: {
        responseMimeType: "application/json",
        bypassCache,
        groqMode: "chat",
        maxTokens: SCORECARD_CRITIC_MAX_TOKENS,
        reasoning: { enabled: false, exclude: true },
      },
      schema: CriticScorecardSchema,
    });
    if (result.scorecard) {
      entry = result.scorecard;
      // The stage-2 critic scorecard is authoritative: remove superseded early critic
      // entries and clear stale critic degraded state so the final guard cannot fail
      // closed on a failure the later scorecard already recovered from.
      blackboard.scorecards = blackboard.scorecards.filter((sc) => !isCriticScorecardEntry(sc));
      blackboard.degraded = blackboard.degraded.filter((s) => !isSupersededCriticLabel(String(s)));
      clearDegradedWhere(context, isSupersededCriticLabel);
    } else {
      const early = findValidEarlyCriticScorecard();
      if (early) {
        reuseEarlyCriticScorecard(early);
      } else {
        entry = {
          seat: CRITIC_SEAT,
          unstructured: true,
          text: result.unstructured || "",
        };
      }
    }
  } catch (err: any) {
    const early = findValidEarlyCriticScorecard();
    if (early) {
      reuseEarlyCriticScorecard(early);
    } else {
      recordDegraded(context, CRITIC_SEAT);
      context.addEvent({
        agentRole: critic.role,
        action: "Scorecard Critic Failed (degraded)",
        modelName: `${critic.provider} / ${critic.modelName}`,
        prompt:
          "Critic exhausted all fallbacks; the manager runs without a critic scorecard.",
        error: err?.message || String(err),
        durationMs: 0,
      });
      return undefined;
    }
  }
  try {
    onStage?.({
      stage: "critic_scorecard",
      seat: CRITIC_SEAT,
      role: critic.role,
      ...((entry as any).unstructured
        ? { unstructured: true, text: (entry as any).text }
        : { scorecard: entry }),
    });
  } catch {
    // a stream write error never fails the critic
  }
  return entry;
}
