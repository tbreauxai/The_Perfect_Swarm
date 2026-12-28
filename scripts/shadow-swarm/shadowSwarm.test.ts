import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProviderRegistry } from '../../src/swarm/providers/registry.ts';
import { globalProviderLimiter } from '../../src/swarm/providers/limiter.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from '../../src/swarm/loadBalancer.ts';
import {
  ANALYST_SYSTEM_INSTRUCTION,
  MANAGER_SYSTEM_INSTRUCTION,
} from '../../src/swarm/engine/constants.ts';
import { SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION } from './prompts.ts';
import { ManagerResponseSchema } from '../../src/swarm/schemas.ts';
import {
  adaptShadowSnapshot,
  DEFAULT_SHADOW_AGENTS,
  DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS,
  DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS,
  ShadowSnapshotError,
  withDefaultShadowCriticBackups,
  withDefaultShadowManagerBackups,
} from './adapter.ts';
import { resolveSwarmAgents } from '../../src/swarm/engine/agentResolution.ts';
import { buildLockedPick } from './daily.ts';
import { DEFAULT_SEAT_MAX_OUTPUT_TOKENS } from '../../src/swarm/providers/profiles/registry.ts';
import { runShadowSwarm, writeShadowReport } from './run.ts';

const SECRET = 'SNAPSHOT_SECRET_SHOULD_NOT_LEAK';
const RUN_NOW = new Date('2026-12-19T17:00:00.000Z');
const RUN_SLATE = '2026-12-19';

const DATA = [
  '=== COMPACT SLATE ===',
  'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | sp -2.5 | ml -150/+130 | tot 220.5 | rows=R1:SPR CHA -2.5(-110),R2:ML CHA(-150),R3:TOT O 220.5(-110)',
  'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | sp -1.5 | ml -120/+100 | tot 47.5 | rows=R4:SPR BUF -1.5(-110),R5:ML BUF(-120),R6:TOT O 47.5(-110)',
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  'CHA 1 OUT 0 Q vs LAC 0 OUT 1 Q | Health Balance: uncertain_questionable',
  '',
  '=== GAME DOSSIER: nba-1 ===',
  'Fundamentals: Home (CHA): W-L 7-3 | PF/PA 112.0/108.0 | Net Margin +4.0 | L5: 4-1 | Away (LAC): W-L 5-5 | PF/PA 108.0/112.0 | Net Margin -4.0 | L5: 2-3',
  'Market: ML CHA(-150) / LAC(+130) | SPR CHA -2.5(-110) / LAC +2.5(-110) | TOT O 220.5(-110) / U 220.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z',
  'Gaps:',
  '',
  '=== GAME DOSSIER: nfl-1 ===',
  'Fundamentals: Home (BUF): W-L 8-2 | PF/PA 27.0/20.0 | Net Margin +7.0 | L5: 4-1 | Away (KC): W-L 6-4 | PF/PA 22.0/24.0 | Net Margin -2.0 | L5: 3-2',
  'Market: ML BUF(-120) / KC(+100) | SPR BUF -1.5(-110) / KC +1.5(-110) | TOT O 47.5(-110) / U 47.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z',
  'Gaps:',
].join('\n');

const AGENTS = [
  { id: 'a1', role: 'Quant Proposer', provider: 'shadow-a1-mock', model: 'mock-a1-model', apiKey: SECRET },
  { id: 'a2', role: 'Market Proposer', provider: 'shadow-a2-mock', model: 'mock-a2-model', apiKey: SECRET },
  { id: 'critic', role: 'Risk Critic', provider: 'shadow-critic-mock', model: 'mock-critic-model', apiKey: SECRET },
  { id: 'manager', role: 'GodView Compiler', provider: 'shadow-manager-mock', model: 'mock-manager-model', apiKey: SECRET },
];

const A1_CARD = {
  seat: 'whatever',
  picks: [{ row: 'R1', note: 'home line value' }],
  parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
  edge: 2.5,
  key_risk: 'line moved late',
  confidence: 0.61,
  status: 'ok',
};

const A2_CARD = {
  seat: 'whatever',
  picks: [{ row: 'R4', note: 'market steam edge' }],
  edge: 1.8,
  key_risk: 'weather risk',
  confidence: 0.55,
  status: 'ok',
};

const CRITIC_CARD = {
  seat: 'critic',
  verdicts: [
    { row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk; breakout guard risk' },
    { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
  ],
};

// 2026-12-19 fixture shape: a stub snapshot carrying the real dossier sections
// (no unifiedDossier was passed to buildBlackboard before this fix).
const DOSSIER_DATA = [
  '=== COMPACT SLATE ===',
  'event_id=mens-college-basketball-40190001 | sport=basketball_ncaab | Georgia Tech @ Duke | commence=2026-12-19T19:00:00.000Z | rows=R1:SPR GT +7.5(-110),R2:SPR DUKE -7.5(-110),R3:ML GT(+260),R4:ML DUKE(-330),R5:TOT O 148.5(-110),R6:TOT U 148.5(-110)',
  'event_id=mens-college-basketball-40190002 | sport=basketball_ncaab | North Carolina @ Kentucky | commence=2026-12-19T21:00:00.000Z | rows=R7:SPR UNC +3.5(-110),R8:SPR UK -3.5(-110),R9:ML UNC(+150),R10:ML UK(-175),R11:TOT U 163.5(-110),R12:TOT O 163.5(-110)',
  '',
  '=== MATCHUP & ENVIRONMENTAL INTEL ===',
  'Matchup: Georgia Tech @ Duke [basketball_ncaab, mens-college-basketball-40190001, 2026-12-19T19:00:00.000Z]',
  'Home (DUKE): W-L 8-2 | PF/PA 80.1/66.2 | Net Margin +13.9 | L5: 4-1',
  'Away (GT): W-L 5-5 | PF/PA 71.4/73.8 | Net Margin -2.4 | L5: 2-3',
  'H2H (2): 2025-01-08 DUKE 75-68 GT | 2024-02-03 GT 70-66 DUKE',
  'Venue: Cameron Indoor Stadium (Durham, NC, USA) [indoor]',
  'Weather: indoor venue (weather not applicable)',
  '',
  '---',
  '',
  'Matchup: North Carolina @ Kentucky [basketball_ncaab, mens-college-basketball-40190002, 2026-12-19T21:00:00.000Z]',
  'Home (UK): W-L 9-1 | PF/PA 84.3/68.9 | Net Margin +15.4 | L5: 5-0',
  'Away (UNC): W-L 6-4 | PF/PA 78.2/72.1 | Net Margin +6.1 | L5: 3-2',
  'H2H (2): 2025-12-07 UK 82-74 UNC | 2024-12-14 UNC 79-76 UK',
  'Venue: Rupp Arena (Lexington, KY, USA) [indoor]',
  'Weather: indoor venue (weather not applicable)',
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  '[mens-college-basketball-40190001] Georgia Tech @ Duke: Duke: J. Smith (questionable, ankle) | GT: M. Jones (out, knee) | Summary: Duke (0 OUT, 1 Q) vs Georgia Tech (1 OUT, 0 Q) | Health Balance: uncertain_questionable',
  '[mens-college-basketball-40190002] North Carolina @ Kentucky: UNC: G. Smith (out, foot) | UK: T. Jones (questionable, wrist) | Summary: Kentucky (2 OUT, 1 Q) vs North Carolina (1 OUT, 2 Q) | Health Balance: away_advantage',
  '',
  '=== GAME DOSSIER: mens-college-basketball-40190001 ===',
  'Rows: R1:SPR GT +7.5(-110) | R2:SPR DUKE -7.5(-110) | R3:ML GT(+260) | R4:ML DUKE(-330) | R5:TOT O 148.5(-110) | R6:TOT U 148.5(-110)',
  'Neutral site: false',
  'Site type: home',
  'Fundamentals: Home (DUKE): W-L 8-2 | PF/PA 80.1/66.2 | Net Margin +13.9 | L5: 4-1 | Away (GT): W-L 5-5 | PF/PA 71.4/73.8 | Net Margin -2.4 | L5: 2-3 | H2H (2): 2025-01-08 DUKE 75-68 GT | 2024-02-03 GT 70-66 DUKE',
  'Injuries: Duke: J. Smith (questionable, ankle) | GT: M. Jones (out, knee) | Summary: Duke (0 OUT, 1 Q) vs Georgia Tech (1 OUT, 0 Q) | Health Balance: uncertain_questionable',
  'Market: ML Duke(-330) / Georgia Tech(+260) | SPR Duke -7.5(-110) / Georgia Tech +7.5(-110) | TOT O 148.5(-110) / U 148.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z',
  'Weather: indoor venue (weather not applicable)',
  'Gaps:',
  '',
  '=== GAME DOSSIER: mens-college-basketball-40190002 ===',
  'Rows: R7:SPR UNC +3.5(-110) | R8:SPR UK -3.5(-110) | R9:ML UNC(+150) | R10:ML UK(-175) | R11:TOT U 163.5(-110) | R12:TOT O 163.5(-110)',
  'Neutral site: false',
  'Site type: home',
  'Venue: Rupp Arena (Lexington, KY, USA) [indoor]',
  'Fundamentals: Home (UK): W-L 9-1 | PF/PA 84.3/68.9 | Net Margin +15.4 | L5: 5-0 | Away (UNC): W-L 6-4 | PF/PA 78.2/72.1 | Net Margin +6.1 | L5: 3-2 | H2H (2): 2025-12-07 UK 82-74 UNC | 2024-12-14 UNC 79-76 UK',
  'Market: ML Kentucky(-175) / North Carolina(+150) | SPR Kentucky -3.5(-110) / North Carolina +3.5(-110) | TOT O 163.5(-110) / U 163.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:05:00.000Z',
  'Weather: indoor venue (weather not applicable)',
  'Gaps:',
].join('\n');

const DOSSIER_A1_CARD = {
  seat: 'a1',
  picks: [
    { row: 'R1', note: 'home form edge' },
    { row: 'R5', note: 'totals value' },
  ],
  parlay: { rows: ['R1', 'R5'], targetFit: 'in' },
  edge: 2.4,
  key_risk: 'late line move',
  confidence: 0.61,
  status: 'ok',
};

const DOSSIER_A2_CARD = {
  seat: 'a2',
  picks: [{ row: 'R1', note: 'market steam edge' }],
  parlay: { rows: ['R1'], targetFit: 'in' },
  edge: 1.7,
  key_risk: 'weather risk',
  confidence: 0.56,
  status: 'ok',
};

const DOSSIER_CRITIC_CARD = {
  seat: 'critic',
  verdicts: [
    { row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' },
    { row: 'R5', verdict: 'risk', note: 'totals variance' },
  ],
};

const DOSSIER_MANAGER_CARD = {
  ui_title: 'Shadow dossier card',
  summary: 'R1 is the cleanest leg.',
  picks: [{ row: 'R1' }],
  wageringPass: false,
  criticApproved: true,
  scorecards: [],
  components: [],
};

const MANAGER_CARD = {
  ui_title: 'Shadow 2-leg card',
  summary: 'R1 and R4 are the cleanest legs.',
  picks: [{ row: 'R1' }, { row: 'R4' }],
  wageringPass: false,
  criticApproved: true,
  scorecards: [],
  components: [],
};

const INVALID_CARD = {
  seat: 'a1',
  picks: [{ row: 'NOT_A_ROW' }],
  edge: 2,
  key_risk: 'bad row id',
  confidence: 0.5,
  status: 'ok',
};

type SeatKey = 'a1' | 'a2' | 'critic' | 'manager';
type Handler = (options: any, callNumber: number) => string | Promise<string>;
interface CapturedCall {
  prompt: string;
  systemInstruction?: string;
  config?: any;
  modelName: string;
  role?: string;
  startedAt: number;
  endedAt?: number;
}

const PROVIDERS: Record<SeatKey, string> = {
  a1: 'shadow-a1-mock',
  a2: 'shadow-a2-mock',
  critic: 'shadow-critic-mock',
  manager: 'shadow-manager-mock',
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let calls: Record<SeatKey, CapturedCall[]>;
let handlers: Record<SeatKey, Handler>;
let timeline: string[];
let tempDirs: string[];

function defaultHandlers(): Record<SeatKey, Handler> {
  return {
    a1: async () => {
      await delay(40);
      return JSON.stringify(A1_CARD);
    },
    a2: async () => {
      await delay(5);
      return JSON.stringify(A2_CARD);
    },
    critic: async () => {
      await delay(5);
      return JSON.stringify(CRITIC_CARD);
    },
    manager: () => JSON.stringify(MANAGER_CARD),
  };
}

function registerMocks(): void {
  for (const seat of Object.keys(PROVIDERS) as SeatKey[]) {
    ProviderRegistry.register({
      providerName: PROVIDERS[seat],
      async call(options: any) {
        const bucket = calls[seat];
        const entry: CapturedCall = {
          prompt: options.prompt,
          systemInstruction: options.systemInstruction,
          config: options.config,
          modelName: options.modelName,
          role: options.role,
          startedAt: Date.now(),
        };
        bucket.push(entry);
        timeline.push(`start:${seat}`);
        const out = await handlers[seat](options, bucket.length);
        entry.endedAt = Date.now();
        timeline.push(`end:${seat}`);
        return out;
      },
    } as any);
  }
}

function makeRawRequest(agentOverrides: Array<Record<string, unknown>> = AGENTS): Record<string, any> {
  return {
    task: "Analyze today's 2-game slate and build the best 2-leg parlay using only the slate rows.",
    eventIds: ['nba-1', 'nfl-1'],
    data: DATA,
    scorecardMode: true,
    allowParlay: true,
    allowSameGame: false,
    domain: 'multi-sport',
    settings: {
      agents: agentOverrides.map((agent) => ({ ...agent })),
      disableFallback: true,
      forceFullSwarm: true,
      groqApiKey: SECRET,
    },
  };
}

function makeExportedSnapshot(): Record<string, any> {
  return {
    snapshot_id: 'snap-2026-12-17-001',
    metadata: { source: 'duelodds-shadow-analyst-pilot-phase-a' },
    request_body: JSON.stringify(makeRawRequest()),
  };
}

function makeDossierRequest(): Record<string, any> {
  const request = makeRawRequest();
  request.eventIds = ['mens-college-basketball-40190001', 'mens-college-basketball-40190002'];
  request.data = DOSSIER_DATA;
  return request;
}

function runSwarm(snapshot: any, options: any = {}) {
  return runShadowSwarm(snapshot, { now: RUN_NOW, slateDate: RUN_SLATE, ...options });
}

beforeEach(() => {
  calls = { a1: [], a2: [], critic: [], manager: [] };
  handlers = defaultHandlers();
  timeline = [];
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

describe('shadow snapshot adapter', () => {
  it('accepts an exported DuelOdds snapshot and a raw swarm request, and strips secrets', () => {
    const exported = adaptShadowSnapshot(makeExportedSnapshot());
    expect(exported.inputKind).toBe('snapshot_export');
    expect(exported.snapshotId).toBe('snap-2026-12-17-001');
    expect(exported.task).toContain('2-game slate');
    expect(exported.data).toBe(DATA);
    expect(exported.eventIds).toEqual(['nba-1', 'nfl-1']);
    expect(exported.scorecardMode).toBe(true);
    expect(exported.allowParlay).toBe(true);
    expect(exported.allowSameGame).toBe(false);
    expect(exported.agents.map((agent) => agent.id)).toEqual(['a1', 'a2', 'critic', 'manager']);
    expect(JSON.stringify(exported)).not.toContain(SECRET);
    expect(JSON.stringify(exported)).not.toContain('apiKey');
    expect(JSON.stringify(exported.settings)).not.toContain(SECRET);

    const raw = adaptShadowSnapshot(makeRawRequest());
    expect(raw.inputKind).toBe('raw_request');
    expect(raw.snapshotId).toBeNull();
    expect(raw.data).toBe(DATA);
    expect(JSON.stringify(raw)).not.toContain(SECRET);

    // Raw request object in request_body (not JSON string) is accepted too.
    const objectBody = adaptShadowSnapshot({
      snapshot_id: 'snap-obj',
      request_body: makeRawRequest(),
    });
    expect(objectBody.inputKind).toBe('snapshot_export');
    expect(objectBody.snapshotId).toBe('snap-obj');
  });

  it('gives clear errors when required snapshot fields are missing', () => {
    expect(() => adaptShadowSnapshot(null)).toThrow(ShadowSnapshotError);
    expect(() => adaptShadowSnapshot({ request_body: { task: 'only task' } })).toThrow(/"data"/);
    expect(() => adaptShadowSnapshot({ data: 'only data' })).toThrow(/"task"/);
    expect(() => adaptShadowSnapshot({ request_body: '{bad json' })).toThrow(/not valid JSON/);
    expect(() => adaptShadowSnapshot({ request_body: 42 })).toThrow(/request_body/);
    expect(() => adaptShadowSnapshot({ task: ' t ', data: '   ' })).toThrow(/"data"/);
  });
});

describe('shadow swarm run', () => {
  it('fails a compact-slate-only snapshot as an error before any seat runs', async () => {
    const raw = makeRawRequest();
    raw.data = [
      '=== COMPACT SLATE ===',
      'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | rows=R1:SPR CHA -2.5(-110)',
      'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | rows=R4:SPR BUF -1.5(-110)',
    ].join('\n');
    const snapshot = adaptShadowSnapshot(raw);
    await expect(runSwarm(snapshot, { timeoutMs: 5000 })).rejects.toThrow(
      /incomplete snapshot.*compact_slate_only/i,
    );
    expect(calls.a1).toHaveLength(0);
    expect(calls.a2).toHaveLength(0);
    expect(calls.critic).toHaveLength(0);
    expect(calls.manager).toHaveLength(0);
  });

  it('fails snapshots with missing per-event dossier fundamentals or market context', async () => {
    const raw = makeRawRequest();
    raw.data = [
      '=== COMPACT SLATE ===',
      'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | rows=R1:SPR CHA -2.5(-110)',
      'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | rows=R4:SPR BUF -1.5(-110)',
      '',
      '=== GAME DOSSIER: nba-1 ===',
      'Fundamentals: Home (CHA): W-L 7-3 | L5: 4-1',
      'Market: ML CHA(-150)',
      '',
      '=== GAME DOSSIER: nfl-1 ===',
      'Fundamentals: Home (BUF): W-L 8-2 | L5: 4-1',
      'Market: unavailable (no FanDuel market rows)',
    ].join('\n');
    const snapshot = adaptShadowSnapshot(raw);
    await expect(runSwarm(snapshot, { timeoutMs: 5000 })).rejects.toThrow(
      /incomplete snapshot.*missing_event_dossiers.*nfl-1/i,
    );
    expect(calls.a1).toHaveLength(0);
  });

  it('runs a partial dossier event and shows the away-form gap to every seat', async () => {
    const eventId = 'mens-college-basketball-401917580';
    const partialData = [
      '=== COMPACT SLATE ===',
      `event_id=${eventId} | sport=basketball_ncaab | Away Team @ Home Team | commence=2026-12-19T19:00:00.000Z | rows=R1:SPR HOME -2.5(-110),R2:ML HOME(-150)`,
      '',
      '=== MATCHUP & ENVIRONMENTAL INTEL ===',
      `Matchup: Away Team @ Home Team [basketball_ncaab, ${eventId}]`,
      '',
      '=== CRITICAL INJURIES & SCRATCHES ===',
      `[${eventId}] Away Team @ Home Team: None reported`,
      '',
      `=== GAME DOSSIER: ${eventId} ===`,
      'Fundamentals: Home (PP): W-L 2-3 | PF/PA 70.8/77.2 | Net Margin: -6.4 | L5: 2-3 | Away (WC): form unavailable (missing: provider_error) | H2H: unavailable (missing: provider_error)',
      'Market: ML PP(-150) | SPR PP -2.5(-110) | as of 2026-12-19T17:00:00.000Z',
    ].join('\n');
    handlers.a1 = () =>
      JSON.stringify({
        seat: 'a1',
        picks: [{ row: 'R1', note: 'home form edge' }],
        parlay: { rows: ['R1'], targetFit: 'in' },
        edge: 2,
        key_risk: 'away form gap',
        confidence: 0.6,
        status: 'ok',
      });
    handlers.a2 = () =>
      JSON.stringify({
        seat: 'a2',
        picks: [{ row: 'R1', note: 'market edge' }],
        edge: 1.5,
        key_risk: 'away form gap',
        confidence: 0.55,
        status: 'ok',
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [{ row: 'R1', verdict: 'approve', note: 'cleanest leg; away form gap' }],
      });
    handlers.manager = () =>
      JSON.stringify({
        ui_title: 'Partial dossier card',
        summary: 'R1 is the cleanest leg.',
        picks: [{ row: 'R1' }],
        wageringPass: false,
        criticApproved: true,
        scorecards: [],
        components: [],
      });
    const request = makeRawRequest();
    request.eventIds = [eventId];
    request.data = partialData;
    const report = await runSwarm(adaptShadowSnapshot(request), { timeoutMs: 5000 });
    expect(report.finalStatus).toBe('ok');
    expect(calls.a1[0]!.prompt).toContain('Away form: unavailable (provider_error)');
    expect(calls.a2[0]!.prompt).toContain('Away form: unavailable (provider_error)');
    expect(calls.critic[0]!.prompt).toContain('Away form: unavailable (provider_error)');
    expect(calls.manager[0]!.prompt).toContain('Away form: unavailable (provider_error)');
  });

  it('reuses the real seat prompts, system instructions, schemas, and configs', async () => {
    const snapshot = adaptShadowSnapshot(makeExportedSnapshot());
    const report = await runSwarm(snapshot, { timeoutMs: 5000 });
    expect(report.finalStatus).toBe('ok');
    expect(report.freshness?.referenceTime).toBe(RUN_NOW.toISOString());

    const a1Call = calls.a1[0]!;
    const a2Call = calls.a2[0]!;
    const criticCall = calls.critic[0]!;
    const managerCall = calls.manager[0]!;

    expect(a1Call.prompt).toContain('OUTPUT FORMAT (scorecard mode');
    expect(a1Call.prompt).toContain('"seat":"a1"');
    expect(a1Call.prompt).toContain('Lead with season/L5 form, splits, net margin, and asymmetric roster health');
    expect(a1Call.prompt).toContain('event_id=nba-1');
    expect(a1Call.prompt).toContain('event_id=nfl-1');
    expect(a1Call.prompt).toContain('Snapshot Context:');
    expect(a1Call.prompt).toContain('CRITICAL INJURIES & SCRATCHES');
    expect(a1Call.prompt.trimEnd().endsWith('JSON only.')).toBe(true);
    expect(a1Call.systemInstruction).toContain(ANALYST_SYSTEM_INSTRUCTION.split('\n')[0]!);
    expect(a1Call.config.responseMimeType).toBe('application/json');
    expect(a1Call.config.groqMode).toBe('chat');
    expect(a1Call.config.maxTokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(a1Call.config.maxTokensCap).toBeUndefined();

    expect(a2Call.prompt).toContain('"seat":"a2"');
    expect(a2Call.prompt).toContain('Lead with directional steam and line movement value');
    expect(a2Call.systemInstruction).toContain(ANALYST_SYSTEM_INSTRUCTION.split('\n')[0]!);

    expect(criticCall.systemInstruction).toBe(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    expect(criticCall.prompt).toContain('Analyst scorecards');
    expect(criticCall.prompt).toContain('Cited rows');
    expect(criticCall.prompt).toContain('"seat":"critic"');
    expect(criticCall.prompt).toContain('"verdicts"');
    const criticOutputFormat = criticCall.prompt.slice(
      criticCall.prompt.indexOf('CRITIC VERDICT OUTPUT FORMAT')
    );
    expect(criticOutputFormat).not.toContain('"picks":[');
    expect(criticOutputFormat).not.toContain('"row_risks":[');
    expect(criticCall.config.responseJsonSchema.properties).not.toHaveProperty('picks');
    expect(criticCall.config.responseJsonSchema.properties).not.toHaveProperty('row_risks');
    expect(criticCall.prompt).toContain('home line value');
    expect(criticCall.prompt).toContain('market steam edge');
    expect(criticCall.config.responseJsonSchema.properties.verdicts.items.properties.verdict.enum).toEqual([
      'approve',
      'veto',
      'risk',
    ]);
    expect(criticCall.prompt).not.toContain('CRITICAL INJURIES & SCRATCHES');
    expect(criticCall.config.maxTokens).toBe(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(criticCall.config.maxTokensCap).toBeUndefined();
    expect(criticCall.config.reasoning).toEqual({ enabled: false, exclude: true });

    expect(managerCall.systemInstruction).toContain(MANAGER_SYSTEM_INSTRUCTION.split('\n')[0]!);
    expect(managerCall.systemInstruction).toContain('NEVER round or estimate PPG');
    expect(managerCall.prompt).toContain('Keep the existing output format.');
    expect(managerCall.prompt).toContain('home line value');
    expect(managerCall.prompt).toContain('market steam edge');
    expect(managerCall.prompt).toContain('breakout guard risk');
    expect(managerCall.prompt).toContain('injury risk');
    expect(managerCall.prompt).toContain('R1 |');
    expect(managerCall.prompt).toContain('R4 |');
    expect(managerCall.prompt).toContain('event_id=nba-1');
    expect(managerCall.prompt).not.toContain('CRITICAL INJURIES & SCRATCHES');
    expect(managerCall.config.responseMimeType).toBe('application/json');
    expect(managerCall.config.zodSchema).toBe(ManagerResponseSchema);
    expect(managerCall.config.groqMode).toBe('chat');
  });

  it('reports Date.now as the freshness reference when no now is passed', async () => {
    const fakeNowMs = Date.parse('2026-12-19T17:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fakeNowMs);
    try {
      const snapshot = adaptShadowSnapshot(makeRawRequest());
      const report = await runShadowSwarm(snapshot, { timeoutMs: 5000, runId: 'run-default-reference' });
      expect(report.finalStatus).toBe('ok');
      expect(report.freshness?.referenceTime).toBe('2026-12-19T17:00:00.000Z');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('runs a1 and a2 in parallel, then critic, then manager, and records actual models and durations', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-order-test' });

    expect(report.runId).toBe('run-order-test');
    expect(report.seatOrder).toEqual(['a1', 'a2', 'critic', 'manager']);
    expect(report.parallelGroups).toEqual([['a1', 'a2'], ['critic'], ['manager']]);
    expect(report.seats.map((seat) => seat.seat)).toEqual(['a1', 'a2', 'critic', 'manager']);
    expect(report.seats.map((seat) => seat.order)).toEqual([1, 2, 3, 4]);

    // Both proposers start before either finishes; a2 finishes first; critic starts after both ends.
    expect(timeline.filter((entry) => entry.startsWith('start:'))).toEqual([
      'start:a1',
      'start:a2',
      'start:critic',
      'start:manager',
    ]);
    const idx = (label: string) => timeline.indexOf(label);
    expect(idx('start:a1')).toBeLessThan(idx('start:a2'));
    expect(idx('start:a2')).toBeLessThan(idx('end:a1'));
    expect(idx('end:a2')).toBeLessThan(idx('end:a1'));
    expect(idx('start:critic')).toBeGreaterThan(idx('end:a1'));
    expect(idx('start:critic')).toBeGreaterThan(idx('end:a2'));
    expect(idx('start:manager')).toBeGreaterThan(idx('end:critic'));

    const [a1, a2, critic, manager] = report.seats;
    expect(a1!.provider).toBe(PROVIDERS.a1);
    expect(a1!.model).toBe('mock-a1-model');
    expect(a1!.configuredProvider).toBe(PROVIDERS.a1);
    expect(a1!.configuredModel).toBe('mock-a1-model');
    expect(a2!.provider).toBe(PROVIDERS.a2);
    expect(critic!.provider).toBe(PROVIDERS.critic);
    expect(manager!.provider).toBe(PROVIDERS.manager);
    expect(manager!.model).toBe('mock-manager-model');
    for (const seat of report.seats) {
      expect(seat.status).toBe('ok');
      expect(seat.durationMs).toBeGreaterThanOrEqual(0);
      expect(seat.startedAt).toEqual(expect.any(String));
      expect(seat.finishedAt).toEqual(expect.any(String));
      expect(seat.validation.ok).toBe(true);
      expect(seat.attempts.length).toBe(1);
    }
    expect(a1!.durationMs).toBeGreaterThanOrEqual(30);
    expect(report.durationMs).toBeGreaterThanOrEqual(40);
    expect(report.errors).toEqual([]);
  });

  it('L85: repairs a Cohere-style malformed parlay scorecard with schema-constrained retry', async () => {
    handlers.a1 = (_options, callNumber) =>
      JSON.stringify(
        callNumber === 1
          ? { ...A1_CARD, parlay: { targetFit: 'in|near|none' } }
          : { ...A1_CARD, parlay: { rows: ['R1', 'R4'], targetFit: 'in' } }
      );
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000 });

    expect(report.finalStatus).toBe('ok');
    expect(calls.a1).toHaveLength(2);
    expect(calls.a1[0]!.config.responseJsonSchema.properties.parlay.required).toEqual(['rows', 'targetFit']);
    expect(calls.a1[0]!.config.responseJsonSchema.properties.parlay.properties.targetFit.enum).toEqual(['in', 'near', 'none']);
    expect(calls.a1[1]!.config.responseJsonSchema.properties.parlay.required).toEqual(['rows', 'targetFit']);
    expect(calls.a1[1]!.prompt).toContain('"parlay"');
    expect(calls.a1[1]!.prompt).toContain('targetFit');

    const a1 = report.seats.find((seat) => seat.seat === 'a1')!;
    expect(a1.status).toBe('ok');
    expect(a1.repaired).toBe(true);
    expect((a1.parsedJson as any).parlay).toEqual({ rows: ['R1', 'R4'], targetFit: 'in' });
    expect(report.errors).toEqual([]);
  });

  it('fails closed when an analyst scorecard stays invalid after one repair', async () => {
    handlers.a1 = () => JSON.stringify(INVALID_CARD);
    const snapshot = adaptShadowSnapshot(makeExportedSnapshot());
    const report = await runSwarm(snapshot, { timeoutMs: 5000 });

    expect(calls.a1.length).toBe(2); // initial + one repair
    expect(calls.a2.length).toBe(1);
    expect(calls.critic.length).toBe(0);
    expect(calls.manager.length).toBe(0);

    const [a1, a2, critic, manager] = report.seats;
    expect(a1!.status).toBe('invalid');
    expect(a1!.validation.ok).toBe(false);
    expect(a1!.validation.error).toBeTruthy();
    expect(a1!.attempts.length).toBe(2);
    expect(a1!.attempts[1]!.kind).toBe('repair');
    expect(a1!.error).toBeTruthy();
    expect(a2!.status).toBe('ok');
    expect(critic!.status).toBe('skipped');
    expect(manager!.status).toBe('skipped');
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    expect(report.errors.some((error) => /fail-closed/.test(error.message))).toBe(true);
    expect(report.errors.some((error) => error.seat === 'a1')).toBe(true);
  });

  it('fails closed when a proposer provider returns non-JSON text', async () => {
    handlers.a1 = () => 'not valid json at all';
    const snapshot = adaptShadowSnapshot(makeExportedSnapshot());
    const report = await runSwarm(snapshot, { timeoutMs: 5000 });

    expect(calls.a1.length).toBeGreaterThanOrEqual(1);
    expect(calls.critic.length).toBe(0);
    expect(calls.manager.length).toBe(0);
    const a1 = report.seats.find((seat) => seat.seat === 'a1')!;
    expect(['invalid', 'error']).toContain(a1.status);
    expect(a1.validation.ok).toBe(false);
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    expect(report.seats.find((seat) => seat.seat === 'critic')!.status).toBe('skipped');
    expect(report.seats.find((seat) => seat.seat === 'manager')!.status).toBe('skipped');
  });

  it('gives the manager the analyst scorecards and critic scorecard, and returns the validated manager result', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000 });

    const managerPrompt = calls.manager[0]!.prompt;
    expect(managerPrompt).toContain('"seat":"a1"');
    expect(managerPrompt).toContain('"seat":"a2"');
    expect(managerPrompt).toContain('home line value');
    expect(managerPrompt).toContain('market steam edge');
    expect(managerPrompt).toContain('Critic scorecard:');
    expect(managerPrompt).toContain('breakout guard risk');
    expect(managerPrompt).toContain('"row_risks"');
    expect(managerPrompt).toContain('R1 |');
    expect(managerPrompt).toContain('R4 |');

    expect(report.finalStatus).toBe('ok');
    expect(report.finalManagerResult).toMatchObject({
      ui_title: 'Shadow 2-leg card',
      wageringPass: false,
      criticApproved: true,
    });
    expect((report.finalManagerResult as any).picks).toHaveLength(2);
    expect(report.seats.find((seat) => seat.seat === 'manager')!.parsedJson).toEqual(report.finalManagerResult);
    expect(report.seats.find((seat) => seat.seat === 'critic')!.parsedJson).toMatchObject({
      seat: 'critic',
      verdicts: CRITIC_CARD.verdicts,
    });
  });

  it('writes one JSON report file with the required shape and no secrets', async () => {
    const snapshot = adaptShadowSnapshot(makeExportedSnapshot());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-file-test' });
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shadow-swarm-test-'));
    tempDirs.push(dir);
    const outPath = await writeShadowReport(report, dir);
    const content = await readFile(outPath, 'utf8');
    const parsed = JSON.parse(content);

    expect(outPath.endsWith('.json')).toBe(true);
    expect(parsed.snapshotId).toBe('snap-2026-12-17-001');
    expect(parsed.inputKind).toBe('snapshot_export');
    expect(parsed.seatOrder).toEqual(['a1', 'a2', 'critic', 'manager']);
    expect(parsed.parallelGroups).toEqual([['a1', 'a2'], ['critic'], ['manager']]);
    expect(parsed.startedAt).toEqual(expect.any(String));
    expect(parsed.finishedAt).toEqual(expect.any(String));
    expect(parsed.durationMs).toBeGreaterThanOrEqual(0);
    expect(parsed.finalStatus).toBe('ok');
    expect(parsed.finalManagerResult.ui_title).toBe('Shadow 2-leg card');
    expect(parsed.errors).toEqual([]);
    expect(parsed.snapshot).toMatchObject({
      eventIds: ['nba-1', 'nfl-1'],
      games: 2,
      rows: 6,
      scorecardMode: true,
      allowParlay: true,
      allowSameGame: false,
      domain: 'multi-sport',
    });
    expect(parsed.snapshot.dataBytes).toBeGreaterThan(0);
    expect(parsed.snapshot.agents).toHaveLength(4);
    for (const agent of parsed.snapshot.agents) {
      expect(Object.keys(agent).sort()).toEqual(['id', 'model', 'provider', 'role']);
    }
    expect(parsed.seats).toHaveLength(4);
    for (const seat of parsed.seats) {
      expect(seat).toMatchObject({
        provider: expect.any(String),
        model: expect.any(String),
        configuredProvider: expect.any(String),
        configuredModel: expect.any(String),
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
        durationMs: expect.any(Number),
        rawText: expect.any(String),
        parsedJson: expect.any(Object),
        validation: { ok: true },
        status: 'ok',
      });
      expect(Array.isArray(seat.attempts)).toBe(true);
    }
    expect(parsed.seats.find((seat: any) => seat.seat === 'a1').rawText).toContain('home line value');
    expect(parsed.seats.find((seat: any) => seat.seat === 'manager').parsedJson.ui_title).toBe('Shadow 2-leg card');
    expect(content).not.toContain(SECRET);
    expect(content).not.toContain('apiKey');
    expect(content).not.toContain('groqApiKey');
  });

  it('regression (a): Critic and Manager see real fundamentals, injuries, market, venue, and as-of from a stub snapshot', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => JSON.stringify(DOSSIER_CRITIC_CARD);
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    expect('unifiedDossier' in (snapshot as any)).toBe(false);
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-dossier-regression' });

    expect(report.finalStatus).toBe('ok');
    const criticPrompt = calls.critic[0]!.prompt;
    const managerPrompt = calls.manager[0]!.prompt;
    for (const prompt of [criticPrompt, managerPrompt]) {
      expect(prompt).toContain('=== GAME DOSSIER: mens-college-basketball-40190001 ===');
      expect(prompt).toContain('=== GAME DOSSIER: mens-college-basketball-40190002 ===');
      expect(prompt).toContain('Fundamentals: W-L 8-2/5-5 L5 4-1/2-3 Net Margin +13.9/-2.4');
      expect(prompt).toContain('Venue: Cameron Indoor Stadium (Durham, NC, USA) [indoor]');
      expect(prompt).toContain('Injuries: Health Balance: uncertain_questionable Summary: 0O1Q vs 1O0Q');
      expect(prompt).toContain('Market: ML Duke(-330)');
      expect(prompt).toContain('Steam: neutral');
      expect(prompt).toContain('Divergence: none');
      expect(prompt).toContain('As of: 2026-12-19T17:00:00.000Z');
      // Game 2 has no dossier Injuries line: its injuries come from the injuries section.
      expect(prompt).toContain('Injuries: Health Balance: away_advantage Summary: 2O1Q vs 1O2Q');
      // Game 2 carries Venue in its dossier instead of the intel block.
      expect(prompt).toContain('Venue: Rupp Arena (Lexington, KY, USA) [indoor]');
      expect(prompt).toContain('As of: 2026-12-19T17:05:00.000Z');
      expect(prompt).not.toContain('Fundamentals: Unavailable');
      expect(prompt).not.toContain('Market: Unavailable');
      expect(prompt).not.toContain('Injuries: None');
    }
    expect(managerPrompt).toContain('Overlap: 1 rows');
    expect(report.errors).toEqual([]);
  });

  it('enumerates exact cited rows for the Critic and lets the Manager run when verdicts match', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => JSON.stringify(DOSSIER_CRITIC_CARD);
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-critic-enumerated-ok' });

    expect(calls.critic).toHaveLength(1);
    expect(calls.manager).toHaveLength(1);
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      overlap: 1,
      overlapRows: ['R1'],
      a1Rows: ['R1', 'R5'],
      a2Rows: ['R1'],
      level: 'low',
      reason: 'low_proposer_row_overlap',
      approvedRowIds: ['R1', 'R5'],
      approvedRowsByProposer: { a1Only: ['R5'], a2Only: [], both: ['R1'] },
      managerOutcome: 'ok',
    });
    const criticPrompt = calls.critic[0]!.prompt;
    const row1Line = '1. row: R1 | market: spread | side: GT | label: SPR GT +7.5(-110) | analyst reason: a1: home form edge; a2: market steam edge';
    const row5Line = '2. row: R5 | market: total | side: over | label: TOT O 148.5(-110) | analyst reason: a1: totals value';
    expect(criticPrompt).toContain(row1Line);
    expect(criticPrompt).toContain(row5Line);
    expect(criticPrompt.indexOf(row1Line)).toBeLessThan(criticPrompt.indexOf(row5Line));
    expect(criticPrompt).toContain('verdicts MUST contain exactly 2 entries: the rows R1, R5, in the exact same order.');
    expect(calls.critic[0]!.config.responseJsonSchema.properties.verdicts.items.properties.row.enum).toEqual(['R1', 'R5']);
    expect(calls.critic[0]!.config.responseJsonSchema.properties.verdicts.items.properties.verdict.enum).toEqual([
      'approve',
      'veto',
      'risk',
    ]);
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('ok');
    expect(criticSeat.repaired).toBe(false);
    expect(criticSeat.citedRows).toEqual(['R1', 'R5']);
    expect(criticSeat.criticTask).toEqual([
      {
        row: 'R1',
        market: 'spread',
        side: 'GT',
        label: 'SPR GT +7.5(-110)',
        analystReason: 'a1: home form edge; a2: market steam edge',
        analystReasons: [
          { seat: 'a1', reason: 'home form edge' },
          { seat: 'a2', reason: 'market steam edge' },
        ],
        engineVeto: { failure: null, skippedChecks: ['pFinal', 'edge'] },
        lineCheck: {
          status: 'matched',
          movement: 'none',
          rowLine: 'SPR GT +7.5(-110)',
          sourceLine: 'SPR Duke -7.5(-110) / Georgia Tech +7.5(-110)',
          sourceAsOf: '2026-12-19T17:00:00.000Z',
          reason: 'row line matches snapshot source; as of 2026-12-19T17:00:00.000Z; no movement against pick',
        },
      },
      {
        row: 'R5',
        market: 'total',
        side: 'over',
        label: 'TOT O 148.5(-110)',
        analystReason: 'a1: totals value',
        analystReasons: [{ seat: 'a1', reason: 'totals value' }],
        engineVeto: { failure: null, skippedChecks: ['pFinal', 'edge'] },
        lineCheck: {
          status: 'matched',
          movement: 'none',
          rowLine: 'TOT O 148.5(-110)',
          sourceLine: 'TOT O 148.5(-110) / U 148.5(-110)',
          sourceAsOf: '2026-12-19T17:00:00.000Z',
          reason: 'row line matches snapshot source; as of 2026-12-19T17:00:00.000Z; no movement against pick',
        },
      },
    ]);
    expect(criticSeat.parsedJson).toEqual(DOSSIER_CRITIC_CARD);
    expect((report.finalManagerResult as any).picks).toEqual([{ row: 'R1' }]);
  });

  it('does not veto matched snapshot lines for line movement and records the cleared verdicts', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'veto', note: 'line movement against the pick' },
          { row: 'R5', verdict: 'risk', note: 'line movement against the pick' },
        ],
      });
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-matched-lines' });

    const criticPrompt = calls.critic[0]!.prompt;
    expect(criticPrompt).toContain('line check: matched');
    expect(criticPrompt).toContain('row line matches snapshot source');
    expect(criticPrompt).toContain('SPR Duke -7.5(-110) / Georgia Tech +7.5(-110)');
    expect(criticPrompt).toContain('TOT O 148.5(-110) / U 148.5(-110)');
    expect(criticPrompt).toMatch(/SPR -7\.5\/\s*\+7\.5/);
    expect(criticPrompt).toContain('TOT O 148.5/U 148.5');
    expect(criticPrompt).toContain('Line movement rubric: judge movement ONLY between the row placed line');
    expect(criticPrompt).toContain('general slate-level caution is not a row defect');
    expect(criticPrompt).toContain('do not veto or flag it for line movement against the pick');
    expect(calls.critic[0]!.systemInstruction).toContain('MUST cite a specific defect in that row');
    expect(calls.critic[0]!.systemInstruction).toContain('general slate-level caution is not a defect in a row');
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      criticBlanketVeto: false,
      approvedRowIds: ['R1', 'R5'],
      criticVerdictCounts: { approve: 2, veto: 0, risk: 0 },
      criticBlanketVetoReasonCounts: {},
      criticLineGuardAdjustments: [
        {
          row: 'R1',
          from: 'veto',
          to: 'approve',
          action: 'cleared_false_movement_veto',
          basis: 'matched/none',
        },
        {
          row: 'R5',
          from: 'risk',
          to: 'approve',
          action: 'cleared_false_movement_veto',
          basis: 'matched/none',
        },
      ],
    });
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect((criticSeat.parsedJson as any).verdicts.map((entry: any) => entry.verdict)).toEqual([
      'approve',
      'approve',
    ]);
  });

  it('drops a previous-day row before the Critic and records per-seat freshness counts and age range', async () => {
    handlers.a1 = () =>
      JSON.stringify({
        ...DOSSIER_A1_CARD,
        picks: [
          { row: 'R1', note: 'home form edge' },
          { row: 'R7', note: 'previous-day edge' },
        ],
        parlay: { rows: ['R1', 'R7'], targetFit: 'in' },
      });
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [{ row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' }],
      });
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const request = makeDossierRequest();
    request.data = String(request.data).replace(
      'as of 2026-12-19T17:05:00.000Z',
      'as of 2026-12-18T17:00:00.000Z'
    );
    const snapshot = adaptShadowSnapshot(request);
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-mixed-freshness' });

    expect(calls.a1[0]!.prompt).toContain('R7:1440m:stale_date:STALE_DO_NOT_PROPOSE');
    expect(calls.critic[0]!.prompt).toContain('row: R1');
    expect(calls.critic[0]!.prompt).not.toContain('row: R7');
    const a1 = report.seats.find((seat) => seat.seat === 'a1')!;
    expect(a1.parsedJson).toMatchObject({
      picks: [{ row: 'R1' }],
    });
    expect((a1.parsedJson as any).parlay).toBeUndefined();
    expect(a1.freshness).toMatchObject({
      thresholdMinutes: 360,
      rowsInBoard: 12,
      droppedForFreshness: 6,
      proposalRowsDropped: 1,
      oldestLineAgeMinutes: 1440,
      newestLineAgeMinutes: 0,
      ageUnavailableRows: 0,
    });
    expect(a1.freshness?.droppedRowIds).toEqual(['R7', 'R8', 'R9', 'R10', 'R11', 'R12']);
    for (const seat of report.seats) {
      expect(seat.freshness?.thresholdMinutes).toBe(360);
      expect(seat.freshness?.droppedForFreshness).toBe(6);
      expect(seat.freshness?.oldestLineAgeMinutes).toBe(1440);
      expect(seat.freshness?.newestLineAgeMinutes).toBe(0);
    }
    expect(report.freshness).toMatchObject({
      thresholdMinutes: 360,
      rowsInBoard: 12,
      droppedForFreshness: 6,
      oldestLineAgeMinutes: 1440,
      newestLineAgeMinutes: 0,
      ageUnavailableRows: 0,
    });
  });

  it('flags steam, names steam_against_leg on the line check and contra_steam_leg on the engine veto, and reports steam and missing-opening counts', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' },
          { row: 'R5', verdict: 'approve', note: 'totals value' },
        ],
      });
    handlers.manager = () => JSON.stringify({ ...DOSSIER_MANAGER_CARD, picks: [{ row: 'R5' }] });
    const request = makeDossierRequest();
    request.data = String(request.data).replace(
      'Market: ML Duke(-330) / Georgia Tech(+260) | SPR Duke -7.5(-110) / Georgia Tech +7.5(-110) | TOT O 148.5(-110) / U 148.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z',
      'Market: ML Duke(-330) / Georgia Tech(+260) | SPR Duke -7.5(-110) / Georgia Tech +7.5(-110) | TOT O 148.5(-110) / U 148.5(-110) | Open: SPR Duke -5.5(-110) / Georgia Tech +5.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Duke -7.5(-110) / Georgia Tech +7.5(-110) | Steam: TOWARD home Duke (-5.5 -> -7.5, 2.0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z'
    );
    const snapshot = adaptShadowSnapshot(request);
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-steam-against-leg' });

    const criticPrompt = calls.critic[0]!.prompt;
    expect(criticPrompt).toContain('opening=+5.5');
    expect(criticPrompt).toContain('current=+7.5');
    expect(criticPrompt).toContain('delta=+2');
    expect(criticPrompt).toContain('steam=true');
    expect(criticPrompt).toContain('steam_against_leg');
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    const r1Task = criticSeat.criticTask?.find((entry) => entry.row === 'R1');
    const r5Task = criticSeat.criticTask?.find((entry) => entry.row === 'R5');
    expect(r1Task?.lineCheck?.status).toBe('steam_against_leg');
    expect(r1Task?.lineCheck?.reason).toContain('steam_against_leg');
    expect(r1Task?.lineMovement).toMatchObject({
      opening: { status: 'present', value: 5.5 },
      current: { status: 'present', value: 7.5 },
      delta: 2,
      direction: 'up',
      steam: true,
      steamAgainstLeg: true,
    });
    expect(r5Task?.lineCheck?.status).toBe('matched');
    expect(r5Task?.lineMovement).toBeUndefined();
    expect(criticPrompt).toContain('movement: opening=opening_missing');
    expect(criticPrompt).toContain('current=+148.5');
    expect(criticPrompt).toContain('delta=missing');
    expect(criticPrompt).toContain('steam=false');

    const verdicts = (criticSeat.parsedJson as any).verdicts;
    const r1Verdict = verdicts.find((entry: any) => entry.row === 'R1');
    expect(r1Verdict.verdict).toBe('veto');
    expect(r1Verdict.note).toContain('contra_steam_leg');
    expect(r1Task?.engineVeto?.failure).toBe('contra_steam_leg: R1');
    expect(report.consensus?.criticLineGuardAdjustments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          row: 'R1',
          from: 'approve',
          to: 'veto',
          action: 'vetoed_engine_veto',
          basis: 'contra_steam_leg: R1',
        }),
      ])
    );
    expect(report.steam).toEqual({
      thresholdPoints: 1,
      thresholdMoneyline: 20,
      windowMinutes: 30,
      rowsInBoard: 12,
      steamCount: 2,
      steamRowIds: ['R1', 'R2'],
      steamForLegCount: 1,
      steamForLegRowIds: ['R2'],
      steamAgainstLegCount: 1,
      steamAgainstLegRowIds: ['R1'],
      steamUnavailableCount: 0,
      steamUnavailableRowIds: [],
      steamUnavailableReasons: [],
      missingOpeningLineCount: 10,
      missingOpeningLineRowIds: ['R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'],
    });
    expect(report.freshness).toMatchObject({
      steamCount: 2,
      missingOpeningLineCount: 10,
    });
    for (const seat of report.seats) {
      expect(seat.freshness?.steamCount).toBe(2);
      expect(seat.freshness?.missingOpeningLineCount).toBe(10);
    }
  });

  it('relabels a movement-only veto on a stale/another-day snapshot as a named stale-line reason', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'veto', note: 'line movement against the pick' },
          { row: 'R5', verdict: 'veto', note: 'line movement against the pick' },
        ],
      });
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const request = makeDossierRequest();
    request.data = String(request.data).replaceAll(
      '2026-12-19T17:00:00.000Z',
      '2026-12-20T17:00:00.000Z'
    ).replaceAll('2026-12-19T17:05:00.000Z', '2026-12-20T17:05:00.000Z');
    const snapshot = adaptShadowSnapshot(request);
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-stale-lines' });

    expect(calls.critic[0]!.prompt).toContain('line check: stale_line_date');
    expect(calls.critic[0]!.prompt).toContain('snapshot source as-of is after event start');
    expect(report.finalStatus).toBe('no_play');
    expect(report.consensus).toMatchObject({
      criticBlanketVeto: true,
      approvedRowIds: [],
      criticVerdictCounts: { approve: 0, veto: 2, risk: 0 },
      criticBlanketVetoReasonCounts: { stale_line: 2 },
    });
    expect(report.consensus?.criticLineGuardAdjustments).toHaveLength(2);
    for (const adjustment of report.consensus?.criticLineGuardAdjustments || []) {
      expect(adjustment.action).toBe('relabeled_stale_line');
      expect(adjustment.basis).toBe('stale_line_date');
    }
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    for (const entry of (criticSeat.parsedJson as any).verdicts) {
      expect(entry.verdict).toBe('veto');
      expect(entry.note).toContain('stale_line_date');
      expect(entry.note).not.toContain('line movement against');
    }
  });

  it('records a blanket veto with verdict and veto-reason counts in consensus', async () => {
    handlers.a1 = () =>
      JSON.stringify({
        ...DOSSIER_A1_CARD,
        picks: [
          { row: 'R1', note: 'home form edge' },
          { row: 'R2', note: 'spread value' },
          { row: 'R5', note: 'totals value' },
        ],
        parlay: { rows: ['R1', 'R2', 'R5'], targetFit: 'in' },
      });
    handlers.a2 = () =>
      JSON.stringify({
        ...DOSSIER_A2_CARD,
        picks: [
          { row: 'R1', note: 'market steam edge' },
          { row: 'R6', note: 'under value' },
        ],
        parlay: { rows: ['R1', 'R6'], targetFit: 'in' },
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'veto', note: 'heavy chalk risk' },
          { row: 'R2', verdict: 'veto', note: 'bare-exception risk' },
          { row: 'R5', verdict: 'veto', note: 'totals variance' },
          { row: 'R6', verdict: 'veto', note: 'injury risk' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DOSSIER_MANAGER_CARD,
        picks: [],
        wageringPass: true,
        criticApproved: false,
      });
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-blanket-reasons' });

    expect(report.finalStatus).toBe('no_play');
    expect(report.errors).toEqual([]);
    expect(report.consensus).toMatchObject({
      criticBlanketVeto: true,
      approvedRowIds: [],
      managerOutcome: 'no_play',
      noPlayCause: 'no_approved_rows',
      criticVerdictCounts: { approve: 0, veto: 4, risk: 0 },
      criticBlanketVetoReasonCounts: {
        heavy_chalk: 1,
        bare_exception: 1,
        injury_health: 1,
        other: 1,
      },
      criticLineGuardAdjustments: [],
    });
  });

  it('repairs one Critic verdict violation when the retry returns the exact rows in order', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    const missingRowCard = {
      seat: 'critic',
      verdicts: [{ row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' }],
    };
    handlers.critic = (_options, callNumber) =>
      JSON.stringify(callNumber === 1 ? missingRowCard : DOSSIER_CRITIC_CARD);
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-critic-verdict-repair' });

    expect(calls.critic).toHaveLength(2);
    expect(calls.manager).toHaveLength(1);
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    const repairPrompt = calls.critic[1]!.prompt;
    expect(repairPrompt).toContain('Expected rows in exact order (2 entries): R1, R5');
    expect(repairPrompt).toContain('Return exactly one verdict per expected row, in the same order.');
    expect(repairPrompt).toContain('Do NOT add rows, omit rows, duplicate rows, reorder rows, or emit picks/row_risks.');
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('ok');
    expect(criticSeat.repaired).toBe(true);
    expect(criticSeat.citedRows).toEqual(['R1', 'R5']);
    expect(criticSeat.attempts[0]!.violationCodes).toEqual(['MISSING_ROW_VERDICT']);
    expect(criticSeat.attempts[0]!.rawVerdicts).toEqual(missingRowCard.verdicts);
    expect(criticSeat.attempts[1]!.violationCodes).toBeUndefined();
  });

  for (const scenario of [
    {
      label: 'adds an extra uncited row',
      verdicts: [
        { row: 'R1', verdict: 'approve', note: 'cleanest leg' },
        { row: 'R5', verdict: 'risk', note: 'totals variance' },
        { row: 'R9', verdict: 'approve', note: 'extra row' },
      ],
      code: 'UNCITED_ROW',
      offendingRow: 'R9',
    },
    {
      label: 'omits a cited row',
      verdicts: [{ row: 'R1', verdict: 'approve', note: 'cleanest leg' }],
      code: 'MISSING_ROW_VERDICT',
      offendingRow: 'R5',
    },
    {
      label: 'reorders the cited rows',
      verdicts: [
        { row: 'R5', verdict: 'risk', note: 'totals variance' },
        { row: 'R1', verdict: 'approve', note: 'cleanest leg' },
      ],
      code: 'VERDICT_ROW_ORDER_MISMATCH',
      offendingRow: 'R1, R5',
    },
  ]) {
    it(`rejects a Critic that ${scenario.label} after repair and fails closed NO PLAY`, async () => {
      handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
      handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
      const badCard = { seat: 'critic', verdicts: scenario.verdicts };
      handlers.critic = () => JSON.stringify(badCard);
      handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
      const snapshot = adaptShadowSnapshot(makeDossierRequest());
      const report = await runSwarm(snapshot, {
        timeoutMs: 5000,
        runId: `run-critic-${scenario.code.toLowerCase()}`,
      });

      expect(calls.critic).toHaveLength(2);
      expect(calls.manager).toHaveLength(0);
      expect(calls.critic[1]!.prompt).toContain('Expected rows in exact order (2 entries): R1, R5');
      expect(calls.critic[1]!.prompt).toContain(`critic verdict contract violated`);
      expect(report.finalStatus).toBe('failed');
      expect(report.finalManagerResult).toBeNull();
      const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
      expect(criticSeat.status).toBe('invalid');
      expect(criticSeat.repaired).toBe(false);
      expect(criticSeat.citedRows).toEqual(['R1', 'R5']);
      expect(criticSeat.violationCodes).toEqual([scenario.code]);
      expect(criticSeat.validation.violationCodes).toEqual([scenario.code]);
      expect(criticSeat.rawVerdicts).toEqual(scenario.verdicts);
      expect(criticSeat.attempts).toHaveLength(2);
      for (const attempt of criticSeat.attempts) {
        expect(attempt.rawVerdicts).toEqual(scenario.verdicts);
        expect(attempt.violationCodes).toEqual([scenario.code]);
      }
      const criticError = report.errors.find((error) => error.seat === 'critic' && /one repair/.test(error.message))!;
      expect(criticError.message).toContain(scenario.offendingRow);
      expect(criticError.message).toContain('R1, R5');
      expect(criticError.violationCodes).toEqual([scenario.code]);
      expect(criticError.rawVerdicts).toEqual(scenario.verdicts);
      expect(report.seats.find((seat) => seat.seat === 'manager')!.status).toBe('skipped');
      expect(report.errors.some((error) => /Manager was not run/.test(error.message))).toBe(true);
    });
  }

  it('coerces the old free-pick Critic shape onto the enumerated cited rows when ids match', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    const oldFreePickCard = {
      seat: 'critic',
      picks: [{ row: 'R1', note: 'cleanest leg' }],
      edge: 1.1,
      key_risk: 'guard risk',
      confidence: 0.58,
      status: 'ok',
      row_risks: [
        { row: 'R1', key_risk: 'injury risk' },
        { row: 'R5', key_risk: 'totals variance' },
      ],
    };
    handlers.critic = () => JSON.stringify(oldFreePickCard);
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, {
      timeoutMs: 5000,
      runId: 'run-critic-legacy-picks-coerced',
    });

    expect(calls.critic).toHaveLength(1);
    expect(calls.manager).toHaveLength(1);
    expect(report.finalStatus).toBe('ok');
    expect(report.errors).toEqual([]);
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('ok');
    expect(criticSeat.repaired).toBe(false);
    expect(criticSeat.coercedFromLegacy).toBe(true);
    expect(criticSeat.validation.coercedFromLegacy).toBe(true);
    expect(criticSeat.parsedJson).toEqual({
      seat: 'critic',
      verdicts: [
        { row: 'R1', verdict: 'approve', note: 'cleanest leg' },
        { row: 'R5', verdict: 'risk', note: 'totals variance' },
      ],
      key_risk: 'guard risk',
      confidence: 0.58,
      status: 'ok',
    });
    expect(criticSeat.rawPicks).toEqual(oldFreePickCard.picks);
    expect(criticSeat.rawVerdicts).toEqual((criticSeat.parsedJson as any).verdicts);
    expect(criticSeat.attempts[0]!.coercedFromLegacy).toBe(true);
    expect((report.finalManagerResult as any).picks).toEqual([{ row: 'R1' }]);
    const digest = criticSeat.criticRequest!;
    expect(digest.taskPresent).toBe(true);
    expect(digest.taskRows).toEqual(['R1', 'R5']);
    expect(digest.verdictOutputFormatPresent).toBe(true);
    expect(digest.legacyScorecardFormatPresent).toBe(false);
    expect(digest.enumeratedSystemInstruction).toBe(true);
    expect(digest.responseFormatType).toBe('json_schema');
    expect(digest.responseFormatStrict).toBe(true);
    expect(digest.responseFormatName).toBe('swarm_response');
    expect(digest.schemaRowEnum).toEqual(['R1', 'R5']);
    expect(digest.bodySha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('fails legacy Critic picks that reference an uncited row with named LEGACY_ROW_MISMATCH', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    const mismatchedLegacyCard = {
      seat: 'critic',
      picks: [{ row: 'R1', note: 'cleanest leg' }],
      edge: 1.1,
      key_risk: 'guard risk',
      confidence: 0.58,
      status: 'ok',
      row_risks: [
        { row: 'R1', key_risk: 'injury risk' },
        { row: 'R9', key_risk: 'uncited row risk' },
      ],
    };
    handlers.critic = () => JSON.stringify(mismatchedLegacyCard);
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, {
      timeoutMs: 5000,
      runId: 'run-critic-legacy-picks-mismatch',
    });

    expect(calls.critic).toHaveLength(2);
    expect(calls.manager).toHaveLength(0);
    expect(calls.critic[1]!.prompt).toContain('Expected rows in exact order (2 entries): R1, R5');
    expect(calls.critic[1]!.prompt).toContain('LEGACY_ROW_MISMATCH');
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('invalid');
    expect(criticSeat.repaired).toBe(false);
    expect(criticSeat.violationCodes).toEqual(['LEGACY_ROW_MISMATCH']);
    expect(criticSeat.validation.error).toMatch(/R9/);
    expect(criticSeat.rawPicks).toEqual(mismatchedLegacyCard.picks);
    expect(criticSeat.rawVerdicts).toEqual([]);
    expect(report.seats.find((seat) => seat.seat === 'manager')!.status).toBe('skipped');
    const criticError = report.errors.find((error) => error.seat === 'critic' && /one repair/.test(error.message))!;
    expect(criticError.violationCodes).toEqual(['LEGACY_ROW_MISMATCH']);
    expect(criticError.message).toMatch(/R9/);
  });

  it('tries the next critic seat after the primary fails schema twice, keeping the same enumerated prompt and recording the answering seat', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    const invalidPrimaryCard = {
      seat: 'critic',
      verdicts: [{ row: 'R1', verdict: 'approve', note: 'missing cited row R5' }],
    };
    handlers.critic = () => JSON.stringify(invalidPrimaryCard);
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const backupCalls: any[] = [];
    ProviderRegistry.register({
      providerName: 'shadow-critic-backup-mock',
      async call(options: any) {
        backupCalls.push({
          prompt: options.prompt,
          systemInstruction: options.systemInstruction,
          config: options.config,
          modelName: options.modelName,
        });
        return JSON.stringify(DOSSIER_CRITIC_CARD);
      },
    } as any);
    const request = makeDossierRequest();
    const criticConfig = request.settings.agents.find((agent: any) => agent.id === 'critic');
    criticConfig.fallbackProviders = [
      { provider: 'shadow-critic-backup-mock', model: 'mock-critic-backup-model', apiKey: SECRET },
    ];
    const snapshot = adaptShadowSnapshot(request);
    expect(JSON.stringify(snapshot)).not.toContain(SECRET);
    const report = await runSwarm(snapshot, {
      timeoutMs: 5000,
      runId: 'run-critic-seat-fallback',
    });

    expect(calls.critic).toHaveLength(2);
    expect(backupCalls).toHaveLength(1);
    expect(calls.manager).toHaveLength(1);
    expect(report.finalStatus).toBe('ok');
    expect(report.finalManagerResult).not.toBeNull();
    expect(backupCalls[0]!.modelName).toBe('mock-critic-backup-model');
    expect(backupCalls[0]!.prompt).toBe(calls.critic[0]!.prompt);
    expect(backupCalls[0]!.prompt).toContain('verdicts MUST contain exactly 2 entries: the rows R1, R5, in the exact same order.');
    expect(backupCalls[0]!.systemInstruction).toBe(calls.critic[0]!.systemInstruction);
    expect(backupCalls[0]!.config.responseJsonSchema).toEqual(calls.critic[0]!.config.responseJsonSchema);
    expect(backupCalls[0]!.config.strictJsonSchema).toBe(true);
    expect(backupCalls[0]!.config.responseJsonSchema.additionalProperties).toBe(false);
    expect(backupCalls[0]!.config.responseJsonSchema.properties.verdicts.minItems).toBe(2);
    expect(backupCalls[0]!.config.responseJsonSchema.properties.verdicts.maxItems).toBe(2);

    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('ok');
    expect(criticSeat.provider).toBe('shadow-critic-backup-mock');
    expect(criticSeat.model).toBe('mock-critic-backup-model');
    expect(criticSeat.configuredProvider).toBe(PROVIDERS.critic);
    expect(criticSeat.configuredModel).toBe('mock-critic-model');
    expect(criticSeat.answeredBy).toEqual({
      seat: 'critic',
      role: 'Risk Critic',
      provider: 'shadow-critic-backup-mock',
      model: 'mock-critic-backup-model',
      source: 'fallback',
      fallbackIndex: 1,
    });
    expect(criticSeat.triedCriticSeats).toHaveLength(2);
    expect(criticSeat.triedCriticSeats![0]).toMatchObject({
      provider: PROVIDERS.critic,
      model: 'mock-critic-model',
      source: 'primary',
      status: 'invalid',
      attempts: 2,
      violationCodes: ['MISSING_ROW_VERDICT'],
    });
    expect(criticSeat.triedCriticSeats![1]).toMatchObject({
      provider: 'shadow-critic-backup-mock',
      model: 'mock-critic-backup-model',
      source: 'fallback',
      status: 'ok',
      attempts: 1,
    });
    expect(criticSeat.attempts).toHaveLength(3);
    expect(criticSeat.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 3]);
    expect(criticSeat.attempts[0]!.violationCodes).toEqual(['MISSING_ROW_VERDICT']);
    expect(criticSeat.attempts[1]!.violationCodes).toEqual(['MISSING_ROW_VERDICT']);
    expect(criticSeat.attempts[2]!.provider).toBe('shadow-critic-backup-mock');
    expect(criticSeat.attempts[2]!.criticRequest!.taskRows).toEqual(['R1', 'R5']);
    expect(report.errors.some((error) => /trying next critic seat/.test(error.message))).toBe(true);
  });

  it('falls through a 429 on the OpenRouter critic to backup providers, logs seat/provider/model/status/attempt and the backup that answered, and returns a valid manager response', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => {
      throw Object.assign(
        new Error('[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: free-models-per-day'),
        { status: 429 },
      );
    };
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const primaryProvider = PROVIDERS.critic;
    const backup1Provider = 'shadow-critic-capacity-mock-1';
    const backup2Provider = 'shadow-critic-capacity-mock-2';
    const backup1Model = 'capacity-mock-model-1';
    const backup2Model = 'capacity-mock-model-2';
    let backup1Calls = 0;
    const backup2Captured: Array<any> = [];
    ProviderRegistry.register({
      providerName: backup1Provider,
      async call() {
        backup1Calls += 1;
        throw Object.assign(
          new Error('[RATE_LIMIT_429] Gemini quota exceeded: daily request quota exhausted'),
          { status: 429 },
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: backup2Provider,
      async call(options: any) {
        backup2Captured.push({
          prompt: options.prompt,
          systemInstruction: options.systemInstruction,
          config: options.config,
          modelName: options.modelName,
        });
        return JSON.stringify(DOSSIER_CRITIC_CARD);
      },
    } as any);
    const request = makeDossierRequest();
    const criticConfig = request.settings.agents.find((agent: any) => agent.id === 'critic');
    criticConfig.fallbackProviders = [
      { provider: backup1Provider, model: backup1Model },
      { provider: backup2Provider, model: backup2Model },
    ];
    const snapshot = adaptShadowSnapshot(request);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let report: Awaited<ReturnType<typeof runSwarm>>;
    let warnLines: string[] = [];
    let infoLines: string[] = [];
    try {
      report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-critic-429-fallback' });
    } finally {
      warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      infoLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }

    expect(calls.critic).toHaveLength(1);
    expect(backup1Calls).toBe(1);
    expect(backup2Captured).toHaveLength(1);
    expect(calls.manager).toHaveLength(1);
    expect(report.finalStatus).toBe('ok');
    expect(report.finalManagerResult).toMatchObject({
      ui_title: 'Shadow dossier card',
      wageringPass: false,
      criticApproved: true,
    });
    expect(calls.manager[0]!.prompt).toContain('totals variance');

    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('ok');
    expect(criticSeat.provider).toBe(backup2Provider);
    expect(criticSeat.model).toBe(backup2Model);
    expect(criticSeat.configuredProvider).toBe(primaryProvider);
    expect(criticSeat.answeredBy).toEqual({
      seat: 'critic',
      role: 'Risk Critic',
      provider: backup2Provider,
      model: backup2Model,
      source: 'fallback',
      fallbackIndex: 2,
    });
    expect(criticSeat.triedCriticSeats).toHaveLength(3);
    expect(criticSeat.triedCriticSeats![0]).toMatchObject({
      provider: primaryProvider,
      model: 'mock-critic-model',
      source: 'primary',
      status: 'error',
    });
    expect(criticSeat.triedCriticSeats![1]).toMatchObject({
      provider: backup1Provider,
      model: backup1Model,
      source: 'fallback',
      status: 'error',
    });
    expect(criticSeat.triedCriticSeats![2]).toMatchObject({
      provider: backup2Provider,
      model: backup2Model,
      source: 'fallback',
      status: 'ok',
    });
    expect(criticSeat.providerFailures).toHaveLength(2);
    expect(criticSeat.providerFailures![0]).toMatchObject({
      seat: 'critic',
      provider: primaryProvider,
      model: 'mock-critic-model',
      status: 429,
      attempt: 1,
      kind: 'capacity',
    });
    expect(criticSeat.providerFailures![1]).toMatchObject({
      seat: 'critic',
      provider: backup1Provider,
      model: backup1Model,
      status: 429,
      attempt: 1,
      kind: 'capacity',
    });

    // The backup answers with the same seat content/schema: no trimming or capability downgrade.
    expect(backup2Captured[0]!.modelName).toBe(backup2Model);
    expect(backup2Captured[0]!.prompt).toBe(calls.critic[0]!.prompt);
    expect(backup2Captured[0]!.systemInstruction).toBe(calls.critic[0]!.systemInstruction);
    expect(backup2Captured[0]!.config.responseJsonSchema).toEqual(calls.critic[0]!.config.responseJsonSchema);
    expect(backup2Captured[0]!.config.strictJsonSchema).toBe(true);
    expect(backup2Captured[0]!.config.maxTokens).toBe(calls.critic[0]!.config.maxTokens);

    const primaryLog = warnLines.find((line) => line.includes('provider=' + primaryProvider));
    expect(primaryLog).toBeTruthy();
    expect(primaryLog).toContain('seat=critic');
    expect(primaryLog).toContain('model=mock-critic-model');
    expect(primaryLog).toContain('status=429');
    expect(primaryLog).toContain('attempt=1');
    expect(primaryLog).toContain('free-models-per-day');
    const backup1Log = warnLines.find((line) => line.includes('provider=' + backup1Provider));
    expect(backup1Log).toContain('seat=critic');
    expect(backup1Log).toContain('model=' + backup1Model);
    expect(backup1Log).toContain('status=429');
    expect(backup1Log).toContain('attempt=1');
    const answeredLog = infoLines.find((line) => line.includes('answeredBy=' + backup2Provider + '/' + backup2Model));
    expect(answeredLog).toBeTruthy();
    expect(answeredLog).toContain('seat=critic');
    expect(answeredLog).toContain('provider=' + backup2Provider);
    expect(answeredLog).toContain('model=' + backup2Model);
    expect(answeredLog).toContain('status=200');
    expect(answeredLog).toContain('attempt=1');
  });

  it('reports all_providers_exhausted with every provider reason when every critic backup returns 429', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => {
      throw Object.assign(
        new Error('[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: free-models-per-day'),
        { status: 429 },
      );
    };
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const backupSpecs = [
      {
        provider: 'shadow-critic-exhausted-mock-1',
        model: 'exhausted-mock-model-1',
        message: '[RATE_LIMIT_429] Gemini quota exceeded: daily request quota exhausted',
      },
      {
        provider: 'shadow-critic-exhausted-mock-2',
        model: 'exhausted-mock-model-2',
        message: '[RATE_LIMIT_429] Cohere too many requests: trial quota reached',
      },
      {
        provider: 'shadow-critic-exhausted-mock-3',
        model: 'exhausted-mock-model-3',
        message: '[RATE_LIMIT_429] Groq rate limit exceeded: tokens per minute',
      },
    ];
    const backupCalls: Record<string, number> = {};
    for (const spec of backupSpecs) {
      backupCalls[spec.provider] = 0;
      ProviderRegistry.register({
        providerName: spec.provider,
        async call() {
          backupCalls[spec.provider] = (backupCalls[spec.provider] || 0) + 1;
          throw Object.assign(new Error(spec.message), { status: 429 });
        },
      } as any);
    }
    const request = makeDossierRequest();
    const criticConfig = request.settings.agents.find((agent: any) => agent.id === 'critic');
    criticConfig.fallbackProviders = backupSpecs.map((spec) => ({ provider: spec.provider, model: spec.model }));
    const snapshot = adaptShadowSnapshot(request);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let report: Awaited<ReturnType<typeof runSwarm>>;
    let warnLines: string[] = [];
    let infoLines: string[] = [];
    try {
      report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-critic-all-exhausted' });
    } finally {
      warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      infoLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }

    expect(calls.critic).toHaveLength(1);
    for (const spec of backupSpecs) {
      expect(backupCalls[spec.provider]).toBe(1);
    }
    expect(calls.manager).toHaveLength(0);
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();

    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('error');
    expect(criticSeat.errorCode).toBe('all_providers_exhausted');
    expect(criticSeat.error).toContain('all_providers_exhausted');
    expect(criticSeat.error).toContain('free-models-per-day');
    expect(criticSeat.error).toContain('quota exceeded');
    expect(criticSeat.error).toContain('too many requests');
    expect(criticSeat.error).toContain('rate limit exceeded');
    expect(criticSeat.providerFailures).toHaveLength(4);
    for (const failure of criticSeat.providerFailures!) {
      expect(failure).toMatchObject({ seat: 'critic', status: 429, attempt: 1, kind: 'capacity' });
    }
    expect(criticSeat.providerFailures!.map((failure) => failure.provider)).toEqual([
      PROVIDERS.critic,
      ...backupSpecs.map((spec) => spec.provider),
    ]);
    expect(criticSeat.triedCriticSeats).toHaveLength(4);
    expect(criticSeat.triedCriticSeats!.every((trial) => trial.status === 'error')).toBe(true);

    const namedError = report.errors.find(
      (entry) => entry.seat === 'critic' && entry.errorCode === 'all_providers_exhausted',
    );
    expect(namedError).toBeDefined();
    expect(namedError!.message).toContain('all_providers_exhausted');
    expect(namedError!.providerFailures).toHaveLength(4);
    expect(namedError!.message).toContain('free-models-per-day');
    expect(namedError!.message).toContain('quota exceeded');
    expect(namedError!.message).toContain('too many requests');
    expect(namedError!.message).toContain('rate limit exceeded');

    for (const provider of [PROVIDERS.critic, ...backupSpecs.map((spec) => spec.provider)]) {
      const providerLog = warnLines.find((line) => line.includes('provider=' + provider));
      expect(providerLog, `missing provider=${provider}; warn lines:\n${warnLines.join('\n')}`).toBeTruthy();
      expect(providerLog).toContain('seat=critic');
      expect(providerLog).toContain('status=429');
      expect(providerLog).toContain('attempt=1');
    }
    const exhaustedLog = warnLines.find(
      (line) => line.includes('[ShadowSeatProvider]') && line.includes('outcome=all_providers_exhausted'),
    );
    expect(exhaustedLog, `missing exhausted seat log; warn lines:\n${warnLines.join('\n')}`).toBeTruthy();
    expect(exhaustedLog).toContain('seat=critic');
    expect(exhaustedLog).toContain('answeredBy=none');
    expect(exhaustedLog).toContain('free-models-per-day');
    expect(exhaustedLog).toContain('quota exceeded');
    expect(exhaustedLog).toContain('too many requests');
    expect(exhaustedLog).toContain('rate limit exceeded');
    expect(infoLines.some((line) => line.includes('backup_answered'))).toBe(false);

    const pick = buildLockedPick({
      report,
      snapshot,
      date: RUN_SLATE,
      lessons: null,
      now: RUN_NOW,
    });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toContain('all_providers_exhausted');
  });

  it('fails fast on a non-429 hard critic error without trying backup providers', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => {
      throw Object.assign(new Error('Mock API Error (400): Bad request'), { status: 400 });
    };
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    let backupCalls = 0;
    const backupProvider = 'shadow-critic-hard-error-backup-mock';
    ProviderRegistry.register({
      providerName: backupProvider,
      async call() {
        backupCalls += 1;
        return JSON.stringify(DOSSIER_CRITIC_CARD);
      },
    } as any);
    const request = makeDossierRequest();
    const criticConfig = request.settings.agents.find((agent: any) => agent.id === 'critic');
    criticConfig.fallbackProviders = [
      { provider: backupProvider, model: 'hard-error-backup-model' },
      { provider: 'shadow-critic-hard-error-backup-mock-2', model: 'hard-error-backup-model-2' },
    ];
    const snapshot = adaptShadowSnapshot(request);
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-critic-hard-error' });

    expect(calls.critic).toHaveLength(1);
    expect(calls.critic[0]!.modelName).toBe('mock-critic-model');
    expect(backupCalls).toBe(0);
    expect(calls.manager).toHaveLength(0);
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    const criticSeat = report.seats.find((seat) => seat.seat === 'critic')!;
    expect(criticSeat.status).toBe('error');
    expect(criticSeat.errorCode).toBeUndefined();
    expect(criticSeat.error).toMatch(/400|Bad request/);
    expect(criticSeat.providerFailures).toHaveLength(1);
    expect(criticSeat.providerFailures![0]).toMatchObject({
      seat: 'critic',
      provider: PROVIDERS.critic,
      model: 'mock-critic-model',
      status: 400,
      attempt: 1,
      kind: 'hard_error',
    });
    expect(criticSeat.triedCriticSeats).toHaveLength(1);
    expect(report.errors.some((entry) => /all_providers_exhausted/.test(entry.message))).toBe(false);
  });

  it('gives the shadow critic seat at least three keyed backup providers in roster order', () => {
    expect(DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS.length).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS.map((backup) => backup.provider)).toEqual([
      'gemini',
      'groq',
      'cohere',
      'cloudflare',
      'nvidia',
    ]);
    const inputAgents = DEFAULT_SHADOW_AGENTS.map((agent) => ({ ...agent }));
    const settings = { agents: inputAgents };
    const enriched = withDefaultShadowCriticBackups(settings);
    const criticConfig = enriched.agents.find((agent: any) => agent.id === 'critic');
    expect(criticConfig.fallbackProviders.length).toBeGreaterThanOrEqual(3);
    expect((inputAgents.find((agent) => agent.id === 'critic') as any).fallbackProviders).toBeUndefined();

    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key');
    vi.stubEnv('GROQ_API_KEY', 'groq-test-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test-key');
    vi.stubEnv('COHERE_API_KEY', 'cohere-test-key');
    const resolved = resolveSwarmAgents(enriched, undefined);
    const fallbacks = resolved.dedicatedCriticAgent!.getFallbacks();
    expect(fallbacks.length).toBeGreaterThanOrEqual(3);
    const providerOrder = fallbacks.map((fallback) => String(fallback.provider));
    expect(new Set(providerOrder)).toEqual(new Set(['gemini', 'groq', 'cohere']));
    expect(providerOrder.indexOf('gemini')).toBeLessThan(providerOrder.indexOf('cohere'));
  });

  it('gives the shadow manager seat at least three keyed backup providers in roster order', () => {
    expect(DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS.length).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS.map((backup) => backup.provider)).toEqual([
      'groq',
      'openrouter',
      'cohere',
      'cloudflare',
      'nvidia',
    ]);
    const inputAgents = DEFAULT_SHADOW_AGENTS.map((agent) => ({ ...agent }));
    const settings = { agents: inputAgents };
    const enriched = withDefaultShadowManagerBackups(settings);
    const managerConfig = enriched.agents.find((agent: any) => agent.id === 'manager');
    expect(managerConfig.fallbackProviders.length).toBeGreaterThanOrEqual(3);
    expect((inputAgents.find((agent) => agent.id === 'manager') as any).fallbackProviders).toBeUndefined();

    vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key');
    vi.stubEnv('GROQ_API_KEY', 'groq-test-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test-key');
    vi.stubEnv('COHERE_API_KEY', 'cohere-test-key');
    const resolved = resolveSwarmAgents(enriched, undefined);
    const fallbacks = resolved.managerAgent.getFallbacks();
    const providerOrder = fallbacks.map((fallback) => String(fallback.provider));
    expect(new Set(providerOrder).size).toBeGreaterThanOrEqual(3);
    expect(new Set(providerOrder)).toEqual(new Set(['groq', 'openrouter', 'cohere']));
    expect(providerOrder.indexOf('groq')).toBeLessThan(providerOrder.indexOf('cohere'));
  });

  it('falls through a 503 on the manager primary to a backup provider with the same prompt and schema, logs the fields, and answers', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => JSON.stringify(DOSSIER_CRITIC_CARD);
    handlers.manager = () => {
      throw Object.assign(new Error('Mock API Error (503): Service Unavailable'), { status: 503 });
    };
    const backupProvider = 'shadow-manager-503-backup-mock';
    const backupModel = 'manager-503-backup-model';
    const laterProvider = 'shadow-manager-503-later-mock';
    let backupCalls = 0;
    let laterCalls = 0;
    const backupCaptured: Array<any> = [];
    ProviderRegistry.register({
      providerName: backupProvider,
      async call(options: any) {
        backupCalls += 1;
        backupCaptured.push({
          prompt: options.prompt,
          systemInstruction: options.systemInstruction,
          config: options.config,
          modelName: options.modelName,
        });
        return JSON.stringify(DOSSIER_MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: laterProvider,
      async call() {
        laterCalls += 1;
        return JSON.stringify(DOSSIER_MANAGER_CARD);
      },
    } as any);
    const request = makeDossierRequest();
    const managerConfig = request.settings.agents.find((agent: any) => agent.id === 'manager');
    managerConfig.fallbackProviders = [
      { provider: backupProvider, model: backupModel },
      { provider: laterProvider, model: 'manager-503-later-model' },
    ];
    const snapshot = adaptShadowSnapshot(request);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let report: Awaited<ReturnType<typeof runSwarm>>;
    let warnLines: string[] = [];
    let infoLines: string[] = [];
    try {
      report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-manager-503-fallback' });
    } finally {
      warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      infoLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }

    expect(calls.manager).toHaveLength(1);
    expect(backupCalls).toBe(1);
    expect(laterCalls).toBe(0);
    expect(report.finalStatus).toBe('ok');
    expect(report.finalManagerResult).toMatchObject({
      ui_title: 'Shadow dossier card',
      wageringPass: false,
    });
    const managerSeat = report.seats.find((seat) => seat.seat === 'manager')!;
    expect(managerSeat.status).toBe('ok');
    expect(managerSeat.provider).toBe(backupProvider);
    expect(managerSeat.model).toBe(backupModel);
    expect(managerSeat.configuredProvider).toBe(PROVIDERS.manager);
    expect(managerSeat.configuredModel).toBe('mock-manager-model');
    expect(managerSeat.answeredBy).toEqual({
      seat: 'manager',
      role: 'Manager Node',
      provider: backupProvider,
      model: backupModel,
      source: 'fallback',
      fallbackIndex: 1,
    });
    expect(managerSeat.providerFailures).toHaveLength(1);
    expect(managerSeat.providerFailures![0]).toMatchObject({
      seat: 'manager',
      provider: PROVIDERS.manager,
      model: 'mock-manager-model',
      status: 503,
      attempt: 1,
      kind: 'error',
    });
    expect(backupCaptured[0]!.prompt).toBe(calls.manager[0]!.prompt);
    expect(backupCaptured[0]!.systemInstruction).toBe(calls.manager[0]!.systemInstruction);
    expect(backupCaptured[0]!.config.zodSchema).toBe(ManagerResponseSchema);
    expect(backupCaptured[0]!.modelName).toBe(backupModel);

    const primaryLog = warnLines.find((line) => line.includes('provider=' + PROVIDERS.manager));
    expect(primaryLog).toBeTruthy();
    expect(primaryLog).toContain('seat=manager');
    expect(primaryLog).toContain('model=mock-manager-model');
    expect(primaryLog).toContain('status=503');
    expect(primaryLog).toContain('attempt=1');
    const answeredLog = infoLines.find((line) => line.includes('answeredBy=' + backupProvider + '/' + backupModel));
    expect(answeredLog).toBeTruthy();
    expect(answeredLog).toContain('seat=manager');
    expect(answeredLog).toContain('provider=' + backupProvider);
    expect(answeredLog).toContain('model=' + backupModel);
    expect(answeredLog).toContain('status=200');
  });

  it('reports manager all_providers_exhausted with every provider reason when every manager provider returns 429', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => JSON.stringify(DOSSIER_CRITIC_CARD);
    handlers.manager = () => {
      throw Object.assign(new Error('[RATE_LIMIT_429] Gemini quota exceeded: daily request quota exhausted'), { status: 429 });
    };
    const backupSpecs = [
      { provider: 'shadow-manager-exhausted-mock-1', model: 'manager-exhausted-model-1', message: '[RATE_LIMIT_429] Groq rate limit exceeded: tokens per minute' },
      { provider: 'shadow-manager-exhausted-mock-2', model: 'manager-exhausted-model-2', message: '[RATE_LIMIT_429] Cohere too many requests: trial quota reached' },
      { provider: 'shadow-manager-exhausted-mock-3', model: 'manager-exhausted-model-3', message: '[RATE_LIMIT_429] OpenRouter free-models-per-day exhausted' },
    ];
    const backupCalls: Record<string, number> = {};
    for (const spec of backupSpecs) {
      backupCalls[spec.provider] = 0;
      ProviderRegistry.register({
        providerName: spec.provider,
        async call() {
          backupCalls[spec.provider] = (backupCalls[spec.provider] || 0) + 1;
          throw Object.assign(new Error(spec.message), { status: 429 });
        },
      } as any);
    }
    const request = makeDossierRequest();
    const managerConfig = request.settings.agents.find((agent: any) => agent.id === 'manager');
    managerConfig.fallbackProviders = backupSpecs.map((spec) => ({ provider: spec.provider, model: spec.model }));
    const snapshot = adaptShadowSnapshot(request);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    let report: Awaited<ReturnType<typeof runSwarm>>;
    let warnLines: string[] = [];
    let infoLines: string[] = [];
    try {
      report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-manager-all-exhausted' });
    } finally {
      warnLines = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      infoLines = infoSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }

    expect(calls.manager).toHaveLength(1);
    for (const spec of backupSpecs) {
      expect(backupCalls[spec.provider]).toBe(1);
    }
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    const managerSeat = report.seats.find((seat) => seat.seat === 'manager')!;
    expect(managerSeat.status).toBe('error');
    expect(managerSeat.errorCode).toBe('all_providers_exhausted');
    expect(managerSeat.error).toContain('all_providers_exhausted');
    expect(managerSeat.error).toContain('daily request quota exhausted');
    expect(managerSeat.error).toContain('tokens per minute');
    expect(managerSeat.error).toContain('too many requests');
    expect(managerSeat.error).toContain('free-models-per-day');
    expect(managerSeat.providerFailures).toHaveLength(4);
    for (const failure of managerSeat.providerFailures!) {
      expect(failure).toMatchObject({ seat: 'manager', status: 429, attempt: 1, kind: 'capacity' });
    }
    expect(managerSeat.providerFailures!.map((failure) => failure.provider)).toEqual([
      PROVIDERS.manager,
      ...backupSpecs.map((spec) => spec.provider),
    ]);
    const namedError = report.errors.find(
      (entry) => entry.seat === 'manager' && entry.errorCode === 'all_providers_exhausted',
    );
    expect(namedError).toBeDefined();
    expect(namedError!.providerFailures).toHaveLength(4);
    for (const provider of [PROVIDERS.manager, ...backupSpecs.map((spec) => spec.provider)]) {
      const providerLog = warnLines.find((line) => line.includes('provider=' + provider));
      expect(providerLog, `missing provider=${provider}; warn lines:\n${warnLines.join('\n')}`).toBeTruthy();
      expect(providerLog).toContain('seat=manager');
      expect(providerLog).toContain('status=429');
      expect(providerLog).toContain('attempt=1');
    }
    const exhaustedLog = warnLines.find(
      (line) => line.includes('[ShadowSeatProvider]') && line.includes('seat=manager') && line.includes('outcome=all_providers_exhausted'),
    );
    expect(exhaustedLog).toBeTruthy();
    expect(exhaustedLog).toContain('answeredBy=none');
    expect(infoLines.some((line) => line.includes('backup_answered'))).toBe(false);
    const pick = buildLockedPick({
      report,
      snapshot,
      date: RUN_SLATE,
      lessons: null,
      now: RUN_NOW,
    });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toContain('all_providers_exhausted');
  });

  it('fails fast on a non-429 hard manager error without trying backup providers', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () => JSON.stringify(DOSSIER_CRITIC_CARD);
    handlers.manager = () => {
      throw Object.assign(new Error('Mock API Error (400): Bad request'), { status: 400 });
    };
    let backupCalls = 0;
    const backupProvider = 'shadow-manager-hard-error-backup-mock';
    ProviderRegistry.register({
      providerName: backupProvider,
      async call() {
        backupCalls += 1;
        return JSON.stringify(DOSSIER_MANAGER_CARD);
      },
    } as any);
    const request = makeDossierRequest();
    const managerConfig = request.settings.agents.find((agent: any) => agent.id === 'manager');
    managerConfig.fallbackProviders = [
      { provider: backupProvider, model: 'manager-hard-error-backup-model' },
      { provider: 'shadow-manager-hard-error-backup-mock-2', model: 'manager-hard-error-backup-model-2' },
    ];
    const snapshot = adaptShadowSnapshot(request);
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-manager-hard-error' });

    expect(calls.manager).toHaveLength(1);
    expect(backupCalls).toBe(0);
    expect(report.finalStatus).toBe('failed');
    expect(report.finalManagerResult).toBeNull();
    const managerSeat = report.seats.find((seat) => seat.seat === 'manager')!;
    expect(managerSeat.status).toBe('error');
    expect(managerSeat.errorCode).toBeUndefined();
    expect(managerSeat.providerFailures).toHaveLength(1);
    expect(managerSeat.providerFailures![0]).toMatchObject({
      seat: 'manager',
      provider: PROVIDERS.manager,
      model: 'mock-manager-model',
      status: 400,
      attempt: 1,
      kind: 'hard_error',
    });
    expect(report.errors.some((entry) => /all_providers_exhausted/.test(entry.message))).toBe(false);
  });

  it('keeps the manager no_play status and reason word for word in the locked pick', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () =>
      JSON.stringify({
        ...DOSSIER_A2_CARD,
        picks: [{ row: 'R9', note: 'market steam edge' }],
        parlay: { rows: ['R9'], targetFit: 'in' },
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'veto', note: 'injury risk' },
          { row: 'R5', verdict: 'risk', note: 'totals variance' },
          { row: 'R9', verdict: 'veto', note: 'market variance' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ui_title: 'No play',
        summary: 'No analyst consensus; no Critic-approved rows, so pass.',
        picks: [],
        wageringPass: true,
        criticApproved: false,
        status: 'no_play',
        reason: 'No Critic-approved rows are available; NO_PLAY.',
        scorecards: [],
        components: [],
      });
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-manager-no-play-reason' });
    expect(report.finalStatus).toBe('no_play');
    expect((report.finalManagerResult as any).status).toBe('no_play');
    expect((report.finalManagerResult as any).reason).toBe('No Critic-approved rows are available; NO_PLAY.');

    const pick = buildLockedPick({
      report,
      snapshot,
      date: RUN_SLATE,
      lessons: null,
      now: RUN_NOW,
    });
    expect(pick.status).toBe('no_play');
    expect(pick.finalStatus).toBe('no_play');
    expect(pick.noPlayReason).toContain('status=no_play');
    expect(pick.noPlayReason).toContain('No Critic-approved rows are available; NO_PLAY.');
    expect(pick.noPlayReason).not.toMatch(/no valid ManagerResponse|seat run ended/);
    expect(pick.reasoning).toContain('No Critic-approved rows are available; NO_PLAY.');
    expect(pick.reasoning).toContain('status=no_play');
  });

  it('regression (c): records zero overlap, keeps approved picks, and flags a false Manager consensus claim without an error', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () =>
      JSON.stringify({
        ...DOSSIER_A2_CARD,
        picks: [{ row: 'R9', note: 'market steam edge' }],
        parlay: { rows: ['R9'], targetFit: 'in' },
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' },
          { row: 'R5', verdict: 'risk', note: 'totals variance' },
          { row: 'R9', verdict: 'approve', note: 'line value; market variance' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DOSSIER_MANAGER_CARD,
        summary: 'Analyst consensus confirms R1 and R9 as the strongest legs.',
        picks: [{ row: 'R1' }, { row: 'R9' }],
      });
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-zero-overlap-consensus' });

    const managerPrompt = calls.manager[0]!.prompt;
    expect(managerPrompt).toContain('Overlap: 0 rows');
    expect(managerPrompt).toContain('When Overlap is 0 rows, do not claim analyst consensus or agreement.');
    expect(report.errors).toEqual([]);
    expect(report.finalStatus).toBe('ok');
    expect((report.finalManagerResult as any).metadata.shadowContract).toMatchObject({
      overlapRows: 0,
      consensusClaimRejected: true,
    });
    expect((report.finalManagerResult as any).picks).toHaveLength(2);
    expect(report.consensus).toMatchObject({
      overlap: 0,
      overlapRows: [],
      a1Rows: ['R1', 'R5'],
      a2Rows: ['R9'],
      level: 'none',
      reason: 'no_shared_proposer_rows',
      approvedRowIds: ['R1', 'R5', 'R9'],
      approvedRowsByProposer: { a1Only: ['R1', 'R5'], a2Only: ['R9'], both: [] },
      managerOutcome: 'ok',
      noPlayCause: null,
      noPlayReason: null,
      managerConsensusClaimRejected: true,
    });
    expect(report.consensus?.managerConsensusClaim).toMatch(/analyst consensus/i);
  });

  it('zero overlap with approved rows from one proposer still yields a pick and no error', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () =>
      JSON.stringify({
        ...DOSSIER_A2_CARD,
        picks: [{ row: 'R9', note: 'market steam edge' }],
        parlay: { rows: ['R9'], targetFit: 'in' },
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' },
          { row: 'R5', verdict: 'veto', note: 'totals variance' },
          { row: 'R9', verdict: 'veto', note: 'market variance' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DOSSIER_MANAGER_CARD,
        summary: 'No analyst consensus at 0 overlap; R1 is the only Critic-approved leg.',
        picks: [{ row: 'R1' }],
      });
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-zero-overlap-one-proposer-approved' });

    const managerPrompt = calls.manager[0]!.prompt;
    expect(managerPrompt).toContain('Overlap: 0 rows');
    expect(managerPrompt).toContain('Critic-approved rows (Manager may cite ONLY these):\nR1');
    expect(managerPrompt).toContain('Zero or low proposer overlap is not a reason to pass.');
    expect(managerPrompt).toContain('rows approved from a single proposer are valid');
    expect(report.errors).toEqual([]);
    expect(report.finalStatus).toBe('ok');
    const result = report.finalManagerResult as any;
    expect(result.picks).toEqual([{ row: 'R1' }]);
    expect(result.metadata.shadowContract).toMatchObject({ overlapRows: 0 });
    expect(result.metadata.shadowContract.consensusClaimRejected).toBeUndefined();
    expect(report.consensus).toMatchObject({
      overlap: 0,
      overlapRows: [],
      a1Rows: ['R1', 'R5'],
      a2Rows: ['R9'],
      level: 'none',
      reason: 'no_shared_proposer_rows',
      approvedRowIds: ['R1'],
      approvedRowsByProposer: { a1Only: ['R1'], a2Only: [], both: [] },
      managerOutcome: 'ok',
      noPlayCause: null,
      noPlayReason: null,
      managerConsensusClaimRejected: false,
      managerConsensusClaim: null,
    });
  });

  it('zero overlap with no approved rows yields NO_PLAY with a clear reason and no error', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () =>
      JSON.stringify({
        ...DOSSIER_A2_CARD,
        picks: [{ row: 'R9', note: 'market steam edge' }],
        parlay: { rows: ['R9'], targetFit: 'in' },
      });
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'veto', note: 'injury risk' },
          { row: 'R5', verdict: 'veto', note: 'totals variance' },
          { row: 'R9', verdict: 'veto', note: 'market variance' },
        ],
      });
    handlers.manager = () =>
      JSON.stringify({
        ...DOSSIER_MANAGER_CARD,
        summary: 'No analyst consensus; no Critic-approved rows, so pass.',
        picks: [],
        wageringPass: true,
        criticApproved: false,
      });
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-zero-overlap-no-approved' });

    const managerPrompt = calls.manager[0]!.prompt;
    expect(managerPrompt).toContain('Critic-approved rows (Manager may cite ONLY these):');
    expect(managerPrompt).toContain('(none - the Critic approved no rows');
    expect(report.errors).toEqual([]);
    expect(report.finalStatus).toBe('no_play');
    const result = report.finalManagerResult as any;
    expect(result.picks).toEqual([]);
    expect(result.wageringPass).toBe(true);
    expect(result.pass).toBe(true);
    expect(result.status).toBe('no_play');
    expect(result.criticApproved).toBe(false);
    expect(result.reason).toBe('No Critic-approved rows are available; NO_PLAY.');
    expect(result.metadata.shadowContract).toMatchObject({
      overlapRows: 0,
      criticBlanketVeto: true,
    });
    expect(result.metadata.shadowContract.consensusClaimRejected).toBeUndefined();
    expect(report.consensus).toMatchObject({
      overlap: 0,
      overlapRows: [],
      a1Rows: ['R1', 'R5'],
      a2Rows: ['R9'],
      level: 'none',
      reason: 'no_shared_proposer_rows',
      approvedRowIds: [],
      approvedRowsByProposer: { a1Only: [], a2Only: [], both: [] },
      criticBlanketVeto: true,
      managerOutcome: 'no_play',
      noPlayCause: 'no_approved_rows',
      noPlayReason: 'No Critic-approved rows are available; NO_PLAY.',
      managerConsensusClaimRejected: false,
      managerConsensusClaim: null,
    });
  });

  it('enforces Critic approval/veto: drops unapproved Manager picks and rejects a misbound Manager label', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'cleanest leg; injury risk' },
          { row: 'R5', verdict: 'veto', note: 'totals variance' },
        ],
      }); // approves R1 only
    handlers.manager = () =>
      JSON.stringify({
        ...DOSSIER_MANAGER_CARD,
        picks: [
          { row: 'R1', side: 'Georgia Tech +7.5' },
          { row: 'R5' },
          { row: 'R1', side: 'Duke -7.5' },
        ],
      });
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-manager-approval' });

    const result = report.finalManagerResult as any;
    expect(result.picks).toEqual([{ row: 'R1', side: 'Georgia Tech +7.5' }]);
    expect(report.errors.some((error) => /manager pick R5 rejected: not in critic-approved rows/.test(error.message))).toBe(true);
    expect(report.errors.some((error) => /manager pick R1 rejected: .*does not match/.test(error.message))).toBe(true);
    expect(result.metadata.shadowContract.rejectedPicks).toHaveLength(2);
    expect(result.metadata.shadowContract.rejectedPicks.map((item: any) => item.row)).toEqual(['R5', 'R1']);
  });

  it('forces NO PLAY when the Critic issued a blanket veto and the Manager still returned picks', async () => {
    handlers.a1 = () => JSON.stringify(DOSSIER_A1_CARD);
    handlers.a2 = () => JSON.stringify(DOSSIER_A2_CARD);
    handlers.critic = () =>
      JSON.stringify({
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'veto', note: 'injury risk' },
          { row: 'R5', verdict: 'veto', note: 'totals variance' },
        ],
      });
    handlers.manager = () => JSON.stringify(DOSSIER_MANAGER_CARD);
    const snapshot = adaptShadowSnapshot(makeDossierRequest());
    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-critic-veto' });

    const result = report.finalManagerResult as any;
    expect(report.finalStatus).toBe('no_play');
    expect(result.picks).toEqual([]);
    expect(result.wageringPass).toBe(true);
    expect(result.criticApproved).toBe(false);
    expect(result.metadata.shadowContract.criticBlanketVeto).toBe(true);
    expect(report.errors.some((error) => /blanket NO PLAY veto/.test(error.message))).toBe(true);
  });

  it('falls back a failed a2 provider to its configured backup and records the trigger and both models', async () => {
    let backupCalls = 0;
    ProviderRegistry.register({
      providerName: 'shadow-a2-backup-fallback-mock',
      async call() {
        backupCalls += 1;
        return JSON.stringify(A2_CARD);
      },
    } as any);
    handlers.a2 = () => {
      throw Object.assign(new Error('429 Too Many Requests: rate limit exceeded'), { status: 429 });
    };
    const request = makeRawRequest();
    request.settings.disableFallback = false;
    const snapshot = adaptShadowSnapshot(request);
    const agents = snapshot.settings.agents as Array<Record<string, any>>;
    agents.find((agent) => agent.id === 'a2')!.fallbackProviders = [
      { provider: 'shadow-a2-backup-fallback-mock', model: 'mock-a2-backup-model' },
    ];

    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-a2-fallback' });

    expect(report.finalStatus).toBe('ok');
    expect(backupCalls).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.degradedDiversity).toBe(false);
    expect(report.fallbacks).toHaveLength(1);
    const fallback = report.fallbacks[0]!;
    expect(fallback).toMatchObject({
      seat: 'a2',
      attempt: 1,
      kind: 'initial',
      originalProvider: PROVIDERS.a2,
      originalModel: 'mock-a2-model',
      fallbackProvider: 'shadow-a2-backup-fallback-mock',
      fallbackModel: 'mock-a2-backup-model',
      status: 429,
      trigger: '429',
    });
    expect(fallback.error).toMatch(/429|rate limit/i);
    expect(fallback.reason).toMatch(/429|rate limit/i);

    const a2Seat = report.seats.find((seat) => seat.seat === 'a2')!;
    expect(a2Seat.provider).toBe('shadow-a2-backup-fallback-mock');
    expect(a2Seat.model).toBe('mock-a2-backup-model');
    expect(a2Seat.configuredProvider).toBe(PROVIDERS.a2);
    expect(a2Seat.configuredModel).toBe('mock-a2-model');
    expect(a2Seat.fallback).toEqual(fallback);
    expect(a2Seat.fallbacks).toEqual([fallback]);
    expect(a2Seat.attempts[0]!.provider).toBe('shadow-a2-backup-fallback-mock');
    expect(a2Seat.attempts[0]!.model).toBe('mock-a2-backup-model');
    expect(a2Seat.attempts[0]!.fallback).toEqual(fallback);
    expect(a2Seat.attempts[0]!.fallbacks).toEqual([fallback]);
  });

  it('flags degraded diversity when a fallback puts a2 on the same model as a1 without blocking the run', async () => {
    let backupCalls = 0;
    ProviderRegistry.register({
      providerName: 'shadow-a2-backup-diversity-mock',
      async call() {
        backupCalls += 1;
        return JSON.stringify(A2_CARD);
      },
    } as any);
    handlers.a2 = () => {
      throw new Error('provider timeout after 30000ms');
    };
    const request = makeRawRequest();
    request.settings.disableFallback = false;
    const snapshot = adaptShadowSnapshot(request);
    const agents = snapshot.settings.agents as Array<Record<string, any>>;
    agents.find((agent) => agent.id === 'a1')!.model = 'mock-shared-model';
    agents.find((agent) => agent.id === 'a2')!.fallbackProviders = [
      { provider: 'shadow-a2-backup-diversity-mock', model: 'mock-shared-model' },
    ];

    const report = await runSwarm(snapshot, { timeoutMs: 5000, runId: 'run-a2-degraded-diversity' });

    expect(backupCalls).toBe(1);
    expect(report.finalStatus).toBe('ok');
    expect(calls.manager).toHaveLength(1);
    expect(report.degradedDiversity).toBe(true);
    expect(report.degradedDiversityDetail).toMatchObject({
      degraded: true,
      overlaps: [
        {
          model: 'mock-shared-model',
          seats: ['a1', 'a2'],
          providers: [PROVIDERS.a1, 'shadow-a2-backup-diversity-mock'],
        },
      ],
    });
    expect(report.degradedDiversityDetail!.reason).toMatch(/degraded diversity/i);
    expect(report.degradedDiversityDetail!.reason).toContain('mock-shared-model');
    expect(report.fallbacks[0]).toMatchObject({
      seat: 'a2',
      attempt: 1,
      originalProvider: PROVIDERS.a2,
      originalModel: 'mock-a2-model',
      fallbackProvider: 'shadow-a2-backup-diversity-mock',
      fallbackModel: 'mock-shared-model',
      status: null,
      trigger: 'timeout',
    });
    const a2Seat = report.seats.find((seat) => seat.seat === 'a2')!;
    expect(a2Seat.model).toBe('mock-shared-model');
    expect(a2Seat.fallback?.trigger).toBe('timeout');
  });
});
