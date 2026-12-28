import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProviderRegistry } from '../../src/swarm/providers/registry.ts';
import { globalProviderLimiter } from '../../src/swarm/providers/limiter.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from '../../src/swarm/loadBalancer.ts';
import { getModelCapabilities } from '../../src/swarm/providers/profiles/registry.ts';
import { getSeatFitBounds, seatContentFits } from '../../src/swarm/promptFitPolicy.ts';
import { COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION } from '../../src/swarm/engine/constants.ts';
import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { buildBlackboard } from '../../src/swarm/engine/blackboard.ts';
import { buildCriticSeatPrompt, buildManagerSeatPrompt, buildProposerSeatPrompt } from './prompts.ts';
import { fitCriticSeatContent, fitManagerSeatContent, fitProposerSeatContent } from './seatContent.ts';
import { buildCriticRowTask, buildCriticVerdictResponseSchema, computeAnalystOverlap } from './contracts.ts';
import { buildCriticRowLineChecks } from './criticLineSource.ts';
import { scorecardToAnalystReport } from '../../src/swarm/engine/scorecard.ts';
import { extractRowOptions } from '../../src/swarm/tools/marketRowBinding.ts';
import { adaptShadowSnapshot } from './adapter.ts';
import { DEFAULT_SEAT_TIMEOUT_MS, buildAllUnfitHintLine, runShadowSwarm } from './run.ts';
import { buildLockedPick } from './daily.ts';
import { buildSnapshotBoardFreshness } from './lineFreshness.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import { parseLessonsMarkdown, renderLessonsPromptBlock } from './lessons.ts';

function getSeatTimeoutBudget(provider?: string, model?: string, pageCount?: number): {
  baseMs: number;
  perPageMs: number;
  pageCount: number;
  timeoutMs: number;
} {
  const caps = getModelCapabilities(provider, model);
  const rawPages = Number(pageCount);
  const pages = Number.isFinite(rawPages) && rawPages >= 1 ? Math.ceil(rawPages) : 1;
  const baseMs = caps.seatTimeoutBaseMs;
  const perPageMs = caps.seatTimeoutPerPageMs;
  return { baseMs, perPageMs, pageCount: pages, timeoutMs: Math.max(baseMs, perPageMs * pages) };
}

function buildFixture(gameCount: number) {
  const headers: string[] = [];
  const intel: string[] = [];
  const injuries: string[] = [];
  const dossiers: string[] = [];
  let nextRow = 1;
  for (let i = 0; i < gameCount; i++) {
    const eventId = i < 8
      ? `nba-${40190000 + i}`
      : i < 16
        ? `mens-college-basketball-${40190000 + i}`
        : i < 18
          ? `nfl-${40190000 + i}`
          : `nhl-${40190000 + i}`;
    const sport = i < 8
      ? 'basketball_nba'
      : i < 16
        ? 'basketball_ncaab'
        : i < 18
          ? 'americanfootball_nfl'
          : 'icehockey_nhl';
    const opts: string[] = [];
    const rows: string[] = [];
    for (let k = 0; k < 6; k++) {
      const rowId = `R${nextRow++}`;
      opts.push(
        `${rowId} ${k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT'} Team ${i} ` +
        `${k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : 'U 221.5 (-110)'}`
      );
      rows.push(
        `${rowId}:${k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT'} Team ${i} ` +
        `${k === 0 ? '-3.5' : k === 1 ? '+3.5' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5' : 'U 221.5'}`
      );
    }
    headers.push(
      `event_id=${eventId} | sport=${sport} | Away Team ${i} @ Home Team ${i} | commence=2026-12-19T19:${String(i).padStart(2, '0')}:00.000Z | options: ${opts.join(', ')}`
    );
    intel.push(
      `Matchup: Away Team ${i} @ Home Team ${i} [${sport}, ${eventId}, 2026-12-19T19:00:00.000Z]\n` +
      `Home (Home Team ${i}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1\n` +
      `Away (Away Team ${i}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4\n` +
      `H2H (2): 2025-01-08 HOME 75-68 AWAY | 2024-02-03 AWAY 70-66 HOME\n` +
      `Venue: Arena ${i}\nWeather: indoor venue (weather not applicable)`
    );
    injuries.push(
      `[${eventId}] Away Team ${i} @ Home Team ${i}: Home: J. Smith (questionable, ankle) | Away: M. Jones (out, knee) | Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: ${i % 3 === 0 ? 'uncertain_questionable' : 'home_advantage'}`
    );
    dossiers.push(
      `=== GAME DOSSIER: ${eventId} ===\n` +
      `Rows: ${rows.join(' | ')}\nNeutral site: false\nSite type: home\nVenue: Arena ${i}\n` +
      `Fundamentals: Home (Home Team ${i}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin 9.2 | L5: 4-1 | Away (Away Team ${i}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable\n` +
      `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage\n` +
      `Market: ML Home Team ${i}(-165) / Away Team ${i}(+140) | SPR Home Team ${i} -3.5(-110) / Away Team ${i} +3.5(-110) | TOT O 221.5(-110) / U 221.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z\n` +
      `Weather: indoor venue (weather not applicable)\nGaps:`
    );
  }
  return [
    '=== COMPACT SLATE ===', ...headers, '',
    '=== MATCHUP & ENVIRONMENTAL INTEL ===', intel.join('\n\n'), '',
    '=== CRITICAL INJURIES & SCRATCHES ===', injuries.join('\n'), '',
    ...dossiers,
  ].join('\n');
}

function makeRequest(gameCount: number, agents?: any[]): Record<string, any> {
  return {
    task: `Analyze today's full ${gameCount}-game slate and build the best parlay using only the slate rows.`,
    eventIds: [],
    data: buildFixture(gameCount),
    scorecardMode: true,
    settings: {
      ...(agents ? { agents } : {}),
      disableFallback: false,
    },
  };
}

/** Mirrors the shadow run's critic prompt + fit so tests can compare backup content to the primary's. */
function buildExpectedCriticFit(
  snapshot: ReturnType<typeof adaptShadowSnapshot>,
  a1Card: any,
  a2Card: any,
  provider: string,
  model: string,
) {
  const overlap = computeAnalystOverlap(a1Card, a2Card);
  const citedRows = Array.from(new Set([...overlap.a1Rows, ...overlap.a2Rows]))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const dossier = parseSnapshotUnifiedDossier(snapshot.data);
  const analystReports = [
    [scorecardToAnalystReport({ seat: 'a1', scorecard: a1Card, repaired: false }, 'Quant Proposer')],
    [scorecardToAnalystReport({ seat: 'a2', scorecard: a2Card, repaired: false }, 'Market Proposer')],
  ];
  const fakeAgents: any[] = [
    { id: 'a1', role: 'Quant Proposer' },
    { id: 'a2', role: 'Market Proposer' },
  ];
  const blackboard = buildBlackboard({
    brief: snapshot.task,
    data: snapshot.data,
    analysts: fakeAgents,
    allAnalystReports: analystReports,
    degraded: [],
    unifiedDossier: dossier,
  });
  const rowMap = extractRowOptions([blackboard.board || snapshot.data, snapshot.data], blackboard.boardHeaders);
  const freshness = buildSnapshotBoardFreshness(snapshot, {
    rowMap,
    now: new Date('2026-12-19T17:00:00.000Z'),
    slateDate: '2026-12-19',
  });
  const analystInput = [
    { seat: 'a1', scorecard: a1Card },
    { seat: 'a2', scorecard: a2Card },
  ];
  const baseEntries = buildCriticRowTask({
    citedRows,
    rowMap,
    citedLines: blackboard.citedRows,
    analysts: analystInput,
  });
  const lineChecks = buildCriticRowLineChecks({
    citedRows,
    rowMap,
    headers: blackboard.boardHeaders || [],
    entries: dossier,
    marketByRow: new Map(baseEntries.map((entry) => [entry.row, entry.market])),
    sideByRow: new Map(baseEntries.map((entry) => [entry.row, entry.side])),
    referenceTimeMs: freshness.referenceTimeMs,
    slateDate: '2026-12-19',
  });
  const entries = buildCriticRowTask({
    citedRows,
    rowMap,
    citedLines: blackboard.citedRows,
    lineChecks,
    analysts: analystInput,
  });
  const raw = buildCriticSeatPrompt(blackboard, entries, freshness.rows, freshness.movements);
  return {
    citedRows,
    fit: fitCriticSeatContent({ provider, model, raw }),
  };
}

function buildLessonsBlockOfLength(targetLength: number): {
  doc: ReturnType<typeof parseLessonsMarkdown>;
  block: string;
  lessonLines: string[];
} {
  const renderWith = (bodies: string[]) => {
    const doc = parseLessonsMarkdown([
      '## Rules',
      ...Array.from({ length: 6 }, (_, i) => `- [RULE-0${i + 1}] ${bodies[i]}`),
      '## Observations',
      ...Array.from({ length: 6 }, (_, i) => `- [2026-12-20] [OBS-0${i + 1}] ${bodies[6 + i]}`),
    ].join('\n'));
    return { doc, block: renderLessonsPromptBlock(doc) };
  };
  const probe = renderWith(Array.from({ length: 12 }, () => 'x')).block;
  const extra = targetLength - probe.length;
  const per = Math.floor(extra / 12);
  const remainder = extra - per * 12;
  const bodies = Array.from({ length: 12 }, (_, i) =>
    'x'.repeat(1 + Math.max(0, per) + (i < remainder ? 1 : 0)),
  );
  const { doc, block } = renderWith(bodies);
  return {
    doc,
    block,
    lessonLines: block.split('\n').filter((line) => /^-\s*\[[A-Z]+-/.test(line)),
  };
}

const SIGNALS: Array<{ id: string; role: string; provider: string; model: string }> = [
  { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
  { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
  { id: 'manager', role: 'GodView Compiler', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
];

const A1_CARD = {
  seat: 'a1',
  picks: [{ row: 'R1', note: 'home form edge' }],
  parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
  edge: 2.4,
  key_risk: 'late line move',
  confidence: 0.61,
  status: 'ok',
};
const A2_CARD = {
  seat: 'a2',
  picks: [{ row: 'R4', note: 'market steam edge' }],
  edge: 1.7,
  key_risk: 'weather risk',
  confidence: 0.56,
  status: 'ok',
};
const CRITIC_CARD = {
  seat: 'critic',
  verdicts: [
    { row: 'R1', verdict: 'approve', note: 'clean leg; injury risk' },
    { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
  ],
};
const MANAGER_CARD = {
  ui_title: 'Shadow 37-game card',
  summary: 'R1 is the cleanest leg.',
  picks: [{ row: 'R1' }],
  wageringPass: false,
  criticApproved: true,
  scorecards: [],
  components: [],
};

let calls: Array<{ provider: string; role: string; model: string; system: string; prompt: string }>;
let quotaClock: { advance(): void } | null = null;

beforeEach(() => {
  calls = [];
  quotaClock = null;
  vi.stubEnv('GEMINI_API_KEY', 'test-gemini');
  vi.stubEnv('GROQ_API_KEY', 'test-groq');
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test-openrouter');
  vi.stubEnv('MISTRAL_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
  globalProviderLimiter.reset();
  globalTokenBudgetManager.reset();
  globalSpecialistProfiler.reset();
  globalNodeCapacityManager.reset();
  for (const provider of ['gemini', 'groq', 'openrouter']) {
    ProviderRegistry.register({
      providerName: provider,
      async call(options: any) {
        const role = String(options.role || '');
        calls.push({
          provider,
          role,
          model: String(options.modelName || ''),
          system: String(options.systemInstruction || ''),
          prompt: String(options.prompt || ''),
        });
        quotaClock?.advance();
        if (/quant/i.test(role)) return JSON.stringify(A1_CARD);
        if (/market/i.test(role)) return JSON.stringify(A2_CARD);
        if (/critic|risk/i.test(role)) {
          const rowMatches = Array.from(String(options.prompt || '').matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim))
            .map(match => String(match[1] || '').toUpperCase());
          const rows = rowMatches.length > 0 ? rowMatches : ['R1', 'R4'];
          const verdicts = rows.map(row => ({ row, verdict: 'approve', note: 'clean leg; injury risk' }));
          return JSON.stringify({ seat: 'critic', verdicts });
        }
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  globalProviderLimiter.reset();
  globalTokenBudgetManager.reset();
});

describe('seat model capability fit', () => {
  it('uses one capability profile keyed by provider/model', () => {
    const groq = getModelCapabilities('groq', 'openai/gpt-oss-120b');
    expect(groq.contextSize).toBeGreaterThan(0);
    expect(groq.maxInputTokens).toBe(2350);
    expect('maxOutputTokens' in groq).toBe(false);
    expect(groq.tools).toBe(true);
    expect(groq.jsonSchema).toBe(true);
    expect(groq.maxPromptChars).toBe(8000);
    expect(getModelCapabilities('groq', 'llama-3.3-70b-versatile').tokensPerMinute).toBe(12000);
    expect(getModelCapabilities('gemini', 'gemini-3.5-flash-lite').jsonSchema).toBe(false);
  });

  it('keeps the seat request identical across two models; only the fit result differs', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(7));
    const boardFreshness = buildSnapshotBoardFreshness(snapshot, {
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    const raw = buildProposerSeatPrompt(snapshot, 'a2', 'Market Proposer', undefined, undefined, boardFreshness);
    const rawWithProviderArg = buildProposerSeatPrompt(snapshot, 'a2', 'Market Proposer', 'groq', undefined, boardFreshness);
    expect(rawWithProviderArg.prompt).toBe(raw.prompt);
    expect(rawWithProviderArg.systemInstruction).toBe(raw.systemInstruction);

    const geminiFit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role: 'Market Proposer',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      raw,
      boardFreshness,
    });
    const groqFit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role: 'Market Proposer',
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
      boardFreshness,
    });

    // The seat asks for the same content on every model.
    expect(geminiFit.requestSystemInstruction).toBe(groqFit.requestSystemInstruction);
    expect(geminiFit.requestPrompt).toBe(groqFit.requestPrompt);
    expect(geminiFit.requestPrompt).toBe(raw.prompt);

    // Only how the content reaches each model differs.
    expect(geminiFit.fits).toBe(true);
    expect(geminiFit.fit.strategy).toBe('none');
    expect(geminiFit.fit.pages).toBe(1);
    expect(groqFit.fits).toBe(true);
    expect(groqFit.fit.strategy).toBe('paged');
    expect(groqFit.fit.pages).toBeGreaterThanOrEqual(1);
    expect(groqFit.systemInstruction).toBe(COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION);
    expect(geminiFit.systemInstruction).toBe(raw.systemInstruction);
    expect(groqFit.fit.originalChars).toBe(raw.systemInstruction.length + raw.prompt.length);
    expect(groqFit.fit.droppedBlocks).toEqual([]);
    expect(Object.keys(groqFit.fit).sort()).toEqual([
      'droppedBlocks',
      'originalChars',
      'pages',
      'sentChars',
      'strategy',
    ]);
    const groqBounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst');
    for (const page of groqFit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, groqBounds)).toBe(true);
    }
  });

  it('fits a 37-game manager board for Groq by paging instead of overflowing', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(37));
    const dossier = parseSnapshotUnifiedDossier(snapshot.data);
    const headers = parseGameHeaders(snapshot.data, undefined);
    const boardReportA1 = {
      seat: 'a1',
      picks: [{ row: 'R1', note: 'home form edge' }],
      parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
      key_risk: 'late line move',
      confidence: 0.61,
      status: 'ok',
    };
    const blackboard = buildBlackboard({
      brief: snapshot.task,
      data: snapshot.data,
      analysts: [] as any[],
      allAnalystReports: [
        [JSON.stringify(boardReportA1)],
        [JSON.stringify({ ...A2_CARD, seat: 'a2' })],
      ],
      degraded: [],
      unifiedDossier: dossier,
      eventIds: snapshot.eventIds,
    });
    const raw = buildManagerSeatPrompt(snapshot, blackboard, { id: 'manager', role: 'GodView Compiler' });
    const rawBounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'manager');
    expect(seatContentFits(raw.systemInstruction, raw.prompt, rawBounds)).toBe(false);

    const fit = fitManagerSeatContent({
      snapshot,
      blackboard,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
    });
    expect(fit.fits).toBe(true);
    expect(fit.fit.strategy).toBe('paged');
    expect(fit.fit.pages).toBeGreaterThan(1);
    expect(fit.requestPrompt).toBe(raw.prompt);
    expect(fit.requestSystemInstruction).toBe(raw.systemInstruction);
    const bounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'manager');
    expect(bounds.maxPromptChars).toBe(18000);
    expect(bounds.maxInputTokens).toBe(5800);
    for (const page of fit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, bounds)).toBe(true);
      expect(`${page.systemInstruction}\n${page.prompt}`).toContain('winProbability');
    }
    const coveredEventIds = new Set(fit.pages.flatMap(page => page.eventIds));
    expect(coveredEventIds.size).toBe(headers.length);
    expect(headers.length).toBe(37);
  });

  it('runs shadow replay with a2 Groq on the 37-game slate: paged fit, no prompt-size fallback, no degraded diversity', async () => {
    // Gemini pages both a1 and Manager (6 + 6 calls); keep the 10 RPM quota window clear
    // so this test measures seat-fit paging, not the pre-call RPM cap.
    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    quotaClock = { advance: () => { fakeNow += 60_001; } };
    const waitSpy = vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    const capacitySpy = vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const snapshot = adaptShadowSnapshot(makeRequest(37, SIGNALS));
    const runNow = new Date('2026-12-19T17:00:00.000Z');
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'fit-replay-37',
      now: runNow,
      slateDate: '2026-12-19',
    });

    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.degradedDiversity).toBe(false);
    expect(report.freshness).toBeTruthy();
    expect(report.steam).toBeTruthy();
    expect(report.providerReport).toBeTruthy();

    const a1 = report.seats.find(seat => seat.seat === 'a1')!;
    const a2 = report.seats.find(seat => seat.seat === 'a2')!;
    const critic = report.seats.find(seat => seat.seat === 'critic')!;
    const manager = report.seats.find(seat => seat.seat === 'manager')!;
    for (const seat of [a1, a2, critic, manager]) {
      expect(seat.status).toBe('ok');
      expect(seat.fit).toBeTruthy();
      expect(Object.keys(seat.fit!).sort()).toEqual([
        'droppedBlocks',
        'originalChars',
        'pages',
        'sentChars',
        'strategy',
      ]);
    }

    expect(a1.provider).toBe('gemini');
    expect(a1.model).toBe('gemini-3.5-flash-lite');
    expect(a2.provider).toBe('groq');
    expect(a2.model).toBe('openai/gpt-oss-120b');
    expect(a2.fit!.strategy).toBe('paged');
    expect(a2.fit!.pages).toBeGreaterThan(1);
    expect(a2.fit!.droppedBlocks).toEqual([]);
    expect(a2.fit!.sentChars).toBeGreaterThan(0);
    expect(a2.fallbacks).toBeUndefined();
    expect(critic.provider).toBe('openrouter');
    expect(manager.provider).toBe('gemini');

    const geminiReport = report.providerReport!.providers.find(p => p.provider === 'gemini');
    expect(geminiReport?.calls).toBe(calls.filter(call => call.provider === 'gemini').length);
    expect(geminiReport?.dailyResetBoundary).toBe('gemini_pacific_midnight');
    const reportByProvider = new Map(report.providerReport!.providers.map(p => [p.provider, p]));
    // The report lists registered roster providers only: removed Mistral and retired GitHub get no entry.
    expect(reportByProvider.has('github')).toBe(false);
    expect(reportByProvider.has('mistral')).toBe(false);
    expect(reportByProvider.get('cohere')).toMatchObject({ status: 'unreliable' });
    expect(report.providerReport!.providers.map(p => p.provider)).not.toContain('mistral');

    // No provider switch on prompt size anywhere in the run.
    expect(report.fallbacks.some(fallback => /prompt_exceeds_provider_limit/i.test(String(fallback.reason || fallback.error || '')))).toBe(false);
    for (const seat of report.seats) {
      expect((seat.fallbacks || []).some(fallback => /prompt_exceeds_provider_limit/i.test(String(fallback.reason || fallback.error || '')))).toBe(false);
      expect(seat.attempts.some(attempt => (attempt.fallbacks || []).some(fallback => /prompt_exceeds_provider_limit/i.test(String(fallback.reason || fallback.error || ''))))).toBe(false);
    }

    const a2Calls = calls.filter(call => /market/i.test(call.role));
    expect(a2Calls.length).toBe(a2.fit!.pages);
    expect(a2Calls.every(call => call.provider === 'groq')).toBe(true);
    expect(a2Calls.every(call => call.model === 'openai/gpt-oss-120b')).toBe(true);
    expect(a2Calls.every(call => call.system === COMPACT_PAGED_SCORECARD_SYSTEM_INSTRUCTION)).toBe(true);
    const a2Bounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst');
    for (const call of a2Calls) {
      expect(seatContentFits(call.system, call.prompt, a2Bounds)).toBe(true);
      expect(call.system.length + call.prompt.length).toBeLessThanOrEqual(8000);
      expect(call.system).not.toContain('http://');
      // Same seat content: page headings cover all 37 events across pages.
    }
    const allA2Text = a2Calls.map(call => call.prompt).join('\n');
    for (const header of parseGameHeaders(snapshot.data, undefined).slice(0, 37)) {
      expect(allA2Text.split(`event_id=${header.eventId}`).length - 1).toBe(1);
    }

    // Manager on Gemini also pages the 37-game board through the capability layer.
    expect(manager.fit!.strategy).toBe('paged');
    expect(manager.fit!.pages).toBeGreaterThan(1);
    const managerCalls = calls.filter(call => /godview|compiler|manager/i.test(call.role));
    expect(managerCalls.length).toBe(manager.fit!.pages);
    expect(managerCalls.every(call => call.provider === 'gemini')).toBe(true);
    const managerBounds = getSeatFitBounds('gemini', 'gemini-3.5-flash-lite', 'manager');
    for (const call of managerCalls) {
      expect(seatContentFits(call.system, call.prompt, managerBounds)).toBe(true);
    }

    expect(waitSpy).toHaveBeenCalled();
    expect(capacitySpy).toHaveBeenCalled();
  });

  it('paged Manager pages return one final 3-leg decision and never accumulate page picks', async () => {
    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    quotaClock = { advance: () => { fakeNow += 60_001; } };
    const waitSpy = vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    const capacitySpy = vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const a1Card = {
      seat: 'a1',
      picks: [
        { row: 'R1', note: 'home form edge' },
        { row: 'R7', note: 'home form edge' },
        { row: 'R13', note: 'home form edge' },
        { row: 'R19', note: 'home form edge' },
      ],
      parlay: { rows: ['R1', 'R7', 'R13', 'R19'], targetFit: 'in' },
      edge: 2.4,
      key_risk: 'late line move',
      confidence: 0.61,
      status: 'ok',
    };
    let managerCalls = 0;
    for (const provider of ['gemini', 'groq', 'openrouter']) {
      ProviderRegistry.register({
        providerName: provider,
        async call(options: any) {
          quotaClock?.advance();
          const role = String(options.role || '');
          if (/quant/i.test(role)) {
            const prompt = String(options.prompt || '');
            const pageMatch = /Full Slate Part\s+(\d+)\s*\/\s*(\d+)/i.exec(prompt);
            const firstPage = !pageMatch || Number(pageMatch[1]) === 1;
            const rows = firstPage ? ['R1', 'R7', 'R13', 'R19'] : [];
            const card: any = {
              ...a1Card,
              picks: rows.map(row => ({ row, note: 'home form edge' })),
            };
            if (rows.length >= 2) card.parlay = { rows, targetFit: 'in' };
            else delete card.parlay;
            return JSON.stringify(card);
          }
          if (/market/i.test(role)) return JSON.stringify(A2_CARD);
          if (/critic|risk/i.test(role)) {
            const rows = Array.from(String(options.prompt || '').matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim))
              .map(match => String(match[1] || '').toUpperCase());
            const verdicts = rows.map(row => ({ row, verdict: 'approve', note: 'clean leg; injury risk' }));
            return JSON.stringify({ seat: 'critic', verdicts });
          }
          managerCalls += 1;
          const firstPage = managerCalls === 1;
          const picks = firstPage
            ? [
                { row: 'R1', reason: 'page one final leg' },
                { row: 'R7', reason: 'page one final leg' },
                { row: 'R13', reason: 'page one final leg' },
              ]
            : [
                { row: 'R7', reason: 'later page final leg' },
                { row: 'R13', reason: 'later page final leg' },
                { row: 'R19', reason: 'later page final leg' },
              ];
          return JSON.stringify({
            ui_title: 'Paged Manager final decision',
            summary: firstPage ? 'Earlier page candidates: R1, R7, and R13.' : 'Final decision: best three legs.',
            picks,
            wageringPass: false,
            winProbability: 0.71,
            criticApproved: true,
            scorecards: [],
            components: [],
          });
        },
      } as any);
    }
    const request = makeRequest(37, SIGNALS);
    request.task = "Analyze today's full 37-game slate and build the best 3-leg parlay using only the slate rows.";
    const snapshot = adaptShadowSnapshot(request);
    const runNow = new Date('2026-12-19T17:00:00.000Z');
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'fit-paged-legs-37',
      now: runNow,
      slateDate: '2026-12-19',
    });

    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    const manager = report.seats.find(seat => seat.seat === 'manager')!;
    expect(manager.fit!.strategy).toBe('paged');
    expect(manager.fit!.pages).toBeGreaterThan(1);
    expect(managerCalls).toBe(manager.fit!.pages);
    const picks = (report.finalManagerResult as any).picks;
    expect(picks).toHaveLength(3);
    expect(new Set(picks.map((pick: any) => pick.row)).size).toBe(3);
    expect(picks.map((pick: any) => pick.row)).toEqual(['R7', 'R13', 'R19']);
    expect(picks.some((pick: any) => pick.row === 'R1')).toBe(false);
    expect(picks.every((pick: any) => pick.oddsAmerican && pick.reason)).toBe(true);
    expect(report.consensus).toMatchObject({
      approvedRowCount: 5,
      managerSelectedLegCount: 3,
      managerSelectedRowIds: ['R7', 'R13', 'R19'],
      targetLegCount: 3,
    });
    expect((report.finalManagerResult as any).summary).not.toContain('R1');
    const pick = buildLockedPick({
      report,
      snapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(pick.status).toBe('locked');
    expect(pick.legs.map(leg => leg.rowId)).toEqual(['R7', 'R13', 'R19']);
    expect(pick.reasoning).toContain('R7');
    expect(pick.reasoning).toContain('R13');
    expect(pick.reasoning).toContain('R19');
    expect(pick.reasoning).not.toMatch(/\bR1\b/);
    expect(pick.reasoning).toContain('clean leg; injury risk');
    expect(waitSpy).toHaveBeenCalled();
    expect(capacitySpy).toHaveBeenCalled();
  });

  // Real CPU work paging a 37-game slate plus 14,358-char lessons (not a wait); 15s leaves headroom under loaded full-suite runs.
  it('pages the real 14,358-char lesson set whole across a2 Groq pages and reports a fit', async () => {
    const snapshot = adaptShadowSnapshot(makeRequest(37, SIGNALS));
    const role = 'Market Proposer';
    const { doc, block, lessonLines } = buildLessonsBlockOfLength(14_358);
    expect(block.length).toBe(14_358);
    expect(lessonLines).toHaveLength(12);
    const runNow = new Date('2026-12-19T17:00:00.000Z');
    const boardFreshness = buildSnapshotBoardFreshness(snapshot, { now: runNow });

    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, block, boardFreshness);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: block,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
      boardFreshness,
    });

    expect(fit.fits).toBe(true);
    expect(fit.fit.strategy).toBe('paged');
    expect(fit.fit.strategy).not.toBe('unfit');
    expect(fit.fit.droppedBlocks).toEqual([]);
    expect(fit.fit.sentChars).toBeGreaterThan(0);
    expect(fit.fit.pages).toBe(fit.pages.length);
    expect(fit.pages.length).toBeGreaterThan(1);

    const bounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst');
    for (const page of fit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, bounds)).toBe(true);
      expect(page.systemInstruction.length + page.prompt.length).toBeLessThanOrEqual(8000);
    }
    const joined = fit.pages.map(page => page.prompt).join('\n');
    for (const line of lessonLines) {
      expect(joined).toContain(line);
    }
    const lessonOnlyPages = fit.pages.filter(page => /Lessons delivery page/i.test(page.prompt));
    // 14,358 chars against 8,000 per page needs at least 2 pages; greedy boundary packing hits that minimum.
    expect(lessonOnlyPages).toHaveLength(2);
    for (const page of lessonOnlyPages) {
      expect(page.systemInstruction.length + page.prompt.length).toBeGreaterThan(5000);
      expect(page.prompt).toContain('"seat":"a2"');
      expect(page.prompt).toContain('"edge":0');
      expect(page.prompt).toContain('"status":"no_play"');
      // Lesson-only pages do not repeat the task/slate/dossier context.
      expect(page.prompt).not.toMatch(/event_id=|Game Slate:|Unified Matchup Dossier:|=== GAME DOSSIER:|Full Slate Part|Analyze today/i);
      expect(page.systemInstruction).not.toMatch(/event_id=|Game Slate:|Unified Matchup Dossier:|=== GAME DOSSIER:|Full Slate Part/i);
    }
    expect(joined).toMatch(/Jarvis Shadow Lessons[^\n]*page 1\/\d+/i);
    expect(joined).toMatch(/continued on next page/i);
    expect(joined).toMatch(/continued from previous page/i);

    const eventIds = fit.pages.flatMap(page => page.eventIds);
    expect(eventIds).toHaveLength(37);
    expect(new Set(eventIds).size).toBe(37);

    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    quotaClock = { advance: () => { fakeNow += 60_001; } };
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'fit-paged-lessons-14358',
      now: runNow,
      slateDate: '2026-12-19',
      lessons: doc,
    });
    expect(report.finalStatus).toBe('ok');
    const a2 = report.seats.find(seat => seat.seat === 'a2')!;
    expect(a2.status).toBe('ok');
    expect(a2.fit!.strategy).toBe('paged');
    expect(a2.fit!.droppedBlocks).toEqual([]);
    const a2Calls = calls.filter(call => /market/i.test(call.role));
    expect(a2Calls).toHaveLength(fit.pages.length);
    for (let i = 0; i < a2Calls.length; i += 1) {
      expect(a2Calls[i]!.provider).toBe('groq');
      expect(a2Calls[i]!.prompt).toBe(fit.pages[i]!.prompt);
      expect(a2Calls[i]!.system).toBe(fit.pages[i]!.systemInstruction);
      expect(seatContentFits(a2Calls[i]!.system, a2Calls[i]!.prompt, bounds)).toBe(true);
    }
  }, 15000);

  it('a paged proposer prompt for a 37-game slate lists each applied lesson rule id and reports the omitted count', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(37));
    const lines = ['# Shadow Analyst Lessons', '', '## Rules', ''];
    for (let i = 1; i <= 14; i += 1) {
      lines.push(
        `### RULE-P${String(i).padStart(2, '0')}: Paged rule ${i}`,
        '- status: active',
        `- rule: Paged rule text ${i}.`,
        `- applied: 2026-12-${String(i).padStart(2, '0')}`,
        ''
      );
    }
    const doc = parseLessonsMarkdown(lines.join('\n'));
    const block = renderLessonsPromptBlock(doc);
    expect(block).toContain('12 applied, 2 omitted');
    const appliedIds = Array.from(block.matchAll(/^- \[(RULE-[^\]]+)\]/gm), (match) => match[1]!);
    expect(appliedIds).toHaveLength(12);
    const omittedIds = doc.rules.map((rule) => rule.id).filter((id) => !appliedIds.includes(id));
    expect(omittedIds).toHaveLength(2);
    const role = 'Market Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, block);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: block,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
    });
    expect(fit.fits).toBe(true);
    expect(fit.pages.length).toBeGreaterThan(1);
    const bounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst');
    for (const page of fit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, bounds)).toBe(true);
    }
    const joined = fit.pages.map((page) => page.prompt).join('\n');
    for (const id of appliedIds) expect(joined).toContain(`[${id}]`);
    for (const id of omittedIds) expect(joined).not.toContain(`[${id}]`);
    for (const page of fit.pages) {
      expect(page.prompt).toContain('12 applied, 2 omitted');
    }
  });

  it('report lessonsApplied lists only rendered lesson rule ids and records omitted rules', async () => {
    const lines = ['# Shadow Analyst Lessons', '', '## Rules', ''];
    for (let i = 1; i <= 14; i += 1) {
      lines.push(
        `### RULE-R${String(i).padStart(2, '0')}: Report rule ${i}`,
        '- status: active',
        `- rule: Report rule text ${i}.`,
        `- applied: 2026-12-${String(i).padStart(2, '0')}`,
        ''
      );
    }
    const doc = parseLessonsMarkdown(lines.join('\n'));
    const block = renderLessonsPromptBlock(doc);
    const renderedIds = Array.from(block.matchAll(/^- \[(RULE-[^\]]+)\]/gm), (match) => match[1]!);
    const renderedSet = new Set(renderedIds);
    const omittedIds = doc.rules.map((rule) => rule.id).filter((id) => !renderedSet.has(id));
    expect(omittedIds).toHaveLength(2);
    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    quotaClock = { advance: () => { fakeNow += 60_001; } };
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const snapshot = adaptShadowSnapshot(makeRequest(4, SIGNALS));
    const report = await runShadowSwarm(snapshot, {
      runId: 'fit-lessons-applied-rendered',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
      lessons: doc,
    });
    expect(report.finalStatus).toBe('ok');
    expect(report.lessons.promptSeats).toEqual(['a1', 'a2', 'manager']);
    expect(report.lessons.rulesApplied.map((rule) => rule.id).sort()).toEqual([...renderedIds].sort());
    expect(report.lessons.rulesOmitted.map((rule) => rule.id).sort()).toEqual([...omittedIds].sort());
  }, 15000);

  it('drops a lesson that cannot fit from lessonsApplied and records it as omitted', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const hugeDoc = parseLessonsMarkdown(
      ['## Observations', `- [2026-12-20] [OBS-HUGE] ${'x'.repeat(30000)}`].join('\n'),
    );
    const groqOnlyAgents = SIGNALS.map((agent) => ({
      ...agent,
      provider: 'groq',
      model: agent.id === 'a2' ? 'openai/gpt-oss-120b' : 'openai/gpt-oss-20b',
    }));
    const snapshot = adaptShadowSnapshot(makeRequest(4, groqOnlyAgents));
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const report = await runShadowSwarm(snapshot, {
      runId: 'fit-lessons-cannot-fit',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
      lessons: hugeDoc,
    });
    expect(report.lessons.observationsApplied).toEqual([]);
    expect(report.lessons.observationsOmitted.map((obs) => obs.id)).toEqual(['OBS-HUGE']);
    expect(report.lessons.promptSeats).toEqual([]);
  }, 15000);

  it('paged proposer prompts carry per-event extra context, public history, pass-2 delta, calibration, portfolio, and gap lines without dropping content', () => {
    const pass2Lines = Array.from({ length: 24 }, (_, i) => `PASS2_LINE_${String(i).padStart(2, '0')}`);
    const base = buildFixture(10)
      .replace(
        'Venue: Arena 0\nWeather: indoor venue (weather not applicable)',
        'Venue: Arena 0\nEVENT0_INTEL_SENTINEL\nWeather: indoor venue (weather not applicable)'
      )
      .replace(
        'Fundamentals: Home (Home Team 0): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin 9.2 | L5: 4-1 | Away',
        'Fundamentals: Home (Home Team 0): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin 9.2 | L5: 4-1 | SOS: unavailable (missing: provider_error) | Away'
      );
    const data = [
      base,
      '',
      '=== VERIFIED PUBLIC HISTORY CONTEXT ===',
      'PUBLIC_HISTORY_SENTINEL',
      '=== PASS-2 DELTA CONTEXT ===',
      ...pass2Lines,
      '=== EMPIRICAL WIN-PROBABILITY CALIBRATION ===',
      'CALIBRATION_SENTINEL',
      '=== ACTIVE PORTFOLIO POSITIONS ===',
      'PORTFOLIO_SENTINEL',
    ].join('\n');
    const snapshot = adaptShadowSnapshot({
      task: 'Analyze the full 10-game slate.',
      eventIds: [],
      data,
      scorecardMode: true,
      settings: {},
    } as any);
    const role = 'Market Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
    });
    expect(fit.fits).toBe(true);
    expect(fit.pages.length).toBeGreaterThan(1);
    const bounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst');
    for (const page of fit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, bounds)).toBe(true);
    }
    const joined = fit.pages.map((page) => page.prompt).join('\n');
    for (const marker of [
      'PUBLIC_HISTORY_SENTINEL',
      'CALIBRATION_SENTINEL',
      'PORTFOLIO_SENTINEL',
      'EVENT0_INTEL_SENTINEL',
    ]) {
      expect(joined.split(marker).length - 1).toBe(1);
    }
    for (const line of pass2Lines) expect(joined).toContain(line);
    expect(joined).toContain('Snapshot Context:');
    expect(joined).toContain('Snapshot Data Gaps:');
    expect(joined).toContain('[nba-40190000] Home SOS: unknown (provider_error)');
    const event0Pages = fit.pages.filter((page) => page.prompt.includes('EVENT0_INTEL_SENTINEL'));
    expect(event0Pages).toHaveLength(1);
    expect(event0Pages[0]!.prompt).toContain('event_id=nba-40190000');
    expect(event0Pages[0]!.prompt).toContain('[nba-40190000] Home SOS: unknown (provider_error)');
    const slatePages = fit.pages.filter((page) => /Game Slate:/.test(page.prompt));
    expect(slatePages.length).toBeGreaterThan(0);
    for (const page of slatePages) expect(page.prompt).toContain('Snapshot Context:');
  });

  it('sends a2 pages in fewer round trips where the provider budget allows (no hard 7-game cap)', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(37, SIGNALS));
    const role = 'Market Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, undefined);
    const geminiFit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: '',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      raw,
    });
    expect(geminiFit.fits).toBe(true);
    // The old 7-games-per-page cap forced at least 6 pages for 37 games.
    expect(geminiFit.pages.length).toBeLessThan(6);
    expect(new Set(geminiFit.pages.flatMap(page => page.eventIds)).size).toBe(37);
  });

  it('finishes a multi-page a2 seat within the per-seat budget and continues with the other proposer on timeout', async () => {
    // 60 games plus per-event snapshot context and the 14,358-char lessons page across Groq calls.
    const snapshot = adaptShadowSnapshot(makeRequest(60, SIGNALS));
    const role = 'Market Proposer';
    const { doc, block } = buildLessonsBlockOfLength(14_358);
    const runNow = new Date('2026-12-19T17:00:00.000Z');
    const boardFreshness = buildSnapshotBoardFreshness(snapshot, { now: runNow });
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, block, boardFreshness);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: block,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
      boardFreshness,
    });
    expect(fit.fits).toBe(true);
    const expectedPages = fit.pages.length;
    expect(expectedPages).toBeGreaterThan(10);
    expect(DEFAULT_SEAT_TIMEOUT_MS).toBeGreaterThan(240_000);

    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    quotaClock = { advance: () => { fakeNow += 60_001; } };
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const okReport = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'fit-18-calls-ok',
      now: runNow,
      slateDate: '2026-12-19',
      lessons: doc,
    });
    expect(okReport.finalStatus).toBe('ok');
    const a2Ok = okReport.seats.find(seat => seat.seat === 'a2')!;
    expect(a2Ok.status).toBe('ok');
    expect(a2Ok.fit?.pages).toBe(expectedPages);
    expect(calls.filter(call => /market/i.test(call.role))).toHaveLength(expectedPages);

    // Now make a2 hang on its second page with a tiny seat budget.
    calls = [];
    let a2Calls = 0;
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        const roleName = String(options.role || '');
        calls.push({
          provider: 'groq',
          role: roleName,
          model: String(options.modelName || ''),
          system: String(options.systemInstruction || ''),
          prompt: String(options.prompt || ''),
        });
        if (!/market/i.test(roleName)) return JSON.stringify(MANAGER_CARD);
        a2Calls += 1;
        if (a2Calls === 1) return JSON.stringify(A2_CARD);
        await new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('mock a2 page stayed slow')), 1000);
          options.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
      },
    } as any);
    const timeoutReport = await runShadowSwarm(snapshot, {
      seatTimeoutMs: 120,
      runId: 'fit-18-calls-timeout',
      now: runNow,
      slateDate: '2026-12-19',
      lessons: doc,
    });
    const a2 = timeoutReport.seats.find(seat => seat.seat === 'a2')!;
    expect(a2.status).toBe('error');
    expect(a2.error).toMatch(/seat_timeout/);
    expect(a2.error).toContain('a2');
    expect(a2.error).toContain(`pages needed: ${expectedPages}`);
    expect(a2.error).toContain('pages got: 1');
    expect(timeoutReport.errors.some(entry => entry.seat === 'a2' && new RegExp(`seat_timeout.*pages needed: ${expectedPages}.*pages got: 1`, 'i').test(entry.message))).toBe(true);
    expect(timeoutReport.seats.find(seat => seat.seat === 'critic')!.status).toBe('ok');
    expect(calls.filter(call => /godview|compiler|manager/i.test(call.role)).length).toBeGreaterThan(0);
    expect(timeoutReport.finalStatus).toBe('ok');
    expect(timeoutReport.finalManagerResult).toBeTruthy();
    expect((timeoutReport.finalManagerResult as any).picks?.length).toBeGreaterThan(0);
  }, 30000);

  it('trims a huge lesson block first and records the drop instead of failing a2', async () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const hugeDoc = parseLessonsMarkdown(
      [
        '## Observations',
        `- [2026-12-20] [OBS-HUGE] ${'x'.repeat(12000)}`,
      ].join('\n'),
    );
    const hugeBlock = renderLessonsPromptBlock(hugeDoc);
    const groqOnlyAgents = SIGNALS.map((agent) => ({
      ...agent,
      provider: 'groq',
      model: agent.id === 'a2' ? 'openai/gpt-oss-120b' : 'openai/gpt-oss-20b',
    }));
    const snapshot = adaptShadowSnapshot(makeRequest(4, groqOnlyAgents));
    const role = 'Market Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, hugeBlock);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: hugeBlock,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
    });
    expect(fit.fits).toBe(true);
    expect(fit.fit.strategy).toBe('trimmed');
    expect(fit.fit.droppedBlocks).toContain('lessons');
    expect(fit.prompt).not.toContain('OBS-HUGE');
    expect(fit.fit.pages).toBeGreaterThan(1);

    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'fit-trim-lessons',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
      lessons: hugeDoc,
    });
    const a2 = report.seats.find(seat => seat.seat === 'a2')!;
    expect(a2.fit!.strategy).toBe('trimmed');
    expect(a2.fit!.droppedBlocks).toContain('lessons');
    expect(a2.status).toBe('ok');
    expect(calls.some(call => /market/i.test(call.role))).toBe(true);
  });

  it('keeps a lesson longer than 300 chars whole across paged Groq proposer pages', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(14, SIGNALS));
    const role = 'Market Proposer';
    const longLesson =
      'Jarvis Shadow Lessons (version test, hash test)\n' +
      'Rules (apply validated rules; candidate/one-game rules need caution):\n' +
      `- [RULE-LONG] (validated; 2G 1-1-0) Condition: fade a stale total only after confirming the closing line move is driven by confirmed injury news and not a single-book outlier; reason: early moves reset; follow-up: re-check the market 20 minutes before tip-off. ${'detail '.repeat(40)}LESSON_TAIL_SENTINEL`;
    expect(longLesson.length).toBeGreaterThan(300);
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, 'groq', longLesson);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: longLesson,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      raw,
    });
    expect(fit.fits).toBe(true);
    expect(fit.fit?.pages).toBeGreaterThan(1);
    expect(fit.pages.length).toBeGreaterThan(1);
    for (const page of fit.pages) {
      expect(page.prompt).toContain('Condition: fade a stale total');
      expect(page.prompt).toContain('LESSON_TAIL_SENTINEL');
    }
  });

  it('manager 503 then an unfit Groq backup still ends with a manager answer from a later backup', async () => {
    vi.stubEnv('COHERE_API_KEY', 'test-cohere');
    const waitSpy = vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    const capacitySpy = vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const lessons = buildLessonsBlockOfLength(25000);
    expect(lessons.block.length).toBeGreaterThan(18000);
    let managerGeminiCalls = 0;
    let managerGroqCalls = 0;
    let managerCohereCalls = 0;
    const cohereCaptured: Array<any> = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        const role = String(options.role || '');
        calls.push({
          provider: 'gemini',
          role,
          model: String(options.modelName || ''),
          system: String(options.systemInstruction || ''),
          prompt: String(options.prompt || ''),
        });
        if (/quant/i.test(role)) return JSON.stringify(A1_CARD);
        if (/critic|risk/i.test(role)) {
          const rows = Array.from(String(options.prompt || '').matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim))
            .map(match => String(match[1] || '').toUpperCase());
          const verdicts = (rows.length > 0 ? rows : ['R1', 'R4']).map(row => ({ row, verdict: 'approve', note: 'clean leg; injury risk' }));
          return JSON.stringify({ seat: 'critic', verdicts });
        }
        managerGeminiCalls += 1;
        throw Object.assign(new Error('Mock API Error (503): Service Unavailable'), { status: 503 });
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        const role = String(options.role || '');
        calls.push({
          provider: 'groq',
          role,
          model: String(options.modelName || ''),
          system: String(options.systemInstruction || ''),
          prompt: String(options.prompt || ''),
        });
        if (/market/i.test(role)) return JSON.stringify(A2_CARD);
        if (/godview|manager|compiler/i.test(role)) {
          managerGroqCalls += 1;
          return JSON.stringify(MANAGER_CARD);
        }
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cohere',
      async call(options: any) {
        const role = String(options.role || '');
        if (/godview|manager|compiler/i.test(role)) managerCohereCalls += 1;
        cohereCaptured.push({
          role,
          prompt: String(options.prompt || ''),
          system: String(options.systemInstruction || ''),
          model: String(options.modelName || ''),
        });
        calls.push({
          provider: 'cohere',
          role,
          model: String(options.modelName || ''),
          system: String(options.systemInstruction || ''),
          prompt: String(options.prompt || ''),
        });
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    const agents = SIGNALS.map(agent =>
      agent.id === 'manager'
        ? {
            ...agent,
            fallbackProviders: [
              { provider: 'groq', model: 'openai/gpt-oss-20b' },
              { provider: 'cohere', model: 'command-a-03-2025' },
            ],
          }
        : { ...agent }
    );
    const snapshot = adaptShadowSnapshot(makeRequest(37, agents));
    vi.spyOn(globalProviderLimiter, 'run').mockImplementation(((_req: any, fn: any) => fn()) as any);
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 30000,
      runId: 'fit-manager-503-unfit-backup',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
      lessons: lessons.doc,
    });

    const manager = report.seats.find(seat => seat.seat === 'manager')!;
    expect(report.finalManagerResult).not.toBeNull();
    expect(report.finalStatus).toBe('ok');
    expect(managerGeminiCalls).toBeGreaterThan(0);
    expect(managerGroqCalls).toBe(0);
    expect(managerCohereCalls).toBeGreaterThan(0);
    expect(manager.status).toBe('ok');
    expect(manager.provider).toBe('cohere');
    expect(manager.model).toBe('command-a-03-2025');
    expect(manager.configuredProvider).toBe('gemini');
    expect(manager.configuredModel).toBe('gemini-3.5-flash-lite');
    expect(manager.answeredBy).toEqual({
      seat: 'manager',
      role: 'Manager Node',
      provider: 'cohere',
      model: 'command-a-03-2025',
      source: 'fallback',
      fallbackIndex: 2,
    });
    expect(manager.fit!.strategy).toBe('paged');
    expect(manager.fit!.pages).toBeGreaterThan(1);
    expect(manager.fit!.droppedBlocks).toEqual([]);
    expect(cohereCaptured.filter(call => /godview|manager|compiler/i.test(call.role)).length).toBe(manager.fit!.pages);
    const geminiManagerCalls = calls.filter(call => call.provider === 'gemini' && /godview|manager|compiler/i.test(call.role));
    expect(geminiManagerCalls.length).toBe(managerGeminiCalls);
    expect(geminiManagerCalls.some(call => /Full Slate Part|Lessons delivery page/.test(call.prompt))).toBe(true);
    // Backup got the same page prompt/system as the primary fit (no trimming or shortening).
    const cohereManagerCalls = cohereCaptured.filter(call => /godview|manager|compiler/i.test(call.role));
    expect(cohereManagerCalls).toHaveLength(manager.fit!.pages);
    expect(cohereManagerCalls.some(call => /Full Slate Part/.test(call.prompt))).toBe(true);
    expect(cohereManagerCalls[0]!.prompt).toBe(geminiManagerCalls[0]!.prompt);
    expect(cohereManagerCalls[0]!.system).toBe(geminiManagerCalls[0]!.system);
    expect(manager.providerFailures).toBeDefined();
    const kinds = manager.providerFailures!.map(failure => failure.kind);
    expect(kinds).toContain('error');
    expect(kinds).toContain('unfit');
    expect(manager.providerFailures!.find(failure => failure.kind === 'error')).toMatchObject({
      seat: 'manager',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      status: 503,
      attempt: 1,
    });
    expect(manager.providerFailures!.find(failure => failure.kind === 'error')!.reason).toContain('503');
    expect(manager.providerFailures!.find(failure => failure.kind === 'unfit')).toMatchObject({
      seat: 'manager',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      status: null,
      kind: 'unfit',
    });
    expect(manager.providerFailures!.map(failure => failure.provider)).toEqual(['gemini', 'groq']);
    expect(report.errors.some(entry => /manager backup seat content unfit on groq\/openai\/gpt-oss-20b/.test(entry.message))).toBe(true);
    expect(waitSpy).toHaveBeenCalled();
    expect(capacitySpy).toHaveBeenCalled();
  }, 30000);

  it('critic primary unfit after compaction skips an unfit backup and answers from a later backup with identical prompt pages, schema and no trimming', async () => {
    vi.stubEnv('COHERE_API_KEY', 'test-cohere');
    const waitSpy = vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    const capacitySpy = vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    vi.spyOn(globalProviderLimiter, 'run').mockImplementation(((_req: any, fn: any) => fn()) as any);
    const citedRows = Array.from({ length: 22 }, (_, i) => `R${i + 1}`);
    const a1Card = {
      ...A1_CARD,
      picks: [{ row: 'R1', note: 'home form edge' }],
      parlay: { rows: citedRows, targetFit: 'in' },
    };
    const a2Card = {
      ...A2_CARD,
      picks: [{ row: 'R1', note: 'market steam edge' }],
      parlay: { rows: citedRows, targetFit: 'in' },
    };
    let openrouterCriticCalls = 0;
    let groqCriticCalls = 0;
    let cohereCriticCalls = 0;
    const cohereCaptured: Array<any> = [];
    const criticVerdicts = (options: any) => {
      const rows = Array.from(String(options.prompt || '').matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim))
        .map((match) => String(match[1] || '').toUpperCase());
      return JSON.stringify({
        seat: 'critic',
        verdicts: rows.map((row) => ({ row, verdict: 'approve', note: 'clean leg; injury risk' })),
      });
    };
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        const role = String(options.role || '');
        if (/quant/i.test(role)) return JSON.stringify(a1Card);
        if (/market/i.test(role)) return JSON.stringify(a2Card);
        if (/critic|risk/i.test(role)) return criticVerdicts(options);
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        const role = String(options.role || '');
        if (/critic|risk/i.test(role)) {
          groqCriticCalls += 1;
          return criticVerdicts(options);
        }
        if (/market/i.test(role)) return JSON.stringify(a2Card);
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'openrouter',
      async call(options: any) {
        if (/critic|risk/i.test(String(options.role || ''))) openrouterCriticCalls += 1;
        return criticVerdicts(options);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cohere',
      async call(options: any) {
        cohereCriticCalls += 1;
        cohereCaptured.push({
          role: String(options.role || ''),
          prompt: String(options.prompt || ''),
          system: String(options.systemInstruction || ''),
          model: String(options.modelName || ''),
          config: options.config,
        });
        return criticVerdicts(options);
      },
    } as any);
    const agents = SIGNALS.map((agent) =>
      agent.id === 'critic'
        ? {
            ...agent,
            fallbackProviders: [
              { provider: 'groq', model: 'openai/gpt-oss-20b' },
              { provider: 'cohere', model: 'command-a-03-2025' },
            ],
          }
        : agent.id === 'a2'
          ? { ...agent, provider: 'gemini', model: 'gemini-3.5-flash-lite' }
          : { ...agent }
    );
    const snapshot = adaptShadowSnapshot(makeRequest(8, agents));
    const expected = buildExpectedCriticFit(
      snapshot,
      a1Card,
      a2Card,
      'openrouter',
      'nvidia/nemotron-3.5-lightning:free',
    );
    expect(expected.fit.fits).toBe(false);
    expect(expected.fit.fit.strategy).toBe('unfit');
    expect(expected.fit.pages).toHaveLength(1);
    expect(expected.fit.unfitReason).toContain('block=contract');
    expect(expected.fit.unfitReason).toContain('trimmed=critic_prompt_compaction');
    expect(expected.fit.unfitReason).toContain('provider_limit=28000 chars');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let report: Awaited<ReturnType<typeof runShadowSwarm>>;
    let warnLines: string[] = [];
    let infoLines: string[] = [];
    try {
      report = await runShadowSwarm(snapshot, {
        timeoutMs: 30000,
        runId: 'fit-critic-unfit-fallback',
        now: new Date('2026-12-19T17:00:00.000Z'),
        slateDate: '2026-12-19',
      });
    } finally {
      warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      infoLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }

    expect(waitSpy).toHaveBeenCalled();
    expect(capacitySpy).toHaveBeenCalled();
    expect(openrouterCriticCalls).toBe(0);
    expect(groqCriticCalls).toBe(0);
    expect(cohereCriticCalls).toBe(expected.fit.pages.length);
    expect(report.finalStatus).toBe('ok');
    expect(report.finalManagerResult).not.toBeNull();
    const critic = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(critic.status).toBe('ok');
    expect(critic.provider).toBe('cohere');
    expect(critic.model).toBe('command-a-03-2025');
    expect(critic.answeredBy).toEqual({
      seat: 'critic',
      role: 'Risk Critic',
      provider: 'cohere',
      model: 'command-a-03-2025',
      source: 'fallback',
      fallbackIndex: 2,
    });
    expect(critic.triedCriticSeats).toHaveLength(3);
    expect(critic.providerFailures).toHaveLength(2);
    const primaryFailure = critic.providerFailures![0]!;
    expect(primaryFailure).toMatchObject({
      seat: 'critic',
      provider: 'openrouter',
      model: 'nvidia/nemotron-3.5-lightning:free',
      status: null,
      attempt: 1,
      kind: 'unfit',
    });
    expect(primaryFailure.reason).toContain('provider_unfit_for_model:openrouter/nvidia/nemotron-3.5-lightning:free');
    expect(primaryFailure.reason).toMatch(/block=contract size=\d+ chars/);
    expect(primaryFailure.reason).toContain('trimmed=critic_prompt_compaction');
    expect(primaryFailure.reason).toContain('provider_limit=28000 chars');
    const groqFailure = critic.providerFailures![1]!;
    expect(groqFailure).toMatchObject({
      seat: 'critic',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      status: null,
      kind: 'unfit',
    });
    expect(groqFailure.reason).toContain('provider_unfit_for_model:groq/openai/gpt-oss-20b');
    expect(groqFailure.reason).toMatch(/block=\S+ size=\d+ chars/);
    expect(groqFailure.reason).toMatch(/trimmed=\S+/);
    expect(groqFailure.reason).toContain('provider_limit=8000 chars');

    // No trimming: the backup received the primary fit's exact pages and characters.
    const cohereCriticCallsCaptured = cohereCaptured.filter((call) => /critic|risk/i.test(call.role));
    expect(cohereCriticCallsCaptured).toHaveLength(expected.fit.pages.length);
    const sentChars = cohereCriticCallsCaptured.reduce(
      (sum, call) => sum + call.prompt.length + call.system.length,
      0,
    );
    expect(sentChars).toBe(expected.fit.systemInstruction.length + expected.fit.prompt.length);
    for (let index = 0; index < expected.fit.pages.length; index += 1) {
      expect(cohereCriticCallsCaptured[index]!.prompt).toBe(expected.fit.pages[index]!.prompt);
      expect(cohereCriticCallsCaptured[index]!.system).toBe(expected.fit.pages[index]!.systemInstruction);
    }
    expect(cohereCriticCallsCaptured[0]!.config.responseJsonSchema).toEqual(
      buildCriticVerdictResponseSchema(expected.citedRows),
    );

    const primaryLog = warnLines.find((line) => line.includes('[ShadowSeatProvider]') && line.includes('provider=openrouter'));
    expect(primaryLog).toContain('seat=critic');
    expect(primaryLog).toContain('model=nvidia/nemotron-3.5-lightning:free');
    expect(primaryLog).toContain('status=none');
    expect(primaryLog).toContain('attempt=1');
    expect(primaryLog).toContain('outcome=unfit_skipped');
    expect(primaryLog).toContain('provider_unfit_for_model');
    const groqLog = warnLines.find((line) => line.includes('[ShadowSeatProvider]') && line.includes('provider=groq') && line.includes('seat=critic'));
    expect(groqLog).toContain('seat=critic');
    expect(groqLog).toContain('model=openai/gpt-oss-20b');
    expect(groqLog).toContain('outcome=unfit_skipped');
    const answeredLog = infoLines.find((line) => line.includes('answeredBy=cohere/command-a-03-2025'));
    expect(answeredLog).toBeTruthy();
    expect(answeredLog).toContain('seat=critic');
    expect(answeredLog).toContain('provider=cohere');
    expect(answeredLog).toContain('model=command-a-03-2025');
    expect(answeredLog).toContain('status=200');
    expect(answeredLog).toContain('attempt=1');
  }, 30000);

  it('reports critic all_providers_exhausted with every unfit provider reason and the pick keeps the named reason', async () => {
    const waitSpy = vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    const capacitySpy = vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    vi.spyOn(globalProviderLimiter, 'run').mockImplementation(((_req: any, fn: any) => fn()) as any);
    const citedRows = Array.from({ length: 26 }, (_, i) => `R${i + 1}`);
    const a1Card = {
      ...A1_CARD,
      picks: [{ row: 'R1', note: 'home form edge' }],
      parlay: { rows: citedRows, targetFit: 'in' },
    };
    const a2Card = {
      ...A2_CARD,
      picks: [{ row: 'R1', note: 'market steam edge' }],
      parlay: { rows: citedRows, targetFit: 'in' },
    };
    let openrouterCriticCalls = 0;
    let geminiCriticCalls = 0;
    let groqCriticCalls = 0;
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        const role = String(options.role || '');
        if (/critic|risk/i.test(role)) geminiCriticCalls += 1;
        if (/quant/i.test(role)) return JSON.stringify(a1Card);
        if (/market/i.test(role)) return JSON.stringify(a2Card);
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        const role = String(options.role || '');
        if (/critic|risk/i.test(role)) groqCriticCalls += 1;
        if (/market/i.test(role)) return JSON.stringify(a2Card);
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'openrouter',
      async call(options: any) {
        if (/critic|risk/i.test(String(options.role || ''))) openrouterCriticCalls += 1;
        return JSON.stringify({ seat: 'critic', verdicts: [] });
      },
    } as any);
    const agents = SIGNALS.map((agent) =>
      agent.id === 'a2' ? { ...agent, provider: 'gemini', model: 'gemini-3.5-flash-lite' } : { ...agent }
    );
    const snapshot = adaptShadowSnapshot(makeRequest(8, agents));
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 30000,
      runId: 'fit-critic-all-unfit',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
    });

    expect(waitSpy).toHaveBeenCalled();
    expect(capacitySpy).toHaveBeenCalled();
    expect(openrouterCriticCalls).toBe(0);
    expect(geminiCriticCalls).toBe(0);
    expect(groqCriticCalls).toBe(0);
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    const critic = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(critic.status).toBe('error');
    expect(critic.errorCode).toBe('all_providers_exhausted');
    expect(critic.error).toContain('all_providers_exhausted: seat=critic');
    expect(critic.providerFailures!.length).toBeGreaterThanOrEqual(3);
    expect(critic.providerFailures![0]!.provider).toBe('openrouter');
    expect(new Set(critic.providerFailures!.map((failure) => failure.provider))).toEqual(
      new Set(['openrouter', 'gemini', 'groq']),
    );
    for (const failure of critic.providerFailures!) {
      expect(failure).toMatchObject({ seat: 'critic', status: null, attempt: 1, kind: 'unfit' });
      expect(failure.reason).toContain(`provider_unfit_for_model:${failure.provider}/${failure.model}`);
      expect(failure.reason).toMatch(/block=\S+ size=\d+ chars/);
      expect(failure.reason).toMatch(/trimmed=\S+/);
      expect(failure.reason).toMatch(/provider_limit=\d+ chars/);
      expect(critic.error).toContain(failure.reason);
    }
    expect(critic.providerFailures![0]!.reason).toContain('block=contract');
    expect(critic.error).toContain('unfit_capacity_hint: seat=critic');
    expect(critic.error).toContain('keyed providers that can take the seat content unchanged: none');
    expect(critic.providerFailures![0]!.reason).toContain('trimmed=critic_prompt_compaction');
    expect(critic.providerFailures![0]!.reason).toContain('provider_limit=28000 chars');
    expect(critic.providerFailures!.find((failure) => failure.provider === 'groq')!.reason).toContain('provider_limit=8000 chars');
    const namedError = report.errors.find(
      (entry) => entry.seat === 'critic' && entry.errorCode === 'all_providers_exhausted',
    );
    expect(namedError).toBeDefined();
    expect(namedError!.providerFailures).toHaveLength(critic.providerFailures!.length);
    expect(namedError!.message).toBe(critic.error);

    const pick = buildLockedPick({
      report,
      snapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toContain('all_providers_exhausted: seat=critic');
    expect(pick.noPlayReason).toContain('provider_unfit_for_model:openrouter/nvidia/nemotron-3.5-lightning:free');
    expect(pick.noPlayReason).toContain('provider_unfit_for_model:gemini/');
    expect(pick.noPlayReason).toContain('provider_unfit_for_model:groq/');
    expect(pick.noPlayReason).not.toContain('no valid ManagerResponse');
    expect(pick.reasoning).toBe(pick.noPlayReason);
  }, 30000);

  it('a2 trims huge lessons on the primary, pages the slate, and does not fail through to a keyed backup', async () => {
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const hugeDoc = parseLessonsMarkdown(
      [
        '## Observations',
        `- [2026-12-20] [OBS-HUGE] ${'x'.repeat(12000)}`,
      ].join('\n'),
    );
    const hugeBlock = renderLessonsPromptBlock(hugeDoc);
    const backupCaptured: Array<any> = [];
    ProviderRegistry.register({
      providerName: 'shadow-a2-backup-mock',
      async call(options: any) {
        backupCaptured.push({
          role: String(options.role || ''),
          prompt: String(options.prompt || ''),
          system: String(options.systemInstruction || ''),
          model: String(options.modelName || ''),
          config: options.config,
        });
        return JSON.stringify(A2_CARD);
      },
    } as any);
    const agents = SIGNALS.map((agent) =>
      agent.id === 'a2'
        ? {
            ...agent,
            fallbackProviders: [
              { provider: 'shadow-a2-backup-mock', model: 'analyst-backup-model' },
            ],
          }
        : { ...agent }
    );
    const snapshot = adaptShadowSnapshot(makeRequest(4, agents));
    const role = 'Market Proposer';
    const runNow = new Date('2026-12-19T17:00:00.000Z');
    const boardFreshness = buildSnapshotBoardFreshness(snapshot, {
      now: runNow,
      slateDate: '2026-12-19',
    });
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, hugeBlock, boardFreshness);
    const expected = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: hugeBlock,
      provider: 'groq',
      model: SIGNALS.find((agent) => agent.id === 'a2')!.model,
      raw,
    });
    expect(expected.fit.strategy).toBe('trimmed');
    expect(expected.fit.droppedBlocks).toContain('lessons');
    expect(expected.fit.pages).toBeGreaterThan(1);

    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 30000,
      runId: 'fit-a2-trim-lessons',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
      lessons: hugeDoc,
    });

    const a2 = report.seats.find((seat) => seat.seat === 'a2')!;
    expect(calls.filter((call) => call.provider === 'groq' && /market/i.test(call.role))).toHaveLength(a2.fit!.pages);
    expect(backupCaptured).toHaveLength(0);
    expect(report.finalStatus).toBe('ok');
    expect(report.finalManagerResult).not.toBeNull();
    expect(a2.status).toBe('ok');
    expect(a2.provider).toBe('groq');
    expect(a2.model).toBe(SIGNALS.find((agent) => agent.id === 'a2')!.model);
    expect(a2.fit!.strategy).toBe('trimmed');
    expect(a2.fit!.droppedBlocks).toContain('lessons');
    expect(a2.answeredBy).toBeUndefined();
    expect(a2.providerFailures).toBeUndefined();
  }, 30000);

  it('scales the seat call timeout by page count and keeps 1-page calls at the provider base', () => {
    for (const [provider, model] of [
      ['gemini', 'gemini-3.5-flash-lite'],
      ['cohere', 'command-a-03-2025'],
      ['nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
      ['groq', 'openai/gpt-oss-20b'],
      ['openrouter', 'nvidia/nemotron-3.5-lightning:free'],
      ['cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'],
    ] as const) {
      const caps = getModelCapabilities(provider, model);
      const onePage = getSeatTimeoutBudget(provider, model, 1);
      expect(onePage.pageCount).toBe(1);
      expect(onePage.baseMs).toBe(caps.seatTimeoutBaseMs);
      expect(onePage.perPageMs).toBe(caps.seatTimeoutPerPageMs);
      expect(onePage.timeoutMs).toBe(caps.seatTimeoutBaseMs);

      const fourteen = getSeatTimeoutBudget(provider, model, 14);
      expect(fourteen.pageCount).toBe(14);
      expect(fourteen.timeoutMs).toBe(Math.max(caps.seatTimeoutBaseMs, caps.seatTimeoutPerPageMs * 14));
      expect(fourteen.timeoutMs).toBeGreaterThan(caps.seatTimeoutBaseMs);
      expect(fourteen.timeoutMs).toBe(84_000);
    }
  });

  it('gives a multi-page manager call the page-scaled budget and fails over on timeout to a backup that answers with the identical pages', async () => {
    vi.stubEnv('COHERE_API_KEY', 'test-cohere');
    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    quotaClock = { advance: () => { fakeNow += 60_001; } };
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const lines = ['## Rules'];
    for (let i = 0; i < 60; i += 1) lines.push(`- [RULE-${i}] ${'x'.repeat(1000)}`);
    const lessonsDoc = parseLessonsMarkdown(lines.join('\n'));
    const geminiManagerCaptured: Array<any> = [];
    const cohereManagerCaptured: Array<any> = [];
    let geminiManagerCalls = 0;
    let cohereManagerCalls = 0;
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        quotaClock?.advance();
        const role = String(options.role || '');
        if (/quant/i.test(role)) return JSON.stringify(A1_CARD);
        if (/godview|manager|compiler/i.test(role)) {
          geminiManagerCalls += 1;
          geminiManagerCaptured.push({
            prompt: String(options.prompt || ''),
            system: String(options.systemInstruction || ''),
            timeoutMs: options.timeoutMs,
            model: String(options.modelName || ''),
          });
          throw new Error(`[TIMEOUT] Gemini request timed out after ${options.timeoutMs}ms.`);
        }
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        quotaClock?.advance();
        const role = String(options.role || '');
        if (/market/i.test(role)) return JSON.stringify(A2_CARD);
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'openrouter',
      async call(options: any) {
        quotaClock?.advance();
        const rows = Array.from(String(options.prompt || '').matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim))
          .map((match) => String(match[1] || '').toUpperCase());
        const verdicts = (rows.length > 0 ? rows : ['R1', 'R4']).map((row) => ({ row, verdict: 'approve', note: 'clean leg; injury risk' }));
        return JSON.stringify({ seat: 'critic', verdicts });
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cohere',
      async call(options: any) {
        quotaClock?.advance();
        cohereManagerCalls += 1;
        cohereManagerCaptured.push({
          prompt: String(options.prompt || ''),
          system: String(options.systemInstruction || ''),
          timeoutMs: options.timeoutMs,
          model: String(options.modelName || ''),
        });
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    const agents = SIGNALS.map((agent) =>
      agent.id === 'manager'
        ? {
            ...agent,
            fallbackProviders: [
              { provider: 'groq', model: 'openai/gpt-oss-20b' },
              { provider: 'cohere', model: 'command-a-03-2025' },
            ],
          }
        : { ...agent }
    );
    const snapshot = adaptShadowSnapshot(makeRequest(37, agents));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let report: Awaited<ReturnType<typeof runShadowSwarm>>;
    let warnLines: string[] = [];
    let infoLines: string[] = [];
    try {
      report = await runShadowSwarm(snapshot, {
        timeoutMs: 30000,
        runId: 'fit-manager-14-page-timeout',
        now: new Date('2026-12-19T17:00:00.000Z'),
        slateDate: '2026-12-19',
        lessons: lessonsDoc,
      });
    } finally {
      warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      infoLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }

    const manager = report.seats.find((seat) => seat.seat === 'manager')!;
    expect(manager.fit!.strategy).toBe('paged');
    const managerPages = manager.fit!.pages;
    expect(managerPages).toBeGreaterThanOrEqual(5);
    const geminiBudget = getSeatTimeoutBudget('gemini', 'gemini-3.5-flash-lite', managerPages);
    expect(geminiBudget.timeoutMs).toBe(Math.max(25_000, 6_000 * managerPages));
    expect(geminiBudget.timeoutMs).toBeGreaterThan(getSeatTimeoutBudget('gemini', 'gemini-3.5-flash-lite', 1).timeoutMs);
    expect(geminiManagerCalls).toBe(1);
    expect(geminiManagerCaptured[0]!.timeoutMs).toBe(geminiBudget.timeoutMs);

    const cohereBudget = getSeatTimeoutBudget('cohere', 'command-a-03-2025', managerPages);
    expect(cohereManagerCalls).toBe(managerPages);
    for (const call of cohereManagerCaptured) {
      expect(call.timeoutMs).toBe(cohereBudget.timeoutMs);
    }
    expect(cohereManagerCaptured[0]!.prompt).toBe(geminiManagerCaptured[0]!.prompt);
    expect(cohereManagerCaptured[0]!.system).toBe(geminiManagerCaptured[0]!.system);
    expect(cohereManagerCaptured[0]!.model).toBe('command-a-03-2025');

    expect(manager.status).toBe('ok');
    expect(manager.provider).toBe('cohere');
    expect(manager.answeredBy).toEqual({
      seat: 'manager',
      role: 'Manager Node',
      provider: 'cohere',
      model: 'command-a-03-2025',
      source: 'fallback',
      fallbackIndex: 2,
    });
    expect(report.finalManagerResult).not.toBeNull();
    const timeoutFailure = manager.providerFailures!.find((failure) => failure.kind === 'timeout')!;
    expect(timeoutFailure).toMatchObject({
      seat: 'manager',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      kind: 'timeout',
      pages: managerPages,
      timeoutBudgetMs: geminiBudget.timeoutMs,
    });
    expect(timeoutFailure.reason).toContain('timed out');
    const timeoutLog = warnLines.find(
      (line) => line.includes('[ShadowSeatProvider]') && line.includes('seat=manager') && line.includes('provider=gemini'),
    );
    expect(timeoutLog).toBeTruthy();
    expect(timeoutLog).toContain('outcome=timeout');
    expect(timeoutLog).toContain(`pages=${managerPages}`);
    expect(timeoutLog).toContain(`timeout_budget_ms=${geminiBudget.timeoutMs}`);
    expect(timeoutLog).toContain('timed out');
    const answeredLog = infoLines.find((line) => line.includes('answeredBy=cohere/command-a-03-2025'));
    expect(answeredLog).toBeTruthy();
    expect(answeredLog).toContain('seat=manager');
  }, 60000);

  it('keeps a 1-page manager call at the provider base timeout budget', async () => {
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const managerCaptured: Array<any> = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        const role = String(options.role || '');
        if (/quant/i.test(role)) return JSON.stringify(A1_CARD);
        if (/godview|manager|compiler/i.test(role)) {
          managerCaptured.push({ timeoutMs: options.timeoutMs });
          return JSON.stringify(MANAGER_CARD);
        }
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    const snapshot = adaptShadowSnapshot(makeRequest(4, SIGNALS));
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 30000,
      runId: 'fit-manager-1-page-base-timeout',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
    });

    const manager = report.seats.find((seat) => seat.seat === 'manager')!;
    expect(manager.fit!.pages).toBe(1);
    const base = getModelCapabilities('gemini', 'gemini-3.5-flash-lite').seatTimeoutBaseMs;
    expect(getSeatTimeoutBudget('gemini', 'gemini-3.5-flash-lite', 1).timeoutMs).toBe(base);
    expect(managerCaptured).toHaveLength(1);
    expect(managerCaptured[0]!.timeoutMs).toBe(base);
  });

  it('names the keyed providers that can take the seat content size in the all-unfit hint line', () => {
    const citedRows = Array.from({ length: 18 }, (_, i) => `R${i + 1}`);
    const a1Card = {
      ...A1_CARD,
      picks: [{ row: 'R1', note: 'home form edge' }],
      parlay: { rows: citedRows, targetFit: 'in' },
    };
    const a2Card = {
      ...A2_CARD,
      picks: [{ row: 'R1', note: 'market steam edge' }],
      parlay: { rows: citedRows, targetFit: 'in' },
    };
    const snapshot = adaptShadowSnapshot(makeRequest(8));
    const expected = buildExpectedCriticFit(
      snapshot,
      a1Card,
      a2Card,
      'openrouter',
      'nvidia/nemotron-3.5-lightning:free',
    );
    expect(expected.fit.fit.strategy).toBe('trimmed');
    const hint = buildAllUnfitHintLine({
      seat: 'critic',
      seatKind: 'critic',
      pages: expected.fit.pages,
      systemInstruction: expected.fit.systemInstruction,
      prompt: expected.fit.prompt,
      keyedProviders: [
        { provider: 'cohere', model: 'command-a-03-2025' },
        { provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
        { provider: 'groq', model: 'openai/gpt-oss-20b' },
      ],
    });
    expect(hint).toContain('unfit_capacity_hint: seat=critic content_pages=1');
    expect(hint).toContain(
      'keyed providers that can take the seat content unchanged: cohere/command-a-03-2025 (provider_limit=28000 chars), openrouter/nvidia/nemotron-3.5-lightning:free (provider_limit=28000 chars)',
    );
    expect(hint).toContain(
      'keyed providers that cannot: groq/openai/gpt-oss-20b (provider_limit=8000 chars)',
    );
  });

});
