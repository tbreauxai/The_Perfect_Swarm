import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractCompactCallerScorecards,
  fitChunkToProvider,
  CALLER_SCORECARD_DIRECTIVE,
} from './analystExecution.ts';
import {
  evaluateQualitativePillars,
  formatUnifiedPerGameDossier,
  type UnifiedGameDossierEntry,
} from './unifiedDossier.ts';
import { isSafeRetrievedBaseline } from '../memory/memorySanitizer.ts';
import { hydratePickFromBoundRow, type RowOptionEntry } from '../tools/marketRowBinding.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';

describe('Flight Recorder 2026-12-04 fixes', () => {
  it('1. Preserves caller scorecard anchors/traps/archetypes/cold spots within provider token ceilings', () => {
    const bigSlate = Array.from({ length: 80 }, (_, i) =>
      `event_id=nba-40190${i} | Away Team ${i} @ Home Team ${i} | rows=R${i * 2 + 1}:ML Home Team ${i} (-120)`
    ).join('\n');

    const payloadData = [
      '=== COMPACT SLATE ===',
      bigSlate,
      '',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] ncaab-401829310 R22:Spread New Mexico Lobos -9.5 (3-pillar confluence)',
      '[BLOCKED TRAP - DO NOT BET] nhl-401892856 St. Louis Blues (Home 0d B2B vs Away 4d)',
      'Noise line without tag that should be omitted',
      '',
      '=== EMPIRICAL ARCHETYPE SCORECARD ===',
      '[PROVEN >=75% ARCHETYPE] Home conference favorite -6.5 to -12.5 with +5 net margin',
      '[QUARANTINED <55% ARCHETYPE - BLOCKED] Home B2B NHL favorite on 0d rest',
      '',
      '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===',
      '[COLD SPOT] NHL 0d B2B home favorites (2-9 L11)',
      '[PARLAY COLD SPOT] 2-leg cross-sport NHL+NCAAB late chalk',
    ].join('\n');

    const extracted = extractCompactCallerScorecards(payloadData);
    assert.match(extracted, /\[VERIFIED ANCHOR\]/);
    assert.match(extracted, /\[BLOCKED TRAP - DO NOT BET\]/);
    assert.match(extracted, /\[PROVEN >=75% ARCHETYPE\]/);
    assert.match(extracted, /\[QUARANTINED <55% ARCHETYPE - BLOCKED\]/);
    assert.match(extracted, /\[COLD SPOT\]/);
    assert.match(extracted, /\[PARLAY COLD SPOT\]/);
    assert.doesNotMatch(extracted, /Noise line without tag/);
    assert.match(CALLER_SCORECARD_DIRECTIVE, /\[VERIFIED ANCHOR\]/);
    assert.match(CALLER_SCORECARD_DIRECTIVE, /\[BLOCKED TRAP - DO NOT BET\]/);

    const fitted = fitChunkToProvider(payloadData, 'groq', 1, 0, 500);
    assert.match(fitted, /\[VERIFIED ANCHOR\]/);
    assert.match(fitted, /\[BLOCKED TRAP - DO NOT BET\]/);
    // Groq maxInputTokens is 6000; fitted tokens must stay within ceiling
    const estTokens = TokenEstimator.estimatePayloadTokens(fitted);
    assert.ok(estTokens <= 6000, `Expected <= 6000 tokens, got ${estTokens}`);
  });

  it('2a. Suppresses home STL in TOP PILLAR CANDIDATES when only R26:ML Chicago Blackhawks is on the slate', () => {
    const entry: UnifiedGameDossierEntry = {
      eventId: 'nhl-401892856',
      matchup: 'Chicago Blackhawks @ St. Louis Blues',
      sport: 'nhl',
      rows: 'R26:ML Chicago Blackhawks',
      fundamentals: 'Home (STL): 18-10-2 | Net: +0.9 | L5: 4-1 || Away (CHI): 10-18-2 | Net: -0.9 | L5: 1-4',
      injuries: 'Health Balance: home_advantage (Away 2 OUT vs Home 0 OUT)',
      market: 'Side Steam: TOWARD home St. Louis Blues (+3.5pp)',
      hasDirectionalSteam: true,
      outCountDiff: 2,
      netMarginGap: 1.8,
    };

    const evalRes = evaluateQualitativePillars(entry);
    assert.equal(evalRes.winningSide, 'home');
    assert.equal(evalRes.winningSideHasBoardRow, false);

    const formatted = formatUnifiedPerGameDossier([entry], 6000);
    assert.doesNotMatch(formatted.text, /=== TOP PILLAR CANDIDATES \(QUALITATIVE\) ===/);
    assert.doesNotMatch(formatted.text, /home STL/);
  });

  it('2b. Suppresses home STL in TOP PILLAR CANDIDATES when Home 0d vs Away 4d (Home B2B) is present', () => {
    const entry: UnifiedGameDossierEntry = {
      eventId: 'nhl-401892856',
      matchup: 'Chicago Blackhawks @ St. Louis Blues',
      sport: 'nhl',
      rows: 'R26:ML Chicago Blackhawks | R27:ML St. Louis Blues',
      fundamentals: 'Home (STL): 18-10-2 | Net: +0.9 | L5: 4-1 || Away (CHI): 10-18-2 | Net: -0.9 | L5: 1-4 | Rest: Home 0d vs Away 4d (Home B2B)',
      injuries: 'Health Balance: home_advantage (Away 2 OUT vs Home 0 OUT)',
      market: 'Side Steam: TOWARD home St. Louis Blues (+3.5pp)',
      hasDirectionalSteam: true,
      outCountDiff: 2,
      netMarginGap: 1.8,
    };

    const evalRes = evaluateQualitativePillars(entry);
    assert.equal(evalRes.winningSideHasBoardRow, true);
    assert.equal(evalRes.restTrapSide, 'home');

    const formatted = formatUnifiedPerGameDossier([entry], 6000);
    assert.doesNotMatch(formatted.text, /=== TOP PILLAR CANDIDATES \(QUALITATIVE\) ===/);

    // Without B2B and with board row present, home STL IS promoted
    const cleanEntry: UnifiedGameDossierEntry = {
      ...entry,
      fundamentals: 'Home (STL): 18-10-2 | Net: +0.9 | L5: 4-1 || Away (CHI): 10-18-2 | Net: -0.9 | L5: 1-4 | Rest: Home 2d vs Away 2d',
    };
    const cleanFormatted = formatUnifiedPerGameDossier([cleanEntry], 6000);
    assert.match(cleanFormatted.text, /=== TOP PILLAR CANDIDATES \(QUALITATIVE\) ===/);
    assert.match(cleanFormatted.text, /home STL/);
  });

  it('3. Rejects ungraded chat synthesis baselines while allowing graded wins and explicit lessons', () => {
    const ungradedChatRun = {
      workflowId: 'wf-1796423441882',
      originApp: 'duelodds',
      appId: 'duelodds',
      memoryType: 'judgment',
      verified: true,
      qualityRating: 0.9,
      picksCount: 2,
      content: 'Recommended New Mexico -9.5 + St. Louis Blues ML parlay',
    };
    assert.equal(isSafeRetrievedBaseline(ungradedChatRun), false);

    const gradedWin = {
      originApp: 'duelodds',
      memoryType: 'judgment',
      outcome: 'won',
      picksCount: 1,
      content: 'New Mexico Lobos -9.5 covered by 14',
    };
    assert.equal(isSafeRetrievedBaseline(gradedWin), true);

    const gradedLoss = {
      originApp: 'duelodds',
      memoryType: 'judgment',
      outcome: 'lost',
      picksCount: 1,
      content: 'Avoid 0d B2B home NHL favorites',
    };
    assert.equal(isSafeRetrievedBaseline(gradedLoss), true);

    const explicitLesson = {
      originApp: 'duelodds',
      memoryType: 'graded_lesson',
      content: 'Never back NHL teams on 0d B2B vs 4d rested opponent',
    };
    assert.equal(isSafeRetrievedBaseline(explicitLesson), true);
  });

  it('4. Hydrates generic underscore side tokens (home_spread, away_ml) to canonical row labels', () => {
    const rowMap = new Map<string, RowOptionEntry>([
      ['R22', { rowId: 'R22', eventId: 'ncaab-401829310', text: 'New Mexico Lobos -9.5 (-110)' }],
      ['R56', { rowId: 'R56', eventId: 'nhl-401892856', text: 'St Louis Blues ML (-135)' }],
    ]);

    const spreadPick: any = { row: 'R22', side: 'home_spread' };
    const spreadRes = hydratePickFromBoundRow(spreadPick, rowMap);
    assert.equal(spreadRes.hydrated, true);
    assert.equal(spreadPick.side, 'New Mexico Lobos');
    assert.equal(spreadPick.line, -9.5);
    assert.equal(spreadPick.market, 'spread');

    const mlPick: any = { row: 'R56', side: 'away_ml' };
    const mlRes = hydratePickFromBoundRow(mlPick, rowMap);
    assert.equal(mlRes.hydrated, true);
    assert.equal(mlPick.side, 'St Louis Blues');
    assert.equal(mlPick.market, 'moneyline');
  });
});
