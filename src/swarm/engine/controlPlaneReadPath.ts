/**
 * L94: read-only control-plane prompt context.
 *
 * Reads live guardrails and skill packs through ControlPlaneStore and turns them
 * into bounded prompt blocks for the engine. It never writes. Missing Supabase
 * config, empty tables, or read failures all return the empty context so the
 * engine keeps its existing behavior.
 */
import {
    formatDistilledGuardrailsBlock,
    guardrailDomainKey,
    isGenericGuardrailRequest,
    matchesGuardrailDomain,
    type DistilledDomainGuardrail
} from '../feedback/offlineReflection.ts';
import { sanitizeStaleRowReferences } from '../memory/memorySanitizer.ts';
import {
    createControlPlaneStore,
    type GuardrailStatus,
    type SkillPackStatus,
    type SwarmGuardrailRow,
    type SwarmSkillPackRow
} from '../server/controlPlaneStore.ts';

export interface ControlPlaneReadStore {
    isConfigured(): boolean;
    listGuardrails(
        appId: string,
        options?: { domain?: string; status?: GuardrailStatus; fresh?: boolean }
    ): Promise<SwarmGuardrailRow[]>;
    listSkillPacks(
        options?: { appId?: string; status?: SkillPackStatus; fresh?: boolean }
    ): Promise<SwarmSkillPackRow[]>;
}

export interface ControlPlanePromptContext {
    guardrails: DistilledDomainGuardrail[];
    skillPacks: SwarmSkillPackRow[];
    guardrailsBlock: string;
    skillPacksBlock: string;
    promptBlock: string;
}

export interface LoadControlPlanePromptContextOptions {
    appId: string;
    domain?: string;
    /** Test seam; the default path creates a ControlPlaneStore from existing Supabase env. */
    store?: ControlPlaneReadStore;
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    now?: () => number;
    maxGuardrails?: number;
    maxSkillPacks?: number;
}

const DEFAULT_MAX_GUARDRAILS = 4;
const DEFAULT_MAX_SKILL_PACKS = 3;
const MAX_PLAYBOOK_CHARS = 1600;
const MAX_SKILL_PACKS_BLOCK_CHARS = 4000;

function emptyContext(): ControlPlanePromptContext {
    return {
        guardrails: [],
        skillPacks: [],
        guardrailsBlock: '',
        skillPacksBlock: '',
        promptBlock: ''
    };
}

function capText(text: string, maxChars: number, marker: string): string {
    if (text.length <= maxChars) return text;
    if (maxChars <= marker.length + 8) return text.slice(0, Math.max(0, maxChars));
    return `${text.slice(0, Math.max(0, maxChars - marker.length)).trimEnd()}${marker}`;
}

function matchesPackDomain(
    domains: unknown,
    requestedDomainKey: string,
    genericRequest: boolean
): boolean {
    const list = (Array.isArray(domains) ? domains : [])
        .map((domain) => String(domain ?? '').trim())
        .filter(Boolean);
    if (list.length === 0) return true;
    return list.some((domain) => matchesGuardrailDomain(domain, requestedDomainKey, genericRequest));
}

function toDistilledGuardrail(row: SwarmGuardrailRow): DistilledDomainGuardrail | null {
    const rule = sanitizeStaleRowReferences(String(row.rule ?? '').trim());
    if (!rule) return null;
    const severity = String(row.severity ?? '').trim().toLowerCase();
    return {
        id: String(row.id || ''),
        appId: String(row.app_id || ''),
        domain: String(row.domain || '').trim() || 'general',
        rule,
        triggerCondition: sanitizeStaleRowReferences(
            String(row.trigger_condition ?? '').trim() || `domain=${row.domain || 'general'}`
        ),
        verificationCheck: sanitizeStaleRowReferences(
            String(row.verification_check ?? '').trim() ||
                'Verify prior guardrail condition before finalizing output.'
        ),
        severity: severity === 'high' || severity === 'critical' || severity === 'error' ? 'high' : 'medium',
        createdAt: String(row.created_at || '')
    };
}

function formatSkillPacksBlock(packs: SwarmSkillPackRow[]): string {
    if (packs.length === 0) return '';
    const lines = ['=== CONTROL-PLANE SKILL PACKS (LIVE) ==='];
    for (const pack of packs) {
        const domains = Array.isArray(pack.domains) && pack.domains.length > 0
            ? pack.domains.join(', ')
            : 'all';
        lines.push(`- [${pack.skill_id}@${pack.version} | domains: ${domains}]`);
        const playbook = sanitizeStaleRowReferences(String(pack.playbook_markdown ?? '').trim());
        if (!playbook) continue;
        const capped = capText(playbook, MAX_PLAYBOOK_CHARS, '\n…[playbook trimmed]');
        lines.push(capped.split('\n').map((line) => `  ${line}`).join('\n'));
    }
    return capText(lines.join('\n').trim(), MAX_SKILL_PACKS_BLOCK_CHARS, '\n…[skill packs trimmed]');
}

export async function loadControlPlanePromptContext(
    options: LoadControlPlanePromptContextOptions
): Promise<ControlPlanePromptContext> {
    const appId = String(options.appId ?? '').trim();
    if (!appId) return emptyContext();

    let store: ControlPlaneReadStore;
    try {
        store = options.store || createControlPlaneStore({
            ...(options.env ? { env: options.env } : {}),
            ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
            ...(options.now ? { now: options.now } : {})
        });
        if (!store.isConfigured()) return emptyContext();
    } catch {
        return emptyContext();
    }

    const [guardrailResult, skillPackResult] = await Promise.allSettled([
        store.listGuardrails(appId, { status: 'live' }),
        store.listSkillPacks({ appId, status: 'live' })
    ]);

    let guardrailRows: SwarmGuardrailRow[] = [];
    if (guardrailResult.status === 'fulfilled') {
        guardrailRows = Array.isArray(guardrailResult.value) ? guardrailResult.value : [];
    } else {
        console.warn(
            '[ControlPlaneReadPath] guardrail read failed:',
            guardrailResult.reason instanceof Error ? guardrailResult.reason.message : guardrailResult.reason
        );
    }

    let skillPackRows: SwarmSkillPackRow[] = [];
    if (skillPackResult.status === 'fulfilled') {
        skillPackRows = Array.isArray(skillPackResult.value) ? skillPackResult.value : [];
    } else {
        console.warn(
            '[ControlPlaneReadPath] skill pack read failed:',
            skillPackResult.reason instanceof Error ? skillPackResult.reason.message : skillPackResult.reason
        );
    }

    const requestedDomainKey = guardrailDomainKey(options.domain);
    const genericRequest = isGenericGuardrailRequest(requestedDomainKey);
    const maxGuardrails = Math.max(1, Math.floor(options.maxGuardrails ?? DEFAULT_MAX_GUARDRAILS));
    const maxSkillPacks = Math.max(1, Math.floor(options.maxSkillPacks ?? DEFAULT_MAX_SKILL_PACKS));

    const seenRules = new Set<string>();
    const guardrails: DistilledDomainGuardrail[] = [];
    for (const row of guardrailRows) {
        if (!row || row.status !== 'live') continue;
        if (!matchesGuardrailDomain(row.domain, requestedDomainKey, genericRequest)) continue;
        const mapped = toDistilledGuardrail(row);
        if (!mapped) continue;
        const ruleKey = mapped.rule.toLowerCase();
        if (seenRules.has(ruleKey)) continue;
        seenRules.add(ruleKey);
        guardrails.push(mapped);
        if (guardrails.length >= maxGuardrails) break;
    }

    const appIdLower = appId.toLowerCase();
    const seenPacks = new Set<string>();
    const skillPacks: SwarmSkillPackRow[] = [];
    for (const pack of skillPackRows) {
        if (!pack || pack.status !== 'live') continue;
        const scope = Array.isArray(pack.app_scope) ? pack.app_scope.map((s) => String(s).toLowerCase()) : [];
        if (scope.length > 0 && !scope.includes(appIdLower) && !scope.includes('global')) continue;
        if (!matchesPackDomain(pack.domains, requestedDomainKey, genericRequest)) continue;
        const key = `${pack.skill_id}@${pack.version}`;
        if (seenPacks.has(key)) continue;
        seenPacks.add(key);
        skillPacks.push(pack);
        if (skillPacks.length >= maxSkillPacks) break;
    }

    const guardrailsBlock = formatDistilledGuardrailsBlock(guardrails);
    const skillPacksBlock = formatSkillPacksBlock(skillPacks);
    return {
        guardrails,
        skillPacks,
        guardrailsBlock,
        skillPacksBlock,
        promptBlock: [guardrailsBlock, skillPacksBlock].filter(Boolean).join('\n\n')
    };
}
