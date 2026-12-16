import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  verifyMorningJudgeOutput,
  isMorningJudgeVerificationEnabled,
  MORNING_JUDGE_VERIFY_OUTPUT_ENV
} from './judgeOutputVerifier.ts';
import {
  runMorningSlate,
  createMorningClaimStore,
  resetMorningSingleFlight
} from './index.ts';
import type { SlateGame } from './types.ts';

function nflGame(): SlateGame {
  return {
    eventId: 'nfl-g1',
    sport: 'americanfootball_nfl',
    league: 'nfl',
    homeTeam: 'Kansas City Chiefs',
    awayTeam: 'Denver Broncos',
    commenceTime: '2026-10-15T18:00:00Z',
    gameDate: '2026-10-15',
    weatherSnapshot: null,
    oddsSnapshot: {
      provider: 'espn',
      details: 'KC -3.0',
      spread: -3,
      overUnder: 44.5,
      homeMoneyLine: -160,
      awayMoneyLine: 135
    }
  };
}

function v2(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    schemaVersion: 2,
    eventId: 'nfl-g1',
    sport: 'americanfootball_nfl',
    side: 'home',
    projMargin: 4,
    projTotal: 46,
    totalLean: 'over',
    confidence: 0.6,
    reasons: ['Chiefs control the line'],
    ...overrides
  };
}

function v1(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    likelyWinner: 'Kansas City Chiefs',
    winProbHome: 0.58,
    winProbAway: 0.42,
    fairSpread: -3,
    fairTotal: 47,
    totalLean: 'over',
    arguments: [
      {
        claim: 'Chiefs -3 spread with 44.5 total',
        advocate: 'judge',
        weight: 'medium'
      }
    ],
    invalidationConditions: [],
    ...overrides
  };
}

const injuryWorkflowResult = {
  curatedDossier: {
    sections: [
      {
        tool: 'get_injury_and_roster_delta',
        event_id: 'nfl-g1',
        summary: '[INJURY: nfl-g1] KC: Patrick Mahomes (Out)'
      }
    ]
  }
};

afterEach(() => {
  resetMorningSingleFlight();
  vi.restoreAllMocks();
});

describe('AG8 morning judge output verifier', () => {
  it('flag is default off and on only for 1/true', () => {
    expect(isMorningJudgeVerificationEnabled({})).toBe(false);
    expect(isMorningJudgeVerificationEnabled({ [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '0' })).toBe(false);
    expect(isMorningJudgeVerificationEnabled({ [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: 'yes' })).toBe(false);
    expect(isMorningJudgeVerificationEnabled({ [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '1' })).toBe(true);
    expect(isMorningJudgeVerificationEnabled({ [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: ' TRUE ' })).toBe(true);
  });

  it('strips an unsupported outsider team reason when another reason is supported', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ reasons: ['Lakers control the glass', 'Chiefs control the line'] }),
      game: nflGame(),
      v2: true
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.judgment as any).reasons).toEqual(['Chiefs control the line']);
    expect(result.verification).toMatchObject({
      status: 'repaired',
      checked: 2,
      unsupported: 1,
      stripped: 1,
      structuralFailures: 0
    });
  });

  it('rejects an unsupported outsider team when it is the sole reason, with raw and cleaned debug log', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ reasons: ['Lakers control the glass'] }),
      game: nflGame(),
      v2: true
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('morning_judge_verify');
    expect(result.error).toContain('Unsupported team');
    expect(result.verification.status).toBe('rejected');
    const logs = warn.mock.calls.map(c => c.map(String).join(' ')).join('\n');
    expect(logs).toContain('Lakers control the glass');
    expect(logs).toContain('"cleaned":""');
  });

  it('rejects a wrong-team injury attribution', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ reasons: ['Denver Broncos QB Patrick Mahomes is out'] }),
      game: nflGame(),
      v2: true,
      workflowResult: injuryWorkflowResult
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/injur|attribut|wrong|Mahomes|team/i);
    expect(result.verification.status).toBe('rejected');
  });

  it('flags a cited player who is not in the supplied evidence', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ reasons: ['Chiefs QB Gardner Minshew is out'] }),
      game: nflGame(),
      v2: true,
      workflowResult: injuryWorkflowResult
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('Unsupported player mention');
    expect(result.error).toContain('Gardner Minshew');
  });

  it('flags a number not found in supplied evidence', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ reasons: ['Chiefs average 31.2 points per game'] }),
      game: nflGame(),
      v2: true
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('31.2');
    expect(result.error).toMatch(/Numeric claim|number|ground|evidence/i);
  });

  it('rejects an impossible total outside the sport range', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ projTotal: 135.5 }),
      game: nflGame(),
      v2: true
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('projTotal 135.5');
    expect(result.error).toContain('range');
    expect(result.verification.structuralFailures).toBeGreaterThan(0);
  });

  it('rejects a side/sign mismatch against projMargin and the posted spread', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ side: 'away', projMargin: 4 }),
      game: nflGame(),
      v2: true
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('side away does not match projMargin 4');
  });

  it('rejects a v1 totalLean that does not match fairTotal against the posted total', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v1({ fairTotal: 44.5, totalLean: 'under' }),
      game: nflGame(),
      v2: false
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('totalLean under does not match fairTotal 44.5');
    expect(result.error).toContain('expected none');
  });

  it('passes a supported projection and supported injury claim', () => {
    const result = verifyMorningJudgeOutput({
      judgment: v2({
        reasons: ['Chiefs -3 spread with 44.5 total', 'Patrick Mahomes is out for Kansas City']
      }),
      game: nflGame(),
      v2: true,
      workflowResult: injuryWorkflowResult
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verification).toMatchObject({
      status: 'passed',
      checked: 2,
      unsupported: 0,
      stripped: 0,
      structuralFailures: 0,
      marketWarnings: 0
    });
    expect(result.warnings).toEqual([]);
  });

  it('passes a supported v1 projection', () => {
    const result = verifyMorningJudgeOutput({
      judgment: v1(),
      game: nflGame(),
      v2: false
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.judgment as any).fairSpread).toBe(-3);
    expect((result.judgment as any).fairTotal).toBe(47);
    expect(result.verification.status).toBe('passed');
  });

  it('records large market disagreement as warnings only, not rejection or retry', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v2({ projMargin: 10, projTotal: 53 }),
      game: nflGame(),
      v2: true
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verification).toMatchObject({
      status: 'passed',
      structuralFailures: 0,
      marketWarnings: 2
    });
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.join(' ')).toContain('projected home margin 10');
    expect(result.warnings.join(' ')).toContain('projected total 53');
    expect(warn.mock.calls.flat().join(' ')).toContain('verification market warning');
  });

  it('strips an unsupported invalidation condition without rejecting', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = verifyMorningJudgeOutput({
      judgment: v1({
        invalidationConditions: ['Chiefs -3 spread', 'Lakers control the glass']
      }),
      game: nflGame(),
      v2: false
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.judgment as any).invalidationConditions).toEqual(['Chiefs -3 spread']);
    expect(result.verification).toMatchObject({
      status: 'repaired',
      unsupported: 1,
      stripped: 1
    });
    const logs = warn.mock.calls.flat().join(' ');
    expect(logs).toContain('Lakers control the glass');
    expect(logs).toContain('Chiefs -3 spread');
  });
});

describe('AG8 runMorningSlate integration', () => {
  async function runIntegration(opts: {
    replies: Array<string | Record<string, unknown>>;
    env?: Record<string, string>;
  }) {
    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(args.map(String).join(' '));
    });
    const writes: any[] = [];
    const espnEvent = {
      id: 'g1',
      date: '2026-10-15T18:00:00Z',
      competitions: [
        {
          competitors: [
            { homeAway: 'home', team: { displayName: 'Kansas City Chiefs' } },
            { homeAway: 'away', team: { displayName: 'Denver Broncos' } }
          ],
          odds: [{ details: 'KC -3.0', spread: -3, overUnder: 44.5 }]
        }
      ]
    };
    const fetchFn = vi.fn(async (url: string, init?: any) => {
      const u = String(url);
      if (u.includes('/sports/football/nfl/')) {
        return new Response(JSON.stringify({ events: [espnEvent] }), { status: 200 });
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
    let calls = 0;
    const executeWorkflowFn = vi.fn(async (_p: any) => {
      const reply = opts.replies[Math.min(calls, opts.replies.length - 1)];
      calls++;
      return {
        workflowId: `wf-${calls}`,
        finalAnalysis: reply,
        curatedDossier: injuryWorkflowResult.curatedDossier
      };
    });
    const env: Record<string, string> = {
      GEMINI_API_KEY: 'k',
      SUPABASE_URL: 'https://mock.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 's',
      ...(opts.env ?? {})
    };
    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env,
      fetchFn,
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });
    return { result, writes, executeWorkflowFn, warns };
  }

  it('flag-off leaves unsupported reasons and stores no verification summary', async () => {
    const reply = JSON.stringify(v2({ reasons: ['Lakers control the glass'] }));
    const { result, writes, executeWorkflowFn, warns } = await runIntegration({
      replies: [reply],
      env: { JUDGMENT_SCHEMA_V2: '1' }
    });
    expect(result.errors).toEqual([]);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0].reasons).toEqual(['Lakers control the glass']);
    expect(writes[0].model_snapshot).not.toHaveProperty('judge_verification');
    expect(warns.join('\n')).not.toContain('verification');
  });

  it('flag-on strips an unsupported v2 reason and stores a compact summary', async () => {
    const reply = JSON.stringify(v2({ reasons: ['Lakers control the glass', 'Chiefs control the line'] }));
    const { result, writes, executeWorkflowFn, warns } = await runIntegration({
      replies: [reply],
      env: { JUDGMENT_SCHEMA_V2: '1', [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '1' }
    });
    expect(result.errors).toEqual([]);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0].reasons).toEqual(['Chiefs control the line']);
    expect(writes[0].model_snapshot.judge_verification).toEqual({
      status: 'repaired',
      checked: 2,
      unsupported: 1,
      stripped: 1,
      structuralFailures: 0,
      marketWarnings: 0
    });
    const logs = warns.join('\n');
    expect(logs).toContain('Lakers control the glass');
    expect(logs).toContain('Chiefs control the line');
  });

  it('flag-on rejects a sole unsupported reason and uses the AG1 retry with the concrete error', async () => {
    const bad = JSON.stringify(v2({ reasons: ['Lakers control the glass'] }));
    const good = JSON.stringify(v2({ reasons: ['Chiefs control the line'] }));
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [bad, good],
      env: { JUDGMENT_SCHEMA_V2: '1', [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '1' }
    });
    expect(result.errors).toEqual([]);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    const retryTask = executeWorkflowFn.mock.calls[1]?.[0]?.task as string;
    expect(retryTask).toContain('morning_judge_verify');
    expect(retryTask).toContain('Unsupported team');
    expect(writes).toHaveLength(1);
    expect(writes[0].reasons).toEqual(['Chiefs control the line']);
    expect(writes[0].model_snapshot.judge_verification.status).toBe('passed');
  });

  it('flag-on rejects a v1 structural failure and passes the retry through the existing AG1 path', async () => {
    const bad = JSON.stringify(v1({ fairTotal: 44.5, totalLean: 'under' }));
    const good = JSON.stringify(v1({ fairTotal: 44.5, totalLean: 'none' }));
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [bad, good],
      env: { [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '1' }
    });
    expect(result.errors).toEqual([]);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    const retryTask = executeWorkflowFn.mock.calls[1]?.[0]?.task as string;
    expect(retryTask).toContain('totalLean under does not match fairTotal 44.5');
    expect(writes).toHaveLength(1);
    expect(writes[0].model_snapshot.judge_verification.status).toBe('passed');
  });

  it('flag-on records the compact verification summary on a rejected v2 row', async () => {
    const bad = JSON.stringify(v2({ reasons: ['Lakers control the glass'] }));
    const { result, writes, executeWorkflowFn } = await runIntegration({
      replies: [bad, bad],
      env: { JUDGMENT_SCHEMA_V2: '1', [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '1' }
    });
    expect(result.ok).toBe(false);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(writes).toHaveLength(1);
    expect(writes[0].rejudge_count).toBe(1);
    expect(writes[0]).not.toHaveProperty('side');
    expect(writes[0].model_snapshot.judge_verification).toMatchObject({
      status: 'rejected',
      unsupported: 1,
      structuralFailures: 0
    });
    expect(result.errors[0]?.error).toContain('verification_failed');
  });

  it('flag-on records a large market disagreement warning without retry or rejection', async () => {
    const reply = JSON.stringify(v2({
      projMargin: 10,
      projTotal: 53,
      reasons: ['Chiefs control the line']
    }));
    const { result, writes, executeWorkflowFn, warns } = await runIntegration({
      replies: [reply],
      env: { JUDGMENT_SCHEMA_V2: '1', [MORNING_JUDGE_VERIFY_OUTPUT_ENV]: '1' }
    });
    expect(result.errors).toEqual([]);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0].model_snapshot.judge_verification).toMatchObject({
      status: 'passed',
      structuralFailures: 0,
      marketWarnings: 2
    });
    expect(warns.join('\n')).toContain('verification market warning');
  });
});
