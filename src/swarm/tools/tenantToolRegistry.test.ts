import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
    createToolRegistryForApp,
    getAppProfile,
    DUELODDS_TOOL_NAMES,
    GENERIC_TOOL_NAMES
} from '../appProfiles.ts';

/**
 * P0-G/TEN-08: tools follow the app profile. A generic app never holds a
 * DuelOdds tool, and no production file falls back to the global registry.
 */
describe('tenant tool registry', () => {
    it('gives ainvestor the generic tools only', () => {
        const registry = createToolRegistryForApp(getAppProfile('ainvestor'));
        const names = registry.list().map((t) => t.name);
        for (const dueloddsTool of DUELODDS_TOOL_NAMES) {
            expect(names).not.toContain(dueloddsTool);
        }
        expect(names).toContain('calculator');
        expect(names.length).toBeGreaterThan(0);
        expect(GENERIC_TOOL_NAMES).toContain('calculator');
    });

    it('gives duelodds its DuelOdds tools', () => {
        const registry = createToolRegistryForApp(getAppProfile('duelodds'));
        const names = registry.list().map((t) => t.name);
        for (const dueloddsTool of DUELODDS_TOOL_NAMES) {
            expect(names).toContain(dueloddsTool);
        }
    });

    it('cannot execute a DuelOdds tool for a generic app', async () => {
        const registry = createToolRegistryForApp(getAppProfile('ainvestor'));
        const result = await registry.execute('get_matchup_fundamentals', { game_id: '1' });
        expect(result.success).toBe(false);
    });

    it('lets a request narrow the set but never add a tool', () => {
        const narrowed = createToolRegistryForApp(getAppProfile('ainvestor'), ['calculator']);
        expect(narrowed.list().map((t) => t.name)).toEqual(['calculator']);

        const widened = createToolRegistryForApp(getAppProfile('ainvestor'), ['get_game_context']);
        expect(widened.list().map((t) => t.name)).not.toContain('get_game_context');

        // Tool objects from JSON are ignored.
        const objects = createToolRegistryForApp(getAppProfile('ainvestor'), [
            { name: 'get_game_context', execute: () => ({}) }
        ]);
        expect(objects.list().map((t) => t.name)).not.toContain('get_game_context');
    });

    it('has no production fallback to globalToolRegistry', () => {
        const root = join(process.cwd(), 'src/swarm');
        const offenders: string[] = [];
        const walk = (dir: string) => {
            for (const entry of readdirSync(dir)) {
                const full = join(dir, entry);
                if (statSync(full).isDirectory()) {
                    walk(full);
                    continue;
                }
                if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
                if (full.endsWith(join('tools', 'registry.ts'))) continue;
                const text = readFileSync(full, 'utf8');
                if (text.includes('globalToolRegistry')) offenders.push(full);
            }
        };
        walk(root);
        expect(offenders).toEqual([]);
    });
});
