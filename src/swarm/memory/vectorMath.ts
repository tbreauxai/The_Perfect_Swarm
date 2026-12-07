import type { SparseVector } from './types.ts';

/**
 * Computes cosine similarity between two dense numerical vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
    if (!a || !b || a.length !== b.length || a.length === 0) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        const av = a[i] ?? 0;
        const bv = b[i] ?? 0;
        dot += av * bv;
        normA += av * av;
        normB += bv * bv;
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Computes dot product between two sparse vectors.
 */
export function sparseDotProduct(query: SparseVector, target: SparseVector): number {
    if (!query || !target) return 0;
    const targetMap = new Map<number, number>();
    for (let i = 0; i < target.indices.length; i++) {
        const idx = target.indices[i];
        const val = target.values[i];
        if (idx === undefined || val === undefined) continue;
        targetMap.set(idx, val);
    }
    let score = 0;
    for (let i = 0; i < query.indices.length; i++) {
        const qIdx = query.indices[i];
        if (qIdx === undefined) continue;
        const targetVal = targetMap.get(qIdx);
        if (targetVal !== undefined) {
            score += (query.values[i] ?? 0) * targetVal;
        }
    }
    return score;
}
