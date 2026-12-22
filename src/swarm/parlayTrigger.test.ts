import { afterEach, describe, expect, it, vi } from 'vitest';
import { SwarmClient } from './client.ts';
import { MAX_SLATE_EVENTS } from './contract/wireContract.ts';
import {
  ctDateString,
  logParlayTriggerPlan,
  PARLAY_TRIGGER_RULES,
  planParlayTriggerBatches,
  sliceSnapshotDataForEvents
} from './parlayTrigger.ts';

interface SlateEventSpec {
  id: string;
  n: number;
  commence?: string;
  priced?: boolean;
  hasHeader?: boolean;
  hasDossier?: boolean;
}

function buildSlateData(specs: SlateEventSpec[]): string {
  const lines: string[] = ['=== COMPACT SLATE ==='];
  for (const spec of specs) {
    if (spec.hasHeader === false) continue;
    const rows = spec.priced === false
      ? 'rows='
      : `rows=R${spec.n * 3 + 1}:SPR HOME -2.5(-110),R${spec.n * 3 + 2}:ML HOME(-150),R${spec.n * 3 + 3}:TOT O 220.5(-110)`;
    lines.push(
      `event_id=${spec.id} | sport=basketball_nba | Away ${spec.n} @ Home ${spec.n} | commence=${spec.commence} | ${rows}`
    );
  }

  lines.push('', '=== MATCHUP & ENVIRONMENTAL INTEL ===');
  const withHeader = specs.filter((spec) => spec.hasHeader !== false);
  withHeader.forEach((spec, index) => {
    lines.push(`Matchup: Away ${spec.n} @ Home ${spec.n} [basketball_nba, ${spec.id}, ${spec.commence}]`);
    lines.push(
      `Home (H${spec.n}): W-L 7-3 | PF/PA 110.0/104.0 | Net Margin +6.0 | L5: 4-1 | marker=KEEP-${spec.id}`
    );
    if (index < withHeader.length - 1) lines.push('', '---', '');
  });

  lines.push('', '=== CRITICAL INJURIES & SCRATCHES ===');
  for (const spec of withHeader) {
    lines.push(`[${spec.id}] Away ${spec.n} @ Home ${spec.n}: H${spec.n}: None reported`);
  }

  lines.push('', '=== VERIFIED PUBLIC HISTORY CONTEXT ===', 'Verified public history: shared context must survive.');

  for (const spec of specs) {
    if (spec.hasDossier === false) continue;
    lines.push(
      '',
      `=== GAME DOSSIER: ${spec.id} ===`,
      `Fundamentals: Home (H${spec.n}): W-L 7-3 | PF/PA 110.0/104.0 | Net Margin +6.0 | L5: 4-1 | marker=KEEP-${spec.id}`,
      'Market: ML HOME(-150) | SPR HOME -2.5(-110) | TOT O 220.5(-110)',
      'Gaps:'
    );
  }

  return lines.join('\n');
}

function buildSpecs(params: {
  future: string;
  past: string;
  offDate: string;
}): { specs: SlateEventSpec[]; eventIds: string[] } {
  const specs: SlateEventSpec[] = [];
  for (let i = 1; i <= 70; i += 1) {
    specs.push({ id: `nba-${9000 + i}`, n: i, commence: params.future, priced: true });
  }
  for (let i = 71; i <= 73; i += 1) {
    specs.push({ id: `nba-${9000 + i}`, n: i, commence: params.past, priced: true });
  }
  for (let i = 74; i <= 76; i += 1) {
    specs.push({ id: `nba-${9000 + i}`, n: i, commence: params.future, priced: false });
  }
  for (let i = 77; i <= 78; i += 1) {
    specs.push({ id: `nba-${9000 + i}`, n: i, commence: params.offDate, priced: true });
  }
  for (let i = 79; i <= 81; i += 1) {
    specs.push({
      id: `nba-${9000 + i}`,
      n: i,
      commence: params.future,
      hasHeader: false,
      hasDossier: false
    });
  }
  const eventIds = [...specs.map((spec) => spec.id), 'nba-9001'];
  return { specs, eventIds };
}

const FIXED_NOW = new Date('2026-12-22T17:00:00.000Z');
const FIXED_FUTURE = '2026-12-22T23:00:00.000Z';
const FIXED_PAST = '2026-12-22T15:00:00.000Z';
const FIXED_OFF_DATE = '2026-12-23T20:00:00.000Z';
const FIXED_DATE = '2026-12-22';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('planParlayTriggerBatches', () => {
  it('filters an 81-event slate by named rules, batches <=64, and keeps full batch context', () => {
    const { specs, eventIds } = buildSpecs({
      future: FIXED_FUTURE,
      past: FIXED_PAST,
      offDate: FIXED_OFF_DATE
    });
    const data = buildSlateData(specs);
    const plan = planParlayTriggerBatches({
      eventIds,
      data,
      date: FIXED_DATE,
      now: FIXED_NOW
    });

    expect(plan.eligibleEventIds).toHaveLength(70);
    expect(plan.batches.map((batch) => batch.eventIds.length)).toEqual([64, 6]);
    for (const batch of plan.batches) {
      expect(batch.eventIds.length).toBeLessThanOrEqual(MAX_SLATE_EVENTS);
      expect(new Set(batch.eventIds).size).toBe(batch.eventIds.length);
    }
    const flattened = plan.batches.flatMap((batch) => batch.eventIds);
    expect(new Set(flattened).size).toBe(70);
    expect(flattened.every((id) => plan.eligibleEventIds.includes(id))).toBe(true);

    const ruleCounts: Record<string, number> = {};
    for (const entry of plan.excluded) {
      expect(Object.prototype.hasOwnProperty.call(PARLAY_TRIGGER_RULES, entry.rule)).toBe(true);
      expect(entry.rule.length).toBeGreaterThan(0);
      ruleCounts[entry.rule] = (ruleCounts[entry.rule] || 0) + 1;
    }
    expect(ruleCounts).toEqual({
      duplicate_event_id: 1,
      event_already_started: 3,
      no_priced_main_market_option: 3,
      not_today_ct: 2,
      missing_slate_context: 3
    });

    const uniqueInputs = new Set(eventIds);
    const accounted = new Set([
      ...plan.eligibleEventIds,
      ...plan.excluded.map((entry) => entry.eventId)
    ]);
    for (const id of uniqueInputs) expect(accounted.has(id)).toBe(true);

    for (const batch of plan.batches) {
      expect(batch.data).toContain('=== VERIFIED PUBLIC HISTORY CONTEXT ===');
      expect(batch.data).toContain('Verified public history: shared context must survive.');
      for (const id of batch.eventIds) {
        const spec = specs.find((entry) => entry.id === id)!;
        expect(batch.data).toContain(`=== GAME DOSSIER: ${id} ===`);
        expect(batch.data).toContain(
          `Fundamentals: Home (H${spec.n}): W-L 7-3 | PF/PA 110.0/104.0 | Net Margin +6.0 | L5: 4-1 | marker=KEEP-${id}`
        );
        expect(batch.data).toContain(`event_id=${id} `);
      }
      expect(batch.data).not.toContain('=== GAME DOSSIER: nba-9071 ===');
      expect(batch.data).not.toContain('event_id=nba-9071 ');
    }
  });

  it('does not trim context text for selected events', () => {
    const { specs } = buildSpecs({
      future: FIXED_FUTURE,
      past: FIXED_PAST,
      offDate: FIXED_OFF_DATE
    });
    const data = buildSlateData(specs);
    const sliced = sliceSnapshotDataForEvents(data, ['nba-9010']);
    const originalDossier = data.split('=== GAME DOSSIER: nba-9010 ===')[1]!.split('\n\n=== ')[0]!;
    expect(sliced).toContain('=== GAME DOSSIER: nba-9010 ===');
    expect(sliced).toContain(originalDossier.trim());
    expect(sliced).not.toContain('=== GAME DOSSIER: nba-9011 ===');
    expect(sliced).toContain('=== CRITICAL INJURIES & SCRATCHES ===');
  });

  it('logs the complete exclusion list with named rules and batch ids', () => {
    const { specs, eventIds } = buildSpecs({
      future: FIXED_FUTURE,
      past: FIXED_PAST,
      offDate: FIXED_OFF_DATE
    });
    const plan = planParlayTriggerBatches({
      eventIds,
      data: buildSlateData(specs),
      date: FIXED_DATE,
      now: FIXED_NOW
    });
    const calls: Array<[string, string]> = [];
    logParlayTriggerPlan(plan, (message, detail) => {
      calls.push([message, detail]);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('[ParlayTriggerPlan]');
    const logged = JSON.parse(calls[0]![1]);
    expect(logged.batchEventIds.map((ids: string[]) => ids.length)).toEqual([64, 6]);
    expect(logged.excluded).toHaveLength(12);
    expect(logged.excluded.map((entry: any) => `${entry.eventId}:${entry.rule}`)).toEqual(
      expect.arrayContaining([
        'nba-9001:duplicate_event_id',
        'nba-9071:event_already_started',
        'nba-9074:no_priced_main_market_option',
        'nba-9077:not_today_ct',
        'nba-9079:missing_slate_context'
      ])
    );
  });

  it('SwarmClient remote stream trigger sends bounded batches and logs every exclusion', async () => {
    const realNow = new Date();
    const future = new Date(realNow.getTime() + 2 * 60 * 60 * 1000).toISOString();
    const past = new Date(realNow.getTime() - 60 * 60 * 1000).toISOString();
    const offDate = new Date(realNow.getTime() + 72 * 60 * 60 * 1000).toISOString();
    const slateDate = ctDateString(new Date(future));
    const { specs, eventIds } = buildSpecs({ future, past, offDate });
    const data = buildSlateData(specs);
    const bodies: any[] = [];
    const fetchMock = vi.fn(async (_url: any, init?: any) => {
      bodies.push(JSON.parse(String(init?.body || '{}')));
      const sse =
        'event: swarm_event\ndata: {"action":"Running"}\n\n' +
        'event: swarm_complete\ndata: {"finalAnalysis":{"summary":"ok"}}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const client = new SwarmClient({ mode: 'remote', serverUrl: 'http://localhost:3000' });
    const chunks: any[] = [];
    for await (const chunk of client.stream({
      task: "Analyze today's full 81-game slate and build the best 3-leg parlay using only the slate rows.",
      data,
      eventIds,
      date: slateDate,
      allowParlay: true,
      scorecardMode: true
    })) {
      chunks.push(chunk);
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(Array.isArray(body.eventIds)).toBe(true);
      expect(body.eventIds.length).toBeLessThanOrEqual(MAX_SLATE_EVENTS);
      expect(new Set(body.eventIds).size).toBe(body.eventIds.length);
      expect(body.data).toContain('=== VERIFIED PUBLIC HISTORY CONTEXT ===');
      for (const id of body.eventIds) {
        expect(body.data).toContain(`=== GAME DOSSIER: ${id} ===`);
        expect(body.data).toContain(`marker=KEEP-${id}`);
      }
    }
    const sentIds = bodies.flatMap((body) => body.eventIds as string[]);
    expect(sentIds).toHaveLength(70);
    expect(new Set(sentIds).size).toBe(70);
    expect(sentIds).not.toContain('nba-9071');
    expect(sentIds).not.toContain('nba-9074');
    expect(sentIds).not.toContain('nba-9077');
    expect(sentIds).not.toContain('nba-9079');

    const planCalls = infoSpy.mock.calls.filter((call) => call[0] === '[ParlayTriggerPlan]');
    expect(planCalls).toHaveLength(1);
    const logged = JSON.parse(String(planCalls[0]![1]));
    expect(logged.batchEventIds.map((ids: string[]) => ids.length)).toEqual([64, 6]);
    expect(logged.excluded).toHaveLength(12);
    const excludedIds = new Set(logged.excluded.map((entry: any) => entry.eventId));
    for (const id of ['nba-9071', 'nba-9074', 'nba-9077', 'nba-9079']) {
      expect(excludedIds.has(id)).toBe(true);
    }
    for (const entry of logged.excluded) {
      expect(Object.prototype.hasOwnProperty.call(PARLAY_TRIGGER_RULES, entry.rule)).toBe(true);
    }

    const uniqueInput = new Set(eventIds);
    const accounted = new Set([...sentIds, ...excludedIds]);
    for (const id of uniqueInput) expect(accounted.has(id)).toBe(true);

    const completeChunks = chunks.filter((chunk) => chunk.type === 'complete');
    expect(completeChunks).toHaveLength(1);
    expect(completeChunks[0]!.finalAnalysis.summary).toBe('ok');
    expect(completeChunks[0]!.finalAnalysis.parlayTriggerBatches.excluded).toHaveLength(12);
  });
});
