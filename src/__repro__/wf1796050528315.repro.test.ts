import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractRowOptions, extractRowPriceTiers } from '../swarm/tools/marketRowBinding.ts';
import {
  auditClaimGrounding,
  enforceSteamAndPriceGuards,
  isGroundSteamAndPriceEnabled
} from '../swarm/tools/claimGrounding.ts';
import { syncCompilerProseWithFinalPicks } from '../swarm/tools/compilerProseSync.ts';
import { MANAGER_SYSTEM_INSTRUCTION } from '../swarm/engine/constants.ts';

describe('wf-1796050528315: price= tiers, steam/taxed-parlay grounding guards, and odds MetricCard strip', () => {
  const prevFlag = process.env.SWARM_GROUND_STEAM_AND_PRICE;

  beforeEach(() => {
    delete process.env.SWARM_GROUND_STEAM_AND_PRICE;
  });

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_GROUND_STEAM_AND_PRICE;
    } else {
      process.env.SWARM_GROUND_STEAM_AND_PRICE = prevFlag;
    }
  });

  const SLATE_WITH_PRICE_TIERS = [
    'event_id=nhl-401892850 | sport=icehockey_nhl | New Jersey Devils @ Carolina Hurricanes | commence=2026-11-30T00:00:00Z | rows=R5:SPR Carolina Hurricanes -1.5(+118) price=taxed,R6:SPR New Jersey Devils +1.5(-140) price=fair,R7:ML Carolina Hurricanes ML(-190) price=value',
    'event_id=nba-401910520 | sport=basketball_nba | Chicago Bulls @ Miami Heat | commence=2026-11-30T00:30:00Z | rows=R27:TOT Over 213.5(-102) price=fair,R28:TOT Under 213.5(-120) price=taxed,R29:SPR Miami Heat -4.5(-110) price=value'
  ].join('\n');

  const SLATE_LEGACY_NO_PRICE = [
    'event_id=nhl-401892850 | sport=icehockey_nhl | New Jersey Devils @ Carolina Hurricanes | commence=2026-11-30T00:00:00Z | rows=R5:SPR Carolina Hurricanes -1.5(+118),R6:SPR New Jersey Devils +1.5(-140)',
    'event_id=nba-401910520 | sport=basketball_nba | Chicago Bulls @ Miami Heat | commence=2026-11-30T00:30:00Z | rows=R27:TOT Over 213.5(-102),R28:TOT Under 213.5(-120)'
  ].join('\n');

  const EVIDENCE_WF1796050528315 = [
    'EVENT nhl-401892850',
    '[MATCHUP FUNDAMENTALS: nhl-401892850] Home Carolina Hurricanes: 3.6 GF/G, 2.3 GA/G, L5 W-W-W-L-W | Away New Jersey Devils: 2.7 GF/G, 3.1 GA/G, L5 L-W-L-L-W',
    '[INJURY & ROSTER DELTA: nhl-401892850] Summary: Devils 2 key OUT / 0 Q vs Hurricanes 0 OUT / 0 Q | Health Balance: home_advantage',
    '[MARKET MOVEMENT: nhl-401892850 | spread] Current: home Carolina Hurricanes -1.5 (+118) / away New Jersey Devils +1.5 (-140) | Steam: neutral (0 pts)',
    'EVENT nba-401910520',
    '[MATCHUP FUNDAMENTALS: nba-401910520] Home Miami Heat: 105.4 PF/G, 102.1 PA/G, L5 W-L-W-W-L | Away Chicago Bulls: 106.2 PF/G, 108.9 PA/G, L5 L-L-W-L-L',
    '[INJURY & ROSTER DELTA: nba-401910520] Summary: Bulls 1 OUT / 0 Q vs Heat 1 OUT / 0 Q | Health Balance: symmetric',
    '[MARKET MOVEMENT: nba-401910520 | total] Current: Over 213.5 (-102) / Under 213.5 (-120) | Steam: TOWARD Under (214.5 -> 213.5, -1.0 pts)'
  ].join('\n');

  it('1. extractRowOptions() and extractRowPriceTiers() parse price=value, price=fair, price=taxed, and stay backward-compatible without price=', () => {
    const rowMap = extractRowOptions([SLATE_WITH_PRICE_TIERS]);
    expect(rowMap.get('R5')?.priceTier).toBe('taxed');
    expect(rowMap.get('R5')?.text).toBe('SPR Carolina Hurricanes -1.5(+118)');
    expect(rowMap.get('R6')?.priceTier).toBe('fair');
    expect(rowMap.get('R7')?.priceTier).toBe('value');
    expect(rowMap.get('R27')?.priceTier).toBe('fair');
    expect(rowMap.get('R28')?.priceTier).toBe('taxed');
    expect(rowMap.get('R29')?.priceTier).toBe('value');

    const tiers = extractRowPriceTiers(SLATE_WITH_PRICE_TIERS);
    expect(tiers.get('R5')).toBe('taxed');
    expect(tiers.get('R6')).toBe('fair');
    expect(tiers.get('R7')).toBe('value');
    expect(tiers.get('R28')).toBe('taxed');
    expect(tiers.size).toBe(6);

    const legacyMap = extractRowOptions([SLATE_LEGACY_NO_PRICE]);
    expect(legacyMap.get('R5')?.priceTier).toBeUndefined();
    expect(legacyMap.get('R5')?.text).toBe('SPR Carolina Hurricanes -1.5(+118)');
    expect(extractRowPriceTiers(SLATE_LEGACY_NO_PRICE).size).toBe(0);
  });

  it('2. neutral_steam_misread catches R5 claiming "directional steam toward Hurricanes" against Steam: neutral (0 pts) when SWARM_GROUND_STEAM_AND_PRICE=1, and is untouched when off', () => {
    const badR5Proposal = {
      picks: [
        {
          row: 'R5',
          event_id: 'nhl-401892850',
          side: 'Carolina Hurricanes -1.5',
          confidence: 0.78,
          reasons: ['Hurricanes form edge (3.6 GF/G)', 'directional steam toward Hurricanes'],
          reason: 'Backed by strong form and directional steam toward Hurricanes.',
          reasonSource: 'market_movement'
        }
      ]
    };

    expect(isGroundSteamAndPriceEnabled()).toBe(false);
    const offAudit = auditClaimGrounding(badR5Proposal, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(offAudit.pass).toBe(true);
    expect(offAudit.flags).toEqual([]);

    process.env.SWARM_GROUND_STEAM_AND_PRICE = '1';
    expect(isGroundSteamAndPriceEnabled()).toBe(true);
    const onAudit = auditClaimGrounding(badR5Proposal, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(onAudit.pass).toBe(false);
    expect(onAudit.flags).toContain('neutral_steam_misread');

    // Delta: 0 with neutral steam is also caught
    const deltaZeroEvidence = EVIDENCE_WF1796050528315.replace('Steam: neutral (0 pts)', 'Delta: 0 | Steam: neutral');
    const deltaZeroAudit = auditClaimGrounding(badR5Proposal, deltaZeroEvidence, SLATE_WITH_PRICE_TIERS);
    expect(deltaZeroAudit.pass).toBe(false);
    expect(deltaZeroAudit.flags).toContain('neutral_steam_misread');

    // Acknowledging neutral steam without claiming directional steam passes cleanly
    const cleanR5Proposal = {
      picks: [
        {
          row: 'R5',
          event_id: 'nhl-401892850',
          side: 'Carolina Hurricanes -1.5',
          confidence: 0.78,
          reasons: ['Hurricanes average 3.6 GF/G vs Devils 3.1 GA/G', 'Devils have 2 key OUTs vs 0 OUTs for Hurricanes'],
          reason: 'Form + roster health edge (Steam: neutral (0 pts), no directional steam claimed).',
          reasonSource: 'matchup_fundamentals'
        }
      ]
    };
    const cleanAudit = auditClaimGrounding(cleanR5Proposal, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(cleanAudit.pass).toBe(true);
  });

  it('3. taxed_late_steam_chase catches R28 (price=taxed, 214.5 -> 213.5, -1.0 pts) claiming favorable steam when flag is on, and leaves non-taxed or non-steam picks untouched', () => {
    const chaseR28Proposal = {
      picks: [
        {
          row: 'R28',
          event_id: 'nba-401910520',
          side: 'Under 213.5',
          confidence: 0.71,
          reasons: ['Heat 102.1 PA/G', 'Favorable steam toward Under 213.5'],
          reason: 'Supported by favorable steam toward Under (214.5 -> 213.5).',
          reasonSource: 'market_movement'
        }
      ]
    };

    const offAudit = auditClaimGrounding(chaseR28Proposal, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(offAudit.pass).toBe(true);

    process.env.SWARM_GROUND_STEAM_AND_PRICE = '1';
    const onAudit = auditClaimGrounding(chaseR28Proposal, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(onAudit.pass).toBe(false);
    expect(onAudit.flags).toContain('taxed_late_steam_chase');

    // Without price=taxed tag (legacy slate), does not trigger taxed_late_steam_chase
    const legacyAudit = auditClaimGrounding(chaseR28Proposal, EVIDENCE_WF1796050528315, SLATE_LEGACY_NO_PRICE);
    expect(legacyAudit.pass).toBe(true);
  });

  it('4a. all_taxed_parlay_blocked downgrades 2-leg all-price=taxed parlay with clean legs to single highest-confidence leg and fails closed when no grounded leg remains', () => {
    process.env.SWARM_GROUND_STEAM_AND_PRICE = '1';

    // Two cleanly grounded legs, both price=taxed -> blocked as parlay, downgraded to highest confidence (R5)
    const twoCleanTaxed = {
      ui_title: 'NHL & NBA Card',
      summary: '2-leg parlay combining Carolina Hurricanes -1.5 (R5) and Under 213.5 (R28).',
      analysis: '2-leg parlay: Carolina Hurricanes -1.5 (R5) and Under 213.5 (R28).',
      wageringPass: false,
      criticApproved: true,
      picks: [
        {
          row: 'R28',
          event_id: 'nba-401910520',
          side: 'Under 213.5',
          confidence: 0.66,
          reason: 'Heat defense holds opponents to 102.1 PA/G.',
          reasonSource: 'matchup_fundamentals'
        },
        {
          row: 'R5',
          event_id: 'nhl-401892850',
          side: 'Carolina Hurricanes -1.5',
          confidence: 0.79,
          reason: 'Hurricanes average 3.6 GF/G with Devils missing 2 key OUTs.',
          reasonSource: 'matchup_fundamentals'
        }
      ],
      scorecards: [{ seat: 'Risk Critic', verdict: 'approve', notes: 'Clean legs.' }]
    };

    const auditCleanTaxed = auditClaimGrounding(twoCleanTaxed, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(auditCleanTaxed.pass).toBe(false);
    expect(auditCleanTaxed.flags).toContain('all_taxed_parlay_blocked');

    const downgraded = enforceSteamAndPriceGuards(twoCleanTaxed, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(downgraded.applied).toBe(true);
    expect(downgraded.outcome).toBe('downgraded_to_single');
    expect(downgraded.report.picks).toHaveLength(1);
    expect(downgraded.report.picks[0].row).toBe('R5');
    expect(downgraded.report.wageringPass).toBe(false);
    expect(downgraded.report.summary).not.toMatch(/\b1[-\s]+leg\s+parlay\b/i);
    expect(downgraded.report.summary).toMatch(/single-leg play/i);

    // Full wf-1796050528315 live failure: R5 claims neutral steam + R28 chases taxed late steam -> fails closed cleanly
    const liveFailurePayload = {
      ui_title: 'Swarm Parlay',
      summary: '2-leg parlay: Carolina Hurricanes -1.5 (R5) + Under 213.5 (R28).',
      wageringPass: false,
      criticApproved: true,
      picks: [
        {
          row: 'R5',
          event_id: 'nhl-401892850',
          side: 'Carolina Hurricanes -1.5',
          confidence: 0.74,
          reason: 'Strong form and directional steam toward Hurricanes.',
          reasonSource: 'market_movement'
        },
        {
          row: 'R28',
          event_id: 'nba-401910520',
          side: 'Under 213.5',
          confidence: 0.71,
          reason: 'Favorable steam toward Under (214.5 -> 213.5).',
          reasonSource: 'market_movement'
        }
      ],
      scorecards: [{ seat: 'Risk Critic', verdict: 'approve', notes: 'Initial approve.' }]
    };

    const failedClosed = enforceSteamAndPriceGuards(liveFailurePayload, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(failedClosed.applied).toBe(true);
    expect(failedClosed.outcome).toBe('failed_closed_pass');
    expect(failedClosed.audit.flags).toContain('neutral_steam_misread');
    expect(failedClosed.audit.flags).toContain('taxed_late_steam_chase');
    expect(failedClosed.audit.flags).toContain('all_taxed_parlay_blocked');
    expect(failedClosed.report.picks).toEqual([]);
    expect(failedClosed.report.wageringPass).toBe(true);
    expect(failedClosed.report.criticApproved).toBe(false);
  });

  it('4b. allows parlays mixing price=value/price=fair or slates without price= tags (or when flag is off)', () => {
    process.env.SWARM_GROUND_STEAM_AND_PRICE = '1';

    const mixedFairAndTaxed = {
      summary: '2-leg parlay: Carolina Hurricanes ML (R7) and Under 213.5 (R28).',
      wageringPass: false,
      picks: [
        {
          row: 'R7',
          event_id: 'nhl-401892850',
          side: 'Carolina Hurricanes ML',
          confidence: 0.77,
          reason: 'Hurricanes average 3.6 GF/G with Devils missing 2 key OUTs.',
          reasonSource: 'matchup_fundamentals'
        },
        {
          row: 'R28',
          event_id: 'nba-401910520',
          side: 'Under 213.5',
          confidence: 0.68,
          reason: 'Heat hold opponents to 102.1 PA/G.',
          reasonSource: 'matchup_fundamentals'
        }
      ]
    };

    const mixedAudit = auditClaimGrounding(mixedFairAndTaxed, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(mixedAudit.pass).toBe(true);
    expect(mixedAudit.flags).toEqual([]);
    const mixedEnforce = enforceSteamAndPriceGuards(mixedFairAndTaxed, EVIDENCE_WF1796050528315, SLATE_WITH_PRICE_TIERS);
    expect(mixedEnforce.applied).toBe(false);
    expect(mixedEnforce.outcome).toBe('unchanged');
    expect(mixedEnforce.report.picks).toHaveLength(2);

    const legacyParlay = {
      ...mixedFairAndTaxed,
      picks: [
        {
          row: 'R5',
          event_id: 'nhl-401892850',
          side: 'Carolina Hurricanes -1.5',
          confidence: 0.77,
          reason: 'Hurricanes average 3.6 GF/G with Devils missing 2 key OUTs.',
          reasonSource: 'matchup_fundamentals'
        },
        {
          row: 'R28',
          event_id: 'nba-401910520',
          side: 'Under 213.5',
          confidence: 0.68,
          reason: 'Heat hold opponents to 102.1 PA/G.',
          reasonSource: 'matchup_fundamentals'
        }
      ]
    };
    const legacyAudit = auditClaimGrounding(legacyParlay, EVIDENCE_WF1796050528315, SLATE_LEGACY_NO_PRICE);
    expect(legacyAudit.pass).toBe(true);
    expect(legacyAudit.flags).toEqual([]);
  });

  it('5. syncCompilerProseWithFinalPicks() always strips invented odds MetricCard ("Parlay Potential" / "≈ +250") while keeping InsightList and valid components', () => {
    // Verify always-on even when SWARM_GROUND_STEAM_AND_PRICE is NOT set
    expect(isGroundSteamAndPriceEnabled()).toBe(false);

    const payload = {
      ui_title: 'Swarm Parlay',
      summary: '2-leg parlay: Carolina Hurricanes -1.5 (R5) + Under 213.5 (R28).',
      picks: [
        { row: 'R5', side: 'Carolina Hurricanes -1.5', reason: 'Strong 3.6 GF/G form and opponent OUTs.' },
        { row: 'R28', side: 'Under 213.5', reason: 'Heat defense holds opponents to 102.1 PA/G.' }
      ],
      components: [
        {
          id: 'c1',
          type: 'MetricCard',
          props: { title: 'Parlay Potential', value: '≈ +250', subtitle: 'Estimated combined odds', trend: 'up' }
        },
        {
          id: 'c2',
          type: 'MetricCard',
          props: { title: 'Selected Legs', value: '2', subtitle: 'Distinct NHL & NBA matchups', trend: 'neutral' }
        },
        {
          id: 'c3',
          type: 'InsightList',
          props: {
            title: 'Key Insights',
            insights: [
              { type: 'info', message: '[R5] Carolina Hurricanes -1.5 backed by 3.6 GF/G form.' },
              { type: 'info', message: '[R28] Under 213.5 supported by Miami Heat 102.1 PA/G.' }
            ]
          }
        }
      ]
    };

    const res = syncCompilerProseWithFinalPicks(payload, {
      initialPicks: payload.picks,
      slateText: SLATE_WITH_PRICE_TIERS
    });

    expect(res.synced).toBe(true);
    expect(res.report.components).toHaveLength(2);
    expect(res.report.components.map((c: any) => c.id)).toEqual(['c2', 'c3']);
    expect(res.report.components.find((c: any) => c.id === 'c3')?.props?.insights).toHaveLength(2);
    expect(MANAGER_SYSTEM_INSTRUCTION).toMatch(/MetricCard/i);
    expect(MANAGER_SYSTEM_INSTRUCTION).toMatch(/Steam:\s*neutral\s*\(0 pts\)/i);
  });
});
