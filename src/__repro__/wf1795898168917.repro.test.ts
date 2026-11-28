import { describe, expect, it } from 'vitest';
import { auditClaimGrounding, sanitizeUngroundedClaims } from '../swarm/tools/claimGrounding.ts';
import { auditMarketCoverageAndRowBinding, sanitizeRowMismatchedPicks } from '../swarm/tools/marketRowBinding.ts';
import { fitManagerPromptToProviderCeiling } from '../swarm/engine/synthesisPipeline.ts';
import { ANALYST_SYSTEM_INSTRUCTION, MANAGER_SYSTEM_INSTRUCTION } from '../swarm/engine/constants.ts';
import { estimateTokens } from '../swarm/providers/limiter.ts';

describe('wf-1795898168917: symmetric_injury_misread, spread-sign repair, and manager token budget', () => {
  it('1. sanitizeUngroundedClaims removes ungrounded health-advantage claims on symmetric (0 OUT, 0 Q) games so auditClaimGrounding passes', () => {
    const slate = [
      'event_id=college-football-401856763 | sport=americanfootball_ncaaf | Missouri Tigers @ Oklahoma Sooners | commence=2026-11-28T20:30:00Z | options: R9 away Missouri Tigers +6.5 (-110), R10 home Oklahoma Sooners -6.5 (-110)'
    ].join('\n');
    const evidence = [
      'EVENT college-football-401856763',
      '[INJURY & ROSTER DELTA: college-football-401856763] Summary: Oklahoma Sooners (0 OUT, 0 Q) vs Missouri Tigers (0 OUT, 0 Q) | Health Balance: symmetric',
      '[MARKET MOVEMENT: college-football-401856763 | spread] Current: away Missouri +6.5 / home Oklahoma -6.5 | Steam: TOWARD home Oklahoma Sooners (-5.5 -> -6.5, +1.0 pts)'
    ].join('\n');

    const proposal: any = {
      summary: 'Oklahoma Sooners -6.5 holds strong market steam. Oklahoma Sooners also enjoys clean health.',
      picks: [
        {
          row: 'R10',
          event_id: 'college-football-401856763',
          side: 'Oklahoma Sooners -6.5',
          market: 'spread',
          reason: 'Backed by +1.0 pt steam toward Oklahoma Sooners. Oklahoma Sooners has a clear health advantage.',
          reasonSource: 'market_movement'
        }
      ]
    };

    // Before sanitization, auditClaimGrounding flags symmetric_injury_misread
    const beforeAudit = auditClaimGrounding(proposal, evidence, slate);
    expect(beforeAudit.pass).toBe(false);
    expect(beforeAudit.flags).toContain('symmetric_injury_misread');

    // After sanitization, symmetric health-advantage claims are stripped while valid steam rationale remains
    sanitizeUngroundedClaims(proposal, evidence, slate);
    expect(proposal.picks[0].reason).toContain('steam toward Oklahoma Sooners');
    expect(proposal.picks[0].reason).not.toMatch(/health advantage/i);
    expect(proposal.summary).not.toMatch(/clean health/i);

    const afterAudit = auditClaimGrounding(proposal, evidence, slate);
    expect(afterAudit.pass).toBe(true);
    expect(afterAudit.flags).not.toContain('symmetric_injury_misread');
  });

  it('2. constants explicitly prohibit claiming clean health or relatively healthy when Health Balance is symmetric (0 OUT, 0 Q)', () => {
    expect(ANALYST_SYSTEM_INSTRUCTION).toContain('0 OUT, 0 Q');
    expect(ANALYST_SYSTEM_INSTRUCTION).toMatch(/clean health/i);
  });

  it('3. sanitizeRowMismatchedPicks repairs pure spread-sign flips on valid rows and prose (Purdue Boilermakers -23.5 -> +23.5)', () => {
    const slate = [
      'event_id=college-football-401856700 | sport=americanfootball_ncaaf | Purdue Boilermakers @ Indiana Hoosiers | commence=2026-11-28T23:30:00Z | options: R1 away Purdue Boilermakers +23.5 (-110), R2 home Indiana Hoosiers -23.5 (-110)'
    ].join('\n');
    const evidence = [
      'EVENT college-football-401856700',
      '[MARKET MOVEMENT: college-football-401856700 | spread] Current: away Purdue Boilermakers +23.5 (-110) / home Indiana Hoosiers -23.5 (-110) | Steam: neutral (0 pts)'
    ].join('\n');

    const proposal: any = {
      summary: 'Backing Purdue Boilermakers -23.5 as a live road spot.',
      picks: [
        {
          row: 'R1',
          event_id: 'college-football-401856700',
          side: 'Purdue Boilermakers -23.5',
          market: 'spread',
          reason: 'Purdue Boilermakers -23.5 offers value at -110.',
          reasonSource: 'R1'
        }
      ]
    };

    sanitizeRowMismatchedPicks(proposal, slate, undefined, { toolEvidenceText: evidence });
    expect(proposal.picks).toHaveLength(1);
    expect(proposal.picks[0].side).toBe('Purdue Boilermakers +23.5');
    expect(proposal.picks[0].reason).toContain('Purdue Boilermakers +23.5');
    expect(proposal.summary).toContain('Purdue Boilermakers +23.5');

    const audit = auditMarketCoverageAndRowBinding(proposal, evidence, slate);
    expect(audit.pass).toBe(true);
    expect(audit.flags).toEqual([]);
  });

  it('4. fitManagerPromptToProviderCeiling caps combined Groq systemInstruction + prompt at <= 5800 tokens', () => {
    const hugePrompt = [
      'Task:\nCompile 3-leg parlay.',
      'Cluster Digests:\n' + 'digest line '.repeat(400),
      'Historical Baselines:\n' + 'baseline line '.repeat(400),
      'Analyst Reports:\n' + 'analyst finding '.repeat(1800)
    ].join('\n\n');

    const fitted = fitManagerPromptToProviderCeiling(
      hugePrompt,
      MANAGER_SYSTEM_INSTRUCTION,
      'groq',
      6000 * 4
    );

    const totalTokens = estimateTokens(`${MANAGER_SYSTEM_INSTRUCTION}\n${fitted.prompt}`);
    expect(totalTokens).toBeLessThanOrEqual(5800);
  });
});
