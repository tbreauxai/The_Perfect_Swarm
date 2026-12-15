import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const TARGET_FILES = [
    'src/swarm/server/appProfileStore.ts',
    'src/swarm/server/feedbackDedupe.ts',
    'src/swarm/eval/accuracyEval.ts'
];

const NODE_BUILTINS =
    '(?:node:)?(?:fs|path|crypto|child_process|os|url|util|stream|http|https|net|tls|zlib|events|buffer|process|worker_threads)';
const STATIC_IMPORT = new RegExp(
    `(?:^|\\n)\\s*(?:import|export)\\s+(?:type\\s+)?(?:[^'"]*?\\s+from\\s+)?['"]${NODE_BUILTINS}['"]`
);
const STATIC_REQUIRE = new RegExp(`\\brequire\\s*\\(\\s*['"]${NODE_BUILTINS}['"]\\s*\\)`);

describe('portable core: no static Node built-ins', () => {
    for (const relativePath of TARGET_FILES) {
        it(`${relativePath} has no static Node built-in import or require`, () => {
            const source = readFileSync(resolve(process.cwd(), relativePath), 'utf8');
            expect(source).not.toMatch(STATIC_IMPORT);
            expect(source).not.toMatch(STATIC_REQUIRE);
        });
    }

    it('loads the three modules when Node built-in loading is unavailable', async () => {
        const proc = process as any;
        const originalGetBuiltinModule = proc.getBuiltinModule;
        proc.getBuiltinModule = undefined;
        try {
            vi.resetModules();
            const [profileStore, feedbackDedupe, accuracyEval] = await Promise.all([
                import('./server/appProfileStore.ts'),
                import('./server/feedbackDedupe.ts'),
                import('./eval/accuracyEval.ts')
            ]);
            expect(typeof profileStore.AppProfileStore).toBe('function');
            expect(typeof feedbackDedupe.initFeedbackDedupe).toBe('function');
            expect(typeof accuracyEval.runEvalSuite).toBe('function');
        } finally {
            proc.getBuiltinModule = originalGetBuiltinModule;
            vi.resetModules();
        }
    });
});
