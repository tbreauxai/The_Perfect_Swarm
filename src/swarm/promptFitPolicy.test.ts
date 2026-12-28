import { describe, expect, it } from 'vitest';
import { parseGameHeaders } from './context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './engine/unifiedDossier.ts';
import {
  fitManagerBettingPromptToCap,
  fitManagerLifecyclePrompt,
  fitManagerPromptToProviderCeiling,
  fitSeatContent,
  getSeatFitBounds,
  planFullSlatePages,
  resolveSeatChainFitBounds,
  promptFitsBounds,
  resolveManagerPromptCeiling,
  selectCriticPagePlan,
  seatContentFits,
  seatBudget,
  assertPromptFits,
  capGroqPrompt,
  pruneInputHistory,
} from './promptFitPolicy.ts';

function buildSlate(count: number): { board: string; entries: UnifiedGameDossierEntry[]; eventIds: string[] } {
  const lines: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const eventIds: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const eventId = `nba-${5000 + i}`;
    const r1 = `R${i * 2 + 1}`;
    const r2 = `R${i * 2 + 2}`;
    eventIds.push(eventId);
    lines.push(
      `event_id=${eventId} | sport=basketball_nba | Away ${i} @ Home ${i} | commence=2026-12-24T00:00:00Z | options: ${r1} SPR Home ${i} -2.5 (-110), ${r2} SPR Away ${i} +2.5 (-110)`
    );
    entries.push({
      eventId,
      matchup: `Away ${i} @ Home ${i}`,
      sport: 'basketball_nba',
      rows: `${r1}:SPR Home ${i} -2.5 | ${r2}:SPR Away ${i} +2.5`,
      fundamentals: `Home (H${i}): W-L 8-2 | Net Margin 6.1 | Away (A${i}): W-L 2-8 | Net Margin -6.1`,
      injuries: `Summary: Home ${i} (0 OUT, 0 Q) vs Away ${i} (0 OUT, 0 Q) | Health Balance: symmetric`,
      market: 'Spread: Open -2.5 -> Latest -2.5 | Steam: NEUTRAL | Books: 2 | Divergence: single_book',
      hasDirectionalSteam: false,
      outCountDiff: 0,
      netMarginGap: 0,
    });
  }
  return { board: lines.join('\n'), entries, eventIds };
}

const pageComposer = (page: { headersText: string; dossierText: string; index: number; total: number; eventIds: string[] }) =>
  `Full Slate Part ${page.index + 1}/${page.total}\nGame Slate:\n${page.headersText}\n\nUnified Matchup Dossier:\n${page.dossierText}`;

describe('promptFitPolicy budgets and single prompt fit', () => {
  it('keeps seatBudget and assertPromptFits behavior', () => {
    expect(seatBudget('groq').maxPromptChars).toBe(8000);
    expect(() => assertPromptFits('groq', { prompt: 'A'.repeat(8100) }, { isTest: true })).toThrow(
      /Prompt exceeds groq budget: 8100 chars > 8000 max/
    );
    const trimmed = assertPromptFits(
      'groq',
      { systemInstruction: 'keep', reports: 'R'.repeat(4000), toolResults: 'T'.repeat(3000) },
      { isTest: false }
    );
    expect(trimmed).toContain('keep');
    expect(trimmed.length).toBeLessThanOrEqual(8000);
  });

  it('uses one prompt fit predicate with optional caller reserve', () => {
    const bounds = { maxPromptChars: 10, maxInputTokens: 10_000 };
    expect(promptFitsBounds({ systemInstruction: '1234', prompt: '5678', bounds, reservedChars: 2 })).toBe(true);
    expect(promptFitsBounds({ systemInstruction: '1234', prompt: '5678', bounds, reservedChars: 3 })).toBe(false);
    expect(seatContentFits('1234', '5678', bounds)).toBe(true);
    expect(promptFitsBounds({ systemInstruction: '1234', prompt: '5678', bounds: { maxPromptChars: 10_000, maxInputTokens: 1 } })).toBe(false);
  });

  it('derives manager prompt ceiling from capability fields', () => {
    expect(resolveManagerPromptCeiling('groq', 'openai/gpt-oss-120b', 32_000, 'x'.repeat(100))).toBe(18_000);
    expect(resolveManagerPromptCeiling('gemini', 'gemini-3.5-flash-lite', 32_000, '')).toBe(32_000);
  });

  it('keeps Groq cap and history pruning behavior', () => {
    const short = 'Task: analyze\nMetadata: {}';
    expect(capGroqPrompt(short, 100)).toBe(short);
    const capped = capGroqPrompt(`Task: analyze\nRecent News: ${'old '.repeat(100)}\nData: keep`, 80);
    expect(capped.length).toBeLessThanOrEqual(80);
    expect(pruneInputHistory(`Task: analyze\nHistorical Baselines: ${'old '.repeat(30)}\nMetadata: {}`)).not.toContain('Historical Baselines');
  });

  it('keeps fitManagerPromptToProviderCeiling tokens under manager cap', () => {
    const hugePrompt = [
      'Task:\nCompile 3-leg parlay.',
      'Cluster Digests:\n' + 'digest line '.repeat(400),
      'Historical Baselines:\n' + 'baseline line '.repeat(400),
      'Analyst Reports:\n' + 'analyst finding '.repeat(1800),
    ].join('\n\n');
    const fitted = fitManagerPromptToProviderCeiling(hugePrompt, 'System rules', 'groq', 24_000);
    expect(fitted.prompt.length).toBeLessThanOrEqual(fitted.maxChars);
    expect(fitted.maxChars).toBe(18_000);
  });
});

describe('promptFitPolicy fitSeatContent direct coverage', () => {
  it('returns none when content already fits', () => {
    const result = fitSeatContent({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      kind: 'analyst',
      systemInstruction: 'rules',
      prompt: 'short prompt',
    });
    expect(result.fits).toBe(true);
    expect(result.fit.strategy).toBe('none');
    expect(result.fit.pages).toBe(1);
  });

  it('returns trimmed when a trim step makes content fit', () => {
    const result = fitSeatContent({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      kind: 'analyst',
      systemInstruction: 'rules',
      prompt: 'x'.repeat(30_000),
      trimSteps: [{ name: 'slice', apply: (prompt) => prompt.slice(0, 3000) }],
    });
    expect(result.fits).toBe(true);
    expect(result.fit.strategy).toBe('trimmed');
    expect(result.fit.droppedBlocks).toEqual(['slice']);
    expect(result.prompt.length).toBe(3000);
  });

  it('pages slate content under provider budget', () => {
    const fixture = buildSlate(8);
    const headers = parseGameHeaders(fixture.board);
    const result = fitSeatContent({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      kind: 'analyst',
      systemInstruction: 'rules '.repeat(50),
      prompt: 'x'.repeat(30_000),
      paging: {
        headers,
        entries: fixture.entries,
        pagedSystemInstruction: 'rules '.repeat(20),
        maxGamesPerPage: 7,
        composePrompt: (page) => `Part ${page.index + 1}/${page.total}\n${page.headersText}\n${page.dossierText}`,
      },
    });
    expect(result.fits).toBe(true);
    expect(result.fit.strategy).toBe('paged');
    expect(result.pages.length).toBeGreaterThan(1);
    expect(result.pages.flatMap((page) => page.eventIds)).toEqual(fixture.eventIds);
  });

  it('pages a required lesson block whole without trimming it', () => {
    const lessonText = `Lessons:\n${Array.from({ length: 300 }, (_, i) => `lesson-unit-${i} keep this rule`).join('\n')}`;
    const result = fitSeatContent({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      kind: 'analyst',
      systemInstruction: 'rules',
      prompt: 'x'.repeat(30_000),
      paging: {
        headers: [],
        entries: [],
        pagedSystemInstruction: 'rules '.repeat(20),
        blockOnlySystemInstruction: 'lesson only',
        blockOnlySuffix: '',
        requiredBlock: {
          name: 'lessons',
          text: lessonText,
          split: (text, maxChars) => text.match(new RegExp(`[\\s\\S]{1,${Math.max(1, maxChars)}}`, 'g')),
        },
        composePrompt: (page, extras) => `Block ${extras?.requiredBlockPage?.index ?? 0}/${extras?.requiredBlockPage?.total ?? 1}\n${extras?.requiredBlockText ?? ''}`,
      },
    });
    expect(result.fits).toBe(true);
    expect(result.fit.strategy).toBe('paged');
    expect(result.pages.map((page) => page.prompt).join('')).toContain('lesson-unit-0 keep this rule');
    expect(result.pages.map((page) => page.prompt).join('')).toContain('lesson-unit-299 keep this rule');
  });

  it('trims a required lesson block first and records lessons plus low-priority drops', () => {
    const lessonText = `Jarvis Shadow Lessons:\n${'L'.repeat(7000)}`;
    const fixtureBase = {
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      kind: 'analyst' as const,
      systemInstruction: 'rules',
      paging: {
        headers: [],
        entries: [],
        pagedSystemInstruction: 'rules',
        blockOnlySystemInstruction: 'lesson only',
        blockOnlySuffix: '',
        requiredBlock: {
          name: 'lessons',
          text: lessonText,
          split: () => null,
        },
        composePrompt: (page: any, extras: any) => `Block ${extras?.requiredBlockPage?.index ?? 0}/${extras?.requiredBlockPage?.total ?? 1}\n${extras?.requiredBlockText ?? ''}`,
      },
    };
    const lessonsOnly = fitSeatContent({
      ...fixtureBase,
      prompt: `Task: analyze\n\n${lessonText}`,
    });
    expect(lessonsOnly.fits).toBe(true);
    expect(lessonsOnly.fit.strategy).toBe('trimmed');
    expect(lessonsOnly.fit.droppedBlocks).toContain('lessons');
    expect(lessonsOnly.prompt).not.toContain('LLLL');

    const withLowPriority = fitSeatContent({
      ...fixtureBase,
      prompt: `Task: analyze\n\n${lessonText}\n\nSlate: ${'s'.repeat(9000)}`,
    });
    expect(withLowPriority.fits).toBe(true);
    expect(withLowPriority.fit.strategy).toBe('trimmed');
    expect(withLowPriority.fit.droppedBlocks).toEqual(expect.arrayContaining(['lessons', 'low_priority_blocks']));
    expect(withLowPriority.prompt).not.toContain('LLLL');
  });

  it('returns unfit when no strategy fits', () => {
    const result = fitSeatContent({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      kind: 'analyst',
      systemInstruction: 'rules',
      prompt: 'x'.repeat(20_000),
    });
    expect(result.fits).toBe(false);
    expect(result.fit.strategy).toBe('unfit');
    expect(result.unfitReason).toContain('content_unfit_for_model');
  });

  it('keeps a valid page plan on a large primary with a small Groq fallback and a task over 8,965 chars', () => {
    const fixture = buildSlate(4);
    const headers = parseGameHeaders(fixture.board);
    const entries = fixture.entries.map((entry) => ({
      ...entry,
      fundamentals: `${entry.fundamentals} ${'detail '.repeat(1400)}`,
    }));
    const task = `Task: analyze this full slate. ${'t'.repeat(9100)}`;
    const providers = [
      { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
    ];
    expect(task.length).toBeGreaterThan(8965);
    const primaryBounds = getSeatFitBounds('gemini', 'gemini-3.5-flash-lite', 'analyst');
    expect(primaryBounds.maxPromptChars).toBeGreaterThan(getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst').maxPromptChars);
    expect(resolveSeatChainFitBounds(providers, 'analyst')?.maxPromptChars).toBe(primaryBounds.maxPromptChars);
    const result = fitSeatContent({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      kind: 'analyst',
      providers,
      systemInstruction: 'rules',
      prompt: 'x'.repeat(35_000),
      paging: {
        headers,
        entries,
        pagedSystemInstruction: 'rules ',
        maxGamesPerPage: 10,
        composePrompt: (page) => `${task}\nPart ${page.index + 1}/${page.total}\n${page.headersText}\n${page.dossierText}`,
      },
    });
    expect(result.fits).toBe(true);
    expect(result.fit.strategy).toBe('paged');
    expect(result.pages.length).toBeGreaterThanOrEqual(1);
    expect(result.pages.flatMap((page) => page.eventIds)).toEqual(fixture.eventIds);
    for (const page of result.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, primaryBounds)).toBe(true);
      expect(page.systemInstruction.length + page.prompt.length).toBeLessThanOrEqual(primaryBounds.maxPromptChars);
      expect(page.prompt).toContain(task);
      expect(page.systemInstruction.length + page.prompt.length).toBeGreaterThan(getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst').maxPromptChars);
    }
  });

  it('still fits pages to a genuinely small primary profile', () => {
    const fixture = buildSlate(4);
    const headers = parseGameHeaders(fixture.board);
    const providers = [
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
      { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    ];
    const primaryBounds = getSeatFitBounds('groq', 'openai/gpt-oss-120b', 'analyst');
    expect(resolveSeatChainFitBounds(providers, 'analyst')?.maxPromptChars).toBe(primaryBounds.maxPromptChars);
    const result = fitSeatContent({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      kind: 'analyst',
      providers,
      systemInstruction: 'rules',
      prompt: 'x'.repeat(20_000),
      paging: {
        headers,
        entries: fixture.entries,
        pagedSystemInstruction: 'rules ',
        maxGamesPerPage: 10,
        composePrompt: (page) => `Part ${page.index + 1}/${page.total}\n${page.headersText}\n${page.dossierText}`,
      },
    });
    expect(result.fits).toBe(true);
    expect(result.fit.strategy).toBe('paged');
    expect(result.pages.length).toBeGreaterThanOrEqual(1);
    expect(result.pages.flatMap((page) => page.eventIds)).toEqual(fixture.eventIds);
    for (const page of result.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, primaryBounds)).toBe(true);
      expect(page.systemInstruction.length + page.prompt.length).toBeLessThanOrEqual(primaryBounds.maxPromptChars);
    }
  });
});

describe('promptFitPolicy planFullSlatePages direct coverage', () => {
  it('pages slate with the per-page game cap and keeps board order', () => {
    const fixture = buildSlate(8);
    const headers = parseGameHeaders(fixture.board);
    const plan = planFullSlatePages({
      headers,
      entries: fixture.entries,
      systemInstruction: 'Rules '.repeat(20),
      maxPromptChars: 40_000,
      maxPages: 10,
      maxGamesPerPage: 7,
      preserveFullFields: true,
      composePrompt: pageComposer,
    });
    expect(plan).not.toBeNull();
    expect(plan!.pages.length).toBe(2);
    expect(plan!.pages.flatMap((page) => page.eventIds)).toEqual(fixture.eventIds);
    expect(plan!.pages.every((page) => page.eventIds.length <= 7)).toBe(true);
    expect(plan!.fullHeadersText).toContain(fixture.eventIds[0]);
  });

  it('returns null when one game cannot fit the prompt cap', () => {
    const fixture = buildSlate(1);
    const headers = parseGameHeaders(fixture.board);
    const plan = planFullSlatePages({
      headers,
      entries: fixture.entries,
      systemInstruction: 'Rules '.repeat(100),
      maxPromptChars: 120,
      composePrompt: pageComposer,
    });
    expect(plan).toBeNull();
  });
});

describe('promptFitPolicy critic selector and manager fit helpers', () => {
  it('keeps critic candidate, relax, and system order', () => {
    const calls: string[] = [];
    const selected = selectCriticPagePlan({
      candidates: ['a', 'b'],
      systemCandidates: () => ['s1', 's2'],
      relaxFlags: [false, true],
      attempt: (candidate, system, relax) => {
        calls.push(`${candidate}:${system}:${String(relax)}`);
        return candidate === 'b' && system === 's2' && relax ? { ok: true } : null;
      },
    });
    expect(calls).toEqual([
      'a:s1:false', 'a:s2:false', 'a:s1:true', 'a:s2:true',
      'b:s1:false', 'b:s2:false', 'b:s1:true', 'b:s2:true',
    ]);
    expect(selected).toMatchObject({ candidate: 'b', systemInstruction: 's2', relaxTotalTokens: true });
    expect(selectCriticPagePlan({
      candidates: ['a'],
      systemCandidates: () => ['s1'],
      attempt: () => null,
    })).toBeNull();
  });

  it('fits manager betting prompt to the cap with evidence blocks', () => {
    const evidence = `Tool evidence:\nEVENT 1\n${'fact '.repeat(200)}\n\nEVENT 2\n${'fact '.repeat(200)}`;
    const reports = 'Analyst Reports:\n' + 'report '.repeat(200);
    const prompt = `${evidence}\n\n${reports}`;
    const untouched = fitManagerBettingPromptToCap({
      prompt,
      promptCap: 100_000,
      toolEvidenceSection: `${evidence}\n\n`,
      cappedToolEvidence: evidence.replace(/^Tool evidence:\n/, '').trim(),
      evidenceChars: evidence.length,
      evidenceDropped: false,
      cappedCompiledReports: 'report '.repeat(200),
      reportsLabel: 'Analyst Reports:',
      useMorningBoardPrompt: false,
      onDropSection: () => {},
    });
    expect(untouched.prompt).toBe(prompt);
    expect(untouched.maxChars).toBe(100_000);

    const drops: string[] = [];
    const fitted = fitManagerBettingPromptToCap({
      prompt,
      promptCap: 700,
      toolEvidenceSection: `${evidence}\n\n`,
      cappedToolEvidence: evidence.replace(/^Tool evidence:\n/, '').trim(),
      evidenceChars: evidence.length,
      evidenceDropped: false,
      cappedCompiledReports: 'report '.repeat(200),
      reportsLabel: 'Analyst Reports:',
      useMorningBoardPrompt: false,
      onDropSection: (section) => drops.push(section),
    });
    expect(fitted.prompt.length).toBeLessThanOrEqual(700);
    expect(fitted.evidenceDropped || fitted.evidenceChars > 0).toBe(true);
  });

  it('fits manager lifecycle prompt while keeping retry residual blocks', () => {
    const suffix = '\n\n[Previous Verification Critique & Corrections Required (Attempt 1)]:\n' + 'critique '.repeat(80);
    const allowed = '\n\nALLOWED_PROPOSER_ROWS:\n' + 'R1 | Home -2.5\n'.repeat(20);
    const prompt = `Task:\nCompile.\n\n${'head '.repeat(8000)}${allowed}${suffix}`;
    const drops: string[] = [];
    const fitted = fitManagerLifecyclePrompt({
      prompt,
      pagePrompts: null,
      systemInstruction: 'System '.repeat(100),
      provider: 'groq',
      modelName: 'openai/gpt-oss-120b',
      feedback: true,
      structuredPageDispatch: false,
      onDrop: (message) => drops.push(message),
    });
    expect(fitted.prompt.length).toBeLessThanOrEqual(18_000);
    expect(fitted.prompt).toContain('[context trimmed]');
    expect(fitted.prompt).toContain('[Previous Verification Critique');
    expect(drops.length).toBeGreaterThan(0);
  });
});
