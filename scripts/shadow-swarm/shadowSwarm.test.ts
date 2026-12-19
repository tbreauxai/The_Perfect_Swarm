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
import { SCORECARD_CRITIC_SYSTEM_INSTRUCTION } from '../../src/swarm/engine/scorecardCritic.ts';
import { ManagerResponseSchema } from '../../src/swarm/schemas.ts';
import { adaptShadowSnapshot, ShadowSnapshotError } from './adapter.ts';
import { runShadowSwarm, writeShadowReport } from './run.ts';

const SECRET = 'SNAPSHOT_SECRET_SHOULD_NOT_LEAK';

const DATA = [
  '=== COMPACT SLATE ===',
  'event_id=nba-1 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | sp -2.5 | ml -150/+130 | tot 220.5 | rows=R1:SPR CHA -2.5(-110),R2:ML CHA(-150),R3:TOT O 220.5(-110)',
  'event_id=nfl-1 | sport=americanfootball_nfl | Kansas City Chiefs @ Buffalo Bills | sp -1.5 | ml -120/+100 | tot 47.5 | rows=R4:SPR BUF -1.5(-110),R5:ML BUF(-120),R6:TOT O 47.5(-110)',
  '',
  '=== CRITICAL INJURIES & SCRATCHES ===',
  'CHA 1 OUT 0 Q vs LAC 0 OUT 1 Q | Health Balance: uncertain_questionable',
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
  picks: [{ row: 'R1', note: 'cleanest leg' }],
  edge: 1.2,
  key_risk: 'breakout guard risk',
  confidence: 0.6,
  status: 'ok',
  row_risks: [
    { row: 'R1', key_risk: 'injury risk' },
    { row: 'R4', key_risk: 'weather risk' },
  ],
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
    await expect(runShadowSwarm(snapshot, { timeoutMs: 5000 })).rejects.toThrow(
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
    await expect(runShadowSwarm(snapshot, { timeoutMs: 5000 })).rejects.toThrow(
      /incomplete snapshot.*missing_event_dossiers.*nfl-1/i,
    );
    expect(calls.a1).toHaveLength(0);
  });

  it('reuses the real seat prompts, system instructions, schemas, and configs', async () => {
    const snapshot = adaptShadowSnapshot(makeExportedSnapshot());
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000 });
    expect(report.finalStatus).toBe('ok');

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
    expect(a1Call.config.maxTokens).toBe(800);
    expect(a1Call.config.maxTokensCap).toBe(800);

    expect(a2Call.prompt).toContain('"seat":"a2"');
    expect(a2Call.prompt).toContain('Lead with directional steam and line movement value');
    expect(a2Call.systemInstruction).toContain(ANALYST_SYSTEM_INSTRUCTION.split('\n')[0]!);

    expect(criticCall.systemInstruction).toBe(SCORECARD_CRITIC_SYSTEM_INSTRUCTION);
    expect(criticCall.prompt).toContain('Analyst scorecards');
    expect(criticCall.prompt).toContain('Cited rows');
    expect(criticCall.prompt).toContain('"seat":"critic"');
    expect(criticCall.prompt).toContain('"row_risks"');
    expect(criticCall.prompt).toContain('home line value');
    expect(criticCall.prompt).toContain('market steam edge');
    expect(criticCall.prompt).not.toContain('CRITICAL INJURIES & SCRATCHES');
    expect(criticCall.config.maxTokens).toBe(2000);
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

  it('runs a1 and a2 in parallel, then critic, then manager, and records actual models and durations', async () => {
    const snapshot = adaptShadowSnapshot(makeRawRequest());
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000, runId: 'run-order-test' });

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
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000 });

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
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000 });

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
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000 });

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
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000 });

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
      key_risk: 'breakout guard risk',
    });
  });

  it('writes one JSON report file with the required shape and no secrets', async () => {
    const snapshot = adaptShadowSnapshot(makeExportedSnapshot());
    const report = await runShadowSwarm(snapshot, { timeoutMs: 5000, runId: 'run-file-test' });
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
});
