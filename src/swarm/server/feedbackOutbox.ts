import type { TunableParameters } from '../feedback/types.ts';

export interface FeedbackOutboxPayload {
    workflowId: string;
    task: string;
    appId: string;
    outcome: 'win' | 'loss' | 'push';
    accuracyScore: number;
    durationMs?: number;
    targetTier?: 'instant' | 'complex' | 'hierarchical';
    tokenSavings?: number;
    tokensConsumed?: number;
    qualityScore?: number;
    errorCount?: number;
    hardErrorCount?: number;
    failoverCount?: number;
    anomalyCount?: number;
    agentRoles?: string[];
    parametersUsed?: TunableParameters;
    proposedParameters?: TunableParameters;
    promotionEnabled?: boolean;
}

export interface FeedbackOutboxRow {
    id: string;
    app_id: string;
    workflow_id: string;
    payload: FeedbackOutboxPayload;
    attempts: number;
    next_retry_at: string;
    last_error?: string;
}

export interface FeedbackOutboxBackend {
    enqueue(payload: FeedbackOutboxPayload, now?: Date): Promise<FeedbackOutboxRow>;
    due(now?: Date, limit?: number): Promise<FeedbackOutboxRow[]>;
    complete(id: string): Promise<void>;
    fail(row: FeedbackOutboxRow, error: string, now?: Date): Promise<void>;
}

const TABLE = 'swarm_feedback_outbox';
const RETRY_MS = 60_000;

function retryAt(now: Date, attempts: number): string {
    const delay = RETRY_MS * Math.max(1, Math.pow(2, Math.min(attempts, 5)));
    return new Date(now.getTime() + delay).toISOString();
}

/** In-memory fallback: the retry survives the request but not a restart. */
export class MemoryFeedbackOutbox implements FeedbackOutboxBackend {
    public rows: FeedbackOutboxRow[] = [];

    async enqueue(payload: FeedbackOutboxPayload, now: Date = new Date()): Promise<FeedbackOutboxRow> {
        const row: FeedbackOutboxRow = {
            id: `outbox-${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`,
            app_id: payload.appId,
            workflow_id: payload.workflowId,
            payload,
            attempts: 0,
            next_retry_at: now.toISOString()
        };
        this.rows.push(row);
        return row;
    }

    async due(now: Date = new Date(), limit = 25): Promise<FeedbackOutboxRow[]> {
        return this.rows
            .filter((row) => Date.parse(row.next_retry_at) <= now.getTime())
            .sort((a, b) => Date.parse(a.next_retry_at) - Date.parse(b.next_retry_at))
            .slice(0, limit);
    }

    async complete(id: string): Promise<void> {
        this.rows = this.rows.filter((row) => row.id !== id);
    }

    async fail(row: FeedbackOutboxRow, error: string, now: Date = new Date()): Promise<void> {
        const target = this.rows.find((candidate) => candidate.id === row.id);
        if (!target) return;
        target.attempts += 1;
        target.last_error = error.slice(0, 500);
        target.next_retry_at = retryAt(now, target.attempts);
    }
}

/** Supabase REST outbox. The migration is checked in but must be applied first. */
export class SupabaseFeedbackOutbox implements FeedbackOutboxBackend {
    private url?: string;
    private serviceKey?: string;
    private fetchFn: typeof fetch;

    constructor(options: { url?: string; serviceKey?: string; fetchFn?: typeof fetch } = {}) {
        const env = typeof process !== 'undefined' ? process.env : {};
        this.url = (options.url ?? env.SUPABASE_URL)?.replace(/\/+$/, '');
        this.serviceKey = options.serviceKey ?? env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_KEY;
        this.fetchFn = options.fetchFn || fetch;
    }

    isConfigured(): boolean {
        return Boolean(this.url && this.serviceKey);
    }

    private headers(extra: Record<string, string> = {}): Record<string, string> {
        return {
            apikey: this.serviceKey || '',
            Authorization: `Bearer ${this.serviceKey || ''}`,
            'Content-Type': 'application/json',
            ...extra
        };
    }

    async enqueue(payload: FeedbackOutboxPayload, now: Date = new Date()): Promise<FeedbackOutboxRow> {
        const res = await this.fetchFn(`${this.url}/rest/v1/${TABLE}`, {
            method: 'POST',
            headers: this.headers({ Prefer: 'return=representation' }),
            body: JSON.stringify({
                app_id: payload.appId,
                workflow_id: payload.workflowId,
                payload,
                attempts: 0,
                next_retry_at: now.toISOString()
            })
        });
        if (!res.ok) throw new Error(`feedback_outbox_enqueue_${res.status}`);
        const rows = await res.json().catch(() => []);
        const row = Array.isArray(rows) ? rows[0] : rows;
        if (!row?.id) throw new Error('feedback_outbox_enqueue_no_row');
        return row as FeedbackOutboxRow;
    }

    async due(now: Date = new Date(), limit = 25): Promise<FeedbackOutboxRow[]> {
        const res = await this.fetchFn(
            `${this.url}/rest/v1/${TABLE}?select=*&next_retry_at=lte.${encodeURIComponent(now.toISOString())}&order=next_retry_at.asc&limit=${limit}`,
            { headers: this.headers() }
        );
        if (!res.ok) return [];
        return await res.json().catch(() => []) as FeedbackOutboxRow[];
    }

    async complete(id: string): Promise<void> {
        await this.fetchFn(`${this.url}/rest/v1/${TABLE}?id=eq.${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: this.headers()
        });
    }

    async fail(row: FeedbackOutboxRow, error: string, now: Date = new Date()): Promise<void> {
        const attempts = (row.attempts || 0) + 1;
        await this.fetchFn(`${this.url}/rest/v1/${TABLE}?id=eq.${encodeURIComponent(row.id)}`, {
            method: 'PATCH',
            headers: this.headers(),
            body: JSON.stringify({
                attempts,
                last_error: error.slice(0, 500),
                next_retry_at: retryAt(now, attempts)
            })
        });
    }
}

export class FeedbackOutbox {
    public readonly backend: FeedbackOutboxBackend;

    constructor(backend: FeedbackOutboxBackend) {
        this.backend = backend;
    }

    enqueue(payload: FeedbackOutboxPayload, now?: Date): Promise<FeedbackOutboxRow> {
        return this.backend.enqueue(payload, now);
    }

    async drain(
        handler: (payload: FeedbackOutboxPayload) => Promise<void>,
        now: Date = new Date()
    ): Promise<{ drained: number; failed: number }> {
        const rows = await this.backend.due(now);
        let drained = 0;
        let failed = 0;
        for (const row of rows) {
            try {
                await handler(row.payload);
                await this.backend.complete(row.id);
                drained++;
            } catch (err: any) {
                await this.backend.fail(row, err?.message || String(err), now);
                failed++;
            }
        }
        return { drained, failed };
    }
}

let globalOutbox: FeedbackOutbox | null = null;

export function getFeedbackOutbox(): FeedbackOutbox {
    if (globalOutbox) return globalOutbox;
    const backend = new SupabaseFeedbackOutbox();
    globalOutbox = new FeedbackOutbox(backend.isConfigured() ? backend : new MemoryFeedbackOutbox());
    return globalOutbox;
}

export function resetFeedbackOutboxForTests(outbox?: FeedbackOutbox | null): void {
    globalOutbox = outbox ?? null;
}
