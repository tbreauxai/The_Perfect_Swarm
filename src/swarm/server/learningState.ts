import { globalFeedbackEngine, analystLedger } from '../feedback.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import { getDefaultLearningStore, QdrantLearningStore } from '../learning-persistence.ts';
import { getSupabaseConfig, hydrateCalibrationFromSupabase } from '../morning/supabase.ts';

/**
 * Restores the swarm's durable learning state (outcome records, analyst ledger,
 * specialist accuracy profiles, policy genealogy) from Qdrant and settled Supabase
 * game_judgments into the in-memory singletons. Safe to call on every boot:
 * restores are idempotent merges.
 *
 * If Qdrant is unconfigured or unreachable, this logs a warning and the system
 * keeps its in-memory-only behavior. Never rejects.
 */
export async function restoreLearningState(store?: QdrantLearningStore): Promise<{
    restored: boolean;
    outcomes: number;
    ledgerEntries: number;
    profiles: number;
    optimizers?: number;
    supabaseCalibrated?: number;
}> {
    const empty = { restored: false, outcomes: 0, ledgerEntries: 0, profiles: 0, optimizers: 0, supabaseCalibrated: 0 };
    try {
        // Attach before the first await. A feedback POST can wake a sleeping instance while this
        // restore is still running; the store is what finds the saved outcome and keeps the
        // analyst-ledger write durable.
        const s = store || getDefaultLearningStore();
        const repo = globalFeedbackEngine.getKnowledgeRepository();
        repo.setLearningStore(s);
        analystLedger.setLearningStore(s);
        globalSpecialistProfiler.setLearningStore(s);

        const supaCfg = getSupabaseConfig();
        const supabaseCalibrated = supaCfg ? await hydrateCalibrationFromSupabase(supaCfg).catch(() => 0) : 0;

        const ready = await s.whenReady();
        if (!ready) {
            const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
            if (isProd) {
                console.warn('[SwarmServer] [WARNING: PRODUCTION RUNNING ON IN-MEMORY FALLBACK] Learning persistence disabled (no Qdrant) — learning state is in-memory only and will not survive redeploys!');
            } else {
                console.warn('[SwarmServer] Learning persistence disabled (no Qdrant) — learning state is in-memory only and will not survive redeploys.');
            }
            return { ...empty, supabaseCalibrated };
        }
        const [outcomes, ledgerEntries, profiles, restoredState] = await Promise.all([
            repo.restoreFromLearningStore(),
            analystLedger.restoreFromLearningStore(),
            globalSpecialistProfiler.restoreFromLearningStore(),
            s.loadAll()
        ]);
        const optimizers = globalFeedbackEngine.restoreOptimizers(restoredState.optimizers);
        console.log(`[SwarmServer] Learning state restored from durable store: ${outcomes} outcome records, ${ledgerEntries} ledger entries, ${profiles} specialist profiles, ${optimizers} optimizer snapshots, ${supabaseCalibrated} Supabase calibration samples.`);
        return { restored: true, outcomes, ledgerEntries, profiles, optimizers, supabaseCalibrated };
    } catch (err: any) {
        console.warn('[SwarmServer] Learning-state restore failed (continuing in-memory):', err?.message || err);
        return empty;
    }
}

