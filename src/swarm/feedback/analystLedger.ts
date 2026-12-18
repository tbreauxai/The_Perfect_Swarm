import type { AnalystLedgerRecord } from './types.ts';
import { QdrantLearningStore } from '../learning-persistence.ts';

/** Pipeline / compiler seats must not appear in analystAccuracy or specialist accuracy. */
const PIPELINE_ACCURACY_ROLES = new Set([
  'manager node',
  'specialistrouter',
  'verification node',
  'godview compiler',
]);

const LEDGER_HALF_LIFE_DAYS = 21;
const MAX_APPLIED_OUTCOMES = 5000;

type OutcomeLabel = 'win' | 'loss' | 'push';

export function isPipelineAccuracyRole(role: string | undefined | null): boolean {
  const key = (role || '').trim().toLowerCase();
  if (!key) return false;
  if (PIPELINE_ACCURACY_ROLES.has(key)) return true;
  // Ledger keys are stored as `${appId}:${role}`.
  const colon = key.lastIndexOf(':');
  return colon >= 0 && PIPELINE_ACCURACY_ROLES.has(key.slice(colon + 1));
}

export class AnalystLedger {
  public records = new Map<string, AnalystLedgerRecord>();
  private persistPath?: string;
  private autoSave: boolean = false;
  private debounceMs: number = 250;
  private saveTimeout: any = null;
  private learningStore: QdrantLearningStore | null = null;

  constructor(config?: { persistPath?: string; autoSave?: boolean; debounceMs?: number }) {
    if (config?.persistPath) this.persistPath = config.persistPath;
    if (config?.autoSave !== undefined) this.autoSave = config.autoSave;
    if (config?.debounceMs !== undefined) this.debounceMs = config.debounceMs;
  }

  /** Attach durable persistence (Qdrant). Writes become fire-and-forget; reads stay in-memory. */
  public setLearningStore(store: QdrantLearningStore | null): void {
    this.learningStore = store;
  }

  public getLearningStore(): QdrantLearningStore | null {
    return this.learningStore;
  }

  /**
   * Explicitly flush pending learning writes.
   */
  public async flush(): Promise<void> {
    if (this.learningStore) {
      await this.learningStore.flush();
    }
  }

  /**
   * Restore ledger entries from durable storage. Merges with any in-memory
   * entries by newest lastUpdated (equal timestamps keep the max counters).
   * Returns the number of keys restored.
   */
  public async restoreFromLearningStore(): Promise<number> {
    if (!this.learningStore) return 0;
    const state = await this.learningStore.loadAll();
    return this.import(state.ledger);
  }

  /**
   * Records one graded outcome for a seat. With `scope.sport` and `scope.market`, the
   * call also lands on the stratified `${appId}:${role}:${sport}:${market}` row, which
   * decays with a 21-day half-life so stale form fades instead of pinning a seat forever.
   */
  public recordOutcome(
    appId: string,
    agentRole: string,
    outcome: 'win' | 'loss' | 'push',
    scope?: { sport?: string | null; market?: string | null; at?: number; resultId?: string },
  ): void {
    if (isPipelineAccuracyRole(agentRole)) return;
    const now = Number.isFinite(Number(scope?.at)) ? Number(scope?.at) : Date.now();
    this.recordAt(`${appId}:${agentRole}`, outcome, undefined, now, scope?.resultId);
    this.recordScopedOutcome(appId, agentRole, outcome, scope);
  }

  /**
   * Writes only the `${appId}:${role}:${sport}:${market}` row. The feedback route uses this
   * per leg, so a 3-leg parlay does not count three times on the seat's base accuracy row.
   */
  public recordScopedOutcome(
    appId: string,
    agentRole: string,
    outcome: 'win' | 'loss' | 'push',
    scope?: { sport?: string | null; market?: string | null; at?: number; resultId?: string },
  ): void {
    if (isPipelineAccuracyRole(agentRole)) return;
    const sport = String(scope?.sport ?? '').trim().toLowerCase();
    const market = String(scope?.market ?? '').trim().toLowerCase();
    if (!sport || !market) return;
    const now = Number.isFinite(Number(scope?.at)) ? Number(scope?.at) : Date.now();
    this.recordAt(`${appId}:${agentRole}:${sport}:${market}`, outcome, LEDGER_HALF_LIFE_DAYS, now, scope?.resultId);
  }

  /** Stratified rows for one seat, keyed `${appId}:${role}:${sport}:${market}`. */
  public getScopedMetrics(appId: string, agentRole: string): Record<string, AnalystLedgerRecord> {
    const prefix = `${appId}:${agentRole}:`;
    return Object.fromEntries([...this.records].filter(([key]) => key.startsWith(prefix)));
  }

  private adjustOutcome(record: AnalystLedgerRecord, outcome: OutcomeLabel, delta: number): void {
    if (outcome === 'win') record.wins = Math.max(0, record.wins + delta);
    else if (outcome === 'loss') record.losses = Math.max(0, record.losses + delta);
    else record.pushes = Math.max(0, record.pushes + delta);
  }

  private recordAt(
    key: string,
    outcome: OutcomeLabel,
    decayDays: number | undefined,
    now: number,
    resultId?: string,
  ): void {
    const record = this.records.get(key) || { wins: 0, losses: 0, pushes: 0, lastUpdated: 0 };
    const resultKey = typeof resultId === 'string' ? resultId.trim() : '';
    const priorOutcome = resultKey ? record.appliedOutcomes?.[resultKey] : undefined;
    // A retry of the same grading result must not increment the row again.
    if (priorOutcome === outcome) return;

    if (decayDays && decayDays > 0 && record.lastUpdated > 0) {
      this.applyDecay(record, decayDays, now);
    }
    // A corrected score replaces the prior outcome in place instead of adding another result.
    if (priorOutcome) this.adjustOutcome(record, priorOutcome, -1);
    this.adjustOutcome(record, outcome, 1);

    if (resultKey) {
      const applied = { ...(record.appliedOutcomes || {}), [resultKey]: outcome };
      const keys = Object.keys(applied);
      if (keys.length > MAX_APPLIED_OUTCOMES) delete applied[keys[0]!];
      record.appliedOutcomes = applied;
    }

    // A late grade for an old workflow must not rewind the row and double the next decay.
    record.lastUpdated = Math.max(record.lastUpdated, now);
    if (decayDays && decayDays > 0) record.decayDays = decayDays;
    this.records.set(key, record);

    if (this.learningStore) {
      this.learningStore.saveLedgerEntry(key, record as unknown as Record<string, any>)
        .catch((err) => console.warn('[AnalystLedger] Ledger persist failed:', err?.message || err));
    }

    if (this.autoSave && this.persistPath) {
      this.scheduleAutoSave();
    }
  }

  /** Exponential decay with `decayDays` as a half-life: 21 days halves the counters. */
  private applyDecay(record: AnalystLedgerRecord, decayDays: number, now: number): void {
    const ageDays = Math.max(0, (now - record.lastUpdated) / 86_400_000);
    if (ageDays <= 0) return;
    const factor = Math.exp((-Math.LN2 * ageDays) / decayDays);
    const round = (v: number) => Math.round(v * factor * 10_000) / 10_000;
    record.wins = round(record.wins);
    record.losses = round(record.losses);
    record.pushes = round(record.pushes);
  }

  public getMetrics(appId?: string): Record<string, AnalystLedgerRecord> {
    // Ledger keys already carry the app (`appId:role`). The filter keeps a caller
    // to its own records and preserves the existing key shape.
    const prefix = appId && String(appId).trim() ? `${String(appId).trim()}:` : undefined;
    return Object.fromEntries(
      [...this.records].filter(
        ([key]) =>
          !isPipelineAccuracyRole(key) &&
          // Base rows only: a 4-part key is a sport/market stratum, not a seat.
          key.split(':').length === 2 &&
          (!prefix || key.startsWith(prefix))
      )
    );
  }

  public getRecord(appId: string, agentRole: string): AnalystLedgerRecord | undefined {
    return this.records.get(`${appId}:${agentRole}`);
  }

  public getAverageAccuracy(appId: string, agentRoles: string[]): { accuracy: number; totalOutcomes: number } {
    let totalWins = 0;
    let totalLosses = 0;
    let totalPushes = 0;

    for (const role of agentRoles) {
      const rec = this.getRecord(appId, role);
      if (rec) {
        totalWins += rec.wins;
        totalLosses += rec.losses;
        totalPushes += rec.pushes;
      }
    }

    const total = totalWins + totalLosses + totalPushes;
    if (total === 0) {
      return { accuracy: 0.5, totalOutcomes: 0 };
    }

    const accuracy = (totalWins + 0.5 * totalPushes) / total;
    return { accuracy: Math.round(accuracy * 1000) / 1000, totalOutcomes: total };
  }

  public clear(): void {
    this.records.clear();
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
  }

  public setPersistPath(path: string, autoSave: boolean = true): void {
    this.persistPath = path;
    this.autoSave = autoSave;
  }

  public getPersistPath(): string | undefined {
    return this.persistPath;
  }

  public isAutoSaveEnabled(): boolean {
    return this.autoSave;
  }

  public export(): Record<string, AnalystLedgerRecord> {
    return Object.fromEntries(this.records);
  }

  public import(data: Record<string, Partial<AnalystLedgerRecord>> | string): number {
    let parsed: Record<string, any>;
    if (typeof data === 'string') {
      try {
        parsed = JSON.parse(data);
      } catch (err: any) {
        console.warn('[AnalystLedger] Failed to parse import JSON:', err);
        return 0;
      }
    } else {
      parsed = data;
    }

    const numeric = (value: unknown): number => {
      const n = Number(value ?? 0);
      return Number.isFinite(n) ? n : 0;
    };
    let count = 0;
    for (const [key, val] of Object.entries(parsed)) {
      if (!val || typeof val !== 'object') continue;
      if (isPipelineAccuracyRole(key)) continue;

      const incomingWins = numeric(val.wins);
      const incomingLosses = numeric(val.losses);
      const incomingPushes = numeric(val.pushes);
      const rawUpdated = Number(val.lastUpdated);
      const hasTimestamp = Number.isFinite(rawUpdated) && rawUpdated > 0;
      const rawDecayDays = Number(val.decayDays);
      const hasDecayDays = Number.isFinite(rawDecayDays) && rawDecayDays > 0;

      const incomingApplied: Record<string, OutcomeLabel> = {};
      if (val.appliedOutcomes && typeof val.appliedOutcomes === 'object') {
        for (const [resultId, rawOutcome] of Object.entries(val.appliedOutcomes as Record<string, unknown>)) {
          if (rawOutcome === 'win' || rawOutcome === 'loss' || rawOutcome === 'push') {
            incomingApplied[resultId] = rawOutcome;
          }
        }
      }
      const hasIncomingApplied = Object.keys(incomingApplied).length > 0;

      const existing = this.records.get(key);
      if (!existing) {
        this.records.set(key, {
          wins: incomingWins,
          losses: incomingLosses,
          pushes: incomingPushes,
          lastUpdated: hasTimestamp ? rawUpdated : Date.now(),
          ...(hasDecayDays ? { decayDays: rawDecayDays } : {}),
          ...(hasIncomingApplied ? { appliedOutcomes: incomingApplied } : {}),
        });
        count++;
        continue;
      }

      // A newer row wins outright; never let an older pre-decay snapshot raise a decayed counter.
      if (hasTimestamp && rawUpdated > existing.lastUpdated) {
        existing.wins = incomingWins;
        existing.losses = incomingLosses;
        existing.pushes = incomingPushes;
        existing.lastUpdated = rawUpdated;
        if (hasDecayDays) existing.decayDays = rawDecayDays;
        if (hasIncomingApplied) existing.appliedOutcomes = incomingApplied;
      } else if (hasTimestamp && rawUpdated === existing.lastUpdated) {
        existing.wins = Math.max(existing.wins, incomingWins);
        existing.losses = Math.max(existing.losses, incomingLosses);
        existing.pushes = Math.max(existing.pushes, incomingPushes);
        if (hasDecayDays) existing.decayDays = rawDecayDays;
        if (hasIncomingApplied) {
          existing.appliedOutcomes = { ...(existing.appliedOutcomes || {}), ...incomingApplied };
        }
      } else if (hasDecayDays && existing.decayDays === undefined) {
        existing.decayDays = rawDecayDays;
      }

      this.records.set(key, existing);
      count++;
    }
    return count;
  }

  public async saveToFile(filePath?: string): Promise<boolean> {
    const target = filePath || this.persistPath;
    if (!target) return false;

    try {
      const fs = await import('no' + 'de:fs');
      const path = await import('no' + 'de:path');
      const dir = path.dirname(target);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const data = JSON.stringify(this.export(), null, 2);
      fs.writeFileSync(target, data, 'utf-8');
      return true;
    } catch (err: any) {
      console.warn(`[AnalystLedger] Failed to save to file '${target}':`, err?.message || err);
      return false;
    }
  }

  public async loadFromFile(filePath?: string): Promise<boolean> {
    const target = filePath || this.persistPath;
    if (!target) return false;

    try {
      const fs = await import('no' + 'de:fs');
      if (!fs.existsSync(target)) return false;
      const raw = fs.readFileSync(target, 'utf-8');
      this.import(raw);
      return true;
    } catch (err: any) {
      console.warn(`[AnalystLedger] Failed to load from file '${target}':`, err?.message || err);
      return false;
    }
  }

  private scheduleAutoSave(): void {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
    }
    this.saveTimeout = setTimeout(() => {
      this.saveToFile().catch(() => {});
    }, this.debounceMs);
  }
}

export const analystLedger = new AnalystLedger();


