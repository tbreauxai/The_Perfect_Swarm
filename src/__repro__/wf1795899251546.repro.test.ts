import { describe, expect, it, vi } from 'vitest';
import { auditMarketCoverageAndRowBinding, sanitizeRowMismatchedPicks } from '../swarm/tools/marketRowBinding.ts';
import { reconcileFinalVerdictAndPicks } from '../swarm/tools/criticAudit.ts';
import { Agent } from '../swarm/agent.ts';
import { SwarmContext } from '../swarm/context.ts';
import { ProviderRegistry } from '../swarm/providers/registry.ts';

describe('wf-1795899251546: R118 ML vs +1.5 spread rebinding, scorecard alignment, and a1 gemini-3.8-flash latency', () => {
  it('1. sanitizeRowMismatchedPicks rebinds R118 (ML) to R70 (+1.5 spread) on the same event and allows ML favorite phrasing', () => {
    const slate = [
      'event_id=nhl-401892810 | sport=icehockey_nhl | San Jose Sharks @ Vegas Golden Knights | commence=2026-11-28T22:00:00Z | options: R69 away San Jose Sharks -1.5 (+220), R70 home Vegas Golden Knights +1.5 (-240), R117 away San Jose Sharks ML (-110), R118 home Vegas Golden Knights ML (-110)'
    ].join('\n');
    const evidence = [
      'EVENT nhl-401892810',
      '[MARKET MOVEMENT: nhl-401892810 | all] Current: away San Jose -1.5 (+220) / home Vegas +1.5 (-240) | ML: away -110 / home -110 | Steam: neutral (0 pts)'
    ].join('\n');

    const proposal: any = {
      summary: 'Vegas Golden Knights +1.5 is a strong puckline leg; Vegas Golden Knights are the ML favorite at -110.',
      picks: [
        {
          row: 'R118',
          event_id: 'nhl-401892810',
          side: 'Vegas Golden Knights +1.5',
          market: 'spread',
          reason: 'Vegas Golden Knights +1.5 offers strong puckline protection.',
          reasonSource: 'market_movement'
        }
      ]
    };

    sanitizeRowMismatchedPicks(proposal, slate, undefined, { toolEvidenceText: evidence });
    expect(proposal.picks).toHaveLength(1);
    expect(proposal.picks[0].row).toBe('R70');

    const audit = auditMarketCoverageAndRowBinding(proposal, evidence, slate);
    expect(audit.pass).toBe(true);
    expect(audit.flags).toEqual([]);
  });

  it('2. reconcileFinalVerdictAndPicks aligns Risk Critic and GodView Compiler scorecards with criticApproved=false and wageringPass=true', () => {
    const finalAnalysis: any = {
      ui_title: 'Parlay Analysis',
      picks: [{ row: 'R10', side: 'Oklahoma Sooners +1.5' }],
      criticApproved: true,
      wageringPass: false,
      verified: false,
      scorecards: [
        { seat: 'Risk Critic', verdict: 'approve', notes: 'Looks fine.' },
        { seat: 'GodView Compiler', verdict: 'approve', notes: 'Compiled 2 legs.' }
      ]
    };

    reconcileFinalVerdictAndPicks(finalAnalysis, {
      criticPass1Approved: true,
      hadDeterministicVetoes: true,
      verificationSuccess: false,
      deterministicVetoes: ['Verification failed after 2 attempts.'],
      initialPicks: [{ row: 'R10', side: 'Oklahoma Sooners +1.5' }]
    });

    expect(finalAnalysis.criticApproved).toBe(false);
    expect(finalAnalysis.wageringPass).toBe(true);
    expect(finalAnalysis.picks).toEqual([]);

    const criticCard = finalAnalysis.scorecards.find((s: any) => s.seat === 'Risk Critic');
    const compilerCard = finalAnalysis.scorecards.find((s: any) => s.seat === 'GodView Compiler');
    expect(criticCard.verdict).toBe('veto');
    expect(criticCard.criticApproved).toBe(false);
    expect(criticCard.wageringPass).toBe(true);
    expect(compilerCard.verdict).toBe('pass');
    expect(compilerCard.criticApproved).toBe(false);
    expect(compilerCard.wageringPass).toBe(true);
  });

  it('3. a1 on gemini/gemini-3.8-flash uses thinkingLevel="low" and 120000ms timeout', async () => {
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
      const a1 = new Agent('Quant Proposer', 'gemini-3.8-flash', 'gemini', 'test-key', undefined, undefined, undefined, 'a1');
      await a1.run('Analyze slate', new SwarmContext(), { bypassCache: true });
      expect(spyAdapter.call).toHaveBeenCalledTimes(1);
      const callArgs = (spyAdapter.call as any).mock.calls[0][0];
      expect(callArgs.timeoutMs).toBe(120000);
      expect(callArgs.config?.thinkingLevel).toBe('low');
    } finally {
      getSpy.mockRestore();
    }
  });
});
