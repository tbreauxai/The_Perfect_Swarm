import { describe, expect, it, vi } from 'vitest';
import { auditInjuryAttribution } from '../swarm/tools/injuryAttribution.ts';
import { auditClaimGrounding } from '../swarm/tools/claimGrounding.ts';
import { reconcileFinalVerdictAndPicks } from '../swarm/tools/criticAudit.ts';
import { AnalysisLifecycle } from '../swarm/lifecycle.ts';
import { SwarmContext } from '../swarm/context.ts';
import { Agent } from '../swarm/agent.ts';
import { ProviderRegistry } from '../swarm/providers/registry.ts';
import { estimateTokens } from '../swarm/providers/limiter.ts';

describe('wf-1795901961454: multi-sport injury isolation, retry grounding facts, and Groq verification TPM budget', () => {
  it('a) multi-sport slate with Pittsburgh Panthers (CFB, 0 OUT), Florida Panthers (NHL, Hathaway/Gadjovich OUT), and Pittsburgh Penguins (NHL, Rust OUT) has zero cross-sport injury attribution or false grounding vetoes', () => {
    const slate = [
      'event_id=college-football-401858315 | sport=americanfootball_ncaaf | Miami Hurricanes @ Pittsburgh Panthers | commence=2026-11-28T17:00:00Z | options: R1 away Miami Hurricanes -6.5 (-110), R2 home Pittsburgh Panthers +6.5 (-110)',
      'event_id=nhl-401892811 | sport=icehockey_nhl | Calgary Flames @ Florida Panthers | commence=2026-11-28T23:00:00Z | options: R3 away Calgary Flames ML (+160), R4 home Florida Panthers ML (-190)',
      'event_id=nhl-401892815 | sport=icehockey_nhl | Pittsburgh Penguins @ Columbus Blue Jackets | commence=2026-11-29T00:00:00Z | options: R5 away Pittsburgh Penguins ML (-120), R6 home Columbus Blue Jackets ML (+100)'
    ].join('\n');

    const evidence = [
      'EVENT college-football-401858315',
      '[INJURY & ROSTER DELTA: college-football-401858315] Summary: Miami Hurricanes (0 OUT, 0 Q) vs Pittsburgh Panthers (0 OUT, 0 Q) | Health Balance: symmetric',
      '[MARKET MOVEMENT: college-football-401858315 | spread] Current: away Miami -6.5 / home Pittsburgh +6.5 | Steam: TOWARD home Pittsburgh Panthers (+7.5 -> +6.5, +1.0 pts)',
      'EVENT nhl-401892811',
      '[INJURY & ROSTER DELTA: nhl-401892811] Florida Panthers OUT: Garnet Hathaway, Jonah Gadjovich | Summary: Calgary Flames (0 OUT, 0 Q) vs Florida Panthers (2 OUT, 0 Q) | Health Balance: away_advantage',
      'EVENT nhl-401892815',
      '[INJURY & ROSTER DELTA: nhl-401892815] Pittsburgh Penguins OUT: Bryan Rust | Summary: Pittsburgh Penguins (1 OUT, 0 Q) vs Columbus Blue Jackets (0 OUT, 0 Q) | Health Balance: home_advantage'
    ].join('\n');

    const proposal: any = {
      summary: 'Pittsburgh Panthers +6.5 is backed by +1.0 pt steam toward Pittsburgh Panthers with symmetric health (0 OUT, 0 Q).',
      picks: [
        {
          row: 'R2',
          event_id: 'college-football-401858315',
          side: 'Pittsburgh Panthers +6.5',
          market: 'spread',
          reason: 'Pittsburgh Panthers +6.5 is backed by +1.0 pt steam and symmetric health (0 OUT, 0 Q).',
          reasonSource: 'market_movement'
        }
      ]
    };

    const injAudit = auditInjuryAttribution(proposal, evidence, slate);
    expect(injAudit.pass).toBe(true);
    expect(injAudit.violations).toEqual([]);

    const groundAudit = auditClaimGrounding(proposal, evidence, slate);
    expect(groundAudit.pass).toBe(true);
    expect(groundAudit.flags).toEqual([]);
  });

  it('b) verification retry injects authoritative AWAY/HOME, Health Balance, and model_signal facts for Nashville Predators @ Detroit Red Wings and aligns rejected GodView Compiler scorecard notes', async () => {
    const slate = [
      'event_id=nhl-401892812 | sport=icehockey_nhl | Nashville Predators @ Detroit Red Wings | commence=2026-11-29T00:00:00Z | options: R10 away Nashville Predators +1.5 (-210), R11 home Detroit Red Wings -1.5 (+175)'
    ].join('\n');
    const evidence = [
      'EVENT nhl-401892812',
      '[INJURY & ROSTER DELTA: nhl-401892812] Summary: Nashville Predators (0 OUT, 0 Q) vs Detroit Red Wings (0 OUT, 0 Q) | Health Balance: symmetric',
      '[MARKET MOVEMENT: nhl-401892812 | spread] Current: away Nashville +1.5 / home Detroit -1.5 | model_signal=none | Steam: neutral (0 pts)'
    ].join('\n');

    const capturedPrompts: string[] = [];
    const proposer: any = {
      role: 'Manager Node',
      modelName: 'openai/gpt-oss-120b',
      provider: 'groq',
      getSystemInstruction: () => 'You are the GodView Compiler.',
      run: vi.fn(async (prompt: string) => {
        capturedPrompts.push(prompt);
        if (capturedPrompts.length === 1) {
          return JSON.stringify({
            summary: 'Nashville Predators +1.5 has model_signal support.',
            picks: [{ row: 'R10', event_id: 'nhl-401892812', side: 'Nashville Predators +1.5', reason: 'Backed by model_signal.', reasonSource: 'R10' }]
          });
        }
        return JSON.stringify({
          summary: 'Pass on Nashville Predators @ Detroit Red Wings.',
          picks: [],
          wageringPass: true,
          criticApproved: false
        });
      })
    };
    const critic: any = {
      role: 'Risk Critic',
      modelName: 'c',
      provider: 'openrouter',
      run: vi.fn(async () => JSON.stringify({ pass: true, feedback: 'ok' }))
    };

    await new AnalysisLifecycle(proposer, critic, 2).executeAndVerify(
      {
        rawBoard: slate,
        fullBoard: slate,
        toolResults: evidence,
        analystReports: '[Market] R10 Nashville Predators +1.5'
      },
      new SwarmContext(),
      'Evaluate NHL slate\n\nALLOWED_PROPOSER_ROWS: R10',
      'Audit NHL slate'
    );

    expect(capturedPrompts.length).toBe(2);
    expect(capturedPrompts[1]).toContain('AUTHORITATIVE LEG GROUNDING FACTS');
    expect(capturedPrompts[1]).toContain('nhl-401892812: AWAY=Nashville Predators | HOME=Detroit Red Wings');
    expect(capturedPrompts[1]).toContain('Health Balance: symmetric');
    expect(capturedPrompts[1]).toContain('model_signal=none');

    // Also verify GodView Compiler scorecard notes are aligned when rejected
    const finalAnalysis: any = {
      ui_title: 'Pass',
      picks: [{ row: 'R10', side: 'Nashville Predators +1.5' }],
      scorecards: [
        { seat: 'Risk Critic', verdict: 'approve', notes: 'Approved.' },
        { seat: 'GodView Compiler', verdict: 'propose', notes: 'Compiled 1-leg parlay recommendation.' }
      ]
    };
    reconcileFinalVerdictAndPicks(finalAnalysis, {
      criticPass1Approved: true,
      hadDeterministicVetoes: true,
      verificationSuccess: false,
      deterministicVetoes: ['model_signal_misread'],
      initialPicks: [{ row: 'R10', side: 'Nashville Predators +1.5' }]
    });
    const compilerCard = finalAnalysis.scorecards.find((s: any) => s.seat === 'GodView Compiler');
    expect(compilerCard.verdict).toBe('pass');
    expect(compilerCard.criticApproved).toBe(false);
    expect(compilerCard.wageringPass).toBe(true);
    expect(compilerCard.notes).not.toMatch(/compiled 1-leg/i);
  });

  it('c) Groq Manager Verification retry pass trims redundant bloat to <= 3800 combined tokens and a1 gemini-4-hydrogen defaults to thinkingLevel="low"', async () => {
    const capturedPrompts: string[] = [];
    const sysInstr = 'You are the GodView Compiler. ' + 'rule '.repeat(120);
    const proposer: any = {
      role: 'Manager Node',
      modelName: 'openai/gpt-oss-120b',
      provider: 'groq',
      getSystemInstruction: () => sysInstr,
      run: vi.fn(async (prompt: string) => {
        capturedPrompts.push(prompt);
        if (capturedPrompts.length === 1) {
          return JSON.stringify({
            summary: 'A +1.5 has model_signal support.',
            picks: [{ row: 'R1', event_id: 'nhl-1', side: 'A +1.5', reason: 'Backed by model_signal.', reasonSource: 'R1' }]
          });
        }
        return JSON.stringify({ summary: 'Pass.', picks: [], wageringPass: true, criticApproved: false });
      })
    };
    const critic: any = {
      role: 'Risk Critic',
      modelName: 'c',
      provider: 'openrouter',
      run: vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify({ pass: false, verdict: 'veto', feedback: 'Veto: R1 A +1.5 has ungrounded edge.' }))
        .mockResolvedValueOnce(JSON.stringify({ pass: true, feedback: 'ok' }))
    };

    const bloatedPrompt = [
      'Task:\nEvaluate 20-event slate.',
      'Cluster Digests:\n' + 'cluster '.repeat(800),
      'Historical Baselines:\n' + 'baseline '.repeat(800),
      'Analyst Reports:\n' + 'report '.repeat(1200)
    ].join('\n\n');

    await new AnalysisLifecycle(proposer, critic, 2).executeAndVerify(
      {
        fullBoard: 'event_id=nhl-1 | A @ B | options: R1 away A +1.5 (-110)',
        toolResults: 'EVENT nhl-1\n[MARKET MOVEMENT: nhl-1 | spread] Current: away A +1.5 / home B -1.5 | model_signal=none | Steam: neutral (0 pts)'
      },
      new SwarmContext(),
      bloatedPrompt,
      'Audit slate'
    );

    expect(capturedPrompts.length).toBe(2);
    const retryCombinedTokens = estimateTokens(`${sysInstr}\n${capturedPrompts[1]}`);
    expect(retryCombinedTokens).toBeLessThanOrEqual(3800);

    // Check a1 gemini-4-hydrogen thinkingLevel: 'low'
    const spyAdapter = {
      providerName: 'gemini',
      call: vi.fn(async () => JSON.stringify({ insights: [], anomalies: [], summary: 'ok' }))
    };
    const origGet = ProviderRegistry.get.bind(ProviderRegistry);
    const getSpy = vi.spyOn(ProviderRegistry, 'get').mockImplementation((name: string) => {
      if (name.toLowerCase() === 'gemini') return spyAdapter as any;
      return origGet(name);
    });
    try {
      const a1 = new Agent('Quant Proposer', 'gemini-4-hydrogen', 'gemini', 'test-key', undefined, undefined, undefined, 'a1');
      await a1.run('Analyze slate', new SwarmContext(), { bypassCache: true });
      const callArgs = (spyAdapter.call as any).mock.calls[0][0];
      expect(callArgs.config?.thinkingLevel).toBe('low');
    } finally {
      getSpy.mockRestore();
    }
  });
});
