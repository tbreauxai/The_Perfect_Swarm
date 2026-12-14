import { describe, expect, it } from 'vitest';
import { QdrantLearningStore } from './learning-persistence.ts';

/** Minimal in-memory Qdrant client for the shadow proposal store. */
class FakeQdrantClient {
    points = new Map<string, { id: string; payload: Record<string, any> }>();

    async getCollections() {
        return { collections: [{ name: 'swarm_learning' }] };
    }
    async createCollection() {}
    async createPayloadIndex() {}

    async upsert(_collection: string, body: { points: any[] }) {
        for (const point of body.points) {
            this.points.set(String(point.id), { id: String(point.id), payload: point.payload });
        }
    }

    async scroll(_collection: string, options: any) {
        const must = options?.filter?.must || [];
        const rows = [...this.points.values()].filter((row) =>
            must.every((cond: any) => row.payload?.[cond.key] === cond.match?.value)
        );
        const start = options?.offset ? rows.findIndex((row) => row.id === options.offset) : 0;
        const page = rows.slice(Math.max(0, start), Math.max(0, start) + (options?.limit || 10));
        const next = Math.max(0, start) + page.length < rows.length ? page[page.length - 1]?.id ?? null : null;
        return {
            points: page.map((row) => ({ id: row.id, payload: row.payload })),
            next_page_offset: next
        };
    }

    async retrieve(_collection: string, body: { ids: string[] }) {
        return body.ids.map((id) => this.points.get(String(id))).filter(Boolean);
    }

    async delete(_collection: string, body: { points: string[] }) {
        for (const id of body.points) this.points.delete(String(id));
    }
}

function makeStore(client: FakeQdrantClient, overrides: Record<string, any> = {}) {
    return new QdrantLearningStore({
        client,
        debounceMs: 0,
        maxBatchSize: 100,
        shadowProposalCap: 500,
        shadowTrimEvery: 0,
        ...overrides
    });
}

const proposal = (workflowId: string, createdAt: number, reward = 0.5) => ({
    appId: 'duelodds',
    workflowId,
    createdAt,
    reward,
    parameters: { cacheL1MaxEntries: 300 + createdAt }
});

describe('shadow proposal persistence', () => {
    it('writes two proposals and reads them newest first', async () => {
        const client = new FakeQdrantClient();
        const store = makeStore(client);

        await store.saveShadowProposal(proposal('wf-older', 1000, 0.4));
        await store.saveShadowProposal(proposal('wf-newer', 2000, 0.9));

        const rows = await store.listShadowProposals({ appId: 'duelodds', limit: 10 });
        expect(rows.map((row) => row.workflowId)).toEqual(['wf-newer', 'wf-older']);
        expect(rows[0]?.reward).toBe(0.9);
        expect(rows[0]?.parameters.cacheL1MaxEntries).toBe(2300);
    });

    it('does not duplicate a repeated workflowId', async () => {
        const client = new FakeQdrantClient();
        const store = makeStore(client);

        await store.saveShadowProposal(proposal('wf-same', 1000, 0.2));
        await store.saveShadowProposal(proposal('wf-same', 1000, 0.8));
        await store.flush();

        expect(client.points.size).toBe(1);
        const rows = await store.listShadowProposals({ appId: 'duelodds' });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.reward).toBe(0.8);
    });

    it('keeps the newest proposals when the cap is enforced', async () => {
        const client = new FakeQdrantClient();
        const store = makeStore(client, { shadowProposalCap: 3 });

        for (let i = 1; i <= 5; i++) {
            await store.saveShadowProposal(proposal(`wf-${i}`, i * 1000));
        }
        await store.flush();
        expect(client.points.size).toBe(5);

        const deleted = await store.trimShadowProposals('duelodds', 3);
        expect(deleted).toBe(2);
        expect(client.points.size).toBe(3);

        const rows = await store.listShadowProposals({ appId: 'duelodds' });
        expect(rows.map((row) => row.workflowId)).toEqual(['wf-5', 'wf-4', 'wf-3']);
    });

    it('does not throw when the store client rejects the write', async () => {
        const client = new FakeQdrantClient();
        client.upsert = async () => {
            throw new Error('upsert failed');
        };
        const store = makeStore(client);

        await expect(store.saveShadowProposal(proposal('wf-broken', 1000))).resolves.toBeUndefined();
        await expect(store.flush()).resolves.toBeUndefined();
    });
});
