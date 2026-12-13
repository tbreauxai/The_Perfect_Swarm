import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    AppProfileStore,
    ProfileStoreUnavailableError,
    parseProfilePatch
} from './appProfileStore.ts';
import {
    createSafeDefaultProfile,
    getAppProfile,
    registerAppProfileSource,
    resetAppProfileSources
} from '../appProfiles.ts';

const dirs: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-profiles-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('app profile store', () => {
    it('saves one record per app and reads it back', () => {
        const dir = tempDir();
        const file = join(dir, 'profiles.json');
        const store = new AppProfileStore({ filePath: file, env: {} });

        store.update('ainvestor', { displayName: 'AInvestor Live' });
        store.update('ainvestor', { domain: 'equity' });

        const onDisk = JSON.parse(readFileSync(file, 'utf8'));
        expect(Object.keys(onDisk.apps)).toEqual(['ainvestor']);
        expect(onDisk.apps.ainvestor.displayName).toBe('AInvestor Live');
        expect(onDisk.apps.ainvestor.domain).toBe('equity');

        const reopened = new AppProfileStore({ filePath: file, env: {} });
        expect(reopened.get('ainvestor').displayName).toBe('AInvestor Live');
        expect(reopened.get('ainvestor').domain).toBe('equity');
    });

    it('leaves no temp file behind after a save', () => {
        const dir = tempDir();
        const file = join(dir, 'profiles.json');
        const store = new AppProfileStore({ filePath: file, env: {} });

        store.update('ainvestor', { displayName: 'One' });
        store.update('duelodds', { displayName: 'Two' });

        expect(readdirSync(dir)).toEqual(['profiles.json']);
    });

    it('gives an unknown app the safe default and saves nothing', () => {
        const dir = tempDir();
        const file = join(dir, 'profiles.json');
        const store = new AppProfileStore({ filePath: file, env: {} });

        const profile = store.get('brand-new-app');
        expect(profile.appId).toBe('brand-new-app');
        expect(profile.tools.duelodds).toBe(false);
        expect(profile.capabilities.morning).toBe(false);
        expect(profile.capabilities.dueloddsContext).toBe(false);
        expect(existsSync(file)).toBe(false);
    });

    it('moves a corrupt file aside and starts empty', () => {
        const dir = tempDir();
        const file = join(dir, 'profiles.json');
        writeFileSync(file, '{not json', 'utf8');

        const store = new AppProfileStore({ filePath: file, env: {} });
        expect(store.get('ainvestor').appId).toBe('ainvestor');
        const names = readdirSync(dir);
        expect(names.some((name) => name.startsWith('profiles.json.corrupt-'))).toBe(true);
    });

    it('fails closed on a write when no persistent path exists', () => {
        const store = new AppProfileStore({ filePath: '', env: {} });
        expect(store.isPersistent()).toBe(false);
        expect(() => store.update('ainvestor', { displayName: 'x' })).toThrow(ProfileStoreUnavailableError);
        expect(store.get('ainvestor').displayName).toBe('AInvestor');
    });

    it('uses the saved profile through getAppProfile', () => {
        const saved = { ...createSafeDefaultProfile('tenant-x'), displayName: 'Saved Tenant' };
        registerAppProfileSource({ get: (appId) => (appId === 'tenant-x' ? saved : undefined) });
        try {
            expect(getAppProfile('tenant-x').displayName).toBe('Saved Tenant');
            expect(getAppProfile('other-tenant').displayName).toBe('other-tenant');
        } finally {
            resetAppProfileSources();
        }
    });
});

describe('profile body validation', () => {
    it('rejects an unknown key', () => {
        const result = parseProfilePatch({ nickname: 'x' });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.issues[0]).toContain('nickname');
    });

    it('rejects a secret-shaped field', () => {
        const result = parseProfilePatch({ agents: [{ role: 'a1', apiKey: 'secret' }] });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.issues[0]).toContain('apiKey');
    });

    it('rejects a quota outside the bound', () => {
        expect(parseProfilePatch({ limits: { maxConcurrentRuns: 99 } }).ok).toBe(false);
        expect(parseProfilePatch({ limits: { maxConcurrentRuns: 0 } }).ok).toBe(false);
        expect(parseProfilePatch({ limits: { maxConcurrentRuns: 6 } }).ok).toBe(true);
    });

    it('rejects a non-object and an empty body', () => {
        expect(parseProfilePatch([]).ok).toBe(false);
        expect(parseProfilePatch(null).ok).toBe(false);
        expect(parseProfilePatch({}).ok).toBe(false);
    });

    it('accepts the owner-editable fields and the privileged sets', () => {
        const result = parseProfilePatch({
            displayName: 'A',
            domain: 'equity',
            cache: { semantic: true },
            tools: { allow: ['calculator'], deny: [], duelodds: false },
            capabilities: { morning: false },
            learning: { calibrate: true },
            limits: { maxConcurrentRuns: 2 }
        });
        expect(result.ok).toBe(true);
    });
});
