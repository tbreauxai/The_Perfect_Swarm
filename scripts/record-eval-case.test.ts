import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRecordedOutcomeCase, buildRunQuery, readStoredRow } from './record-eval-case.ts';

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

    it('rejects a row that has no payload', () => {
        expect(() => readStoredRow({ workflow_id: 'wf-1', created_at: '2026-12-14T00:00:00.000Z' })).toThrow(
            'has no payload'
        );
    });
});
