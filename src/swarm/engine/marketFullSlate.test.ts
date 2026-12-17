import { describe, expect, it } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import type { UnifiedGameDossierEntry, UnifiedSlateDossier } from './unifiedDossier.ts';
import { seatBudget } from '../context/promptBudget.ts';
import { PROVIDER_LIMITS } from '../providers/limiter.ts';

const SPORTS = [
  ...Array.from({ length: 8 }, () => 'basketball_nba'),
  ...Array.from({ length: 8 }, () => 'college_basketball'),
  ...Array.from({ length: 2 }, () => 'americanfootball_nfl'),
  ...Array.from({ length: 2 }, () => 'icehockey_nhl')
];

function eventIdFor(i: number): string {
  const suffix = String(40190000 + i);
  if (i < 8) return `nba-${suffix}`;
  if (i < 16) return `college-basketball-${suffix}`;
  if (i < 18) return `nfl-${suffix}`;
  return `nhl-${suffix}`;
}

// 20 games / 131 rows: 11 games with 7 options and 9 games with 6 options.
function buildFullSlateFixture() {
  let nextRow = 1;
  const headers: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const allEventIds: string[] = [];
  const allRowIds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const eventId = eventIdFor(i);
    allEventIds.push(eventId);
    const optionCount = i < 11 ? 7 : 6;
    const opts: string[] = [];
    const dossierRows: string[] = [];
    for (let k = 0; k < optionCount; k++) {
      const rowId = `R${nextRow++}`;
      allRowIds.push(rowId);
      const side = k % 2 === 0 ? `Home Team ${i}` : `Away Team ${i}`;
      const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : k < 6 ? 'TOT' : 'ALT';
      const line = k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : k === 5 ? 'U 221.5 (-110)' : '+145 (-110)';
      opts.push(`${rowId} ${side} ${line}`);
      dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
    }
    headers.push(`event_id=${eventId} | sport=${SPORTS[i]} | Away Team ${i} @ Home Team ${i} | commence=2026-12-16T02:${String(i).padStart(2, '0')}:00Z | options: ${opts.join(', ')}`);
    const aligned = i >= 12;
    entries.push({
      eventId,
      matchup: `Away Team ${i} @ Home Team ${i}`,
      sport: SPORTS[i]!,
      rows: dossierRows.join(' | '),
      fundamentals: `Home (H${i}): W-L ${aligned ? '8-2' : '5-5'} | PF/PA ${i < 16 ? '78.4 / 69.1' : '118.0 / 109.0'} | Net Margin ${aligned ? '9.2' : '0.4'} | L5: ${aligned ? '4-1 WWWLW' : '3-2 WLWLW'} | Away (A${i}): W-L ${aligned ? '2-8' : '5-5'} | PF/PA 68.2 / 74.3 | Net Margin -${aligned ? '9.2' : '0.4'} | L5: 1-4 LLLWL`,
      injuries: i < 2
        ? `Summary: Home ${i} (1 OUT, 3 Q) vs Away ${i} (0 OUT, 2 Q) | Health Balance: uncertain_questionable (Home ${i}: 3 Q)`
        : aligned
          ? `Summary: Home ${i} (0 OUT, 0 Q) vs Away ${i} (3 OUT, 0 Q) | Health Balance: home_advantage (Home ${i}) | Away key OUTs: G1, G2, F1`
          : `Summary: Home ${i} (1 OUT, 0 Q) vs Away ${i} (1 OUT, 0 Q) | Health Balance: symmetric`,
      market: aligned
        ? `Spread: Open -3.5 -> Latest -5.5 (-110/-110) | Steam: TOWARD Home ${i} | AGAINST Away ${i} | Books: 3 | Divergence: multi_book_aligned`
        : `Spread: Open -1.5 -> Latest -1.5 (-110/-110) | Steam: NEUTRAL | Books: 1 | Divergence: single_book`,
      hasDirectionalSteam: aligned,
      outCountDiff: aligned ? 3 : 0,
      netMarginGap: aligned ? 18.4 : 0.8
    });
  }
  const board = headers.join('\n');
  const dossier: UnifiedSlateDossier = {
    mode: 'two-hop-slate',
    active_event_ids: allEventIds,
    sections: allEventIds.map(eventId => ({
      tool: 'get_matchup_fundamentals',
      event_id: eventId,
      status: 'ok',
      summary: 'ok',
      tokenCost: 1
    })),
    tool_call_trace: [],
    entries,
    toolEvidenceItems: [],
    marketToolRecords: [],
    rawToolCallTrace: [],
    coveredEventIds: allEventIds,
    tokenEstimate: 0,
    totalDurationMs: 0
  };
  return { board, dossier, events: allEventIds, rows: allRowIds };
}

describe('L27 Market Proposer full-slate delivery on tight providers', () => {
  it('splits a 20-game Groq slate into bounded prompts covering every game and dossier block', async () => {
    const fixture = buildFullSlateFixture();
    const calls: Array<{ system: string; prompt: string; config: any }> = [];
    let systemInstruction = '';
    const analyst = {
      id: 'market',
      role: 'Market Proposer',
      provider: 'groq',
      modelName: 'openai/gpt-oss-120b',
      setSystemInstruction(value: string) {
        systemInstruction = value;
      },
      getSystemInstruction() {
        return systemInstruction;
      },
      async run(prompt: string, _context: unknown, config: any) {
        calls.push({ system: systemInstruction, prompt, config });
        const eventMatches = fixture.events.filter(id => prompt.includes(`event_id=${id}`));
        const rowMatch = prompt.match(/\bR\d+\b/);
        return JSON.stringify({
          seat: 'market',
          picks: [{ row: rowMatch?.[0] || 'R1', note: `part with ${eventMatches.length} games` }],
          parlay: { rows: [rowMatch?.[0] || 'R1'], targetFit: 'near' },
          edge: 2.5,
          key_risk: `Risk for ${eventMatches[0] || 'slate'}`,
          confidence: 0.62,
          status: 'ok'
        });
      }
    };

    const context = new SwarmContext();
    const visibility: any[] = [];
    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate and build the best parlay',
      chunks: [fixture.board],
      profile: {},
      historicalContext: '',
      targetAppId: 'test-app',
      context,
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
      unifiedDossier: fixture.dossier,
      eventIds: fixture.events,
      settings: { appId: 'test-app' } as any,
      onSeatVisibility: (entry) => visibility.push(entry)
    });

    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);

    // Every call stays inside Groq's seat budget, and the split's total input stays inside the TPM floor.
    const budgetChars = seatBudget('groq').maxPromptChars;
    const groqTpm = (PROVIDER_LIMITS.groq?.tokensPerMinute ?? 7000);
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(totalInputTokens).toBeLessThanOrEqual(groqTpm - 400);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier');
    }

    // Every game appears in exactly one call with its own per-game dossier block.
    const seenEvents: string[] = [];
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId}`);
      expect(prompt).toContain('Fundamentals:');
      expect(prompt).toContain('Injuries:');
      expect(prompt).toContain('Market:');
      seenEvents.push(eventId);
    }
    expect(seenEvents).toEqual(fixture.events);
    // Per-game context survives in every part: records, health balance, steam and divergence.
    const promptFor = (i: number) => calls.find(c => c.prompt.includes(`event_id=${fixture.events[i]}`))!.prompt;
    expect(promptFor(0)).toContain('Health Balance: uncertain_questionable');
    expect(promptFor(0)).toContain('Steam: NEUTRAL');
    expect(promptFor(0)).toContain('Divergence: single_book');
    expect(promptFor(0)).toContain('Net Margin 0.4/-0.4');
    expect(promptFor(12)).toContain('Health Balance: home_advantage');
    expect(promptFor(12)).toContain('Steam: TOWARD Home 12');
    expect(promptFor(12)).toContain('Divergence: multi_book_aligned');
    expect(promptFor(12)).toContain('Net Margin 9.2/-9.2');
    // All 131 row IDs are visible across the split headers/dossiers.
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }

    // One merged seat result covers the whole slate and keeps picks from every part.
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds.length).toBe(20);
    expect(result.scorecard).toBeTruthy();
    expect(result.scorecard.picks.length).toBe(calls.length);
    const pickedRows = result.scorecard.picks.map((p: any) => p.row);
    expect(new Set(pickedRows).size).toBe(calls.length);

    // Visibility reports the full slate and full dossier, not one truncated slice.
    expect(visibility.length).toBe(1);
    expect(visibility[0].coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(visibility[0].coveredEventIds.length).toBe(20);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].rIdCount).toBe(131);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
    expect(visibility[0].inputChars).toBeGreaterThan(budgetChars);
    expect(visibility[0].inputChars).toBeLessThanOrEqual(calls.length * budgetChars);
  });

  it('keeps the single-call path for a huge provider that already fits all games and dossier', async () => {
    const fixture = buildFullSlateFixture().board;
    const calls: string[] = [];
    let systemInstruction = '';
    const analyst = {
      id: 'market',
      role: 'Market Proposer',
      provider: 'nvidia',
      modelName: 'test-model',
      setSystemInstruction(value: string) {
        systemInstruction = value;
      },
      getSystemInstruction() {
        return systemInstruction;
      },
      async run(prompt: string, _context: unknown) {
        calls.push(prompt);
        return JSON.stringify({
          seat: 'market',
          picks: [{ row: 'R1', note: 'single call' }],
          edge: 1.5,
          key_risk: 'test',
          confidence: 0.55,
          status: 'ok'
        });
      }
    };
    const fixtureData = buildFullSlateFixture();
    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate',
      chunks: [fixture],
      profile: {},
      historicalContext: '',
      targetAppId: 'test-app',
      context: new SwarmContext(),
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
      unifiedDossier: fixtureData.dossier,
      eventIds: fixtureData.events,
      settings: { appId: 'test-app' } as any
    });
    const result: any = await executeAnalyst(analyst as any, fixture, 0);
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain('=== GAME DOSSIER: ' + fixtureData.events[19]);
    expect(result.coveredEventIds.length).toBe(20);
  });
});
