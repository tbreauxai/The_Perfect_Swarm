import { describe, expect, it } from 'vitest';
import {
  ANALYST_SYSTEM_INSTRUCTION,
  BOTH_SIDES_SIGNAL_RULE,
  COMPACT_ANALYST_SYSTEM_INSTRUCTION,
  COMPACT_BOTH_SIDES_SIGNAL_RULE,
  COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION,
  COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
  COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION,
  CRITIC_SCORECARD_SYSTEM_INSTRUCTION,
  CRITIC_VERDICT_SYSTEM_INSTRUCTION,
  MANAGER_SYSTEM_INSTRUCTION,
} from './constants.ts';
import { SCORECARD_CRITIC_SYSTEM_INSTRUCTION, renderCriticPrompt } from './scorecardCritic.ts';
import { renderCriticScorecardInstruction, renderScorecardInstruction } from './scorecard.ts';

describe('shadow-analyst parity prompt rules', () => {
  it('requires both sides evidence, signal comparison, and concrete counter-reasons in full prompts', () => {
    for (const prompt of [
      MANAGER_SYSTEM_INSTRUCTION,
      CRITIC_VERDICT_SYSTEM_INSTRUCTION,
      ANALYST_SYSTEM_INSTRUCTION,
    ]) {
      expect(prompt).toContain(BOTH_SIDES_SIGNAL_RULE);
      expect(prompt).toContain("record both sides' evidence (form, injuries, line movement)");
      expect(prompt).toContain('side the line moved toward and the healthier team');
      expect(prompt).toContain('concrete counter-reason');
      expect(prompt).toContain('bare "exception"');
    }
  });

  it('keeps the same signal rule in compact/paged prompts', () => {
    for (const prompt of [
      COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION,
      COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
      COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION,
      COMPACT_ANALYST_SYSTEM_INSTRUCTION,
    ]) {
      expect(prompt).toContain(COMPACT_BOTH_SIDES_SIGNAL_RULE);
      expect(prompt).toMatch(/both sides/i);
      expect(prompt).toMatch(/line movement/i);
      expect(prompt).toMatch(/concrete counter-reason/i);
      expect(prompt).toMatch(/exception/i);
    }
  });

  it('requires the scorecard critic to compare the ticket with the same-game signal and record both sides', () => {
    expect(CRITIC_SCORECARD_SYSTEM_INSTRUCTION).toMatch(/record both sides' evidence \(form, injuries, line movement\)/i);
    expect(CRITIC_SCORECARD_SYSTEM_INSTRUCTION).toContain('same-game signal');
    expect(CRITIC_SCORECARD_SYSTEM_INSTRUCTION).toMatch(/bare "exception"/i);
    expect(SCORECARD_CRITIC_SYSTEM_INSTRUCTION).toContain('same-game signal');
    expect(SCORECARD_CRITIC_SYSTEM_INSTRUCTION).toMatch(/bare "exception"/i);
    expect(renderCriticScorecardInstruction('critic')).toContain("both sides' form, injuries, and line movement");
    expect(renderCriticScorecardInstruction('critic')).toContain('same-game signal');
    expect(renderScorecardInstruction('a1')).toContain("both sides' form, injuries, and line movement");
  });

  it('adds the signal comparison instruction to the stage-2 critic prompt', () => {
    const prompt = renderCriticPrompt({
      brief: 'Audit this slate.',
      board: '',
      scorecards: [],
      citedRows: [],
    } as any);
    expect(prompt).toContain('Compare every pick with the same-game signal');
    expect(prompt).toContain('record both sides\' form, injuries, and line movement');
    expect(prompt).toContain('never approve a bare exception');
  });
});
