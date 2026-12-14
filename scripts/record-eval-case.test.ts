import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildEvalCase, buildRecordedOutcomeCase, buildRunQuery, readStoredRow } from './record-eval-case.ts';

function storedRow(): { workflow_id: string; created_at: string; payload: unknown } {
    const path = join(process.cwd(), 'scripts/__fixtures__/run-debug-wf-1797223398547.json');
    return {
        workflow_id: 'wf-1797223398547',
        created_at: '2026-12-14T04:43:18.555Z',
        payload: JSON.parse(readFileSync(path, 'utf8'))
    };
}

describe('record-eval-case stored run', () => {
    it('reads the app from payload.ownerAppId and reports no tool results', () => {
        const run = readStoredRow(storedRow());
        expect(run.appId).toBe('duelodds');
        expect(run.workflowId).toBe('wf-1797223398547');
        expect(run.createdAt).toBe('2026-12-14T04:43:18.555Z');
        expect(run.toolResults).toEqual({});
        expect(run.unmappedHeaders).toEqual([]);
    });

    it('does not query an app_id column', () => {
        const query = buildRunQuery('https://example.supabase.co/', 'wf-1797223398547');
        expect(query).not.toContain('app_id');
        expect(query).toContain('select=workflow_id,created_at,payload');
        expect(query).toContain('workflow_id=eq.wf-1797223398547');
    });

    it('builds a recorded-outcome case without a manifest', () => {
        const testCase = buildRecordedOutcomeCase(readStoredRow(storedRow()));
        expect(testCase).toBeDefined();
        expect(testCase!.id).toBe('duelodds-recorded-wf-1797223398547');
        expect(testCase!.appId).toBe('duelodds');
        expect(testCase!.manifest).toBeUndefined();
        expect(testCase!.recordedFrom).toContain('wf-1797223398547');
        expect(testCase!.recordedFrom).toContain('2026-12-14T04:43:18.555Z');
        expect(testCase!.recordedFrom).toContain('no seed manifest');
        expect(testCase!.expect.recordedOutcome).toEqual({
            pickCount: 1,
            picks: [{ market: 'moneyline', team: 'Buffalo Bills', row: 'R2' }],
            wageringPass: false,
            criticApproved: true,
            agreementLevel: 'strong'
        });
    });

    it('builds a full replay case from a row with a manifest and tool results', () => {
        const manifest = {
            manifest_version: 'v2-seed',
            candidate_id: 'eval-do-buf-gb',
            game_id: 'eval-game-buf-gb',
            sport: 'americanfootball_nfl',
            market_type: 'moneyline',
            pricing: { selection: 'Buffalo Bills', book_odds: 106, fair_prob: 0.5 },
            flags: { is_dome: false, hours_to_kickoff: 4, has_active_injury_tags: false },
            available_tools: ['get_injury_and_roster_delta', 'get_market_movement']
        };
        const row = {
            workflow_id: 'wf-full-1',
            created_at: '2026-12-14T05:00:00.000Z',
            payload: {
                schemaVersion: 2,
                ownerAppId: 'duelodds',
                workflowId: 'wf-full-1',
                createdAt: '2026-12-14T05:00:00.000Z',
                agreementLevel: 'strong',
                manifest,
                toolResults: [
                    { tool: 'get_injury_and_roster_delta', success: true, summary: '[INJURIES] away LT out' },
                    { tool: 'get_market_movement', success: false, summary: 'TOOL_TIMEOUT' }
                ],
                seats: {
                    manager: { outputDigest: '{"picks":[]}' },
                    distiller: {
                        toolResults: [{ tool: 'get_market_movement', success: true, summary: 'seat copy loses' }]
                    }
                }
            }
        };

        const run = readStoredRow(row);
        expect(run.manifest).toEqual(manifest);
        expect(run.toolResults).toEqual({
            get_injury_and_roster_delta: { success: true, summary: '[INJURIES] away LT out' },
            get_market_movement: { success: false, summary: 'TOOL_TIMEOUT' }
        });

        const testCase = buildEvalCase(run, run.manifest);
        expect(testCase.manifest).toEqual(manifest);
        expect(testCase.toolResults).toEqual(run.toolResults);
        expect(testCase.expect.requiredToolCalls).toEqual(['get_injury_and_roster_delta', 'get_market_movement']);
        expect(testCase.expect.minSections).toBe(2);
        expect(testCase.recordedFrom).toContain('with 2 stored tool result(s)');
    });

    it('rejects a row that has no payload', () => {
        expect(() => readStoredRow({ workflow_id: 'wf-1', created_at: '2026-12-14T00:00:00.000Z' })).toThrow(
            'has no payload'
        );
    });
});
