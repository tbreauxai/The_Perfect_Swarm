import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProviderRegistry } from '../../src/swarm/providers/registry.ts';
import { globalProviderLimiter } from '../../src/swarm/providers/limiter.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from '../../src/swarm/loadBalancer.ts';
import { adaptShadowSnapshot } from './adapter.ts';
import {
  loadLessonsDocument,
  parseLessonsMarkdown,
  renderLessonsPromptBlock,
} from './lessons.ts';
import { runShadowSwarm } from './run.ts';
import { enforceManagerContract } from './contracts.ts';
import {
  fitCalibration,
  hydrateFromOutcomeRecords,
  observationsForApp,
  PROBABILITY_CALIBRATION_VERSION,
} from '../../src/swarm/feedback/probabilityCalibration.ts';
import { QdrantLearningStore } from '../../src/swarm/learning-persistence.ts';
import { SwarmKnowledgeRepository } from '../../src/swarm/feedback/knowledgeRepository.ts';
import {
  assertPickNotLocked,
  buildLockedPick,
  buildRowCatalog,
  dateDirFor,
  lockDailyPick,
  pickPathFor,
  type ShadowLockedPick,
  type ShadowPickLeg,
} from './daily.ts';
import { gradeDailyPick, gradeLockedPick, gradePathFor, type ShadowGrade } from './grade.ts';
import { auditDailyPick, auditPathFor } from './audit.ts';

const DATE = '2026-12-17';
const LOCK_NOW = new Date(`${DATE}T12:00:00.000Z`);
const RUN_SLATE = DATE;
const DATA3 = [
  '=== COMPACT SLATE ===',
  'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | commence=2026-12-17T19:00:00.000Z | sp -2.5 | ml -150/+130 | tot 220.5 | rows=R1:SPR CHA -2.5(-110),R2:ML CHA(-150),R3:TOT O 220.5(-110)',
  'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | commence=2026-12-17T19:00:00.000Z | sp -1.5 | ml -120/+100 | tot 47.5 | rows=R4:SPR BUF -1.5(-110),R5:ML BUF(-120),R6:TOT O 47.5(-110)',
  'event_id=nhl-1 | sport=icehockey_nhl | New York Rangers @ Colorado Avalanche | commence=2026-12-17T19:00:00.000Z | sp -1.5 | ml -110/+120 | tot 6.5 | rows=R7:SPR COL -1.5(-110),R8:ML COL(-110),R9:TOT O 6.5(-110)',
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  'CHA 1 OUT 0 Q vs LAC 0 OUT 1 Q | Health Balance: uncertain_questionable',
].join('\n');
const DAILY_DOSSIERS = [
  '',
  '=== GAME DOSSIER: nba-1 ===',
  'Fundamentals: Home (CHA): W-L 7-3 | PF/PA 112.0/108.0 | Net Margin +4.0 | L5: 4-1 | Away (LAC): W-L 5-5 | PF/PA 108.0/112.0 | Net Margin -4.0 | L5: 2-3',
  'Market: SPR CHA -2.5(-110) / LAC +2.5(-110) | ML CHA(-150) / LAC(+130) | TOT O 220.5(-110) / U 220.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-17T11:55:00.000Z',
  'Gaps:',
  '',
  '=== GAME DOSSIER: nfl-1 ===',
  'Fundamentals: Home (BUF): W-L 8-2 | PF/PA 27.0/20.0 | Net Margin +7.0 | L5: 4-1 | Away (KC): W-L 6-4 | PF/PA 22.0/24.0 | Net Margin -2.0 | L5: 3-2',
  'Market: SPR BUF -1.5(-110) / KC +1.5(-110) | ML BUF(-120) / KC(+100) | TOT O 47.5(-110) / U 47.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-17T11:55:00.000Z',
  'Gaps:',
  '',
  '=== GAME DOSSIER: nhl-1 ===',
  'Fundamentals: Home (COL): W-L 9-1 | PF/PA 4.5/2.5 | Net Margin +2.0 | L5: 5-0 | Away (NYR): W-L 5-5 | PF/PA 2.8/3.1 | Net Margin -0.3 | L5: 2-3',
  'Market: SPR COL -1.5(-110) / NYR +1.5(-110) | ML COL(-110) / NYR(+120) | TOT O 6.5(-110) / U 6.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-17T11:55:00.000Z',
  'Gaps:',
].join('\n');
const DAILY_DATA = `${DATA3}${DAILY_DOSSIERS}`;

const AGENTS = [
  { id: 'a1', role: 'Quant Proposer', provider: 'shadow-a1-mock', model: 'mock-a1-model' },
  { id: 'a2', role: 'Market Proposer', provider: 'shadow-a2-mock', model: 'mock-a2-model' },
  { id: 'critic', role: 'Risk Critic', provider: 'shadow-critic-mock', model: 'mock-critic-model' },
  { id: 'manager', role: 'GodView Compiler', provider: 'shadow-manager-mock', model: 'mock-manager-model' },
];

const A1_CARD = {
  seat: 'a1',
  picks: [{ row: 'R1', note: 'home form edge' }],
  parlay: { rows: ['R1', 'R4', 'R7'], targetFit: 'in' },
  edge: 2.4,
  key_risk: 'late line move',
  confidence: 0.61,
  status: 'ok',
};
const A2_CARD = {
  seat: 'a2',
  picks: [{ row: 'R4', note: 'market value' }],
  edge: 1.7,
  key_risk: 'weather',
  confidence: 0.56,
  status: 'ok',
};
const CRITIC_CARD = {
  seat: 'critic',
  verdicts: [
    { row: 'R1', verdict: 'approve', note: 'clean; injury risk' },
    { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
    { row: 'R7', verdict: 'approve', note: 'roster edge; goalie risk' },
  ],
};
const DAILY_MANAGER_CARD = {
  ui_title: 'Shadow 3-leg daily card',
  summary: 'R1 + R4 + R7 per [RULE-001]; fade stale totals.',
  picks: [
    { row: 'R1', reason: 'Home form edge [RULE-001]' },
    { row: 'R4', reason: 'Line value' },
    { row: 'R7', reason: 'Roster health edge' },
  ],
  wageringPass: false,
  winProbability: 0.71,
  criticApproved: true,
  scorecards: [],
  components: [],
  metadata: {
    stakeUnits: 1.5,
    confidence: 0.62,
    dataIgnored: ['referee assignments'],
    missingData: ['weather forecast'],
    nextChanges: ['Capture closing line movement earlier'],
  },
};

function managerCardWithoutWinProbability(): Record<string, any> {
  const { winProbability: _omitted, ...rest } = DAILY_MANAGER_CARD as Record<string, any>;
  return rest;
}

const LESSONS_MD = [
  '# Shadow Analyst Lessons',
  '',
  '## Rules',
  '',
  '### RULE-001: Fade stale totals',
  '- status: validated',
  '- rule: Fade stale totals when line moved 1+ point against the model.',
  '- games: 2',
  '- wins: 1',
  '- losses: 1',
  '- pushes: 0',
  '- applied: 2026-12-15, 2026-12-16',
  '',
  '### RULE-002: Avoid short-rest spreads',
  '- status: candidate',
  '- rule: Avoid backing a short-rest team on a large spread.',
  '- games: 1',
  '- wins: 0',
  '- losses: 1',
  '- pushes: 0',
  '- applied: 2026-12-16',
  '',
  '## Observations',
  '',
  '- [2026-12-16] [OBS-001] High wind totals finished under in two games.',
  '',
  '## Daily Pick Log',
  '',
  '## Daily Audit Log',
].join('\n');

type SeatKey = 'a1' | 'a2' | 'critic' | 'manager';
type Handler = (options: any, callNumber: number) => string | Promise<string>;
interface CapturedCall {
  prompt: string;
  systemInstruction?: string;
  config?: any;
}
const PROVIDERS: Record<SeatKey, string> = {
  a1: 'shadow-a1-mock',
  a2: 'shadow-a2-mock',
  critic: 'shadow-critic-mock',
  manager: 'shadow-manager-mock',
};

let calls: Record<SeatKey, CapturedCall[]>;
let handlers: Record<SeatKey, Handler>;
let tempDirs: string[];

function defaultHandlers(): Record<SeatKey, Handler> {
  return {
    a1: () => JSON.stringify(A1_CARD),
    a2: () => JSON.stringify(A2_CARD),
    critic: () => JSON.stringify(CRITIC_CARD),
    manager: () => JSON.stringify(DAILY_MANAGER_CARD),
  };
}

function registerMocks(): void {
  for (const seat of Object.keys(PROVIDERS) as SeatKey[]) {
    ProviderRegistry.register({
      providerName: PROVIDERS[seat],
      async call(options: any) {
        calls[seat].push({
          prompt: options.prompt,
          systemInstruction: options.systemInstruction,
          config: options.config,
        });
        return handlers[seat](options, calls[seat].length);
      },
    } as any);
  }
}

function makeRawRequest(): Record<string, any> {
  return {
    task: "Analyze today's 3-game slate and build the best 3-leg parlay using only the slate rows.",
    eventIds: ['nba-1', 'nfl-1', 'nhl-1'],
    data: DAILY_DATA,
    scorecardMode: true,
    allowParlay: true,
    allowSameGame: false,
    domain: 'multi-sport',
    settings: {
      agents: AGENTS.map((agent) => ({ ...agent })),
      disableFallback: true,
      forceFullSwarm: true,
    },
  };
}

function runDailySwarm(snapshot: any, options: any = {}) {
  return runShadowSwarm(snapshot, { now: LOCK_NOW, slateDate: RUN_SLATE, ...options });
}

function lockDailyPickForTest(params: Parameters<typeof buildLockedPick>[0]) {
  return buildLockedPick({ now: LOCK_NOW, ...params });
}

async function makeTempDir(prefix = 'shadow-daily-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeTempFile(dir: string, name: string, content: string): Promise<string> {
  const filePath = path.join(dir, name);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  return filePath;
}

function fixtureLeg(rowId: string, pickReason: string): ShadowPickLeg {
  const entry = buildRowCatalog(DATA3).get(rowId);
  if (!entry) throw new Error(`missing fixture row ${rowId}`);
  return { ...entry, pickReason };
}

function fixturePick(date = DATE): ShadowLockedPick {
  const legs = [
    fixtureLeg('R1', 'Home form edge [RULE-001]'),
    fixtureLeg('R4', 'Line value'),
    fixtureLeg('R7', 'Roster health edge'),
  ];
  return {
    tool: 'shadow-swarm-daily-pick',
    pickId: `${date}:snap-daily`,
    date,
    snapshotId: 'snap-daily',
    runId: 'run-daily',
    lockedAt: `${date}T12:00:00.000Z`,
    finalStatus: 'ok',
    status: 'locked',
    reasoning: 'R1 + R4 + R7 per [RULE-001]; fade stale totals.',
    stake: { units: 1.5, source: 'manager' },
    confidence: 0.62,
    confidenceSource: 'manager',
    legs,
    parlay: { legCount: 3, decimalOdds: 6.958, americanOdds: 596 },
    lessonCitations: [
      {
        id: 'RULE-001',
        kind: 'rule',
        text: 'Fade stale totals when line moved 1+ point against the model.',
      },
    ],
    lessonsApplied: [
      {
        id: 'RULE-001',
        kind: 'rule',
        text: 'Fade stale totals when line moved 1+ point against the model.',
      },
    ],
    lessonsHash: null,
    lessonsVersion: null,
    managerReported: {
      dataIgnored: ['referee assignments'],
      missingData: ['weather forecast'],
      nextChanges: ['Capture closing line movement earlier'],
    },
  };
}

function minimalLockReport(
  picks: Array<{ row: string; reason?: string }>,
  runId = 'run-l68'
): any {
  return {
    tool: 'shadow-swarm',
    runId,
    finalStatus: 'ok',
    finalManagerResult: {
      ...DAILY_MANAGER_CARD,
      picks,
      summary: 'L68 test report.',
      metadata: {
        ...DAILY_MANAGER_CARD.metadata,
        dataIgnored: [],
        missingData: [],
        nextChanges: [],
      },
    },
    seats: [],
    lessons: null,
  };
}

async function writePickFixture(dir: string, pick: ShadowLockedPick = fixturePick()): Promise<string> {
  const pickPath = pickPathFor(dir, pick.date);
  await mkdir(path.dirname(pickPath), { recursive: true });
  await writeFile(pickPath, `${JSON.stringify(pick, null, 2)}\n`, 'utf8');
  return pickPath;
}

const COMPLETED_OUTCOMES = {
  asOf: '2026-12-18T03:00:00Z',
  events: {
    'nba-1': {
      completed: true,
      homeTeam: 'Charlotte Hornets',
      awayTeam: 'LA Clippers',
      homeScore: 112,
      awayScore: 108,
      closingOdds: { R1: -105 },
      closingOddsOther: { R1: -115 },
    },
    'nfl-1': {
      completed: true,
      homeTeam: 'Buffalo Bills',
      awayTeam: 'Kansas City Chiefs',
      homeScore: 27,
      awayScore: 20,
      closingOdds: { R4: -115 },
      closingOddsOther: { R4: -105 },
    },
    'nhl-1': {
      completed: true,
      homeTeam: 'Colorado Avalanche',
      awayTeam: 'New York Rangers',
      homeScore: 4,
      awayScore: 2,
      closingOdds: { R7: -108 },
      closingOddsOther: { R7: -112 },
    },
  },
};

const PENDING_OUTCOMES = {
  asOf: '2026-12-18T00:05:00Z',
  events: {
    'nba-1': COMPLETED_OUTCOMES.events['nba-1'],
    'nfl-1': COMPLETED_OUTCOMES.events['nfl-1'],
    'nhl-1': {
      completed: false,
      homeTeam: 'Colorado Avalanche',
      awayTeam: 'New York Rangers',
      closingOdds: { R7: -108 },
      closingOddsOther: { R7: -112 },
    },
  },
};

beforeEach(() => {
  calls = { a1: [], a2: [], critic: [], manager: [] };
  handlers = defaultHandlers();
  tempDirs = [];
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.stubEnv('OPENROUTER_API_KEY', '');
  vi.stubEnv('MISTRAL_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
  vi.stubEnv('CLOUDFLARE_WORKERS_AI_TOKEN', '');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
  vi.stubEnv('CF_ACCOUNT_ID', '');
  vi.stubEnv('JUDGMENT_SCHEMA_V2', '');
  globalProviderLimiter.reset();
  globalTokenBudgetManager.reset();
  globalSpecialistProfiler.reset();
  globalNodeCapacityManager.reset();
  registerMocks();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('lessons input and prompt inclusion', () => {
  it('parses structured rules, generic rules, observations, and hashes the lesson set', async () => {
    const dir = await makeTempDir();
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const doc = await loadLessonsDocument(lessonsPath);

    expect(doc.path).toBe(lessonsPath);
    expect(doc.rules).toHaveLength(2);
    expect(doc.rules[0]).toMatchObject({
      id: 'RULE-001',
      title: 'Fade stale totals',
      status: 'validated',
      games: 2,
      wins: 1,
      losses: 1,
      pushes: 0,
      structured: true,
    });
    expect(doc.rules[0]!.applied).toEqual(['2026-12-15', '2026-12-16']);
    expect(doc.rules[0]!.text).toContain('Fade stale totals');
    expect(doc.rules[1]).toMatchObject({ id: 'RULE-002', status: 'candidate', games: 1, losses: 1 });
    expect(doc.observations).toHaveLength(1);
    expect(doc.observations[0]).toMatchObject({
      id: 'OBS-001',
      date: '2026-12-16',
      text: 'High wind totals finished under in two games.',
    });
    expect(doc.hash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(doc.version).toHaveLength(12);

    const generic = parseLessonsMarkdown(
      '# Lessons\n\n## Rules\n- RULE-GEN: Fade bad teams\n\n## Observations\n- [2026-12-16] Wind under.\n'
    );
    expect(generic.rules[0]).toMatchObject({ id: 'RULE-GEN', text: 'Fade bad teams', structured: false });
    expect(generic.observations[0]).toMatchObject({
      id: 'OBS-001',
      date: '2026-12-16',
      text: 'Wind under.',
    });

    const block = renderLessonsPromptBlock(doc);
    expect(block).toContain('[RULE-001]');
    expect(block).toContain('2G 1-1-0');
    expect(block).toContain('Fade stale totals when line moved');
    expect(block).toContain('[OBS-001]');
  });

  it('includes lessons in a1, a2, and manager prompts and records applied rules/hash in run JSON', async () => {
    const dir = await makeTempDir();
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const lessons = await loadLessonsDocument(lessonsPath);
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runDailySwarm(snapshot, { lessons, runId: 'run-lessons' });

    expect(report.finalStatus).toBe('ok');
    for (const seat of ['a1', 'a2', 'manager'] as const) {
      const prompt = calls[seat][0]!.prompt;
      expect(prompt).toContain('Jarvis Shadow Lessons');
      expect(prompt).toContain(`version ${lessons.version}`);
      expect(prompt).toContain('[RULE-001]');
      expect(prompt).toContain('Fade stale totals when line moved 1+ point against the model.');
      expect(prompt).toContain('[OBS-001]');
      expect(prompt).toContain('Cite applicable ids');
    }
    expect(calls.critic[0]!.prompt).not.toContain('Jarvis Shadow Lessons');

    expect(report.lessons).toMatchObject({
      path: lessonsPath,
      provided: true,
      hash: lessons.hash,
      version: lessons.version,
      ruleCount: 2,
      observationCount: 1,
      promptSeats: ['a1', 'a2', 'manager'],
    });
    expect(report.lessons.rulesApplied.map((rule) => rule.id)).toEqual(['RULE-001', 'RULE-002']);
    expect(report.lessons.rulesApplied[0]).toMatchObject({ games: 2, wins: 1, losses: 1 });
    expect(report.lessons.observationsApplied.map((obs) => obs.id)).toEqual(['OBS-001']);

    const noLessonsReport = await runDailySwarm(adaptShadowSnapshot(makeRawRequest()), { runId: 'run-no-lessons' });
    expect(noLessonsReport.lessons.provided).toBe(false);
    expect(noLessonsReport.lessons.hash).toBeNull();
    expect(noLessonsReport.lessons.rulesApplied).toEqual([]);
  });

  it('L64: renders only active rules and excludes inactive, killed, and demo rules', () => {
    const ruleBlock = (id: string, status: string) =>
      [
        `### ${id}: ${status} rule`,
        `- status: ${status}`,
        `- rule: ${status} rule text.`,
        '- games: 1',
        '- wins: 0',
        '- losses: 1',
        '- pushes: 0',
        '- applied: 2026-12-16',
        '',
      ].join('\n');
    const doc = parseLessonsMarkdown(
      [
        '# Shadow Analyst Lessons',
        '',
        '## Rules',
        '',
        ruleBlock('RULE-ACTIVE', 'active'),
        ruleBlock('RULE-VALIDATED', 'validated'),
        ruleBlock('RULE-CANDIDATE', 'candidate'),
        ruleBlock('RULE-INACTIVE', 'inactive'),
        ruleBlock('RULE-KILLED', 'killed'),
        ruleBlock('RULE-DEMO', 'demo'),
        '## Observations',
        '',
        '- [2026-12-16] [OBS-001] Active observation.',
        '',
      ].join('\n')
    );
    const block = renderLessonsPromptBlock(doc);
    expect(block).toContain('[RULE-ACTIVE]');
    expect(block).toContain('[RULE-VALIDATED]');
    expect(block).toContain('[RULE-CANDIDATE]');
    expect(block).not.toContain('[RULE-INACTIVE]');
    expect(block).not.toContain('[RULE-KILLED]');
    expect(block).not.toContain('[RULE-DEMO]');
    expect(block).toContain('[OBS-001]');
    const inactiveOnly = parseLessonsMarkdown(['## Rules', '', ruleBlock('RULE-KILLED', 'killed')].join('\n'));
    expect(renderLessonsPromptBlock(inactiveOnly)).toBe('');
  });

  it('L64: caps rendered lessons at 12, orders newest applied/updated first then id, and notes omitted count', () => {
    const dates: Record<number, string> = {
      1: '2026-12-01',
      2: '2026-12-14',
      3: '2026-12-02',
      4: '2026-12-14',
      5: '2026-12-12',
      6: '2026-12-15',
      7: '2026-12-03',
      8: '2026-12-11',
      9: '2026-12-13',
      10: '2026-12-04',
      11: '2026-12-05',
      12: '2026-12-06',
      13: '2026-12-07',
      14: '2026-12-08',
    };
    const rulesMarkdown = ['# Shadow Analyst Lessons', '', '## Rules', ''];
    for (let i = 14; i >= 1; i -= 1) {
      const id = `RULE-${String(i).padStart(3, '0')}`;
      rulesMarkdown.push(
        `### ${id}: Rule ${i}`,
        '- status: active',
        `- rule: Rule text ${i}.`,
        '- games: 0',
        '- wins: 0',
        '- losses: 0',
        '- pushes: 0',
        `- applied: ${dates[i]}`,
        ''
      );
    }
    const doc = parseLessonsMarkdown(rulesMarkdown.join('\n'));
    const block = renderLessonsPromptBlock(doc);
    const renderedIds = Array.from(block.matchAll(/^- \[(RULE-\d+)\]/gm), (m) => m[1]);
    expect(renderedIds).toEqual([
      'RULE-006',
      'RULE-002',
      'RULE-004',
      'RULE-009',
      'RULE-005',
      'RULE-008',
      'RULE-014',
      'RULE-013',
      'RULE-012',
      'RULE-011',
      'RULE-010',
      'RULE-007',
    ]);
    expect(block).not.toContain('[RULE-001]');
    expect(block).not.toContain('[RULE-003]');
    expect(block).toContain('2 more lessons omitted');
    expect(renderLessonsPromptBlock(doc)).toBe(block);

    const updatedDoc = parseLessonsMarkdown(
      [
        '## Rules',
        '',
        '### RULE-OLD: Old rule',
        '- status: active',
        '- rule: Old rule text.',
        '- applied: 2026-12-10',
        '',
        '### RULE-NEW: New rule',
        '- status: active',
        '- rule: New rule text.',
        '- updated: 2026-12-17',
        '',
      ].join('\n')
    );
    const updatedBlock = renderLessonsPromptBlock(updatedDoc);
    expect(Array.from(updatedBlock.matchAll(/^- \[(RULE-[^\]]+)\]/gm), (m) => m[1])).toEqual([
      'RULE-NEW',
      'RULE-OLD',
    ]);
  });
});

describe('daily pick lock', () => {
  it('locks exactly one 3-leg parlay with odds/line, stake, confidence, citations, and updates the lessons log', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const lessons = await loadLessonsDocument(lessonsPath);
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runDailySwarm(snapshot, { lessons, runId: 'run-pick' });

    const pick = lockDailyPickForTest({
      report,
      snapshot,
      date: DATE,
      lessons,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });

    expect(pick.status).toBe('locked');
    expect(pick.legs).toHaveLength(3);
    expect(pick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4', 'R7']);
    expect(pick.legs.map((leg) => leg.eventId)).toEqual(['nba-1', 'nfl-1', 'nhl-1']);
    expect(pick.legs[0]).toMatchObject({
      optionText: 'SPR CHA -2.5(-110)',
      market: 'SPR',
      selection: 'CHA',
      line: -2.5,
      oddsAmerican: -110,
    });
    expect(pick.legs[0]!.oddsDecimal).toBeCloseTo(1.9091, 4);
    expect(pick.legs[1]).toMatchObject({ optionText: 'SPR BUF -1.5(-110)', line: -1.5, oddsAmerican: -110 });
    expect(pick.legs[2]).toMatchObject({ optionText: 'SPR COL -1.5(-110)', line: -1.5, oddsAmerican: -110 });
    expect(pick.parlay.legCount).toBe(3);
    expect(pick.parlay.decimalOdds).toBeCloseTo(6.958, 2);
    expect(pick.parlay.americanOdds).toBeGreaterThan(500);
    expect(pick.stake).toEqual({ units: 1.5, source: 'manager' });
    expect(pick.confidence).toBe(0.62);
    expect(pick.confidenceSource).toBe('manager');
    expect(pick.winProbability).toBe(0.71);
    expect(pick.winProbabilitySource).toBe('manager.winProbability');
    expect(pick.reasoning).toContain('[RULE-001]');
    expect(pick.lessonCitations.map((c) => c.id)).toEqual(['RULE-001']);
    expect(pick.lessonsHash).toBe(lessons.hash);
    expect(pick.lessonsVersion).toBe(lessons.version);
    expect(pick.lessonsApplied.map((l) => l.id)).toEqual(['RULE-001']);

    const { pickPath, logPath } = await lockDailyPick({
      runsDir,
      date: DATE,
      pick,
      lessonsPath,
    });
    expect(pickPath).toBe(path.join(runsDir, DATE, 'pick.json'));
    expect(logPath).toBe(path.resolve(lessonsPath));
    const saved = JSON.parse(await readFile(pickPath, 'utf8'));
    expect(saved).toEqual(pick);
    const lessonsAfter = await readFile(lessonsPath, 'utf8');
    expect(lessonsAfter).toContain('## Daily Pick Log');
    expect(lessonsAfter).toContain(`<!-- SHADOW-PICK:${DATE}:START -->`);
    expect(lessonsAfter).toContain('LOCKED');
    expect(lessonsAfter).toContain('R1 SPR CHA -2.5(-110)');
    expect(lessonsAfter).toContain('lessons: RULE-001');
    expect(lessonsAfter).toContain('stake: 1.5u');
    expect(lessonsAfter).toContain('confidence: 0.62');
    expect(lessonsAfter).toContain('winProbability: 0.71');

    // Locked pick is never overwritten.
    const before = await readFile(pickPath, 'utf8');
    await expect(
      lockDailyPick({
        runsDir,
        date: DATE,
        pick: { ...pick, reasoning: 'Hindsight edit attempt' },
        lessonsPath,
      })
    ).rejects.toThrow(/refusing to overwrite/i);
    expect(await readFile(pickPath, 'utf8')).toBe(before);
    await expect(assertPickNotLocked(runsDir, DATE)).rejects.toThrow(/refusing to overwrite/i);
  });

  it('L67: records explicit manager win probability without deriving it from confidence', async () => {
    const dir = await makeTempDir();
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const lessons = await loadLessonsDocument(lessonsPath);
    const snapshot = adaptShadowSnapshot(makeRawRequest());

    handlers.manager = () =>
      JSON.stringify({
        ...managerCardWithoutWinProbability(),
        metadata: { ...DAILY_MANAGER_CARD.metadata, winProbability: 0.71 },
      });
    const reportWithProbability = await runDailySwarm(snapshot, { lessons, runId: 'run-pick-prob' });
    const pickWithProbability = lockDailyPickForTest({
      report: reportWithProbability,
      snapshot,
      date: DATE,
      lessons,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });
    expect(pickWithProbability.status).toBe('locked');
    expect(pickWithProbability.confidence).toBe(0.62);
    expect(pickWithProbability.winProbability).toBe(0.71);
    expect(pickWithProbability.winProbabilitySource).toBe('manager.metadata.winProbability');

    handlers.manager = () => JSON.stringify(managerCardWithoutWinProbability());
    const reportConfidenceOnly = await runDailySwarm(snapshot, { lessons, runId: 'run-pick-confidence' });
    const pickConfidenceOnly = lockDailyPickForTest({
      report: reportConfidenceOnly,
      snapshot,
      date: DATE,
      lessons,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });
    expect(pickConfidenceOnly.status).toBe('no_play');
    expect(pickConfidenceOnly.noPlayReason).toMatch(/^win_probability_missing\b/);
    expect(pickConfidenceOnly.confidence).toBe(0);
    expect(pickConfidenceOnly.winProbability).toBeNull();
    expect(pickConfidenceOnly.winProbabilitySource).toBeNull();
  });

  it('calibrates the Manager parlay probability once and records raw, calibrated, version and sample size in report and pick', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const fit = fitCalibration(
      Array.from({ length: 20 }, (_, index) => ({
        workflowId: `cal-shadow-${index}`,
        appId: 'duelodds',
        predictedProbability: 0.66,
        outcome: 0 as const,
        sportKey: 'baseball_mlb',
        gradedAt: '2026-12-01T00:00:00Z',
      }))
    );
    const managerWithProbability = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        winProbability: 0.71,
      });

    handlers.manager = managerWithProbability;
    const unavailableReport = await runDailySwarm(snapshot, {
      lessons: null,
      runId: 'run-cal-unavailable',
      calibrationFit: null,
    });
    const managerPrompt = `${calls.manager.at(-1)?.systemInstruction || ''}\n${calls.manager.at(-1)?.prompt || ''}`;
    expect(managerPrompt).toContain('winProbability');
    expect(managerPrompt).toContain('0 to 1');
    expect(managerPrompt).toMatch(/honest estimate/i);
    const unavailablePick = lockDailyPickForTest({ report: unavailableReport, snapshot, date: DATE, lessons: null });
    expect(unavailableReport.probabilityCalibration).toMatchObject({
      rawProbability: 0.71,
      calibratedProbability: 0.71,
      calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
      sampleSize: 0,
      status: 'calibration_unavailable',
      reason: 'calibration_state_missing',
    });
    expect(unavailablePick.winProbability).toBe(0.71);
    expect(unavailablePick.probabilityCalibration).toEqual(unavailableReport.probabilityCalibration);

    handlers.manager = managerWithProbability;
    const calibratedReport = await runDailySwarm(snapshot, {
      lessons: null,
      runId: 'run-cal-applied',
      calibrationFit: fit,
    });
    const calibratedPick = lockDailyPickForTest({ report: calibratedReport, snapshot, date: DATE, lessons: null });
    const provenance = calibratedReport.probabilityCalibration!;
    expect(provenance.status).toBe('calibrated');
    expect(provenance.rawProbability).toBe(0.71);
    expect(provenance.calibrationVersion).toBe(PROBABILITY_CALIBRATION_VERSION);
    expect(provenance.sampleSize).toBe(20);
    expect(provenance.calibratedProbability).toBeLessThan(0.71);
    expect(provenance.reason).toBeUndefined();
    expect(calibratedPick.winProbability).toBe(provenance.calibratedProbability);
    expect(calibratedPick.probabilityCalibration).toEqual(provenance);
    expect((calibratedReport.finalManagerResult as any).metadata.probabilityCalibration).toEqual(provenance);
    expect((calibratedReport.finalManagerResult as any).winProbability).toBe(provenance.calibratedProbability);
    expect(calibratedPick.legs.map((leg) => leg.rowId)).toEqual(unavailablePick.legs.map((leg) => leg.rowId));
    expect(calibratedPick.stake).toEqual(unavailablePick.stake);
    expect(calibratedPick.parlay).toEqual(unavailablePick.parlay);
    expect(calibratedReport.consensus?.managerSelectedLegCount).toBe(3);
  });

  it('fails the lock with win_probability_missing and keeps provenance when the Manager omits winProbability', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    handlers.manager = () => JSON.stringify({ ...DAILY_MANAGER_CARD, winProbability: 0.71 });
    const baselineReport = await runDailySwarm(snapshot, { lessons: null, runId: 'run-prob-baseline', calibrationFit: null });
    const baselinePick = lockDailyPickForTest({ report: baselineReport, snapshot, date: DATE, lessons: null });
    expect(baselinePick.status).toBe('locked');

    handlers.manager = () => JSON.stringify(managerCardWithoutWinProbability());
    const missingReport = await runDailySwarm(snapshot, { lessons: null, runId: 'run-prob-missing', calibrationFit: null });
    const missingPick = lockDailyPickForTest({ report: missingReport, snapshot, date: DATE, lessons: null });
    expect(missingReport.finalStatus).toBe('ok');
    expect(missingReport.probabilityCalibration).toMatchObject({
      rawProbability: null,
      calibratedProbability: null,
      calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
      sampleSize: 0,
      status: 'calibration_unavailable',
      reason: 'missing_win_probability',
    });
    expect(missingPick.status).toBe('no_play');
    expect(missingPick.noPlayReason).toMatch(/^win_probability_missing\b/);
    expect(missingPick.noPlayReason).toContain('no stated win probability');
    expect(missingPick.winProbability).toBeNull();
    expect(missingPick.winProbabilitySource).toBeNull();
    expect(missingPick.probabilityCalibration).toEqual(missingReport.probabilityCalibration);
    expect(missingPick.legs).toEqual([]);
    expect(missingPick.stake).toEqual({ units: 0, source: 'default' });
    expect(missingPick.parlay).toEqual({ legCount: 0, decimalOdds: null, americanOdds: null });
    expect(missingPick.runId).toBe('run-prob-missing');
    expect(missingPick.snapshotId).toBe(snapshot.snapshotId);

    const { pickPath, logPath } = await lockDailyPick({ runsDir, date: DATE, pick: missingPick });
    const saved = JSON.parse(await readFile(pickPath, 'utf8'));
    expect(saved).toMatchObject({
      status: 'no_play',
      winProbability: null,
      winProbabilitySource: null,
      probabilityCalibration: missingReport.probabilityCalibration,
      legs: [],
      noPlayReason: missingPick.noPlayReason,
    });
    const log = await readFile(logPath, 'utf8');
    expect(log).toContain('NO_PLAY');
    expect(log).toContain('win_probability_missing');
  });

  it('fails the lock with win_probability_out_of_range without corrupting the pick', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const fit = fitCalibration(
      Array.from({ length: 20 }, (_, index) => ({
        workflowId: `cal-range-${index}`,
        appId: 'duelodds',
        predictedProbability: 0.66,
        outcome: 0 as const,
        sportKey: 'baseball_mlb',
        gradedAt: '2026-12-01T00:00:00Z',
      }))
    );
    handlers.manager = () => JSON.stringify({ ...DAILY_MANAGER_CARD, winProbability: 1.5 });
    const report = await runDailySwarm(snapshot, { lessons: null, runId: 'run-prob-range', calibrationFit: fit });
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(report.finalStatus).toBe('ok');
    expect(report.probabilityCalibration).toMatchObject({
      rawProbability: null,
      calibratedProbability: null,
      calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
      sampleSize: 20,
      status: 'calibration_unavailable',
      reason: 'win_probability_out_of_range',
    });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toMatch(/^win_probability_out_of_range\b/);
    expect(pick.winProbability).toBeNull();
    expect(pick.winProbabilitySource).toBeNull();
    expect(pick.probabilityCalibration).toEqual(report.probabilityCalibration);
    expect(pick.legs).toEqual([]);
    expect(pick.stake.units).toBe(0);
    expect(pick.parlay).toEqual({ legCount: 0, decimalOdds: null, americanOdds: null });
    expect((report.finalManagerResult as any).winProbability).toBeNull();
  });

  it('keeps the raw probability and sample size when calibration state is under-sampled', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const smallFit = fitCalibration(
      Array.from({ length: 2 }, (_, index) => ({
        workflowId: `cal-small-${index}`,
        appId: 'duelodds',
        predictedProbability: 0.66,
        outcome: 0 as const,
        sportKey: 'baseball_mlb',
        gradedAt: '2026-12-01T00:00:00Z',
      }))
    );
    handlers.manager = () => JSON.stringify({ ...DAILY_MANAGER_CARD, winProbability: 0.71 });
    const report = await runDailySwarm(snapshot, { lessons: null, runId: 'run-prob-small', calibrationFit: smallFit });
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(report.probabilityCalibration).toMatchObject({
      rawProbability: 0.71,
      calibratedProbability: 0.71,
      calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
      sampleSize: 2,
      status: 'calibration_unavailable',
      reason: 'calibration_sample_too_small',
    });
    expect(pick.winProbability).toBe(0.71);
    expect(pick.winProbabilitySource).toBe('manager.winProbability');
    expect(pick.probabilityCalibration).toEqual(report.probabilityCalibration);
    expect(pick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4', 'R7']);
  });

  it('does not let a manager-supplied calibration marker supply a win probability or bypass calibration', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const withoutProbability = managerCardWithoutWinProbability();
    handlers.manager = () =>
      JSON.stringify({
        ...withoutProbability,
        metadata: {
          ...withoutProbability.metadata,
          probabilityCalibration: {
            rawProbability: 0.71,
            calibratedProbability: 0.71,
            calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
            sampleSize: 0,
            status: 'calibration_unavailable',
          },
        },
      });
    const markerOnlyReport = await runDailySwarm(snapshot, {
      lessons: null,
      runId: 'run-cal-marker-only',
      calibrationFit: null,
    });
    const markerOnlyPick = lockDailyPickForTest({ report: markerOnlyReport, snapshot, date: DATE, lessons: null });
    expect(markerOnlyReport.probabilityCalibration).toMatchObject({
      rawProbability: null,
      calibratedProbability: null,
      status: 'calibration_unavailable',
      reason: 'missing_win_probability',
    });
    expect(markerOnlyPick.status).toBe('no_play');
    expect(markerOnlyPick.noPlayReason).toMatch(/^win_probability_missing\b/);
    expect(markerOnlyPick.winProbability).toBeNull();
    expect(markerOnlyPick.winProbabilitySource).toBeNull();
    expect(markerOnlyPick.probabilityCalibration).toEqual(markerOnlyReport.probabilityCalibration);
    expect(markerOnlyPick.legs).toEqual([]);

    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        winProbability: 0.71,
        metadata: {
          ...DAILY_MANAGER_CARD.metadata,
          probabilityCalibration: {
            rawProbability: 0.71,
            calibratedProbability: 0.95,
            calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
            sampleSize: 99,
            status: 'calibrated',
          },
        },
      });
    const forgedReport = await runDailySwarm(snapshot, {
      lessons: null,
      runId: 'run-cal-forged-marker',
      calibrationFit: null,
    });
    const forgedPick = lockDailyPickForTest({ report: forgedReport, snapshot, date: DATE, lessons: null });
    expect(forgedReport.probabilityCalibration).toMatchObject({
      rawProbability: 0.71,
      calibratedProbability: 0.71,
      sampleSize: 0,
      status: 'calibration_unavailable',
      reason: 'calibration_state_missing',
    });
    expect(forgedPick.status).toBe('locked');
    expect(forgedPick.winProbability).toBe(0.71);
    expect(forgedPick.probabilityCalibration).toMatchObject({
      status: 'calibration_unavailable',
      reason: 'calibration_state_missing',
    });
  });

  it('treats a second Manager contract calibration call as a no-op', () => {
    const fit = fitCalibration(
      Array.from({ length: 20 }, (_, index) => ({
        workflowId: `cal-twice-${index}`,
        appId: 'duelodds',
        predictedProbability: 0.66,
        outcome: 0 as const,
        sportKey: 'baseball_mlb',
        gradedAt: '2026-12-01T00:00:00Z',
      }))
    );
    const result: any = { ui_title: 'calibration', picks: [], metadata: { winProbability: 0.71 } };
    const params = {
      result,
      rowMap: new Map(),
      approvedRowIds: [],
      criticBlanketVeto: false,
      overlapCount: 0,
      calibrationFit: fit,
    };
    const first = enforceManagerContract(params);
    const firstProbability = result.metadata.winProbability;
    const firstMarker = result.metadata.probabilityCalibration;
    expect(first.probabilityCalibration?.status).toBe('calibrated');
    expect(firstProbability).toBeLessThan(0.71);

    const second = enforceManagerContract(params);
    expect(second.probabilityCalibration).toEqual(first.probabilityCalibration);
    expect(result.metadata.winProbability).toBe(firstProbability);
    expect(result.metadata.probabilityCalibration).toEqual(firstMarker);
  });

  it('fails an incomplete snapshot as an error instead of recording Manager no_play', () => {
    const data = [
      '=== COMPACT SLATE ===',
      'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | rows=R1:SPR CHA -2.5(-110)',
      'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | rows=R4:SPR BUF -1.5(-110)',
      'event_id=nhl-1 | sport=icehockey_nhl | New York Rangers @ Colorado Avalanche | rows=R7:SPR COL -1.5(-110)',
    ].join('\n');
    const rawRequest = makeRawRequest();
    rawRequest.data = data;
    const snapshot = adaptShadowSnapshot(rawRequest);
    const passReport = minimalLockReport([], 'run-incomplete-pass');
    passReport.finalManagerResult = {
      ...passReport.finalManagerResult,
      picks: [],
      wageringPass: true,
      status: 'no_play',
    };
    expect(() =>
      lockDailyPickForTest({
        report: passReport,
        snapshot,
        date: DATE,
        lessons: null,
      }),
    ).toThrow(/incomplete snapshot.*compact_slate_only/i);

    const failedReport = {
      ...minimalLockReport([], 'run-incomplete-fail'),
      finalStatus: 'failed' as const,
      finalManagerResult: null,
    };
    expect(() =>
      lockDailyPickForTest({
        report: failedReport as any,
        snapshot,
        date: DATE,
        lessons: null,
      }),
    ).toThrow(/incomplete snapshot/i);

    const fallbackReport = minimalLockReport(
      [
        { row: 'R1', reason: 'valid row' },
        { row: 'R4', reason: 'valid row' },
        { row: 'R99', reason: 'missing row' },
      ],
      'run-incomplete-fallback'
    );
    expect(() =>
      lockDailyPickForTest({
        report: fallbackReport,
        snapshot,
        date: DATE,
        lessons: null,
      }),
    ).toThrow(/incomplete snapshot.*compact_slate_only/i);
  });

  it('L68: rejects duplicate legs by canonical event id + market + selection without locking', () => {
    const data = [
      '=== COMPACT SLATE ===',
      'event_id=NBA-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | commence=2026-12-17T19:00:00.000Z | rows=R1:SPR CHA -2.5(-110)',
      'event_id= nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | commence=2026-12-17T19:00:00.000Z | rows=R4:SPR  cha -2.5(-110)',
      'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | commence=2026-12-17T19:00:00.000Z | rows=R7:SPR BUF -1.5(-110)',
      '',
      '=== CRITICAL INJURIES & SCRATCHES ===',
      'None reported',
      '',
      '=== GAME DOSSIER: NBA-1 ===',
      'Fundamentals: Home (CHA): W-L 7-3 | L5: 4-1 | Away (LAC): W-L 5-5 | L5: 2-3',
      'Market: SPR CHA -2.5(-110) / LAC +2.5(-110) | as of 2026-12-17T11:55:00.000Z',
      'Gaps:',
      '',
      '=== GAME DOSSIER: nfl-1 ===',
      'Fundamentals: Home (BUF): W-L 8-2 | L5: 4-1 | Away (KC): W-L 6-4 | L5: 3-2',
      'Market: SPR BUF -1.5(-110) / KC +1.5(-110) | as of 2026-12-17T11:55:00.000Z',
      'Gaps:',
    ].join('\n');
    const rawRequest = makeRawRequest();
    rawRequest.data = data;
    rawRequest.eventIds = ['NBA-1', 'nba-1', 'nfl-1'];
    const snapshot = adaptShadowSnapshot(rawRequest);
    const report = minimalLockReport(
      [
        { row: 'R1', reason: 'first copy' },
        { row: 'R4', reason: 'duplicate copy' },
        { row: 'R7', reason: 'third leg' },
      ],
      'run-l68-duplicate'
    );
    const pick = lockDailyPickForTest({
      report,
      snapshot,
      date: DATE,
      lessons: null,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });
    expect(pick.status).toBe('no_play');
    expect(pick.legs).toEqual([]);
    expect(pick.stake.units).toBe(0);
    expect(pick.noPlayReason).toMatch(/duplicate leg/i);
  });

  it('L68: rejects same-event duplicate legs with a duplicate reason', () => {
    const data = [
      '=== COMPACT SLATE ===',
      'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | commence=2026-12-17T19:00:00.000Z | rows=R1:SPR CHA -2.5(-110),R4:SPR CHA -2.5(-110)',
      'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | commence=2026-12-17T19:00:00.000Z | rows=R7:SPR BUF -1.5(-110)',
      '',
      '=== CRITICAL INJURIES & SCRATCHES ===',
      'None reported',
      '',
      '=== GAME DOSSIER: nba-1 ===',
      'Fundamentals: Home (CHA): W-L 7-3 | L5: 4-1 | Away (LAC): W-L 5-5 | L5: 2-3',
      'Market: SPR CHA -2.5(-110) / LAC +2.5(-110) | as of 2026-12-17T11:55:00.000Z',
      'Gaps:',
      '',
      '=== GAME DOSSIER: nfl-1 ===',
      'Fundamentals: Home (BUF): W-L 8-2 | L5: 4-1 | Away (KC): W-L 6-4 | L5: 3-2',
      'Market: SPR BUF -1.5(-110) / KC +1.5(-110) | as of 2026-12-17T11:55:00.000Z',
      'Gaps:',
    ].join('\n');
    const rawRequest = makeRawRequest();
    rawRequest.data = data;
    rawRequest.eventIds = ['nba-1', 'nfl-1'];
    const snapshot = adaptShadowSnapshot(rawRequest);
    const report = minimalLockReport(
      [
        { row: 'R1', reason: 'first copy' },
        { row: 'R4', reason: 'duplicate copy' },
        { row: 'R7', reason: 'third leg' },
      ],
      'run-l68-same-event-duplicate'
    );
    const pick = lockDailyPickForTest({
      report,
      snapshot,
      date: DATE,
      lessons: null,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });
    expect(pick.status).toBe('no_play');
    expect(pick.legs).toEqual([]);
    expect(pick.noPlayReason).toMatch(/duplicate leg/i);
  });

  it('L68: three unique legs still lock unchanged', () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = minimalLockReport(
      [
        { row: 'R1', reason: 'first leg' },
        { row: 'R4', reason: 'second leg' },
        { row: 'R7', reason: 'third leg' },
      ],
      'run-l68-unique'
    );
    const pick = lockDailyPickForTest({
      report,
      snapshot,
      date: DATE,
      lessons: null,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });
    expect(pick.status).toBe('locked');
    expect(pick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4', 'R7']);
    expect(pick.legs).toHaveLength(3);
    expect(pick.parlay.legCount).toBe(3);
  });

  it('locks NO_PLAY when the Critic adds an extra row twice and records the verdict audit', async () => {
    const extraVerdicts = [
      ...CRITIC_CARD.verdicts,
      { row: 'R2', verdict: 'approve', note: 'uncited row' },
    ];
    handlers.a1 = () => JSON.stringify(A1_CARD);
    handlers.a2 = () => JSON.stringify(A2_CARD);
    handlers.critic = () => JSON.stringify({ seat: 'critic', verdicts: extraVerdicts });
    handlers.manager = () => JSON.stringify(DAILY_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runDailySwarm(snapshot, { runId: 'run-critic-extra-row-daily' });

    expect(report.finalStatus).toBe('failed');
    expect(calls.critic).toHaveLength(2);
    expect(calls.manager).toHaveLength(0);
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.violationCodes).toEqual(['UNCITED_ROW']);
    expect(criticSeat.rawVerdicts).toEqual(extraVerdicts);
    expect(criticSeat.attempts).toHaveLength(2);
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(pick.status).toBe('no_play');
    expect(pick.legs).toEqual([]);
    expect(pick.stake.units).toBe(0);
    expect(pick.noPlayReason).toMatch(/seat run ended failed/i);
  });

  it('records a clear no-play instead of inventing legs when the manager does not return 3 valid legs', async () => {
    const dir = await makeTempDir();
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const lessons = await loadLessonsDocument(lessonsPath);
    const snapshot = adaptShadowSnapshot(makeRawRequest());

    // Flag off keeps the legacy 3-leg requirement when only two legs are returned.
    vi.stubEnv('SHADOW_ADAPTIVE_LEG_COUNT', '0');
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: DAILY_MANAGER_CARD.picks.slice(0, 2),
        summary: 'Only two legs qualified.',
      });
    const twoLegReport = await runDailySwarm(snapshot, { lessons, runId: 'run-two-legs' });
    const twoLegPick = lockDailyPickForTest({ report: twoLegReport, snapshot, date: DATE, lessons });
    expect(twoLegPick.status).toBe('no_play');
    expect(twoLegPick.legs).toEqual([]);
    expect(twoLegPick.noPlayReason).toContain('exactly 3 legs');
    expect(twoLegPick.stake.units).toBe(0);

    const runsDir = path.join(dir, 'shadow-runs');
    const { pickPath, logPath } = await lockDailyPick({
      runsDir,
      date: DATE,
      pick: twoLegPick,
      lessonsPath,
    });
    expect(JSON.parse(await readFile(pickPath, 'utf8')).status).toBe('no_play');
    expect(await readFile(logPath, 'utf8')).toContain('NO_PLAY');

    // Repeated event: 3 picks exists, but two are the same game.
    handlers.a1 = () =>
      JSON.stringify({
        ...A1_CARD,
        picks: [
          { row: 'R1', note: 'home form edge' },
          { row: 'R2', note: 'CHA ML price edge' },
        ],
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'clean; injury risk' },
          { row: 'R2', verdict: 'approve', note: 'price edge; price risk' },
          { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
          { row: 'R7', verdict: 'veto', note: 'goalie risk' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: [
          { row: 'R1', reason: 'first' },
          { row: 'R2', reason: 'same event' },
          { row: 'R4', reason: 'second game' },
        ],
        summary: 'Three picks but only two games.',
      });
    const repeatedEventReport = await runDailySwarm(snapshot, { lessons, runId: 'run-repeat-event' });
    const repeatedEventPick = lockDailyPickForTest({
      report: repeatedEventReport,
      snapshot,
      date: DATE,
      lessons,
    });
    expect(repeatedEventPick.status).toBe('no_play');
    expect(repeatedEventPick.legs).toEqual([]);
    expect(repeatedEventPick.noPlayReason).toMatch(/distinct games/i);

    // Unknown row: never invent a leg.
    handlers.a1 = () =>
      JSON.stringify({
        ...A1_CARD,
        picks: [
          { row: 'R1', note: 'home form edge' },
          { row: 'R99', note: 'market anomaly' },
        ],
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'clean; injury risk' },
          { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
          { row: 'R7', verdict: 'approve', note: 'roster edge; goalie risk' },
          { row: 'R99', verdict: 'approve', note: 'price edge; unknown row' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: [
          { row: 'R1', reason: 'ok' },
          { row: 'R4', reason: 'ok' },
          { row: 'R99', reason: 'missing row' },
        ],
      });
    const missingRowReport = await runDailySwarm(snapshot, { lessons, runId: 'run-missing-row' });
    const missingRowPick = lockDailyPickForTest({
      report: missingRowReport,
      snapshot,
      date: DATE,
      lessons,
    });
    expect(missingRowPick.status).toBe('no_play');
    expect(missingRowPick.legs).toEqual([]);
    expect(missingRowPick.noPlayReason).toContain('R99');
  });
});

describe('grading', () => {
  it('grades pending late legs and retries after the event completes without touching the locked pick', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const pick = fixturePick();
    const pickPath = await writePickFixture(runsDir, pick);
    const pickBefore = await readFile(pickPath, 'utf8');

    const pendingOutcomesPath = await writeTempFile(dir, 'outcomes-midnight.json', JSON.stringify(PENDING_OUTCOMES));
    const first = await gradeDailyPick({
      pickPath,
      outcomesPath: pendingOutcomesPath,
      now: new Date('2026-12-18T00:05:00.000Z'),
    });
    expect(first.gradePath).toBe(gradePathFor(pickPath));
    expect(first.grade.parlayResult).toBe('pending');
    expect(first.grade.legs.map((leg) => leg.result)).toEqual(['win', 'win', 'pending']);
    expect(first.grade.legs[2]).toMatchObject({ rowId: 'R7', basis: 'pending', reason: 'event_not_completed' });
    expect(first.grade.pendingLegs).toEqual(['R7']);
    expect(first.grade.pendingEventIds).toEqual(['nhl-1']);
    expect(first.grade.attempts).toBe(1);
    expect(first.grade.parlay).toMatchObject({ wins: 2, losses: 0, pending: 1, decidedLegs: 2 });
    expect(first.grade.legs[0]).toMatchObject({
      result: 'win',
      basis: 'event_score',
      closingOddsAmerican: -105,
    });
    expect(first.grade.legs[0]!.clvProbability).not.toBeNull();

    const completedOutcomesPath = await writeTempFile(dir, 'outcomes-3am.json', JSON.stringify(COMPLETED_OUTCOMES));
    const second = await gradeDailyPick({
      pickPath,
      outcomesPath: completedOutcomesPath,
      retryPending: true,
      now: new Date('2026-12-18T03:00:00.000Z'),
    });
    expect(second.grade.parlayResult).toBe('win');
    expect(second.grade.legs.map((leg) => leg.result)).toEqual(['win', 'win', 'win']);
    expect(second.grade.pendingLegs).toEqual([]);
    expect(second.grade.pendingEventIds).toEqual([]);
    expect(second.grade.attempts).toBe(2);
    expect(second.grade.retryPending).toBe(true);
    expect(second.grade.firstGradedAt).toBe('2026-12-18T00:05:00.000Z');
    expect(JSON.parse(await readFile(first.gradePath, 'utf8')).parlayResult).toBe('win');
    expect(await readFile(pickPath, 'utf8')).toBe(pickBefore);
  });

  it('writes a settled shadow grade to the learning outcome store and feeds calibration observations', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const appId = 'shadow-grade-app';
    const pick = {
      ...fixturePick(),
      winProbability: 0.71,
      winProbabilitySource: 'manager.winProbability',
    };
    const pickPath = await writePickFixture(runsDir, pick);
    const outcomesPath = await writeTempFile(dir, 'outcomes-win.json', JSON.stringify(COMPLETED_OUTCOMES));
    const points = new Map<string, { id: string; payload: Record<string, any> }>();
    const fakeQdrant = {
      getCollections: async () => ({ collections: [{ name: 'swarm_learning' }] }),
      createCollection: async () => {},
      createPayloadIndex: async () => {},
      upsert: async (_collection: string, body: { points: Array<{ id: string; payload: Record<string, any> }> }) => {
        for (const point of body.points) {
          points.set(String(point.id), { id: String(point.id), payload: point.payload });
        }
      },
      scroll: async () => ({ points: [], next_page_offset: null }),
      retrieve: async () => [],
      delete: async () => {},
    };
    const store = new QdrantLearningStore({ client: fakeQdrant as any, debounceMs: 0 });
    const repository = new SwarmKnowledgeRepository();
    const graded = await gradeDailyPick({
      pickPath,
      outcomesPath,
      now: new Date('2026-12-18T03:00:00.000Z'),
      feedback: { appId, repository, learningStore: store },
    });
    expect(graded.grade.parlayResult).toBe('win');
    const workflowId = `shadow-swarm:${pick.pickId}`;
    expect(graded.outcomeRecord).toMatchObject({
      appId,
      workflowId,
      source: 'shadow-swarm',
      outcome: 'win',
      probabilityOutcome: 'win',
      predictedProbability: 0.71,
      feedbackProcessed: true,
      metrics: { accuracyScore: 1 },
    });
    const stored = repository.queryOutcomes({ appId });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.id).toBe(`shadow-outcome:${appId}:${pick.pickId}`);
    const persisted = [...points.values()].map((point) => point.payload);
    expect(persisted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'outcome',
          appId,
          workflowId,
          data: expect.objectContaining({ outcome: 'win', predictedProbability: 0.71 }),
        }),
      ])
    );
    hydrateFromOutcomeRecords(appId, stored as any);
    const observation = observationsForApp(appId).find((row) => row.workflowId === workflowId);
    expect(observation).toMatchObject({
      appId,
      workflowId,
      predictedProbability: 0.71,
      outcome: 1,
    });
  });

  it('grades win/loss/push/pending from explicit leg results and event scores', () => {
    const pick = fixturePick();

    const allScores = gradeLockedPick({ pick, outcomes: COMPLETED_OUTCOMES });
    expect(allScores.parlayResult).toBe('win');
    expect(allScores.legs.map((leg) => leg.result)).toEqual(['win', 'win', 'win']);
    expect(allScores.legs[2]).toMatchObject({ rowId: 'R7', reason: 'spread margin 0.5' });

    const losing = gradeLockedPick({
      pick,
      outcomes: {
        events: {
          ...COMPLETED_OUTCOMES.events,
          'nfl-1': {
            ...COMPLETED_OUTCOMES.events['nfl-1'],
            homeScore: 17,
            awayScore: 24,
          },
        },
      },
    });
    expect(losing.parlayResult).toBe('loss');
    expect(losing.legs.map((leg) => leg.result)).toEqual(['win', 'loss', 'win']);

    const explicitLoss = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          R1: { result: 'win' },
          R4: { result: 'loss' },
          R7: { result: 'win' },
        },
      },
    });
    expect(explicitLoss.parlayResult).toBe('loss');
    expect(explicitLoss.legs.map((leg) => leg.basis)).toEqual(['explicit', 'explicit', 'explicit']);

    const mixedPending = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          R1: { result: 'win' },
          R4: { result: 'push' },
          R7: { result: 'pending' },
        },
      },
    });
    expect(mixedPending.parlayResult).toBe('pending');
    expect(mixedPending.legs.map((leg) => leg.result)).toEqual(['win', 'push', 'pending']);
    expect(mixedPending.pendingLegs).toEqual(['R7']);

    const allPush = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          R1: { result: 'push' },
          R4: { result: 'push' },
          R7: { result: 'push' },
        },
      },
    });
    expect(allPush.parlayResult).toBe('push');

    const winWithPush = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          R1: { result: 'win' },
          R4: { result: 'push' },
          R7: { result: 'win' },
        },
      },
    });
    expect(winWithPush.parlayResult).toBe('win');

    const missingEvent = gradeLockedPick({
      pick,
      outcomes: { events: {} },
    });
    expect(missingEvent.parlayResult).toBe('pending');
    expect(missingEvent.legs.every((leg) => leg.reason === 'event_not_found')).toBe(true);
  });
});

describe('audit and lessons updates', () => {
  it('writes structured audit JSON, updates rules/observations/audit log, and never edits the locked pick', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const pick = fixturePick();
    const pickPath = await writePickFixture(runsDir, pick);
    const pickBefore = await readFile(pickPath, 'utf8');

    const lossOutcomes = {
      asOf: '2026-12-18T03:00:00Z',
      legs: {
        R1: { result: 'win', closingOdds: -130, closingOddsOther: 110 },
        R4: { result: 'loss', closingOdds: -130, closingOddsOther: 110 },
        R7: { result: 'win', closingOdds: -130, closingOddsOther: 110 },
      },
    };
    const outcomesPath = await writeTempFile(dir, 'outcomes.json', JSON.stringify(lossOutcomes));
    const graded = await gradeDailyPick({
      pickPath,
      outcomesPath,
      now: new Date('2026-12-18T00:05:00.000Z'),
    });
    expect(graded.grade.parlayResult).toBe('loss');

    const { audit, auditPath, lessonsPath: updatedLessonsPath } = await auditDailyPick({
      pickPath,
      lessonsPath,
      now: new Date('2026-12-18T00:10:00.000Z'),
    });

    expect(auditPath).toBe(auditPathFor(pickPath));
    const savedAudit = JSON.parse(await readFile(auditPath, 'utf8'));
    expect(savedAudit).toMatchObject({
      tool: 'shadow-swarm-audit',
      date: DATE,
      pickId: pick.pickId,
      lockedPickUnmodified: true,
    });
    expect(savedAudit.result.parlayResult).toBe('loss');
    expect(savedAudit.result.legs.map((leg: any) => `${leg.rowId}:${leg.result}`)).toEqual([
      'R1:win',
      'R4:loss',
      'R7:win',
    ]);
    expect(savedAudit.processVsLuck.label).toBe('process_good_result_unlucky');
    expect(savedAudit.clv.available).toBe(true);
    expect(savedAudit.clv.averageClvPercent).toBeCloseTo(3.95, 1);
    expect(savedAudit.dataThatDrovePick.reasoning).toContain('[RULE-001]');
    expect(savedAudit.dataThatDrovePick.legs).toHaveLength(3);
    expect(savedAudit.dataThatDrovePick.citedLessons.map((c: any) => c.id)).toEqual(['RULE-001']);
    expect(savedAudit.dataIgnored).toEqual(['referee assignments']);
    expect(savedAudit.missingData).toEqual(['weather forecast']);
    expect(savedAudit.confidenceBrier).toMatchObject({
      confidence: 0.62,
      winProbability: null,
      winProbabilitySource: null,
      outcomeScore: 0,
      brier: null,
      available: false,
    });
    expect(savedAudit.confidenceBrier.reason).toContain('No explicit calibrated win probability');
    expect(savedAudit.confidenceBrier.note).toContain('Brier unavailable');
    expect(savedAudit.nextChanges).toEqual(
      expect.arrayContaining(['Capture closing line movement earlier', 'Keep process; review variance over more games.'])
    );
    expect(savedAudit.lessonsUpdate.ruleUpdates).toHaveLength(1);
    expect(savedAudit.lessonsUpdate.ruleUpdates[0]).toMatchObject({
      ruleId: 'RULE-001',
      counted: true,
      gamesBefore: 2,
      gamesAfter: 3,
      winsAfter: 1,
      lossesAfter: 2,
      pushesAfter: 0,
    });
    expect(savedAudit.lessonsUpdate.ruleUpdates[0].applied).toContain(DATE);
    expect(savedAudit.lessonsUpdate.unmatchedCitations).toEqual([]);
    expect(savedAudit.lockedPickHash).toBe(audit.lockedPickHash);

    // Locked pick file is untouched by audit.
    expect(await readFile(pickPath, 'utf8')).toBe(pickBefore);

    // Lessons file: rule stats updated in place, observation added separately, readable audit entry added.
    expect(updatedLessonsPath).toBe(path.resolve(lessonsPath));
    const lessonsAfterFirst = await readFile(lessonsPath, 'utf8');
    const parsedAfter = parseLessonsMarkdown(lessonsAfterFirst, lessonsPath);
    const rule = parsedAfter.rules.find((r) => r.id === 'RULE-001')!;
    expect(rule).toMatchObject({ games: 3, wins: 1, losses: 2, pushes: 0 });
    expect(rule.applied).toEqual(['2026-12-15', '2026-12-16', DATE]);
    expect(rule.text).toBe('Fade stale totals when line moved 1+ point against the model.');
    const untouchedRule = parsedAfter.rules.find((r) => r.id === 'RULE-002')!;
    expect(untouchedRule).toMatchObject({ games: 1, wins: 0, losses: 1 });
    const observation = parsedAfter.observations.find((o) => o.id === `OBS-AUDIT-${DATE}`)!;
    expect(observation).toBeTruthy();
    expect(observation.date).toBe(DATE);
    expect(observation.text).toContain('LOSS');
    expect(parsedAfter.rules.some((r) => r.id === `OBS-AUDIT-${DATE}`)).toBe(false);
    expect(lessonsAfterFirst).toContain(`<!-- SHADOW-AUDIT:${DATE}:START -->`);
    expect(lessonsAfterFirst).toContain(`<!-- SHADOW-AUDIT:${DATE}:END -->`);
    expect(lessonsAfterFirst).toContain('### 2026-12-17 — Shadow Daily Audit');
    expect(lessonsAfterFirst).toContain('- Result: loss;');
    expect(lessonsAfterFirst).toContain('- Process vs luck: process_good_result_unlucky');
    expect(lessonsAfterFirst).toContain('- CLV: avg 3.95%');
    expect(lessonsAfterFirst).toContain('- Data that drove pick:');
    expect(lessonsAfterFirst).toContain('- Data ignored: referee assignments');
    expect(lessonsAfterFirst).toContain('- Missing data: weather forecast');
    expect(lessonsAfterFirst).toContain(
      '- Confidence/Brier: Brier unavailable: No explicit calibrated win probability on the pick; confidence is not a win probability. Confidence 0.62; outcome score 0.'
    );
    expect(lessonsAfterFirst).toContain('- Next changes:');
    expect(lessonsAfterFirst).toContain('- Rules applied/cited: RULE-001');

    // Re-audit same date: idempotent (no duplicate observation, audit block, applied date, or W/L increment).
    const second = await auditDailyPick({
      pickPath,
      lessonsPath,
      now: new Date('2026-12-18T00:20:00.000Z'),
    });
    expect(second.audit.lessonsUpdate.ruleUpdates[0]).toMatchObject({
      ruleId: 'RULE-001',
      counted: false,
      gamesBefore: 3,
      gamesAfter: 3,
    });
    const lessonsAfterSecond = await readFile(lessonsPath, 'utf8');
    expect(lessonsAfterSecond).toBe(lessonsAfterFirst);
    expect(lessonsAfterSecond.match(new RegExp(`SHADOW-AUDIT:${DATE}:START`, 'g'))).toHaveLength(1);
    expect(lessonsAfterSecond.match(new RegExp(`OBS-AUDIT-${DATE}`, 'g'))).toHaveLength(1);
    expect(lessonsAfterSecond.match(new RegExp(DATE, 'g'))!.length).toBeGreaterThan(1);
    const parsedSecond = parseLessonsMarkdown(lessonsAfterSecond, lessonsPath);
    expect(parsedSecond.rules.find((r) => r.id === 'RULE-001')).toMatchObject({
      games: 3,
      wins: 1,
      losses: 2,
    });
    expect(parsedSecond.rules.find((r) => r.id === 'RULE-001')!.applied).toEqual([
      '2026-12-15',
      '2026-12-16',
      DATE,
    ]);
    expect(await readFile(pickPath, 'utf8')).toBe(pickBefore);
  });

  it('keeps a pending one-game observation separate until the final audit updates existing rule records once', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const pickPath = await writePickFixture(runsDir, fixturePick());
    const pickBefore = await readFile(pickPath, 'utf8');

    const pendingOutcomesPath = await writeTempFile(dir, 'outcomes-pending.json', JSON.stringify(PENDING_OUTCOMES));
    await gradeDailyPick({
      pickPath,
      outcomesPath: pendingOutcomesPath,
      now: new Date('2026-12-18T00:05:00.000Z'),
    });
    const firstAudit = await auditDailyPick({
      pickPath,
      lessonsPath,
      now: new Date('2026-12-18T00:10:00.000Z'),
    });
    expect(firstAudit.audit.result.parlayResult).toBe('pending');
    expect(firstAudit.audit.processVsLuck.label).toBe('pending');
    expect(firstAudit.audit.confidenceBrier.brier).toBeNull();
    expect(firstAudit.audit.confidenceBrier.available).toBe(false);
    expect(firstAudit.audit.confidenceBrier.reason).toContain('Outcome pending');
    expect(firstAudit.audit.missingData).toEqual(
      expect.arrayContaining(['weather forecast', 'pending outcomes for event(s): nhl-1'])
    );
    expect(firstAudit.audit.lessonsUpdate.ruleUpdates[0]).toMatchObject({
      ruleId: 'RULE-001',
      counted: false,
      gamesBefore: 2,
      gamesAfter: 2,
    });
    const afterPending = await readFile(lessonsPath, 'utf8');
    const pendingParsed = parseLessonsMarkdown(afterPending, lessonsPath);
    expect(pendingParsed.rules.find((r) => r.id === 'RULE-001')).toMatchObject({ games: 2, wins: 1, losses: 1 });
    expect(pendingParsed.observations.find((o) => o.id === `OBS-AUDIT-${DATE}`)!.text).toContain('PENDING');
    expect(pendingParsed.observations.some((o) => /RULE/.test(o.id))).toBe(false);
    expect(pendingParsed.rules).toHaveLength(2);

    const completedOutcomesPath = await writeTempFile(dir, 'outcomes-final.json', JSON.stringify(COMPLETED_OUTCOMES));
    await gradeDailyPick({
      pickPath,
      outcomesPath: completedOutcomesPath,
      retryPending: true,
      now: new Date('2026-12-18T03:00:00.000Z'),
    });
    const finalAudit = await auditDailyPick({
      pickPath,
      lessonsPath,
      now: new Date('2026-12-18T03:05:00.000Z'),
    });
    expect(finalAudit.audit.result.parlayResult).toBe('win');
    expect(finalAudit.audit.lessonsUpdate.ruleUpdates[0]).toMatchObject({
      ruleId: 'RULE-001',
      counted: true,
      gamesBefore: 2,
      gamesAfter: 3,
      winsAfter: 2,
      lossesAfter: 1,
    });
    const afterFinal = await readFile(lessonsPath, 'utf8');
    const finalParsed = parseLessonsMarkdown(afterFinal, lessonsPath);
    expect(finalParsed.rules.find((r) => r.id === 'RULE-001')).toMatchObject({ games: 3, wins: 2, losses: 1 });
    expect(finalParsed.rules.find((r) => r.id === 'RULE-001')!.applied).toContain(DATE);
    const finalObs = finalParsed.observations.filter((o) => o.id === `OBS-AUDIT-${DATE}`);
    expect(finalObs).toHaveLength(1);
    expect(finalObs[0]!.text).toContain('WIN');
    expect(afterFinal.match(new RegExp(`SHADOW-AUDIT:${DATE}:START`, 'g'))).toHaveLength(1);
    expect(finalParsed.rules).toHaveLength(2);
    expect(await readFile(pickPath, 'utf8')).toBe(pickBefore);
    expect(path.dirname(pickPath)).toBe(dateDirFor(runsDir, DATE));
  });

  it('updates generic bullet-rule records through the managed rule ledger without rewriting rule text', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const genericLessons = [
      '# Shadow Analyst Lessons',
      '',
      '## Rules',
      '- RULE-GEN: Fade bad teams.',
      '',
      '## Observations',
      '- [2026-12-16] Wind under.',
    ].join('\n');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', genericLessons);
    const pick = fixturePick();
    pick.lessonCitations = [{ id: 'RULE-GEN', kind: 'rule', text: 'Fade bad teams.' }];
    const pickPath = await writePickFixture(runsDir, pick);
    const outcomesPath = await writeTempFile(
      dir,
      'outcomes.json',
      JSON.stringify({
        legs: {
          R1: { result: 'win' },
          R4: { result: 'win' },
          R7: { result: 'win' },
        },
      })
    );
    const graded = await gradeDailyPick({ pickPath, outcomesPath });
    expect(graded.grade.parlayResult).toBe('win');
    const { audit } = await auditDailyPick({ pickPath, lessonsPath });
    expect(audit.lessonsUpdate.ruleUpdates).toHaveLength(1);
    expect(audit.lessonsUpdate.ruleUpdates[0]).toMatchObject({
      ruleId: 'RULE-GEN',
      counted: true,
      gamesBefore: 0,
      gamesAfter: 1,
      winsAfter: 1,
    });
    const text = await readFile(lessonsPath, 'utf8');
    expect(text).toContain('- RULE-GEN: Fade bad teams.');
    expect(text).toContain('<!-- SHADOW-RULE-RECORDS:START -->');
    expect(text).toContain(`- RULE-GEN | games: 1 | wins: 1 | losses: 0 | pushes: 0 | applied: ${DATE}`);
    const parsed = parseLessonsMarkdown(text, lessonsPath);
    expect(parsed.rules.find((r) => r.id === 'RULE-GEN')).toMatchObject({
      games: 1,
      wins: 1,
      losses: 0,
      pushes: 0,
    });
    expect(parsed.rules.find((r) => r.id === 'RULE-GEN')!.applied).toEqual([DATE]);
  });

  it('L63: credits only the rule the manager cited when two rules were in the prompt', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const lessons = await loadLessonsDocument(lessonsPath);
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runDailySwarm(snapshot, { lessons, runId: 'run-l63-citations' });
    expect(report.lessons.rulesApplied.map((rule) => rule.id)).toEqual(['RULE-001', 'RULE-002']);

    const pick = lockDailyPickForTest({
      report,
      snapshot,
      date: DATE,
      lessons,
      now: new Date(`${DATE}T12:00:00.000Z`),
    });
    expect(pick.status).toBe('locked');
    expect(pick.lessonCitations.map((c) => c.id)).toEqual(['RULE-001']);
    expect(pick.lessonsApplied.map((l) => l.id)).toEqual(['RULE-001']);

    const { pickPath } = await lockDailyPick({ runsDir, date: DATE, pick, lessonsPath });
    const outcomesPath = await writeTempFile(
      dir,
      'outcomes-l63.json',
      JSON.stringify({
        asOf: '2026-12-18T03:00:00Z',
        legs: {
          R1: { result: 'win', closingOdds: -130 },
          R4: { result: 'loss', closingOdds: -130 },
          R7: { result: 'win', closingOdds: -130 },
        },
      })
    );
    const graded = await gradeDailyPick({ pickPath, outcomesPath, now: new Date('2026-12-18T00:05:00.000Z') });
    expect(graded.grade.parlayResult).toBe('loss');

    const { audit } = await auditDailyPick({ pickPath, lessonsPath, now: new Date('2026-12-18T00:10:00.000Z') });
    expect(audit.result.parlayResult).toBe('loss');
    expect(audit.lessonsUpdate.appliedRuleIds).toEqual(['RULE-001']);
    expect(audit.lessonsUpdate.ruleUpdates).toHaveLength(1);
    expect(audit.lessonsUpdate.ruleUpdates[0]).toMatchObject({
      ruleId: 'RULE-001',
      counted: true,
      gamesBefore: 2,
      gamesAfter: 3,
      winsAfter: 1,
      lossesAfter: 2,
    });
    const parsed = parseLessonsMarkdown(await readFile(lessonsPath, 'utf8'), lessonsPath);
    const credited = parsed.rules.find((rule) => rule.id === 'RULE-001')!;
    expect(credited).toMatchObject({ games: 3, wins: 1, losses: 2 });
    expect(credited.applied).toContain(DATE);
    const untouched = parsed.rules.find((rule) => rule.id === 'RULE-002')!;
    expect(untouched).toMatchObject({ games: 1, wins: 0, losses: 1 });
    expect(untouched.applied).toEqual(['2026-12-16']);
  });

  it('L67: confidence-only pick reports Brier unavailable instead of scoring confidence', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const pick = fixturePick();
    expect(pick.winProbability).toBeUndefined();
    const pickPath = await writePickFixture(runsDir, pick);
    const outcomesPath = await writeTempFile(
      dir,
      'outcomes-l67-confidence.json',
      JSON.stringify({
        asOf: '2026-12-18T03:00:00Z',
        legs: {
          R1: { result: 'win' },
          R4: { result: 'loss' },
          R7: { result: 'win' },
        },
      })
    );
    await gradeDailyPick({ pickPath, outcomesPath, now: new Date('2026-12-18T00:05:00.000Z') });
    const { audit } = await auditDailyPick({ pickPath, lessonsPath, now: new Date('2026-12-18T00:10:00.000Z') });
    expect(audit.confidenceBrier).toMatchObject({
      confidence: 0.62,
      winProbability: null,
      winProbabilitySource: null,
      outcomeScore: 0,
      brier: null,
      available: false,
    });
    expect(audit.confidenceBrier.reason).toContain('No explicit calibrated win probability');
    expect(audit.confidenceBrier.note).toContain('Brier unavailable');
    expect(JSON.stringify(audit.confidenceBrier)).not.toContain('0.3844');
    const lessonsText = await readFile(lessonsPath, 'utf8');
    expect(lessonsText).toContain('- Confidence/Brier: Brier unavailable:');
    expect(lessonsText).not.toContain('Brier 0.3844');
  });

  it('L67: explicit win probability pick computes Brier from probability, not confidence', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const pick: ShadowLockedPick = {
      ...fixturePick(),
      winProbability: 0.7,
      winProbabilitySource: 'manager.metadata.winProbability',
    };
    const pickPath = await writePickFixture(runsDir, pick);
    const outcomesPath = await writeTempFile(
      dir,
      'outcomes-l67-probability.json',
      JSON.stringify({
        asOf: '2026-12-18T03:00:00Z',
        legs: {
          R1: { result: 'win' },
          R4: { result: 'loss' },
          R7: { result: 'win' },
        },
      })
    );
    await gradeDailyPick({ pickPath, outcomesPath, now: new Date('2026-12-18T00:05:00.000Z') });
    const { audit } = await auditDailyPick({ pickPath, lessonsPath, now: new Date('2026-12-18T00:10:00.000Z') });
    expect(audit.confidenceBrier).toMatchObject({
      confidence: 0.62,
      winProbability: 0.7,
      winProbabilitySource: 'manager.metadata.winProbability',
      outcomeScore: 0,
      brier: 0.49,
      available: true,
      reason: null,
    });
    expect(audit.confidenceBrier.note).toContain('Brier 0.49');
    const lessonsText = await readFile(lessonsPath, 'utf8');
    expect(lessonsText).toContain('Brier 0.49');
    expect(lessonsText).not.toContain('Brier 0.3844');
  });

  it('Manager leg count: 3 approved rows lock 3 legs; 9 approved rows trim to 3; 2 approved rows adapt to a 2-leg lock', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());

    handlers.a1 = () => JSON.stringify(A1_CARD);
    handlers.a2 = () => JSON.stringify(A2_CARD);
    handlers.critic = () => JSON.stringify(CRITIC_CARD);
    handlers.manager = () => JSON.stringify(DAILY_MANAGER_CARD);
    const threeReport = await runDailySwarm(snapshot, { runId: 'run-legs-3' });
    expect(threeReport.finalStatus).toBe('ok');
    expect(threeReport.errors).toEqual([]);
    expect(threeReport.consensus).toMatchObject({
      approvedRowCount: 3,
      managerSelectedLegCount: 3,
      targetLegCount: 3,
      legCountReason: null,
    });
    const threePicks = (threeReport.finalManagerResult as any).picks;
    expect(threePicks).toHaveLength(3);
    expect(threePicks.every((pick: any) => pick.row && pick.side && pick.oddsAmerican && pick.reason)).toBe(true);
    const threePick = lockDailyPickForTest({ report: threeReport, snapshot, date: DATE, lessons: null });
    expect(threePick.status).toBe('locked');
    expect(threePick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4', 'R7']);
    expect(threePick.parlay.legCount).toBe(3);
    expect(threePick.legs.every((leg) => leg.oddsAmerican !== null && Boolean(leg.pickReason))).toBe(true);

    handlers.a1 = () =>
      JSON.stringify({
        ...A1_CARD,
        picks: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'].map((row, index) => ({
          row,
          note: `edge ${index + 1}`,
        })),
        parlay: { rows: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'], targetFit: 'in' },
      });
    handlers.a2 = () => JSON.stringify(A2_CARD);
    handlers.critic = (options: any) => {
      const rows = Array.from(String(options.prompt || '').matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim))
        .map((match) => String(match[1] || '').toUpperCase());
      return JSON.stringify({
        seat: 'critic',
        verdicts: rows.map((row) => ({ row, verdict: 'approve', note: 'clean leg; injury risk' })),
      });
    };
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        // ManagerResponseSchema caps picks at 8; the contract still trims the 8 picks from 9 approved rows to 3 legs.
        picks: ['R1', 'R4', 'R7', 'R2', 'R5', 'R8', 'R3', 'R6'].map((row, index) => ({
          row,
          reason: `leg reason ${index + 1}`,
        })),
        summary: 'Eight candidate legs; final three legs.',
      });
    const nineReport = await runDailySwarm(snapshot, { runId: 'run-legs-9' });
    expect(nineReport.finalStatus).toBe('ok');
    expect(nineReport.errors).toEqual([]);
    expect(nineReport.consensus).toMatchObject({
      approvedRowCount: 9,
      managerSelectedLegCount: 3,
      managerSelectedRowIds: ['R1', 'R4', 'R7'],
      targetLegCount: 3,
    });
    const ninePicks = (nineReport.finalManagerResult as any).picks;
    expect(ninePicks).toHaveLength(3);
    expect(ninePicks.map((pick: any) => pick.row)).toEqual(['R1', 'R4', 'R7']);
    expect(ninePicks.every((pick: any) => pick.oddsAmerican && pick.reason)).toBe(true);
    const ninePick = lockDailyPickForTest({ report: nineReport, snapshot, date: DATE, lessons: null });
    expect(ninePick.status).toBe('locked');
    expect(ninePick.parlay.legCount).toBe(3);

    handlers.a1 = () =>
      JSON.stringify({
        ...A1_CARD,
        picks: [
          { row: 'R1', note: 'home form edge' },
          { row: 'R4', note: 'line value' },
        ],
        parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
      });
    handlers.a2 = () =>
      JSON.stringify({
        ...A2_CARD,
        picks: [{ row: 'R4', note: 'market value' }],
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'clean; injury risk' },
          { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: [
          { row: 'R1', reason: 'home form edge' },
          { row: 'R4', reason: 'line value' },
        ],
        summary: 'Only two approved legs exist.',
      });
    const twoReport = await runDailySwarm(snapshot, { runId: 'run-legs-2' });
    expect(twoReport.finalStatus).toBe('ok');
    expect(twoReport.errors).toEqual([]);
    expect(twoReport.consensus).toMatchObject({
      approvedRowCount: 2,
      managerSelectedLegCount: 2,
      managerSelectedRowIds: ['R1', 'R4'],
      targetLegCount: 2,
      requestedLegCount: 3,
      adaptiveLegCount: true,
      legCountReason: 'adaptive_leg_count',
      noPlayCause: null,
    });
    expect((twoReport.finalManagerResult as any).picks).toHaveLength(2);
    expect((twoReport.finalManagerResult as any).picks.map((pick: any) => pick.row)).toEqual(['R1', 'R4']);
    const twoPick = lockDailyPickForTest({ report: twoReport, snapshot, date: DATE, lessons: null });
    expect(twoPick.status).toBe('locked');
    expect(twoPick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4']);
    expect(twoPick.parlay.legCount).toBe(2);
    expect(twoPick.legsOffered).toBe(2);
    expect(twoPick.legsPassed).toBe(2);
    expect(twoPick.legCountReason).toContain('adaptive_leg_count');
    expect(twoPick.legCountReason).toContain('requested 3, adaptive target 2');
  });

  it('SHADOW_ADAPTIVE_LEG_COUNT=0 keeps the 3-leg requirement and the named insufficient reason for 2 approved rows', async () => {
    vi.stubEnv('SHADOW_ADAPTIVE_LEG_COUNT', '0');
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    handlers.a1 = () =>
      JSON.stringify({
        ...A1_CARD,
        picks: [
          { row: 'R1', note: 'home form edge' },
          { row: 'R4', note: 'line value' },
        ],
        parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
      });
    handlers.a2 = () =>
      JSON.stringify({
        ...A2_CARD,
        picks: [{ row: 'R4', note: 'market value' }],
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'clean; injury risk' },
          { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: [
          { row: 'R1', reason: 'home form edge' },
          { row: 'R4', reason: 'line value' },
        ],
        summary: 'Only two approved legs exist.',
      });
    const report = await runDailySwarm(snapshot, { runId: 'run-legs-2-flag-off' });
    expect(report.finalStatus).toBe('no_play');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      approvedRowCount: 2,
      managerSelectedLegCount: 0,
      managerSelectedRowIds: [],
      targetLegCount: 3,
      requestedLegCount: 3,
      adaptiveLegCount: false,
      legCountReason: 'insufficient_approved_legs',
      noPlayCause: 'insufficient_approved_legs',
    });
    expect(report.consensus?.noPlayReason).toContain('insufficient_approved_legs: 2 approved row(s) available; 3 legs required');
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toContain('insufficient_approved_legs: 2 approved row(s) available; 3 legs required');
    expect(pick.legsOffered).toBe(2);
    expect(pick.legsPassed).toBe(0);
  });

  it('SHADOW_ADAPTIVE_LEG_COUNT default on locks a 1-leg ticket when one row is approved and records offered/passed/reason', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    handlers.a1 = () =>
      JSON.stringify({
        ...A1_CARD,
        picks: [{ row: 'R1', note: 'home form edge' }],
        parlay: { rows: ['R1'], targetFit: 'in' },
      });
    handlers.a2 = () =>
      JSON.stringify({
        ...A2_CARD,
        picks: [{ row: 'R1', note: 'market value' }],
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [{ row: 'R1', verdict: 'approve', note: 'clean; injury risk' }],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: [{ row: 'R1', reason: 'Home form edge' }],
        summary: 'Only one approved leg.',
      });
    const report = await runDailySwarm(snapshot, { runId: 'run-legs-1' });
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      approvedRowCount: 1,
      managerSelectedLegCount: 1,
      managerSelectedRowIds: ['R1'],
      targetLegCount: 1,
      requestedLegCount: 3,
      adaptiveLegCount: true,
      legCountReason: 'adaptive_leg_count',
      noPlayCause: null,
    });
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(pick.status).toBe('locked');
    expect(pick.legs.map((leg) => leg.rowId)).toEqual(['R1']);
    expect(pick.parlay.legCount).toBe(1);
    expect(pick.legsOffered).toBe(1);
    expect(pick.legsPassed).toBe(1);
    expect(pick.legCountReason).toContain('adaptive_leg_count');
    expect(pick.legCountReason).toContain('requested 3, adaptive target 1');
  });

  it('adaptive leg count also drops to 2 legs when the Manager returns only 2 of 3 approved rows', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    handlers.a1 = () => JSON.stringify(A1_CARD);
    handlers.a2 = () => JSON.stringify(A2_CARD);
    handlers.critic = () => JSON.stringify(CRITIC_CARD);
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        picks: DAILY_MANAGER_CARD.picks.slice(0, 2),
        summary: 'Only two legs passed Manager review.',
      });
    const report = await runDailySwarm(snapshot, { runId: 'run-legs-adaptive-manager-two' });
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      approvedRowCount: 3,
      managerSelectedLegCount: 2,
      managerSelectedRowIds: ['R1', 'R4'],
      targetLegCount: 2,
      requestedLegCount: 3,
      adaptiveLegCount: true,
      legCountReason: 'adaptive_leg_count',
    });
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(pick.status).toBe('locked');
    expect(pick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4']);
    expect(pick.parlay.legCount).toBe(2);
    expect(pick.legsOffered).toBe(3);
    expect(pick.legsPassed).toBe(2);
    expect(pick.legCountReason).toContain('adaptive_leg_count');
  });

  it('keeps Critic risk rows usable and preserves the risk caveat in the locked pick reasoning', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    handlers.a1 = () => JSON.stringify(A1_CARD);
    handlers.a2 = () => JSON.stringify(A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'risk', note: 'injury risk on starter' },
          { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
          { row: 'R7', verdict: 'approve', note: 'roster edge; goalie risk' },
        ],
      });
    handlers.manager = () => JSON.stringify(DAILY_MANAGER_CARD);
    const report = await runDailySwarm(snapshot, { runId: 'run-risk-row-usable' });
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      approvedRowCount: 3,
      managerSelectedLegCount: 3,
      targetLegCount: 3,
      criticVerdictCounts: { approve: 2, veto: 0, risk: 1 },
    });
    expect(report.consensus?.approvedRowIds).toContain('R1');
    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(pick.status).toBe('locked');
    expect(pick.legs.map((leg) => leg.rowId)).toEqual(['R1', 'R4', 'R7']);
    expect(pick.reasoning).toContain('injury risk on starter');
    expect(pick.legsOffered).toBe(3);
    expect(pick.legsPassed).toBe(3);
    expect(pick.legCountReason).toContain('leg_count');
  });

  it('replay regression: Manager names unapproved R165 plus two approved rows; records rejection, keeps two legs, and scrubs R165 from reasoning/components', async () => {
    const replayData = DAILY_DATA.replace(
      'rows=R1:SPR CHA -2.5(-110),R2:ML CHA(-150),R3:TOT O 220.5(-110)',
      'rows=R1:SPR CHA -2.5(-110),R2:ML CHA(-150),R3:TOT O 220.5(-110),R165:ML USU(-800)'
    );
    const request = makeRawRequest();
    request.data = replayData;
    const snapshot = adaptShadowSnapshot(request);
    handlers.a1 = () => JSON.stringify(A1_CARD);
    handlers.a2 = () => JSON.stringify(A2_CARD);
    handlers.critic = () => JSON.stringify(CRITIC_CARD);
    handlers.manager = () =>
      JSON.stringify({
        ...DAILY_MANAGER_CARD,
        summary: 'R165 anchors the ticket with R1 and R4. R165 (Utah State ML -800) is the safest leg.',
        analysis: 'R165 is a lock. R1 and R4 complete the parlay.',
        picks: [
          { row: 'R165', reason: 'Utah State ML -800 lock' },
          { row: 'R1', reason: 'Home form edge' },
          { row: 'R4', reason: 'Line value' },
        ],
        components: [
          {
            id: 'legs',
            type: 'DataTable',
            props: {
              title: 'Selected wagers',
              columns: [
                { key: 'row', header: 'Row' },
                { key: 'leg', header: 'Leg' },
                { key: 'reason', header: 'Reason' },
              ],
              rows: [
                { row: 'R165', leg: 'Utah State ML -800', reason: 'anchor' },
                { row: 'R1', leg: 'CHA -2.5', reason: 'home form edge' },
                { row: 'R4', leg: 'BUF -1.5', reason: 'line value' },
              ],
            },
          },
          {
            id: 'notes',
            type: 'InsightList',
            props: {
              title: 'Why this ticket',
              insights: [
                { type: 'success', message: 'R165 anchors the parlay.' },
                { type: 'info', message: 'R1 and R4 are approved legs.' },
              ],
            },
          },
        ],
      });

    const report = await runDailySwarm(snapshot, { runId: 'run-replay-r165', targetLegs: 3 });
    const managerPrompt = calls.manager[0]!.prompt;
    const approved = report.consensus!.approvedRowIds;
    expect(approved).toEqual(['R1', 'R4', 'R7']);
    expect(managerPrompt).toContain(
      `Critic-approved rows (Manager may cite ONLY these):\n${approved.join(', ')}`
    );
    expect(managerPrompt).toContain(`PICKABLE rows (server-enumerated): ${approved.join(', ')}`);
    expect(managerPrompt).toContain('[CONTEXT ONLY — NOT PICKABLE]');
    expect(managerPrompt).toContain('R165 ML USU(-800)');
    const pickableLine = managerPrompt.split('\n').find((line) => line.startsWith('PICKABLE rows')) || '';
    expect(pickableLine).not.toContain('R165');

    expect(report.finalStatus).toBe('no_play');
    const result = report.finalManagerResult as any;
    expect(result.status).toBe('no_play');
    expect(result.wageringPass).toBe(true);
    expect(result.picks.map((pick: any) => pick.row)).toEqual(['R1', 'R4']);
    expect(result.rejectedPickIds).toEqual([
      { row: 'R165', reason: 'not in critic-approved rows (R1, R4, R7)' },
    ]);
    expect(result.metadata.shadowContract.rejectedPickIds).toEqual(result.rejectedPickIds);
    expect(result.metadata.shadowContract.legCountReason).toBe('manager_unapproved_pick');
    expect(report.consensus).toMatchObject({
      approvedRowIds: ['R1', 'R4', 'R7'],
      managerSelectedLegCount: 2,
      managerSelectedRowIds: ['R1', 'R4'],
      legCountReason: 'manager_unapproved_pick',
      noPlayCause: 'manager_unapproved_pick',
      rejectedPickIds: [{ row: 'R165', reason: 'not in critic-approved rows (R1, R4, R7)' }],
    });
    expect(
      report.errors.some((error) => /manager pick R165 rejected: not in critic-approved rows/.test(error.message))
    ).toBe(true);

    const pick = lockDailyPickForTest({ report, snapshot, date: DATE, lessons: null });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toMatch(/^manager_unapproved_pick\b/);
    const storedText = JSON.stringify({
      summary: result.summary,
      analysis: result.analysis,
      reasoning: result.reasoning,
      pickReasons: result.picks.map((entry: any) => ({ reason: entry.reason, reasons: entry.reasons })),
      components: result.components,
      scorecards: result.scorecards,
    });
    expect(storedText).not.toMatch(/\bR165\b/);
    expect(result.summary).toContain('R1');
    expect(result.summary).toContain('R4');
    const table = result.components.find((component: any) => component.type === 'DataTable');
    expect(table.props.rows.map((row: any) => row.row)).toEqual(['R1', 'R4']);
    expect(
      result.components.some((component: any) =>
        Array.isArray(component.props?.insights) &&
        component.props.insights.some((insight: any) => /\bR165\b/.test(String(insight.message || '')))
      )
    ).toBe(false);
    expect(pick.reasoning).not.toMatch(/\bR165\b/);
  });

  it('L63: falls back to lessonsApplied rules for a legacy pick with no citation data', async () => {
    const dir = await makeTempDir();
    const runsDir = path.join(dir, 'shadow-runs');
    const lessonsPath = await writeTempFile(dir, 'Shadow-Analyst-Lessons.md', LESSONS_MD);
    const pick = fixturePick() as any;
    delete pick.lessonCitations;
    pick.lessonsApplied = [
      { id: 'RULE-001', kind: 'rule', text: 'Fade stale totals when line moved 1+ point against the model.' },
      { id: 'RULE-002', kind: 'rule', text: 'Avoid backing a short-rest team on a large spread.' },
    ];
    const pickPath = await writePickFixture(runsDir, pick);
    const outcomesPath = await writeTempFile(dir, 'outcomes-legacy.json', JSON.stringify(COMPLETED_OUTCOMES));
    await gradeDailyPick({ pickPath, outcomesPath, now: new Date('2026-12-18T00:05:00.000Z') });
    const { audit } = await auditDailyPick({ pickPath, lessonsPath, now: new Date('2026-12-18T00:10:00.000Z') });
    expect(audit.result.parlayResult).toBe('win');
    expect(audit.lessonsUpdate.appliedRuleIds).toEqual(['RULE-001', 'RULE-002']);
    const parsed = parseLessonsMarkdown(await readFile(lessonsPath, 'utf8'), lessonsPath);
    expect(parsed.rules.find((rule) => rule.id === 'RULE-001')).toMatchObject({ games: 3, wins: 2, losses: 1 });
    expect(parsed.rules.find((rule) => rule.id === 'RULE-002')).toMatchObject({ games: 2, wins: 1, losses: 1 });
    expect(parsed.rules.find((rule) => rule.id === 'RULE-002')!.applied).toContain(DATE);
  });
});
