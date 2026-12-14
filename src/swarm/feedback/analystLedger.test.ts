import { describe, expect, it } from 'vitest';
import { AnalystLedger, isPipelineAccuracyRole } from './analystLedger.ts';

describe('isPipelineAccuracyRole', () => {
  it('rejects manager, router, verifier, and compiler seats, including ledger keys', () => {
    expect(isPipelineAccuracyRole('Manager Node')).toBe(true);
    expect(isPipelineAccuracyRole('SpecialistRouter')).toBe(true);
    expect(isPipelineAccuracyRole('Verification Node')).toBe(true);
    expect(isPipelineAccuracyRole('GodView Compiler')).toBe(true);
    expect(isPipelineAccuracyRole('duelodds:Manager Node')).toBe(true);
    expect(isPipelineAccuracyRole('Quant Specialist')).toBe(false);
    expect(isPipelineAccuracyRole('Market & Steam Specialist')).toBe(false);
  });
});

describe('AnalystLedger pipeline-role isolation', () => {
  it('does not record or restore pipeline seats into analystAccuracy', () => {
    const ledger = new AnalystLedger();
    ledger.recordOutcome('duelodds', 'Quant Specialist', 'win');
    ledger.recordOutcome('duelodds', 'Manager Node', 'win');
    ledger.recordOutcome('duelodds', 'GodView Compiler', 'loss');
    const metrics = ledger.getMetrics();
    expect(metrics['duelodds:Quant Specialist']?.wins).toBe(1);
    expect(metrics['duelodds:Manager Node']).toBeUndefined();
    expect(metrics['duelodds:GodView Compiler']).toBeUndefined();

    const imported = new AnalystLedger();
    imported.import({
      'duelodds:Manager Node': { wins: 4, losses: 0, pushes: 0, lastUpdated: 1 },
      'duelodds:Quant Specialist': { wins: 2, losses: 1, pushes: 0, lastUpdated: 1 }
    });
    const restored = imported.getMetrics();
    expect(restored['duelodds:Manager Node']).toBeUndefined();
    expect(restored['duelodds:Quant Specialist']?.wins).toBe(2);
  });
});

describe('AnalystLedger per-sport/market strata', () => {
  const DAY = 86_400_000;

  it('keeps strata out of getMetrics so a stratum is never reported as a seat', () => {
    const ledger = new AnalystLedger();
    ledger.recordOutcome('duelodds', 'Quant Specialist', 'win', {
      sport: 'basketball_nba',
      market: 'spread',
      at: 1_800_000_000_000,
    });
    const metrics = ledger.getMetrics('duelodds');
    expect(Object.keys(metrics)).toEqual(['duelodds:Quant Specialist']);
    expect(Object.keys(ledger.getScopedMetrics('duelodds', 'Quant Specialist'))).toEqual([
      'duelodds:Quant Specialist:basketball_nba:spread',
    ]);
  });

  it('writes the base row and the stratified row when a scope is given', () => {
    const ledger = new AnalystLedger();
    ledger.recordOutcome('duelodds', 'Quant Specialist', 'win', {
      sport: 'basketball_nba',
      market: 'spread',
      at: 1_800_000_000_000,
    });
    expect(ledger.getMetrics('duelodds')['duelodds:Quant Specialist']?.wins).toBe(1);
    const scoped = ledger.getScopedMetrics('duelodds', 'Quant Specialist');
    expect(scoped['duelodds:Quant Specialist:basketball_nba:spread']?.wins).toBe(1);
    expect(scoped['duelodds:Quant Specialist:basketball_nba:spread']?.decayDays).toBe(21);
  });

  it('decays a stratified row with a 21-day half-life before adding the new result', () => {
    const ledger = new AnalystLedger();
    const t0 = 1_800_000_000_000;
    ledger.recordOutcome('duelodds', 'Quant Specialist', 'win', {
      sport: 'icehockey_nhl',
      market: 'total',
      at: t0,
    });
    // 21 days is the half-life: the old win is worth 0.5 and the new loss is worth 1.
    ledger.recordOutcome('duelodds', 'Quant Specialist', 'loss', {
      sport: 'icehockey_nhl',
      market: 'total',
      at: t0 + 21 * DAY,
    });
    const row = ledger.getScopedMetrics('duelodds', 'Quant Specialist')[
      'duelodds:Quant Specialist:icehockey_nhl:total'
    ];
    expect(row?.wins).toBeCloseTo(0.5, 3);
    expect(row?.losses).toBe(1);
  });

  it('does not rewind lastUpdated when an old grade arrives late', () => {
    const ledger = new AnalystLedger();
    const t0 = 1_800_000_000_000;
    ledger.recordScopedOutcome('duelodds', 'Quant Specialist', 'win', {
      sport: 'basketball_nba',
      market: 'spread',
      at: t0 + 10 * DAY,
    });
    ledger.recordScopedOutcome('duelodds', 'Quant Specialist', 'loss', {
      sport: 'basketball_nba',
      market: 'spread',
      at: t0,
    });
    const row = ledger.getScopedMetrics('duelodds', 'Quant Specialist')[
      'duelodds:Quant Specialist:basketball_nba:spread'
    ];
    expect(row?.lastUpdated).toBe(t0 + 10 * DAY);
    expect(row?.wins).toBe(1);
    expect(row?.losses).toBe(1);
  });

  it('keeps the unscoped row undecayed', () => {
    const ledger = new AnalystLedger();
    const t0 = 1_800_000_000_000;
    ledger.recordOutcome('duelodds', 'Risk Critic', 'win', { at: t0 });
    ledger.recordOutcome('duelodds', 'Risk Critic', 'win', { at: t0 + 21 * DAY });
    expect(ledger.getMetrics('duelodds')['duelodds:Risk Critic']?.wins).toBe(2);
  });
});
