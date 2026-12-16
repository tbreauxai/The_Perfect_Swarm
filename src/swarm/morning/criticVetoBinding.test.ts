import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  runMorningSlate,
  resetMorningSingleFlight,
  createMorningClaimStore,
  applyMorningCriticVetoBinding,
  isMorningCriticVetoBindingEnabled,
  MORNING_CRITIC_VETO_BINDING_ENV
} from './index.ts';
import type { SlateGame } from './types.ts';
import { executeManagerSynthesis } from '../engine/synthesisPipeline.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';

const espnEvent = (id: string) => ({
  id,
  date: '2026-10-15T18:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: `Home ${id}` } },
        { homeAway: 'away', team: { displayName: `Away ${id}` } }
      ],
      odds: [{ details: 'HOME -3.0', spread: -3, overUnder: 48 }]
    }
  ]
});

const game: SlateGame = {
  eventId: 'nfl-g1',
  sport: 'football',
  league: 'nfl',
  homeTeam: 'Home g1',
  awayTeam: 'Away g1',
  commenceTime: '2026-10-15T18:00:00Z',
  gameDate: '2026-10-15',
  weatherSnapshot: null,
  oddsSnapshot: { spread: -3, overUnder: 48 }
};

const v2 = (overrides: Record<string, any> = {}) => ({
  side: 'home',
  projMargin: 4,
  projTotal: 50,
  totalLean: 'over',
  confidence: 0.6,
  reasons: ['Home pass rush'],
  ...overrides
});

const CITED_SIDE_VETO = 'Veto: R1 Home g1 -3.0 injury misattribution';
const CITED_SIDE_TARGET = {
  rowId: 'R1',
  teamLabel: 'Home g1',
  teamAliases: ['Home g1'],
  reason: CITED_SIDE_VETO
};

const ENV = { GEMINI_API_KEY: 'test-key' };

function makeFetch(events: any[], writes: any[]): typeof fetch {
  return vi.fn().mockImplementation(async (url: string, init?: any) => {
    const u = String(url);
    if (u.includes('/sports/football/nfl/')) {
      return new Response(JSON.stringify({ events }), { status: 200 });
    }
    if (u.includes('apis/site/v2/sports/')) {
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    }
    if (u.includes('supabase.co')) {
      if (init?.method && init.method !== 'GET') {
        let body: any = init.body;
        try {
          body = JSON.parse(String(init.body));
        } catch {
          /* raw */
        }
        if (u.includes('game_judgments')) writes.push(body);
        return new Response(null, { status: 201 });
      }
      return new Response('[]', { status: 200 });
    }
    return new Response(null, { status: 201 });
  }) as any;
}

async function runIntegration(opts: {
  replies: any[];
  env?: Record<string, string>;
}) {
  const writes: any[] = [];
  const events = [espnEvent('g1')];
  const fetchFn = makeFetch(events, writes);
  let calls = 0;
  const executeWorkflowFn = vi.fn(async (_p: any) => {
    const reply = opts.replies[Math.min(calls, opts.replies.length - 1)];
    calls += 1;
    return { workflowId: `wf-${calls}`, finalAnalysis: reply };
  });
  const result = await runMorningSlate({
    dateInput: '2026-10-15',
    env: {
      ...ENV,
      JUDGMENT_SCHEMA_V2: '1',
      SUPABASE_URL: 'https://mock.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 's',
      ...(opts.env ?? {})
    },
    fetchFn,
    executeWorkflowFn: executeWorkflowFn as any,
    claims: createMorningClaimStore()
  });
  return { result, writes, executeWorkflowFn };
}

afterEach(() => {
  resetMorningSingleFlight();
  vi.restoreAllMocks();
});

describe('AG2 morning critic veto binding', () => {
  it('flag reader is default off and accepts only 1 or true', () => {
    expect(isMorningCriticVetoBindingEnabled({})).toBe(false);
    expect(isMorningCriticVetoBindingEnabled({ [MORNING_CRITIC_VETO_BINDING_ENV]: '0' })).toBe(false);
    expect(isMorningCriticVetoBindingEnabled({ [MORNING_CRITIC_VETO_BINDING_ENV]: '1' })).toBe(true);
    expect(isMorningCriticVetoBindingEnabled({ [MORNING_CRITIC_VETO_BINDING_ENV]: 'true' })).toBe(true);
  });

  it('maps v1 likelyWinner/fairSpread/fairTotal/totalLean against cited vetoed legs', () => {
    const v1Judgment = {
      likelyWinner: 'Home g1',
      winProbHome: 0.6,
      winProbAway: 0.4,
      fairSpread: -3,
      fairTotal: 52,
      totalLean: 'over',
      arguments: []
    };
    const side = applyMorningCriticVetoBinding({
      judgment: v1Judgment,
      game,
      v2: false,
      criticVetoes: [CITED_SIDE_VETO],
      vetoedLegs: [CITED_SIDE_TARGET],
      criticApproved: false
    });
    expect(side.status).toBe('binding');
    if (side.status === 'binding') {
      expect(side.vetoText).toContain('R1 Home g1');
    }

    const total = applyMorningCriticVetoBinding({
      judgment: { ...v1Judgment },
      game,
      v2: false,
      criticVetoes: ['Veto: R2 Over 48.0 total_vs_market'],
      vetoedLegs: [{ rowId: 'R2', teamAliases: [], reason: 'Veto: R2 Over 48.0 total_vs_market' }],
      criticApproved: false
    });
    expect(total.status).toBe('binding');
    if (total.status === 'binding') {
      expect(total.vetoText).toContain('Over 48.0');
    }
  });

  it('maps v2 total and cited whole-judgment vetoes', () => {
    const total = applyMorningCriticVetoBinding({
      judgment: v2({ projTotal: 50, totalLean: 'over' }),
      game,
      v2: true,
      criticVetoes: ['Veto: R2 Over 48.0 total_vs_market'],
      vetoedLegs: [{ rowId: 'R2', teamAliases: [], reason: 'Veto: R2 Over 48.0 total_vs_market' }],
      criticApproved: false
    });
    expect(total.status).toBe('binding');

    const totalAgrees = applyMorningCriticVetoBinding({
      judgment: v2({ projTotal: 46, totalLean: 'under' }),
      game,
      v2: true,
      criticVetoes: ['Veto: R2 Over 48.0 total_vs_market'],
      vetoedLegs: [{ rowId: 'R2', teamAliases: [], reason: 'Veto: R2 Over 48.0 total_vs_market' }],
      criticApproved: false
    });
    expect(totalAgrees.status).toBe('clear');

    const whole = applyMorningCriticVetoBinding({
      judgment: v2(),
      game,
      v2: true,
      criticVetoes: ['Veto: whole judgment invalid due to R1 injury misattribution'],
      vetoedLegs: [{ rowId: 'R1', teamAliases: [], reason: 'Veto: whole judgment invalid due to R1 injury misattribution' }],
      criticApproved: false
    });
    expect(whole.status).toBe('binding');
  });

  it('treats an unquoted vetoed claim as a partial claim, not a side veto', () => {
    const judgment = v2({ reasons: ['Home pass rush', 'Chiefs control the line'] });
    const result = applyMorningCriticVetoBinding({
      judgment,
      game,
      v2: true,
      criticVetoes: ['Veto: Chiefs control the line'],
      vetoedClaims: ['Chiefs control the line'],
      criticApproved: false
    });
    expect(result.status).toBe('partial');
    expect(judgment.reasons).toEqual(['Home pass rush']);
    expect(judgment.side).toBe('home');
  });

  it('(a) cited vetoed side with judge agreeing retries once then rejects with the veto reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reply = JSON.stringify(
      v2({
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticApproved: false
      })
    );
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [reply, reply],
      env: { [MORNING_CRITIC_VETO_BINDING_ENV]: '1' }
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    const retryTask = String(executeWorkflowFn.mock.calls[1]?.[0]?.task || '');
    expect(retryTask).toContain('RETRY AFTER VALIDATION FAILURE');
    expect(retryTask).toContain(CITED_SIDE_VETO);
    expect(result.judged).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.errors[0]?.error).toContain('critic_veto_conflict');
    expect(result.errors[0]?.error).toContain(CITED_SIDE_VETO);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ rejudge_count: 1, schema_version: 2, status: 'awaiting_lines' });
    expect(writes[0]).not.toHaveProperty('side');
    expect(writes[0].model_snapshot.critic_veto_binding).toMatchObject({
      status: 'rejected',
      attempts: 2
    });
    expect(writes[0].model_snapshot.critic_veto_binding.veto_text).toContain(CITED_SIDE_VETO);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('critic_veto_conflict'))).toBe(true);
  });

  it('(b) judge still disagrees with the veto on the second attempt and is rejected', async () => {
    const first = JSON.stringify(
      v2({
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticApproved: false
      })
    );
    const second = JSON.stringify(
      v2({
        side: 'home',
        projMargin: 5,
        reasons: ['Judge disagrees with the veto; home remains the side'],
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticApproved: false
      })
    );
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [first, second],
      env: { [MORNING_CRITIC_VETO_BINDING_ENV]: '1' }
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(result.judged).toBe(0);
    expect(result.errors[0]?.error).toContain(CITED_SIDE_VETO);
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toHaveProperty('side');
    expect(writes[0].model_snapshot.critic_veto_binding.status).toBe('rejected');
  });

  it('resolves a binding veto when the retry moves off the vetoed side', async () => {
    const first = JSON.stringify(
      v2({
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticApproved: false
      })
    );
    const second = JSON.stringify(
      v2({
        side: 'away',
        projMargin: -4,
        reasons: ['Away pass rush'],
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticApproved: false
      })
    );
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [first, second],
      env: { [MORNING_CRITIC_VETO_BINDING_ENV]: '1' }
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(result.judged).toBe(1);
    expect(result.errors).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0].side).toBe('away');
    expect(writes[0].model_snapshot.critic_veto_binding).toMatchObject({
      status: 'resolved',
      attempts: 2
    });
  });

  it('(c) uncited blanket veto stays ignored', async () => {
    const reply = JSON.stringify(
      v2({
        criticVetoes: ['Veto: no fatal issues but I veto'],
        criticApproved: false
      })
    );
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [reply],
      env: { [MORNING_CRITIC_VETO_BINDING_ENV]: '1' }
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(result.judged).toBe(1);
    expect(result.errors).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0].side).toBe('home');
    expect(writes[0].model_snapshot).not.toHaveProperty('critic_veto_binding');

    const direct = applyMorningCriticVetoBinding({
      judgment: v2(),
      game,
      v2: true,
      criticVetoes: ['Veto: no fatal issues but I veto'],
      criticApproved: false
    });
    expect(direct.status).toBe('ignored_uncited');
  });

  it('(d) partial vetoed claim in reasons is stripped while the numeric verdict stays', async () => {
    const reply = JSON.stringify(
      v2({
        reasons: ['Home pass rush', 'Chiefs control the line'],
        criticVetoes: ['Veto: Ungrounded claim "Chiefs control the line"'],
        vetoedClaims: ['Chiefs control the line'],
        criticApproved: false
      })
    );
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [reply],
      env: { [MORNING_CRITIC_VETO_BINDING_ENV]: '1' }
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(result.judged).toBe(1);
    expect(result.errors).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0].reasons).toEqual(['Home pass rush']);
    expect(writes[0].side).toBe('home');
    expect(writes[0].proj_margin).toBe(4);
    expect(writes[0].proj_total).toBe(50);
    expect(writes[0].total_lean).toBe('over');
    expect(writes[0].model_snapshot.critic_veto_binding).toMatchObject({
      status: 'partial',
      stripped_claims: ['Chiefs control the line']
    });
  });

  it('(e) no veto leaves output unchanged', async () => {
    const reply = JSON.stringify(v2());
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [reply],
      env: { [MORNING_CRITIC_VETO_BINDING_ENV]: '1' }
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(result.judged).toBe(1);
    expect(result.errors).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0].reasons).toEqual(['Home pass rush']);
    expect(writes[0].side).toBe('home');
    expect(writes[0].model_snapshot).not.toHaveProperty('critic_veto_binding');

    const judgment = v2();
    const direct = applyMorningCriticVetoBinding({ judgment, game, v2: true });
    expect(direct.status).toBe('none');
    expect(judgment.reasons).toEqual(['Home pass rush']);
  });

  it('(f) flag off keeps the current behavior for cited vetoes and partial claims', async () => {
    const citedReply = JSON.stringify(
      v2({
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticApproved: false
      })
    );
    const cited = await runIntegration({ replies: [citedReply] });
    expect(cited.executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(cited.result.judged).toBe(1);
    expect(cited.writes).toHaveLength(1);
    expect(cited.writes[0].side).toBe('home');
    expect(cited.writes[0].model_snapshot).not.toHaveProperty('critic_veto_binding');

    const partialReply = JSON.stringify(
      v2({
        reasons: ['Home pass rush', 'Chiefs control the line'],
        criticVetoes: ['Veto: Ungrounded claim "Chiefs control the line"'],
        vetoedClaims: ['Chiefs control the line'],
        criticApproved: false
      })
    );
    const partial = await runIntegration({ replies: [partialReply] });
    expect(partial.executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(partial.result.judged).toBe(1);
    expect(partial.writes).toHaveLength(1);
    expect(partial.writes[0].reasons).toEqual(['Home pass rush', 'Chiefs control the line']);
    expect(partial.writes[0].model_snapshot).not.toHaveProperty('critic_veto_binding');
  });

  it('(g) chat synthesis still enforces all-legs-vetoed pass behavior', async () => {
    const manager = new Agent('Executive Manager', 'mock-model', 'groq' as any, 'mock-key');
    vi.spyOn(manager, 'run').mockResolvedValue({
      ui_title: 'Test',
      summary: 'Home g1 wins',
      picks: [{ row: 'R1', side: 'home', pick: 'Home g1 -3.0' }]
    } as any);
    const context = new SwarmContext();
    const result = await executeManagerSynthesis(
      manager,
      'Board:\n#GAME:nfl-g1|2026-10-15T18:00:00Z|Home g1|Away g1|football|nfl|R1: Home g1 -3.0 / Away g1 +3.0',
      context,
      undefined,
      true,
      { responseSchema: 'manager_response' } as any,
      undefined,
      {
        criticVetoes: [CITED_SIDE_VETO],
        vetoedLegs: [CITED_SIDE_TARGET],
        criticVerdictApproved: false,
        hadProposedPicks: true,
        rawBoard: '#GAME:nfl-g1|2026-10-15T18:00:00Z|Home g1|Away g1|football|nfl|R1: Home g1 -3.0 / Away g1 +3.0'
      }
    );

    expect(result.picks).toEqual([]);
    expect(result.pass).toBe(true);
    expect(result.criticApproved).toBe(false);
  });
});
