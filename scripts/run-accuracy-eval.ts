/**
 * P2: replay the checked-in eval set and fail when an app drops below baseline.
 *
 * Deterministic: no model call, no network, no Qdrant write.
 */
import { runEvalSuite } from '../src/swarm/eval/accuracyEval.ts';

async function main(): Promise<void> {
    const { results, apps, gate } = await runEvalSuite();

    for (const result of results) {
        const status = result.passed ? 'PASS' : 'FAIL';
        console.log(`[eval] ${status} ${result.appId} ${result.id}`);
        for (const failure of result.failures) {
            console.log(`[eval]      ${failure}`);
        }
    }
    for (const app of apps) {
        console.log(
            `[eval] ${app.appId}: ${app.passed}/${app.total} (${(app.rate * 100).toFixed(1)}%)`
        );
    }

    if (!gate.ok) {
        for (const failure of gate.failures) {
            console.error(`[eval] GATE FAIL ${failure}`);
        }
        process.exitCode = 1;
        return;
    }
    console.log('[eval] gate ok');
}

main().catch((err) => {
    console.error('[eval] runner failed:', err?.message || err);
    process.exitCode = 1;
});
