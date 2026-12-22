import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    getSupabaseReadOnlyConfig,
    readGameContextFromStore,
    formatGameContextForPrompt,
    verifyAndAttachJudgmentProvenance,
    type SupabaseReadOnlyConfig,
    type UnavailableContextReason,
} from './gameContext.ts';
import { resolveTrustedRetrievalScope } from '../engine/historyScope.ts';

const readCfg: SupabaseReadOnlyConfig = {
    supabaseUrl: 'https://mock.supabase.co',
    supabasePublishableKey: 'sb_publishable_anon_readonly_key'
};

function buildValidRpcRow(overrides: Record<string, any> = {}) {
    return {
        event_id: 'nfl-1',
        game_date: '2026-11-06',
        sport: 'americanfootball_nfl',
        status: 'ready',
        unavailable_reason: null as UnavailableContextReason | null,
        snapshot_id: '00000000-0000-4000-8000-000000000010',
        content_hash: 'a'.repeat(64),
        version: '42',
        schema_ver: 1,
        created_at: '2026-11-06T17:50:00.000Z',
        observed_at: '2026-11-06T17:52:00.000Z',
        decision_as_of: '2026-11-06T17:55:00.000Z',
        sections: {
            game: {
                event_id: 'nfl-1',
                sport: 'americanfootball_nfl',
                league: 'NFL',
                season: '2026',
                game_date: '2026-11-06',
                scheduled_start: '2026-11-06T20:15:00.000Z',
                status_at_capture: 'scheduled',
                home_team_id: 'KC',
                home_team: 'Kansas City Chiefs',
                away_team_id: 'BUF',
                away_team: 'Buffalo Bills',
                neutral_site: false
            },
            venue: {
                venue_id: 'v-arrowhead',
                name: 'Arrowhead Stadium',
                city: 'Kansas City',
                region: 'MO',
                country: 'USA',
                surface: 'grass',
                indoor: false,
                timezone: 'America/Chicago',
                altitude_m: 270
            },
            form: [
                {
                    team_id: 'KC',
                    event_id: 'nfl-prev-1',
                    completed_at: '2026-10-30T23:00:00.000Z',
                    opponent_id: 'LV',
                    is_home: true,
                    points_for: 27,
                    points_against: 20,
                    margin: 7,
                    result: 'W',
                    rest_days: 7
                }
            ],
            h2h: [
                {
                    event_id: 'nfl-h2h-1',
                    completed_at: '2025-12-10T23:00:00.000Z',
                    home_team_id: 'KC',
                    away_team_id: 'BUF',
                    home_score: 24,
                    away_score: 21,
                    winner_team_id: 'KC',
                    margin_home: 3,
                    total_points: 45
                }
            ],
            injuries: [
                {
                    team_id: 'BUF',
                    player_id: 'p-1',
                    player_name: 'Matt Milano',
                    position: 'LB',
                    status: 'questionable',
                    reason: 'knee',
                    reported_at: '2026-11-06T15:00:00.000Z'
                }
            ],
            weather: {
                condition: 'clear',
                temp_c: 12,
                wind_kph: 14,
                wind_dir: 'NW',
                precip_prob: 0.05,
                humidity_pct: 52,
                dome_closed: false
            },
            odds: [
                {
                    book: 'fanduel',
                    captured_at: '2026-11-06T17:50:00.000Z',
                    is_opening: false,
                    spread_home: -2.5,
                    spread_away: 2.5,
                    spread_price_home: -110,
                    spread_price_away: -110,
                    total: 48.5,
                    over_price: -110,
                    under_price: -110,
                    ml_home: -140,
                    ml_away: 120,
                    draw_price: null as number | null
                }
            ]
        },
        source_status: {
            game: { status: 'ok', observed_at: '2026-11-06T17:50:00.000Z', source_ref: 'odds_api' },
            venue: { status: 'ok', observed_at: '2026-11-06T17:00:00.000Z', source_ref: 'espn' },
            form: { status: 'ok', observed_at: '2026-11-06T12:00:00.000Z', source_ref: 'espn' },
            h2h: { status: 'ok', observed_at: '2026-11-06T12:00:00.000Z', source_ref: 'espn' },
            injuries: { status: 'ok', observed_at: '2026-11-06T15:00:00.000Z', source_ref: 'nfl_inj' },
            weather: { status: 'ok', observed_at: '2026-11-06T17:00:00.000Z', source_ref: 'meteo' },
            odds: { status: 'ok', observed_at: '2026-11-06T17:50:00.000Z', source_ref: 'odds_api' }
        },
        ...overrides
    };
}

describe('readGameContextFromStore & gameContext validation', () => {
    const fixedNow = new Date('2026-11-06T18:00:00.000Z');

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('enforces read-only publishable key and rejects service-role write key', () => {
        expect(
            getSupabaseReadOnlyConfig({
                SUPABASE_URL: 'https://mock.supabase.co',
                SUPABASE_SERVICE_ROLE_KEY: 'secret_service_role'
            })
        ).toBeNull();

        expect(
            getSupabaseReadOnlyConfig({
                SUPABASE_URL: 'https://mock.supabase.co',
                SUPABASE_PUBLISHABLE_KEY: 'secret_service_role',
                SUPABASE_SERVICE_ROLE_KEY: 'secret_service_role'
            })
        ).toBeNull();

        expect(
            getSupabaseReadOnlyConfig({
                SUPABASE_URL: 'https://mock.supabase.co',
                SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_123',
                SUPABASE_SERVICE_ROLE_KEY: 'secret_service_role'
            })
        ).toEqual({
            supabaseUrl: 'https://mock.supabase.co',
            supabasePublishableKey: 'sb_publishable_123'
        });
    });

    it('reads ready snapshot via POST /rest/v1/rpc/read_game_context_v1 and records db_rpc_verified', async () => {
        const scopeRes = resolveTrustedRetrievalScope({
            body: {
                retrievalContext: {
                    version: 1,
                    purpose: 'parlay',
                    asOf: '2026-11-06T18:00:00.000Z',
                    groups: [
                        {
                            sport: 'americanfootball_nfl',
                            date: '2026-11-06',
                            eventIds: ['nfl-1'],
                            entityIds: ['KC', 'BUF']
                        }
                    ],
                    requiredContext: ['game', 'odds', 'form']
                }
            },
            callerAppId: 'duelodds',
            now: fixedNow
        });
        expect(scopeRes.ok).toBe(true);
        if (!scopeRes.ok) return;

        const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
            expect(url).toBe('https://mock.supabase.co/rest/v1/rpc/read_game_context_v1');
            expect(init?.method).toBe('POST');
            const parsedBody = JSON.parse(String(init?.body));
            expect(parsedBody).toEqual({
                groups: [
                    {
                        sport: 'americanfootball_nfl',
                        date: '2026-11-06',
                        eventIds: ['nfl-1'],
                        entityIds: ['KC', 'BUF']
                    }
                ],
                as_of: '2026-11-06T18:00:00.000Z'
            });
            return new Response(
                JSON.stringify({
                    schema_ver: 1,
                    as_of: '2026-11-06T18:00:00.000Z',
                    results: [buildValidRpcRow()]
                }),
                { status: 200 }
            );
        });

        const readResult = await readGameContextFromStore(readCfg, scopeRes.scope, fetchFn as any);
        expect(readResult.status).toBe('ok');
        if (readResult.status === 'ok') {
            expect(readResult.allReadyForSlim).toBe(true);
            expect(readResult.results[0]?.status).toBe('ready');
            expect(readResult.results[0]?.integrity_source).toBe('db_rpc_verified');
            expect(readResult.formattedBlock).toContain('IMMUTABLE GAME CONTEXT SNAPSHOTS');
            expect(readResult.formattedBlock).toContain('Kansas City Chiefs');
            expect(Object.keys(readResult.missingRequiredSectionsByEvent)).toHaveLength(0);
        }
    });

    it('aggregates unresolved 32-hex id warnings into one log without changing scope resolution', async () => {
        const hexIds = Array.from({ length: 12 }, (_, i) => (i + 1).toString(16).padStart(32, '0'));
        const scopeRes = resolveTrustedRetrievalScope({
            body: {
                retrievalContext: {
                    version: 1,
                    purpose: 'parlay',
                    asOf: '2026-11-06T18:00:00.000Z',
                    groups: [
                        {
                            sport: 'americanfootball_nfl',
                            date: '2026-11-06',
                            eventIds: hexIds
                        }
                    ]
                }
            },
            callerAppId: 'duelodds',
            now: fixedNow
        });
        expect(scopeRes.ok).toBe(true);
        if (!scopeRes.ok) return;

        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fetchFn = vi.fn(async (url: string) => {
            expect(url).toContain('/canonical_game_aliases?');
            return new Response(JSON.stringify([]), { status: 200 });
        });
        const res = await readGameContextFromStore(readCfg, scopeRes.scope, fetchFn as any);

        expect(res.status).toBe('ok');
        if (res.status === 'ok') {
            expect(res.results).toEqual([]);
        }
        const unresolvedWarnings = warnSpy.mock.calls
            .map((call) => String(call[0]))
            .filter((msg) => msg.includes('Unresolved 32-hex ids skipped'));
        expect(unresolvedWarnings).toHaveLength(1);
        expect(unresolvedWarnings[0]).toContain('count=12');
        expect(unresolvedWarnings[0]).toContain(hexIds[0]!);
        warnSpy.mockRestore();
    });

    it('rejects post-cutoff timestamps, stale odds (>15m), and target-game leak in form/h2h', async () => {
        const scopeRes = resolveTrustedRetrievalScope({
            body: {
                retrievalContext: {
                    version: 1,
                    purpose: 'parlay',
                    asOf: '2026-11-06T18:00:00.000Z',
                    groups: [
                        {
                            sport: 'americanfootball_nfl',
                            date: '2026-11-06',
                            eventIds: ['nfl-1']
                        }
                    ],
                    requiredContext: ['game', 'odds']
                }
            },
            callerAppId: 'duelodds',
            now: fixedNow
        });
        expect(scopeRes.ok).toBe(true);
        if (!scopeRes.ok) return;

        // 1) Stale odds (captured 30 minutes before asOf, exceeding 15m window)
        const staleOddsRow = buildValidRpcRow();
        const staleOdds0 = staleOddsRow.sections.odds[0];
        if (!staleOdds0) throw new Error('missing odds');
        staleOdds0.captured_at = '2026-11-06T17:20:00.000Z';
        staleOddsRow.source_status.odds.observed_at = '2026-11-06T17:20:00.000Z';

        const staleRes = await readGameContextFromStore(
            readCfg,
            scopeRes.scope,
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        schema_ver: 1,
                        as_of: '2026-11-06T18:00:00.000Z',
                        results: [staleOddsRow]
                    }),
                    { status: 200 }
                )
            ) as any
        );
        expect(staleRes.status).toBe('ok');
        if (staleRes.status === 'ok') {
            expect(staleRes.allReadyForSlim).toBe(false);
            expect(staleRes.results[0]?.status).toBe('partial');
            expect(staleRes.results[0]?.freshness_violations).toContain('odds');
            expect(staleRes.missingRequiredSectionsByEvent['nfl-1']).toContain('odds');
        }

        // 2) Target game leaked inside form section -> rejected as invalid_source_time
        const leakFormRow = buildValidRpcRow();
        const leakForm0 = leakFormRow.sections.form[0];
        if (!leakForm0) throw new Error('missing form');
        leakForm0.event_id = 'nfl-1';

        const leakRes = await readGameContextFromStore(
            readCfg,
            scopeRes.scope,
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        schema_ver: 1,
                        as_of: '2026-11-06T18:00:00.000Z',
                        results: [leakFormRow]
                    }),
                    { status: 200 }
                )
            ) as any
        );
        expect(leakRes.status).toBe('ok');
        if (leakRes.status === 'ok') {
            expect(leakRes.results[0]?.status).toBe('unavailable');
            expect(leakRes.results[0]?.unavailable_reason).toBe('invalid_source_time');
        }
    });

    it('handles missing RPC (PGRST202/404) as store_not_ready and SQLSTATE 22023 as 400 invalid_scope', async () => {
        const scopeRes = resolveTrustedRetrievalScope({
            body: {
                retrievalContext: {
                    version: 1,
                    groups: [
                        {
                            sport: 'americanfootball_nfl',
                            date: '2026-11-06',
                            eventIds: ['nfl-1']
                        }
                    ]
                }
            },
            callerAppId: 'duelodds',
            now: fixedNow
        });
        expect(scopeRes.ok).toBe(true);
        if (!scopeRes.ok) return;

        const notReadyRes = await readGameContextFromStore(
            readCfg,
            scopeRes.scope,
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        code: 'PGRST202',
                        message: 'Could not find the function public.read_game_context_v1'
                    }),
                    { status: 404 }
                )
            ) as any
        );
        expect(notReadyRes.status).toBe('store_not_ready');

        const sql22023Res = await readGameContextFromStore(
            readCfg,
            scopeRes.scope,
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        code: '22023',
                        message: 'as_of cannot be in the future'
                    }),
                    { status: 400 }
                )
            ) as any
        );
        expect(sql22023Res.status).toBe('invalid_scope');
        if (sql22023Res.status === 'invalid_scope') {
            expect(sql22023Res.httpStatus).toBe(400);
        }
    });

    it('attaches context_snapshot_id and context_hash to judgment outputs and rejects mismatched echoes', async () => {
        const scopeRes = resolveTrustedRetrievalScope({
            body: {
                retrievalContext: {
                    version: 1,
                    groups: [
                        {
                            sport: 'americanfootball_nfl',
                            date: '2026-11-06',
                            eventIds: ['nfl-1']
                        }
                    ]
                }
            },
            callerAppId: 'duelodds',
            now: fixedNow
        });
        if (!scopeRes.ok) return;

        const readRes = await readGameContextFromStore(
            readCfg,
            scopeRes.scope,
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        schema_ver: 1,
                        as_of: '2026-11-06T18:00:00.000Z',
                        results: [buildValidRpcRow()]
                    }),
                    { status: 200 }
                )
            ) as any
        );
        expect(readRes.status).toBe('ok');
        if (readRes.status !== 'ok') return;

        const attached = verifyAndAttachJudgmentProvenance(
            { event_id: 'nfl-1', win_prob_home: 0.58 },
            readRes.byEventId
        );
        expect(attached.ok).toBe(true);
        if (attached.ok) {
            expect(attached.judgment.context_snapshot_id).toBe(
                '00000000-0000-4000-8000-000000000010'
            );
            expect(attached.judgment.context_hash).toBe('a'.repeat(64));
        }

        const mismatched = verifyAndAttachJudgmentProvenance(
            {
                event_id: 'nfl-1',
                context_snapshot_id: '00000000-0000-4000-8000-000000000010',
                context_hash: 'b'.repeat(64)
            },
            readRes.byEventId
        );
        expect(mismatched.ok).toBe(false);
    });

    it('never silently truncates required sections when budget is exceeded', () => {
        const row = buildValidRpcRow();
        const res = formatGameContextForPrompt({
            rows: [row as any],
            requiredContext: ['game', 'odds'],
            asOf: '2026-11-06T18:00:00.000Z',
            maxCharsPerEvent: 40
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
            expect(res.reason).toBe('required_context_budget_exceeded');
        }
    });

    it('maps raw ESPN team_id to team name/abbr in EVENT, Form, H2H, and Injuries (S5)', () => {
        const row = buildValidRpcRow();
        row.event_id = 'nhl-401892727';
        row.sections.game = {
            ...row.sections.game,
            event_id: 'nhl-401892727',
            sport: 'icehockey_nhl',
            home_team_id: '129764',
            home_team: 'Utah Mammoth',
            away_team_id: '2',
            away_team: 'Buffalo Sabres'
        };
        const form0 = row.sections.form[0];
        if (!form0) throw new Error('missing form');
        row.sections.form = [
            { ...form0, team_id: '129764', result: 'W', points_for: 4, points_against: 2 },
            { ...form0, team_id: '2', result: 'L', points_for: 2, points_against: 4 }
        ];
        const h2h0 = row.sections.h2h[0];
        if (!h2h0) throw new Error('missing h2h');
        row.sections.h2h = [
            { ...h2h0, home_team_id: '129764', away_team_id: '2', winner_team_id: '129764' }
        ];
        const inj0 = row.sections.injuries[0];
        if (!inj0) throw new Error('missing injury');
        row.sections.injuries = [
            { ...inj0, team_id: '129764', player_name: 'Clayton Keller', status: 'Questionable' }
        ];
        const res = formatGameContextForPrompt({
            rows: [row as any],
            requiredContext: ['game', 'odds'],
            asOf: '2026-11-06T18:00:00.000Z'
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.formattedBlock).toContain('Utah Mammoth');
            expect(res.formattedBlock).toContain('Utah Mammoth:Clayton Keller(Questionable)');
            expect(res.formattedBlock).not.toContain('129764');
        }
    });

    it('writes an explicit unknown injury state when the context injury feed has no items', () => {
        const row = buildValidRpcRow();
        (row as any).sections.injuries = [];
        (row as any).source_status.injuries = { status: 'missing', observed_at: null, source_ref: null };
        const res = formatGameContextForPrompt({
            rows: [row as any],
            requiredContext: ['game'],
            asOf: '2026-11-06T18:00:00.000Z'
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.formattedBlock).toContain('Injuries: Injury status: unknown');
        expect(res.formattedBlock).toContain('source_status=missing');
        expect(res.formattedBlock).toContain('do not treat as healthy');
        expect(res.formattedBlock).not.toContain('Injuries: None');
    });

    it('keeps every present injury in the prompt without an 8-player cap', () => {
        const row = buildValidRpcRow();
        (row as any).sections.injuries = Array.from({ length: 10 }, (_, i) => ({
            team_id: 'BUF',
            player_id: `p-${i + 1}`,
            player_name: `Injury Player ${i + 1}`,
            position: 'G',
            status: 'out',
            reason: 'lower body',
            reported_at: null
        }));
        const res = formatGameContextForPrompt({
            rows: [row as any],
            requiredContext: ['game'],
            asOf: '2026-11-06T18:00:00.000Z'
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        for (let i = 1; i <= 10; i++) {
            expect(res.formattedBlock).toContain(`Injury Player ${i}`);
        }
        expect(res.formattedBlock).not.toContain('…');
    });
});

describe('neutral-site and venue formatting', () => {
    const fixedNow = new Date('2026-12-19T18:00:00.000Z');

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('shows explicit neutral-site fields and never labels a team home for Auburn vs Wisconsin at Bridgestone Arena', () => {
        const row = buildValidRpcRow();
        row.event_id = 'college-football-401873078';
        row.game_date = '2026-12-19';
        row.sport = 'college-football';
        row.sections.game = {
            ...row.sections.game,
            event_id: 'college-football-401873078',
            sport: 'college-football',
            game_date: '2026-12-19',
            scheduled_start: '2026-12-20T01:00:00.000Z',
            home_team_id: 'AUB',
            home_team: 'Auburn Tigers',
            away_team_id: 'WIS',
            away_team: 'Wisconsin Badgers',
            neutral_site: true
        };
        row.sections.venue = {
            ...row.sections.venue,
            venue_id: 'espn:bridgestone',
            name: 'Bridgestone Arena',
            city: 'Nashville',
            region: 'TN',
            country: 'USA',
            indoor: true,
            surface: 'hardwood'
        };
        row.sections.form = [];
        row.sections.h2h = [];
        row.sections.injuries = [];
        const res = formatGameContextForPrompt({
            rows: [row as any],
            requiredContext: ['game'],
            asOf: '2026-12-19T18:00:00.000Z'
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.formattedBlock).toContain('Wisconsin Badgers vs Auburn Tigers (neutral site)');
        expect(res.formattedBlock).toContain('Neutral site: true');
        expect(res.formattedBlock).toContain('Site type: neutral');
        expect(res.formattedBlock).toContain('Venue: Bridgestone Arena, Nashville, TN, USA');
        expect(res.formattedBlock).not.toContain(' @ ');
        expect(res.formattedBlock).not.toContain('Home (');
    });

    it('keeps missing neutral_site as unknown and never defaults to home', async () => {
        const scopeRes = resolveTrustedRetrievalScope({
            body: {
                retrievalContext: {
                    version: 1,
                    purpose: 'parlay',
                    asOf: '2026-12-19T18:00:00.000Z',
                    groups: [
                        {
                            sport: 'college-football',
                            date: '2026-12-19',
                            eventIds: ['college-football-401873078']
                        }
                    ],
                    requiredContext: ['game']
                }
            },
            callerAppId: 'duelodds',
            now: fixedNow
        });
        expect(scopeRes.ok).toBe(true);
        if (!scopeRes.ok) return;

        const row: any = buildValidRpcRow();
        row.event_id = 'college-football-401873078';
        row.game_date = '2026-12-19';
        row.sport = 'college-football';
        row.sections.game = {
            event_id: 'college-football-401873078',
            sport: 'college-football',
            game_date: '2026-12-19',
            scheduled_start: '2026-12-20T01:00:00.000Z',
            home_team_id: 'AUB',
            home_team: 'Auburn Tigers',
            away_team_id: 'WIS',
            away_team: 'Wisconsin Badgers'
        };
        row.sections.venue = {
            ...row.sections.venue,
            name: 'Bridgestone Arena',
            city: 'Nashville',
            region: 'TN',
            country: 'USA',
            indoor: true
        };
        row.sections.form = [];
        row.sections.h2h = [];
        row.sections.injuries = [];
        row.sections.weather = null;
        row.source_status.weather = { status: 'empty', observed_at: null, source_ref: 'none' };

        const readResult = await readGameContextFromStore(
            readCfg,
            scopeRes.scope,
            vi.fn(async () =>
                new Response(
                    JSON.stringify({
                        schema_ver: 1,
                        as_of: '2026-12-19T18:00:00.000Z',
                        results: [row]
                    }),
                    { status: 200 }
                )
            ) as any
        );
        expect(readResult.status).toBe('ok');
        if (readResult.status !== 'ok') return;
        expect(readResult.results[0]?.sections?.game.neutral_site).toBeNull();
        expect(readResult.formattedBlock).toContain('Neutral site: unknown');
        expect(readResult.formattedBlock).toContain('Site type: unknown');
        expect(readResult.formattedBlock).toContain('Wisconsin Badgers vs Auburn Tigers (site type unknown)');
        expect(readResult.formattedBlock).not.toContain(' @ ');
        expect(readResult.formattedBlock).not.toContain('Home (');
    });
});
