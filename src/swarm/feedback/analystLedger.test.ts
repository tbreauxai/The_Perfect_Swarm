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
