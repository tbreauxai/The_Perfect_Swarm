import { parseGameHeaders, renderHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { formatUserTaskSection, partitionTaskAndContract } from '../../src/swarm/engine/analystExecution.ts';
import {
  ANALYST_SYSTEM_INSTRUCTION,
  MANAGER_SYSTEM_INSTRUCTION,
  NO_ROUNDED_PPG_RULE,
  UNCERTAIN_QUESTIONABLE_RULE,
} from '../../src/swarm/engine/constants.ts';
import { renderScorecardInstruction, scorecardV2 } from '../../src/swarm/engine/scorecard.ts';
import {
  renderCriticPrompt,
  SCORECARD_CRITIC_SYSTEM_INSTRUCTION,
} from '../../src/swarm/engine/scorecardCritic.ts';
import { renderScorecardManagerPrompt } from '../../src/swarm/engine/scorecardManager.ts';
import { isQuantSeatName } from '../../src/swarm/engine/seatToolLoop.ts';
import type { Blackboard } from '../../src/swarm/engine/blackboard.ts';
import type { ShadowSnapshot } from './adapter.ts';
import { validateShadowSnapshotContext } from './snapshotContext.ts';

export interface PromptParts {
  systemInstruction: string;
  prompt: string;
}

function buildExtraSnapshotContext(data: string): string {
  return data
    .split(/\r?\n/)
    .filter((line) => !/^\s*event_id\s*=/.test(line) && !/^\s*===\s*COMPACT SLATE\s*===\s*$/i.test(line))
    .join('\n')
    .trim();
}

/**
 * Builds the slate block from snapshot data using the same compact-slate parser and
 * renderer the live analyst prompt uses. Extra context sections already present in
 * the snapshot data (intel, injuries, guardrails) are kept as Snapshot Context.
 */
export function buildSlateSection(snapshot: ShadowSnapshot): { text: string; gameCount: number } {
  const headers = parseGameHeaders(snapshot.data, undefined);
  if (headers.length === 0) {
    return { text: `\n\nGame Slate:\n${snapshot.data.trim()}`, gameCount: 0 };
  }
  const maxOptions = Math.max(1, ...headers.map((header) => (header.options || []).length));
  const rendered = renderHeaders(headers, Number.MAX_SAFE_INTEGER, maxOptions);
  const extra = buildExtraSnapshotContext(snapshot.data);
  const snapshotCheck = validateShadowSnapshotContext(snapshot);
  const gapLines = snapshotCheck.dataGaps.flatMap((entry) =>
    entry.gaps.map((gap) => `[${entry.eventId}] ${gap}`),
  );
  const gapBlock = gapLines.length > 0 ? `Snapshot Data Gaps:\n${gapLines.join('\n')}` : '';
  const contextParts = [extra, gapBlock].filter(Boolean);
  const contextBlock = contextParts.length > 0
    ? `\n\nSnapshot Context:\n${contextParts.join('\n\n')}`
    : '';
  return { text: `\n\nGame Slate:\n${rendered}${contextBlock}`, gameCount: headers.length };
}

/**
 * Analyst proposer prompt in scorecard mode, built with the live engine's task/contract,
 * role-emphasis, compact-slate, and scorecard-output helpers.
 */
export function buildProposerSeatPrompt(
  snapshot: ShadowSnapshot,
  seat: 'a1' | 'a2',
  role: string,
  provider?: string,
  lessonsBlock?: string
): PromptParts {
  const systemPrompts = snapshot.settings.systemPrompts || {};
  const custom = systemPrompts[seat] || systemPrompts[role];
  let systemInstruction =
    typeof custom === 'string' && custom.trim() ? custom : ANALYST_SYSTEM_INSTRUCTION;
  if (!/uncertain_questionable/i.test(systemInstruction)) {
    systemInstruction = `${systemInstruction}\n\n${UNCERTAIN_QUESTIONABLE_RULE}`;
  }

  const { userTask, contractBlock } = partitionTaskAndContract(snapshot.task, snapshot.userPrompt);
  const contractPrompt = contractBlock ? `\n\nOutput & Slate Contract:\n${contractBlock}` : '';
  const { text: slateSection, gameCount } = buildSlateSection(snapshot);
  const distinctGameHardRule =
    ` Hard distinct-game rule: NEVER select two legs from the same event_id (or opposing sides of the same matchup).` +
    (gameCount > 0
      ? ` Only ${gameCount} distinct game(s) exist on this slate; cap parlay legs at ${gameCount} (or 1 single leg if only 1 game qualifies).`
      : ' If fewer than N distinct games exist on the slate, cap parlay legs at the number of distinct games (or a single if only 1 game qualifies).');
  const isQuant = isQuantSeatName(seat) || /\bquant\b/i.test(role);
  const roleEmphasis =
    `\n\nRole Emphasis (${isQuant ? 'Quant Proposer' : 'Market Proposer'}): ` +
    (isQuant
      ? 'Lead with season/L5 form, splits, net margin, and asymmetric roster health; confirm with market steam.'
      : 'Lead with directional steam and line movement value; confirm with form and roster health.') +
    distinctGameHardRule;

  const lessonsSection = lessonsBlock?.trim() ? `\n\n${lessonsBlock.trim()}` : '';
  const prompt =
    `${formatUserTaskSection(userTask || snapshot.task)}${contractPrompt}${roleEmphasis}${lessonsSection}${slateSection}` +
    renderScorecardInstruction(seat, scorecardV2());

  return { systemInstruction, prompt };
}

/** Stage-2 Risk Critic prompt (scorecards + cited rows only), matching the live swarm. */
export function buildCriticSeatPrompt(blackboard: Blackboard): PromptParts {
  return {
    systemInstruction: SCORECARD_CRITIC_SYSTEM_INSTRUCTION,
    prompt: renderCriticPrompt(blackboard, scorecardV2()),
  };
}

/** Manager prompt in scorecard mode (scorecards + critic scorecard + cited rows + capped board). */
export function buildManagerSeatPrompt(
  snapshot: ShadowSnapshot,
  blackboard: Blackboard,
  manager: { id?: string; role: string },
  lessonsBlock?: string
): PromptParts {
  const settings = snapshot.settings;
  const systemPrompts = settings.systemPrompts || {};
  const base =
    settings.managerInstruction ||
    systemPrompts[manager.id || manager.role] ||
    systemPrompts[manager.role] ||
    systemPrompts.manager ||
    MANAGER_SYSTEM_INSTRUCTION;
  const systemInstruction =
    typeof base === 'string' && !base.includes('NEVER round or estimate PPG')
      ? `${base}\n\n${NO_ROUNDED_PPG_RULE}`
      : base;
  const managerPrompt = renderScorecardManagerPrompt(blackboard);
  const lessonsSection = lessonsBlock?.trim() ? `${lessonsBlock.trim()}\n\n` : '';
  return {
    systemInstruction,
    prompt: `${lessonsSection}${managerPrompt}`,
  };
}
