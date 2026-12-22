import type { SlateGame } from './types.ts';
import type { PregameLearningContext } from './supabase.ts';
import { parseJsonSafe } from '../parser/parseJsonSafe.ts';
import { formatInjuryUnknown } from '../injuryState.ts';

/**
 * AG7: code-owned morning working memory shared by propers, critic and judge.
 * Plain TypeScript only: no DB, no migrations, no new columns.
 */
export const MORNING_GAME_BLACKBOARD_ENV = 'MORNING_GAME_BLACKBOARD';
export const MORNING_GAME_BLACKBOARD_MAX_GAMES_ENV = 'MORNING_GAME_BLACKBOARD_MAX_GAMES';
export const MORNING_GAME_BLACKBOARD_DEFAULT_MAX_GAMES = 3;
export const MORNING_GAME_BLACKBOARD_MAX_CHARS = 12000;
export const MORNING_GAME_BLACKBOARD_PERSIST_MAX_CHARS = 2000;

export const MORNING_PROPOSER_BLACKBOARD_RULE =
    'BLACKBOARD RULE: Use only Game Blackboard fact ids. Include optional "claims":[{"text":"...","factIds":["F1"],"status":"supported"|"unsupported"|"conflict"}] for your key claims. Use factIds [] and status "unsupported" when no supplied fact supports the claim. Never invent fact ids.';

export const MORNING_CRITIC_BLACKBOARD_RULE =
    'BLACKBOARD RULE: Audit the Game Blackboard claims against its facts. Include optional "claimVerdicts":[{"claimId":"C1","status":"supported"|"unsupported"|"conflict","reason":"...","factIds":["F1"]}] for each claim and "openQuestions":["..."] when applicable. Include "vetoes" for claims you reject, citing fact ids and claim ids.';

export const MORNING_JUDGE_BLACKBOARD_RULE =
    'Cite supporting Game Blackboard fact ids like [F1] in your reasons or supportingData. Do not cite facts that are absent from the Game Blackboard.';

export type GameBlackboardClaimStatus = 'supported' | 'unsupported' | 'conflict';

export interface GameBlackboardGameFacts {
    eventId: string;
    teams: string;
    sport: string;
    homeTeam: string;
    awayTeam: string;
    postedSpread: number | null;
    postedTotal: number | null;
    commenceTime: string;
}

export interface GameBlackboardFact {
    id: string;
    kind: string;
    text: string;
    source: string;
    eventId: string;
    confidence: number;
}

export interface GameBlackboardClaim {
    id: string;
    seat: string;
    text: string;
    factIds: string[];
    status: GameBlackboardClaimStatus;
}

export interface GameBlackboardOpenQuestion {
    id: string;
    text: string;
    seat?: string;
}

export interface GameBlackboardVeto {
    id: string;
    seat: string;
    claimId?: string;
    text: string;
    factIds: string[];
}

export interface GameBlackboardClaimVerdict {
    claimId: string;
    seat: string;
    status: GameBlackboardClaimStatus;
    reason?: string;
    factIds: string[];
}

export interface GameBlackboardStageLogEntry {
    stage: string;
    seat: string;
    inputLength: number;
    outputSummary: string;
    factIds?: string[];
}

export interface GameBlackboard {
    version: 1;
    eventId: string;
    game: GameBlackboardGameFacts;
    facts: GameBlackboardFact[];
    claims: GameBlackboardClaim[];
    openQuestions: GameBlackboardOpenQuestion[];
    vetoes: GameBlackboardVeto[];
    claimVerdicts: GameBlackboardClaimVerdict[];
    stageLog: GameBlackboardStageLogEntry[];
    maxChars: number;
}

export interface GameBlackboardPersistence {
    summary: string;
    stageLog: GameBlackboardStageLogEntry[];
}

export interface GameBlackboardStats {
    boardChars: number;
    factCount: number;
    claimCount: number;
    vetoCount: number;
    openQuestionCount: number;
    claimVerdictCount: number;
    stageCounts: Record<string, number>;
    claimStatusCounts: Record<GameBlackboardClaimStatus, number>;
}

export interface GameBlackboardRenderOptions {
    maxChars?: number;
}

export function isMorningGameBlackboardEnabled(
    env?: Record<string, string | undefined>
): boolean {
    const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
    const value = String(e?.[MORNING_GAME_BLACKBOARD_ENV] ?? '').trim().toLowerCase();
    return value === '1' || value === 'true';
}

export function readMorningGameBlackboardMaxGames(
    env?: Record<string, string | undefined>
): number {
    const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
    const raw = Number(e?.[MORNING_GAME_BLACKBOARD_MAX_GAMES_ENV]);
    return Number.isFinite(raw) && raw > 0
        ? Math.floor(raw)
        : MORNING_GAME_BLACKBOARD_DEFAULT_MAX_GAMES;
}

function safeText(value: unknown, max = 600): string {
    if (value === null || value === undefined) return '';
    const text = typeof value === 'string' ? value : String(value);
    return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

function safeNumber(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function clampConfidence(value: unknown, fallback = 0.8): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(1, n));
}

function normalizeStatus(value: unknown, fallback: GameBlackboardClaimStatus): GameBlackboardClaimStatus {
    const s = String(value ?? '').trim().toLowerCase();
    if (s === 'supported' || s === 'support' || s === 'approve' || s === 'approved' || s === 'pass' || s === 'verified') {
        return 'supported';
    }
    if (s === 'conflict' || s === 'conflicting' || s === 'contradicted') return 'conflict';
    if (s === 'unsupported' || s === 'unverified' || s === 'veto' || s === 'rejected' || s === 'reject' || s === 'unsupported_claim') {
        return 'unsupported';
    }
    return fallback;
}

function normalizeGameInfo(input: any, eventIdFallback: string): GameBlackboardGameFacts {
    const game = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const homeTeam = safeText(game.homeTeam ?? game.home_team ?? '', 120);
    const awayTeam = safeText(game.awayTeam ?? game.away_team ?? '', 120);
    const eventId = safeText(game.eventId ?? game.event_id ?? eventIdFallback, 160);
    const teams = safeText(game.teams ?? (homeTeam || awayTeam ? `${awayTeam} @ ${homeTeam}` : ''), 240);
    const spread = game.postedSpread ?? game.posted_spread ?? game.spread;
    const total = game.postedTotal ?? game.posted_total ?? game.total;
    return {
        eventId,
        teams,
        sport: safeText(game.sport ?? '', 80),
        homeTeam,
        awayTeam,
        postedSpread: spread === null || spread === undefined || !Number.isFinite(Number(spread)) ? null : Number(spread),
        postedTotal: total === null || total === undefined || !Number.isFinite(Number(total)) ? null : Number(total),
        commenceTime: safeText(game.commenceTime ?? game.commence_time ?? '', 80)
    };
}

function ensureMutableBoard(board: any): board is GameBlackboard {
    if (!board || typeof board !== 'object' || Array.isArray(board)) return false;
    if (!Array.isArray(board.facts) || board.facts.length === 0) return false;
    if (!Array.isArray(board.claims)) board.claims = [];
    if (!Array.isArray(board.openQuestions)) board.openQuestions = [];
    if (!Array.isArray(board.vetoes)) board.vetoes = [];
    if (!Array.isArray(board.claimVerdicts)) board.claimVerdicts = [];
    if (!Array.isArray(board.stageLog)) board.stageLog = [];
    if (!board.game || typeof board.game !== 'object') board.game = normalizeGameInfo({}, safeText(board.eventId, 160));
    if (!Number.isFinite(Number(board.maxChars)) || Number(board.maxChars) <= 0) {
        board.maxChars = MORNING_GAME_BLACKBOARD_MAX_CHARS;
    }
    if (typeof board.eventId !== 'string') board.eventId = safeText(board.eventId, 160);
    board.version = 1;
    return true;
}

function validFact(raw: any, fallbackEventId: string): GameBlackboardFact | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = safeText(raw.id, 24);
    const text = safeText(raw.text, 600);
    if (!id || !text) return null;
    return {
        id,
        kind: safeText(raw.kind ?? 'fact', 40) || 'fact',
        text,
        source: safeText(raw.source ?? 'unknown', 80) || 'unknown',
        eventId: safeText(raw.eventId ?? raw.event_id ?? fallbackEventId, 160),
        confidence: clampConfidence(raw.confidence, 0.8)
    };
}

function validClaim(raw: any): GameBlackboardClaim | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = safeText(raw.id, 24);
    const text = safeText(raw.text, 400);
    if (!id || !text) return null;
    const factIds = Array.isArray(raw.factIds)
        ? raw.factIds.map((x: any) => safeText(x, 24)).filter(Boolean)
        : [];
    const status = normalizeStatus(raw.status, factIds.length > 0 ? 'supported' : 'unsupported');
    return {
        id,
        seat: safeText(raw.seat ?? 'unknown', 80) || 'unknown',
        text,
        factIds: Array.from(new Set(factIds)),
        status
    };
}

function validOpenQuestion(raw: any): GameBlackboardOpenQuestion | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
        const text = safeText(raw, 300);
        return text ? { id: '', text } : null;
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) return null;
    const text = safeText(raw.text ?? raw.question ?? raw.claim ?? '', 300);
    if (!text) return null;
    return {
        id: safeText(raw.id, 24),
        text,
        ...(raw.seat ? { seat: safeText(raw.seat, 80) } : {})
    };
}

function validVeto(raw: any): GameBlackboardVeto | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const text = safeText(raw.text ?? raw.reason ?? raw.claim ?? '', 300);
    const id = safeText(raw.id, 24);
    const claimId = safeText(raw.claimId ?? raw.claim_id, 24);
    if (!text && !claimId) return null;
    const factIds = Array.isArray(raw.factIds)
        ? raw.factIds.map((x: any) => safeText(x, 24)).filter(Boolean)
        : [];
    return {
        id,
        seat: safeText(raw.seat ?? 'critic', 80) || 'critic',
        ...(claimId ? { claimId } : {}),
        text: text || `Veto ${claimId}`,
        factIds: Array.from(new Set(factIds))
    };
}

function validClaimVerdict(raw: any): GameBlackboardClaimVerdict | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const claimId = safeText(raw.claimId ?? raw.claim_id, 24);
    if (!claimId) return null;
    const factIds = Array.isArray(raw.factIds)
        ? raw.factIds.map((x: any) => safeText(x, 24)).filter(Boolean)
        : [];
    const status = normalizeStatus(raw.status, 'unsupported');
    return {
        claimId,
        seat: safeText(raw.seat ?? 'critic', 80) || 'critic',
        status,
        ...(raw.reason ? { reason: safeText(raw.reason, 220) } : {}),
        factIds: Array.from(new Set(factIds))
    };
}

function validStageEntry(raw: any): GameBlackboardStageLogEntry | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const stage = safeText(raw.stage, 40);
    const seat = safeText(raw.seat ?? 'unknown', 80);
    if (!stage) return null;
    const factIds = Array.isArray(raw.factIds)
        ? raw.factIds.map((x: any) => safeText(x, 24)).filter(Boolean)
        : [];
    return {
        stage,
        seat: seat || 'unknown',
        inputLength: Math.max(0, Math.floor(safeNumber(raw.inputLength, 0))),
        outputSummary: safeText(raw.outputSummary, 220),
        ...(factIds.length > 0 ? { factIds: Array.from(new Set(factIds)) } : {})
    };
}

/**
 * Returns a normalized copy of a usable board, or undefined for malformed/empty input.
 * Never throws.
 */
export function normalizeGameBlackboard(input: any): GameBlackboard | undefined {
    try {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
        if (!Array.isArray(input.facts)) return undefined;
        const eventId = safeText(input.eventId ?? input.event_id ?? input.game?.eventId ?? '', 160);
        const game = normalizeGameInfo(input.game, eventId);
        const facts = input.facts
            .map((f: any) => validFact(f, eventId))
            .filter((f: GameBlackboardFact | null): f is GameBlackboardFact => Boolean(f));
        if (facts.length === 0) return undefined;
        const seenFactIds = new Set<string>();
        const dedupedFacts = facts.filter((f: GameBlackboardFact) => {
            if (seenFactIds.has(f.id)) return false;
            seenFactIds.add(f.id);
            return true;
        });
        const claims = (Array.isArray(input.claims) ? input.claims : [])
            .map(validClaim)
            .filter((c: GameBlackboardClaim | null): c is GameBlackboardClaim => Boolean(c));
        const openQuestions = (Array.isArray(input.openQuestions) ? input.openQuestions : [])
            .map(validOpenQuestion)
            .filter((q: GameBlackboardOpenQuestion | null): q is GameBlackboardOpenQuestion => Boolean(q))
            .map((q: GameBlackboardOpenQuestion, idx: number) => ({
                ...q,
                id: q.id || `Q${idx + 1}`
            }));
        const vetoes = (Array.isArray(input.vetoes) ? input.vetoes : [])
            .map(validVeto)
            .filter((v: GameBlackboardVeto | null): v is GameBlackboardVeto => Boolean(v));
        const claimVerdicts = (Array.isArray(input.claimVerdicts) ? input.claimVerdicts : [])
            .map(validClaimVerdict)
            .filter((v: GameBlackboardClaimVerdict | null): v is GameBlackboardClaimVerdict => Boolean(v));
        const stageLog = (Array.isArray(input.stageLog) ? input.stageLog : [])
            .map(validStageEntry)
            .filter((s: GameBlackboardStageLogEntry | null): s is GameBlackboardStageLogEntry => Boolean(s));
        const maxChars = Number(input.maxChars);
        return {
            version: 1,
            eventId: eventId || game.eventId,
            game,
            facts: dedupedFacts,
            claims,
            openQuestions,
            vetoes,
            claimVerdicts,
            stageLog,
            maxChars: Number.isFinite(maxChars) && maxChars > 0
                ? Math.max(200, Math.floor(maxChars))
                : MORNING_GAME_BLACKBOARD_MAX_CHARS
        };
    } catch {
        return undefined;
    }
}

export function isUsableGameBlackboard(input: any): input is GameBlackboard {
    return normalizeGameBlackboard(input) !== undefined;
}

export function getGameBlackboardSize(board: any): number {
    try {
        return JSON.stringify(board ?? null).length;
    } catch {
        return 0;
    }
}

function nextId(prefix: string, ids: string[]): string {
    let max = 0;
    for (const id of ids) {
        const m = new RegExp(`^${prefix}(\\d+)$`).exec(String(id));
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `${prefix}${max + 1}`;
}

function trimFactText(f: GameBlackboardFact): void {
    f.text = safeText(f.text, 420);
}
function trimClaimText(c: GameBlackboardClaim): void {
    c.text = safeText(c.text, 320);
}
function trimVetoText(v: GameBlackboardVeto): void {
    v.text = safeText(v.text, 240);
}
function trimStageText(s: GameBlackboardStageLogEntry): void {
    s.outputSummary = safeText(s.outputSummary, 160);
}

/**
 * Keeps the in-memory board under its character cap. Prunes optional facts,
 * claims, vetoes and old stage entries before truncating core game facts.
 */
export function trimGameBlackboardToCap(board: GameBlackboard): GameBlackboard {
    if (!ensureMutableBoard(board)) return board;
    for (const f of board.facts) trimFactText(f);
    for (const c of board.claims) trimClaimText(c);
    for (const v of board.vetoes) trimVetoText(v);
    for (const s of board.stageLog) trimStageText(s);
    const cap = Number.isFinite(Number(board.maxChars)) && Number(board.maxChars) > 0
        ? Math.floor(Number(board.maxChars))
        : MORNING_GAME_BLACKBOARD_MAX_CHARS;
    const coreFactCount = Math.min(board.facts.length, 2);
    let guard = 0;
    while (getGameBlackboardSize(board) > cap && guard < 500) {
        guard += 1;
        if (board.stageLog.length > 1) {
            board.stageLog.shift();
            continue;
        }
        if (board.claims.length > 0) {
            const removed = board.claims.pop();
            if (removed) {
                board.vetoes = board.vetoes.filter((v) => v.claimId !== removed.id);
                board.claimVerdicts = board.claimVerdicts.filter((v) => v.claimId !== removed.id);
            }
            continue;
        }
        if (board.vetoes.length > 0) {
            board.vetoes.pop();
            continue;
        }
        if (board.openQuestions.length > 0) {
            board.openQuestions.pop();
            continue;
        }
        if (board.claimVerdicts.length > 0) {
            board.claimVerdicts.pop();
            continue;
        }
        if (board.facts.length > coreFactCount) {
            board.facts.pop();
            continue;
        }
        // Last resort: shrink the remaining core fact and stage summaries.
        const longestFact = [...board.facts].sort((a, b) => b.text.length - a.text.length)[0];
        if (longestFact && longestFact.text.length > 80) {
            longestFact.text = longestFact.text.slice(0, Math.max(60, Math.floor(longestFact.text.length * 0.7))).trimEnd();
            continue;
        }
        const longestStage = [...board.stageLog].sort((a, b) => b.outputSummary.length - a.outputSummary.length)[0];
        if (longestStage && longestStage.outputSummary.length > 30) {
            longestStage.outputSummary = longestStage.outputSummary.slice(0, Math.max(20, Math.floor(longestStage.outputSummary.length * 0.7))).trimEnd();
            continue;
        }
        break;
    }
    return board;
}

function eventIdMatches(board: GameBlackboard, itemEventId: unknown): boolean {
    const boardEvent = safeText(board.eventId || board.game?.eventId, 160);
    const itemEvent = safeText(itemEventId, 160);
    if (!boardEvent || !itemEvent) return true;
    return boardEvent.toLowerCase() === itemEvent.toLowerCase();
}

export function createGameBlackboard(
    game: SlateGame | any,
    pregameContext?: PregameLearningContext | any,
    opts: { maxChars?: number } = {}
): GameBlackboard {
    const rawGame = game && typeof game === 'object' ? game : {};
    const eventId = safeText(rawGame.eventId ?? rawGame.event_id ?? '', 160);
    const homeTeam = safeText(rawGame.homeTeam ?? rawGame.home_team ?? '', 120);
    const awayTeam = safeText(rawGame.awayTeam ?? rawGame.away_team ?? '', 120);
    const sport = safeText(rawGame.sport ?? '', 80);
    const commenceTime = safeText(rawGame.commenceTime ?? rawGame.commence_time ?? '', 80);
    const odds = rawGame.oddsSnapshot && typeof rawGame.oddsSnapshot === 'object' ? rawGame.oddsSnapshot : {};
    const postedSpread = odds.spread === null || odds.spread === undefined || !Number.isFinite(Number(odds.spread))
        ? null
        : Number(odds.spread);
    const postedTotal = odds.overUnder === null || odds.overUnder === undefined || !Number.isFinite(Number(odds.overUnder))
        ? null
        : Number(odds.overUnder);
    const maxCharsRaw = Number(opts.maxChars);
    const maxChars = Number.isFinite(maxCharsRaw) && maxCharsRaw > 0
        ? Math.max(200, Math.floor(maxCharsRaw))
        : MORNING_GAME_BLACKBOARD_MAX_CHARS;

    const board: GameBlackboard = {
        version: 1,
        eventId,
        game: {
            eventId,
            teams: `${awayTeam} @ ${homeTeam}`.trim(),
            sport,
            homeTeam,
            awayTeam,
            postedSpread,
            postedTotal,
            commenceTime
        },
        facts: [],
        claims: [],
        openQuestions: [],
        vetoes: [],
        claimVerdicts: [],
        stageLog: [],
        maxChars
    };

    const pushFact = (input: Omit<GameBlackboardFact, 'id'>): string => {
        const id = nextId('F', board.facts.map((f) => f.id));
        board.facts.push({ id, ...input });
        return id;
    };
    const dedupePush = (input: Omit<GameBlackboardFact, 'id'>): string => {
        const normalized = safeText(input.text, 600);
        const existing = board.facts.find(
            (f) => f.kind === input.kind && f.source === input.source && safeText(f.text, 600) === normalized
        );
        return existing ? existing.id : pushFact({ ...input, text: normalized });
    };

    dedupePush({
        kind: 'game',
        text: `event_id=${eventId} | sport=${sport || 'unknown'} | matchup=${awayTeam || 'away'} @ ${homeTeam || 'home'} | commence=${commenceTime || 'unknown'}`,
        source: 'game_line',
        eventId,
        confidence: 1
    });
    const details = safeText(odds.details ?? '', 160);
    dedupePush({
        kind: 'market',
        text: `posted_spread_home=${postedSpread ?? 'none'} | posted_total=${postedTotal ?? 'none'}${details ? ` | details=${details}` : ''}`,
        source: 'game_line',
        eventId,
        confidence: 1
    });

    const pregameBlock: string = typeof pregameContext?.formattedBlock === 'string'
        ? String(pregameContext.formattedBlock).trim()
        : '';
    if (pregameBlock) {
        const lines = pregameBlock
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 10);
        for (const line of lines) {
            dedupePush({
                kind: 'pregame',
                text: line,
                source: 'pregame_context',
                eventId,
                confidence: 0.9
            });
        }
    } else {
        const lm = pregameContext?.lineMovement;
        if (lm && typeof lm === 'object') {
            dedupePush({
                kind: 'steam',
                text: `steam_direction=${safeText(lm.steamDirection ?? 'neutral', 40)} | spread_delta=${lm.spreadDelta ?? 'none'} | total_delta=${lm.totalDelta ?? 'none'} | snapshots=${lm.snapshotsCount ?? 0}`,
                source: 'pregame_line_movement',
                eventId,
                confidence: 0.9
            });
        }
        const th = pregameContext?.teamHistory;
        if (th && typeof th === 'object' && (th.sampleCount ?? 0) > 0) {
            const notes = Array.isArray(th.recentNotes) ? th.recentNotes.slice(0, 3).join('; ') : '';
            dedupePush({
                kind: 'calibration',
                text: `team_form: sample=${th.sampleCount ?? 0} | wins=${th.wins ?? 0} | losses=${th.losses ?? 0} | pushes=${th.pushes ?? 0} | avg_margin=${th.avgMargin ?? 'none'}${notes ? ` | notes=${notes}` : ''}`,
                source: 'pregame_team_form',
                eventId,
                confidence: 0.85
            });
        }
        const pc = pregameContext?.pickCorrectness;
        if (pc && typeof pc === 'object' && ((pc.sampleCount ?? 0) > 0 || pc.avgBrier != null || pc.meanSpreadErrorHomePerspective != null)) {
            const notes = Array.isArray(pc.recentNotes) ? pc.recentNotes.slice(0, 3).join('; ') : '';
            dedupePush({
                kind: 'calibration',
                text: `pick_correctness: sample=${pc.sampleCount ?? 0} | wins=${pc.wins ?? 0} | losses=${pc.losses ?? 0} | pushes=${pc.pushes ?? 0} | brier=${pc.avgBrier ?? 'none'} | spread_error=${pc.meanSpreadErrorHomePerspective ?? 'none'}${notes ? ` | notes=${notes}` : ''}`,
                source: 'pregame_pick_correctness',
                eventId,
                confidence: 0.85
            });
        }
    }

    return trimGameBlackboardToCap(board);
}

export function addGameBlackboardFact(
    board: GameBlackboard,
    input: {
        kind: string;
        text: string;
        source: string;
        eventId?: string;
        confidence?: number;
    }
): string | undefined {
    try {
        if (!ensureMutableBoard(board)) return undefined;
        const text = safeText(input?.text, 500);
        if (!text) return undefined;
        const kind = safeText(input?.kind ?? 'fact', 40) || 'fact';
        const source = safeText(input?.source ?? 'unknown', 80) || 'unknown';
        const existing = board.facts.find(
            (f) => f.kind === kind && f.source === source && safeText(f.text, 500) === text
        );
        if (existing) return existing.id;
        const id = nextId('F', board.facts.map((f) => f.id));
        board.facts.push({
            id,
            kind,
            text,
            source,
            eventId: safeText(input?.eventId ?? board.eventId, 160),
            confidence: clampConfidence(input?.confidence, 0.8)
        });
        trimGameBlackboardToCap(board);
        return id;
    } catch {
        return undefined;
    }
}

export function extractFactIds(text: unknown, board: any): string[] {
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return [];
        const valid = new Set(b.facts.map((f) => f.id));
        const raw = typeof text === 'string' ? text : '';
        const matches = raw.match(/\bF\d+\b/g) || [];
        return Array.from(new Set(matches.map((m) => m.toUpperCase()).filter((m) => valid.has(m))));
    } catch {
        return [];
    }
}

export function extractFactIdsFromOutput(output: unknown, board: any): string[] {
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return [];
        const pieces: string[] = [];
        const visit = (value: unknown, depth: number) => {
            if (pieces.length > 200 || depth > 4) return;
            if (typeof value === 'string') {
                pieces.push(value);
                return;
            }
            if (Array.isArray(value)) {
                for (const item of value.slice(0, 40)) visit(item, depth + 1);
                return;
            }
            if (value && typeof value === 'object') {
                for (const key of Object.keys(value as Record<string, unknown>).slice(0, 60)) {
                    const v = (value as Record<string, unknown>)[key];
                    if (typeof v === 'string' || Array.isArray(v) || (v && typeof v === 'object')) {
                        visit(v, depth + 1);
                    }
                }
            }
        };
        visit(output, 0);
        const matches = pieces.join(' ').match(/\bF\d+\b/g) || [];
        const valid = new Set(b.facts.map((f) => f.id));
        return Array.from(new Set(matches.map((m) => m.toUpperCase()).filter((m) => valid.has(m))));
    } catch {
        return [];
    }
}

export function addGameBlackboardToolFacts(
    board: GameBlackboard,
    items: unknown,
    opts: { fallbackEventId?: string } = {}
): number {
    try {
        if (!ensureMutableBoard(board) || !Array.isArray(items)) return 0;
        let added = 0;
        for (const raw of items.slice(0, 20)) {
            if (!raw || typeof raw !== 'object') continue;
            const item = raw as any;
            const itemEventId = item.eventId ?? item.event_id ?? opts.fallbackEventId;
            if (!eventIdMatches(board, itemEventId)) continue;
            const summary = safeText(item.summary ?? item.text ?? item.evidence ?? '', 320);
            if (!summary) continue;
            const tool = safeText(item.tool ?? item.source ?? 'tool', 60) || 'tool';
            const before = board.facts.length;
            addGameBlackboardFact(board, {
                kind: 'tool',
                text: summary,
                source: `tool:${tool}`,
                eventId: board.eventId,
                confidence: 0.85
            });
            if (board.facts.length > before) added += 1;
        }
        return added;
    } catch {
        return 0;
    }
}

export function addGameBlackboardDossierFacts(
    board: GameBlackboard,
    dossier: unknown
): number {
    try {
        if (!ensureMutableBoard(board) || !dossier) return 0;
        let added = 0;
        const add = (text: string, source: string, kind = 'dossier') => {
            if (!text) return;
            const before = board.facts.length;
            addGameBlackboardFact(board, {
                kind,
                text,
                source,
                eventId: board.eventId,
                confidence: 0.8
            });
            if (board.facts.length > before) added += 1;
        };
        if (typeof dossier === 'string') {
            const blocks = dossier
                .split(/\n\n+|(?====\s*GAME DOSSIER:)/)
                .map((b) => b.trim())
                .filter(Boolean)
                .filter((b) => {
                    const ev = board.eventId;
                    if (!ev) return true;
                    return b.toLowerCase().includes(ev.toLowerCase());
                })
                .slice(0, 6);
            for (const block of blocks) add(block, 'dossier');
            return added;
        }
        if (typeof dossier === 'object') {
            const obj = dossier as any;
            if (Array.isArray(obj.sections)) {
                for (const sec of obj.sections.slice(0, 12)) {
                    if (!sec || typeof sec !== 'object') continue;
                    if (!eventIdMatches(board, sec.event_id ?? sec.eventId)) continue;
                    const summary = safeText(sec.summary ?? sec.text ?? '', 320);
                    const tool = safeText(sec.tool ?? 'dossier', 60) || 'dossier';
                    add(summary, `dossier:${tool}`);
                }
            }
            if (Array.isArray(obj.entries)) {
                for (const entry of obj.entries.slice(0, 6)) {
                    if (!entry || typeof entry !== 'object') continue;
                    if (!eventIdMatches(board, entry.eventId ?? entry.event_id)) continue;
                    for (const field of ['fundamentals', 'injuries', 'market']) {
                        const value = (entry as any)[field];
                        if (field === 'injuries') {
                            const rawInjury = typeof value === 'string' ? value.trim() : '';
                            if (!rawInjury || /^none$/i.test(rawInjury)) {
                                add(
                                    formatInjuryUnknown('missing_injury_data: dossier entry has no injury read'),
                                    'dossier:injuries',
                                    'dossier'
                                );
                            } else if (rawInjury) {
                                add(safeText(rawInjury, 500), 'dossier:injuries', 'dossier');
                            } else if (value && typeof value === 'object') {
                                const injuryText = JSON.stringify(value);
                                add(safeText(injuryText, 500), 'dossier:injuries', 'dossier');
                            }
                        } else if (typeof value === 'string' && value.trim()) {
                            add(safeText(value, 320), `dossier:${field}`, 'dossier');
                        } else if (value && typeof value === 'object') {
                            const text = JSON.stringify(value).slice(0, 320);
                            add(safeText(text, 320), `dossier:${field}`, 'dossier');
                        }
                    }
                }
            }
        }
        return added;
    } catch {
        return 0;
    }
}

export function addGameBlackboardEvidenceFacts(
    board: GameBlackboard,
    input: {
        reports?: unknown[];
        toolItems?: unknown[];
        dossiers?: unknown[];
    }
): void {
    try {
        if (!ensureMutableBoard(board)) return;
        addGameBlackboardToolFacts(board, input?.toolItems ?? []);
        if (Array.isArray(input?.reports)) {
            for (const report of input.reports) {
                if (report && typeof report === 'object') {
                    const r = report as any;
                    if (Array.isArray(r.toolEvidenceItems)) addGameBlackboardToolFacts(board, r.toolEvidenceItems);
                }
            }
        }
        if (Array.isArray(input?.dossiers)) {
            for (const dossier of input.dossiers) addGameBlackboardDossierFacts(board, dossier);
        }
        trimGameBlackboardToCap(board);
    } catch {
        // Malformed evidence never breaks the game run.
    }
}

function parseOutputObject(rawOutput: unknown, report?: any): any {
    if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) return rawOutput;
    if (typeof rawOutput === 'string' && rawOutput.trim()) {
        const parsed = parseJsonSafe<any>(rawOutput, undefined);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
    if (report && typeof report === 'object' && !Array.isArray(report)) return report;
    return {};
}

function summarizeOutput(report: any, raw?: any): string {
    const candidates = [
        report?.summary,
        report?.analysis,
        Array.isArray(report?.reasons) ? report.reasons.join('; ') : '',
        Array.isArray(report?.insights) ? report.insights.join('; ') : '',
        report?.verdict,
        raw?.summary,
        raw?.verdict
    ];
    for (const c of candidates) {
        const text = safeText(c, 180);
        if (text) return text;
    }
    return '';
}

function normalizeFactIdsForBoard(board: GameBlackboard, raw: unknown, text?: string): string[] {
    const valid = new Set(board.facts.map((f) => f.id));
    const fromArray = Array.isArray(raw)
        ? raw.map((x) => safeText(x, 24).toUpperCase()).filter((x) => valid.has(x))
        : [];
    if (fromArray.length > 0) return Array.from(new Set(fromArray));
    if (typeof raw === 'string') {
        const matches = raw.match(/\bF\d+\b/g) || [];
        const found = matches.map((m) => m.toUpperCase()).filter((m) => valid.has(m));
        if (found.length > 0) return Array.from(new Set(found));
    }
    if (text) return extractFactIds(text, board);
    return [];
}

function addClaimToBoard(
    board: GameBlackboard,
    input: { seat: string; text: string; factIds: string[]; status?: unknown; rawStatus?: unknown }
): GameBlackboardClaim | undefined {
    if (!ensureMutableBoard(board)) return undefined;
    const seat = safeText(input?.seat ?? 'unknown', 80) || 'unknown';
    const text = safeText(input?.text, 320);
    if (!text) return undefined;
    const valid = new Set(board.facts.map((f) => f.id));
    const factIds = Array.from(new Set((input.factIds || []).map((x) => safeText(x, 24).toUpperCase()).filter((x) => valid.has(x))));
    const explicitStatus = input.rawStatus !== undefined ? normalizeStatus(input.rawStatus, factIds.length > 0 ? 'supported' : 'unsupported') : undefined;
    let status: GameBlackboardClaimStatus;
    if (input.status === 'conflict' || explicitStatus === 'conflict') status = 'conflict';
    else if (input.status === 'supported' || explicitStatus === 'supported') status = factIds.length > 0 ? 'supported' : 'unsupported';
    else if (input.status === 'unsupported' || explicitStatus === 'unsupported') status = 'unsupported';
    else status = factIds.length > 0 ? 'supported' : 'unsupported';
    if (factIds.length === 0 && status === 'supported') status = 'unsupported';

    const normalizedText = text.toLowerCase();
    const existing = board.claims.find(
        (c) => c.seat.toLowerCase() === seat.toLowerCase() && c.text.toLowerCase() === normalizedText
    );
    if (existing) {
        existing.factIds = Array.from(new Set([...existing.factIds, ...factIds]));
        if (existing.status === 'supported' && status !== 'supported') existing.status = status;
        else if (existing.status === 'unsupported' && status === 'conflict') existing.status = 'conflict';
        trimGameBlackboardToCap(board);
        return existing;
    }
    const claim: GameBlackboardClaim = {
        id: nextId('C', board.claims.map((c) => c.id)),
        seat,
        text,
        factIds,
        status
    };
    board.claims.push(claim);
    trimGameBlackboardToCap(board);
    return claim;
}

function extractClaimsFromOutput(
    board: GameBlackboard,
    seat: string,
    rawOutput: unknown,
    report?: any
): Array<{ seat: string; text: string; factIds: string[]; status: GameBlackboardClaimStatus }> {
    const out: Array<{ seat: string; text: string; factIds: string[]; status: GameBlackboardClaimStatus }> = [];
    const raw = parseOutputObject(rawOutput, report);
    let rawClaims: unknown = raw?.claims ?? raw?.claimList ?? raw?.claim_list;
    if (!Array.isArray(rawClaims) && report && Array.isArray((report as any)?.claims)) {
        rawClaims = (report as any).claims;
    }
    if (Array.isArray(rawClaims)) {
        for (const item of rawClaims.slice(0, 10)) {
            if (typeof item === 'string') {
                const text = safeText(item, 300);
                if (!text) continue;
                const factIds = normalizeFactIdsForBoard(board, undefined, text);
                out.push({ seat, text, factIds, status: factIds.length > 0 ? 'supported' : 'unsupported' });
                continue;
            }
            if (!item || typeof item !== 'object') continue;
            const obj = item as any;
            const text = safeText(obj.text ?? obj.claim ?? obj.statement ?? obj.summary, 300);
            if (!text) continue;
            const factIds = normalizeFactIdsForBoard(board, obj.factIds ?? obj.fact_ids ?? obj.evidenceIds, text);
            const rawStatus = obj.status ?? obj.verdict ?? obj.support;
            const status = normalizeStatus(rawStatus, factIds.length > 0 ? 'supported' : 'unsupported');
            out.push({
                seat,
                text,
                factIds,
                status: factIds.length === 0 && status === 'supported' ? 'unsupported' : status
            });
        }
    }
    if (out.length === 0) {
        const fallbackText =
            safeText(report?.summary, 300) ||
            safeText(report?.analysis, 300) ||
            safeText(Array.isArray(report?.insights) ? report.insights.join('; ') : '', 300) ||
            safeText(Array.isArray(report?.reasons) ? report.reasons.join('; ') : '', 300) ||
            safeText(raw?.summary, 300) ||
            safeText(raw?.analysis, 300);
        if (fallbackText) {
            const factIds = normalizeFactIdsForBoard(board, undefined, fallbackText);
            out.push({
                seat,
                text: fallbackText,
                factIds,
                status: factIds.length > 0 ? 'supported' : 'unsupported'
            });
        }
    }
    return out;
}

export function recordProposerBlackboardStage(
    board: GameBlackboard,
    input: {
        seat: string;
        role?: string;
        inputLength?: number;
        report?: any;
        rawOutput?: unknown;
    }
): void {
    try {
        if (!ensureMutableBoard(board)) return;
        const seat = safeText(input.seat || input.role || 'proposer', 80) || 'proposer';
        const report = input.report;
        if (Array.isArray(report?.toolEvidenceItems)) addGameBlackboardToolFacts(board, report.toolEvidenceItems);
        const claims = extractClaimsFromOutput(board, seat, input.rawOutput, report);
        for (const c of claims) addClaimToBoard(board, c);
        const factIds = Array.from(new Set(claims.flatMap((c) => c.factIds)));
        const outputSummary =
            safeText(report?.summary, 180) ||
            safeText(report?.analysis, 180) ||
            safeText(rawSummary(input.rawOutput), 180) ||
            'proposer completed';
        board.stageLog.push({
            stage: 'proposer',
            seat,
            inputLength: Math.max(0, Math.floor(safeNumber(input.inputLength, 0))),
            outputSummary,
            ...(factIds.length > 0 ? { factIds } : {})
        });
        trimGameBlackboardToCap(board);
    } catch {
        // Never break the run for a board update.
    }
}

function rawSummary(rawOutput: unknown): string {
    const raw = parseOutputObject(rawOutput);
    return safeText(raw?.summary ?? raw?.analysis ?? raw?.verdict ?? '', 180);
}

function findClaim(board: GameBlackboard, idRaw: unknown, textRaw?: unknown): GameBlackboardClaim | undefined {
    const id = safeText(idRaw, 24).toUpperCase();
    if (id) {
        const byId = board.claims.find((c) => c.id.toUpperCase() === id);
        if (byId) return byId;
    }
    const text = safeText(textRaw, 300).toLowerCase();
    if (text) {
        const byText = board.claims.find((c) => c.text.toLowerCase() === text || c.text.toLowerCase().includes(text) || text.includes(c.text.toLowerCase()));
        if (byText) return byText;
    }
    return undefined;
}

function addClaimVerdictToBoard(
    board: GameBlackboard,
    input: { claimId: string; seat: string; status: GameBlackboardClaimStatus; reason?: string; factIds?: string[] }
): void {
    if (!ensureMutableBoard(board)) return;
    const claim = findClaim(board, input.claimId);
    if (!claim) return;
    const valid = new Set(board.facts.map((f) => f.id));
    const factIds = Array.from(new Set((input.factIds && input.factIds.length > 0 ? input.factIds : claim.factIds).map((x) => safeText(x, 24).toUpperCase()).filter((x) => valid.has(x))));
    const reason = safeText(input.reason, 220);
    const existing = board.claimVerdicts.find(
        (v) => v.claimId === claim.id && v.seat.toLowerCase() === input.seat.toLowerCase()
    );
    if (existing) {
        existing.status = input.status;
        if (reason) existing.reason = reason;
        existing.factIds = Array.from(new Set([...existing.factIds, ...factIds]));
    } else {
        board.claimVerdicts.push({
            claimId: claim.id,
            seat: input.seat,
            status: input.status,
            ...(reason ? { reason } : {}),
            factIds
        });
    }
    if (input.status === 'supported') {
        if (claim.status === 'unsupported' || claim.status === 'conflict') claim.status = input.status;
        else claim.status = 'supported';
    } else if (input.status === 'conflict') {
        claim.status = 'conflict';
    } else {
        if (claim.status !== 'conflict') claim.status = 'unsupported';
    }
    if (factIds.length > 0) claim.factIds = Array.from(new Set([...claim.factIds, ...factIds]));
    trimGameBlackboardToCap(board);
}

function addVetoToBoard(
    board: GameBlackboard,
    input: { seat: string; claimId?: string; text: string; factIds?: string[] }
): GameBlackboardVeto | undefined {
    if (!ensureMutableBoard(board)) return undefined;
    const seat = safeText(input.seat || 'critic', 80) || 'critic';
    const claim = input.claimId ? findClaim(board, input.claimId) : undefined;
    const claimId = claim?.id;
    const text = safeText(input.text, 240) || (claimId ? `Veto ${claimId}` : 'Critic veto');
    const valid = new Set(board.facts.map((f) => f.id));
    const factIds = Array.from(new Set((input.factIds && input.factIds.length > 0 ? input.factIds : (claim?.factIds || [])).map((x) => safeText(x, 24).toUpperCase()).filter((x) => valid.has(x))));
    const existing = board.vetoes.find(
        (v) => v.seat.toLowerCase() === seat.toLowerCase() && (v.claimId || '') === (claimId || '') && v.text.toLowerCase() === text.toLowerCase()
    );
    if (existing) {
        existing.factIds = Array.from(new Set([...existing.factIds, ...factIds]));
        return existing;
    }
    const veto: GameBlackboardVeto = {
        id: nextId('V', board.vetoes.map((v) => v.id)),
        seat,
        ...(claimId ? { claimId } : {}),
        text,
        factIds
    };
    board.vetoes.push(veto);
    if (claim && claim.status !== 'conflict') claim.status = 'unsupported';
    trimGameBlackboardToCap(board);
    return veto;
}

function addOpenQuestionToBoard(board: GameBlackboard, raw: unknown, seat: string): void {
    if (!ensureMutableBoard(board)) return;
    const text = safeText(raw, 260);
    if (!text) return;
    if (board.openQuestions.some((q) => q.text.toLowerCase() === text.toLowerCase())) return;
    board.openQuestions.push({
        id: nextId('Q', board.openQuestions.map((q) => q.id)),
        text,
        ...(seat ? { seat } : {})
    });
    trimGameBlackboardToCap(board);
}

export function recordCriticBlackboardStage(
    board: GameBlackboard,
    input: {
        seat: string;
        role?: string;
        inputLength?: number;
        report?: any;
        rawOutput?: unknown;
    }
): void {
    try {
        if (!ensureMutableBoard(board)) return;
        const seat = safeText(input.seat || input.role || 'critic', 80) || 'critic';
        const report = input.report;
        if (Array.isArray(report?.toolEvidenceItems)) addGameBlackboardToolFacts(board, report.toolEvidenceItems);
        const raw = parseOutputObject(input.rawOutput, report);
        const representedFactIds = new Set<string>();

        // 1. Per-claim verdicts from the model output (or raw report fields).
        const rawVerdicts = raw?.claimVerdicts ?? raw?.claim_verdicts ?? raw?.verdicts ?? raw?.claimVerdictList;
        const verdicts = Array.isArray(rawVerdicts)
            ? rawVerdicts
            : (Array.isArray(raw?.claims) ? raw.claims.filter((c: any) => c && typeof c === 'object' && (c.claimId || c.claim_id || c.id)) : []);
        if (Array.isArray(verdicts)) {
            for (const item of verdicts.slice(0, 20)) {
                if (!item || typeof item !== 'object') continue;
                const obj = item as any;
                const claim = findClaim(board, obj.claimId ?? obj.claim_id ?? obj.id, obj.claim ?? obj.text);
                if (!claim) continue;
                const rawStatus = obj.status ?? obj.verdict ?? obj.result ?? obj.decision;
                const status = normalizeStatus(rawStatus, 'unsupported');
                const factIds = normalizeFactIdsForBoard(board, obj.factIds ?? obj.fact_ids, obj.reason ?? obj.text);
                const reason = safeText(obj.reason ?? obj.rationale ?? obj.note ?? '', 220);
                addClaimVerdictToBoard(board, { claimId: claim.id, seat, status, reason, factIds });
                for (const id of factIds) representedFactIds.add(id);
                const isVetoItem = obj.veto === true || /veto|reject/i.test(String(rawStatus ?? '')) || /veto|reject/i.test(String(obj.decision ?? ''));
                if (isVetoItem) {
                    addVetoToBoard(board, {
                        seat,
                        claimId: claim.id,
                        text: safeText(obj.reason ?? obj.veto ?? obj.text, 240) || `Veto ${claim.id}`,
                        factIds
                    });
                }
            }
        }

        // 2. Explicit vetoes list.
        const rawVetoes = raw?.vetoes ?? raw?.vetoClaims ?? raw?.vetoedClaims;
        if (Array.isArray(rawVetoes)) {
            for (const item of rawVetoes.slice(0, 20)) {
                if (typeof item === 'string') {
                    const idMatch = item.match(/\bC\d+\b/i);
                    const claim = idMatch ? findClaim(board, idMatch[0]) : findClaim(board, undefined, item);
                    addVetoToBoard(board, { seat, claimId: claim?.id, text: item, factIds: claim?.factIds || [] });
                    if (claim) addClaimVerdictToBoard(board, { claimId: claim.id, seat, status: 'unsupported', reason: item, factIds: claim.factIds });
                    continue;
                }
                if (!item || typeof item !== 'object') continue;
                const obj = item as any;
                const claim = findClaim(board, obj.claimId ?? obj.claim_id ?? obj.id, obj.claim ?? obj.text);
                const factIds = normalizeFactIdsForBoard(board, obj.factIds ?? obj.fact_ids, obj.reason ?? obj.text);
                addVetoToBoard(board, {
                    seat,
                    claimId: claim?.id,
                    text: safeText(obj.text ?? obj.reason ?? obj.veto ?? 'Critic veto', 240),
                    factIds: factIds.length > 0 ? factIds : (claim?.factIds || [])
                });
                if (claim) addClaimVerdictToBoard(board, { claimId: claim.id, seat, status: normalizeStatus(obj.status, 'unsupported'), reason: safeText(obj.reason ?? obj.text, 220), factIds: factIds.length > 0 ? factIds : claim.factIds });
            }
        }

        // 3. Deterministic / existing critic veto fields on the guarded report.
        const reportVetoedClaims = report?.vetoedClaims ?? raw?.vetoedClaims;
        if (Array.isArray(reportVetoedClaims)) {
            for (const item of reportVetoedClaims.slice(0, 20)) {
                const text = typeof item === 'string' ? item : safeText((item as any)?.claim ?? (item as any)?.text ?? '', 240);
                const claim = findClaim(board, (item as any)?.claimId ?? (item as any)?.id, text);
                const idMatch = String(text || '').match(/\bC\d+\b/i);
                const matched = claim || (idMatch ? findClaim(board, idMatch[0]) : undefined);
                addVetoToBoard(board, {
                    seat,
                    claimId: matched?.id,
                    text: text || (matched ? `Veto ${matched.id}` : 'Critic vetoed claim'),
                    factIds: matched?.factIds || []
                });
                if (matched) addClaimVerdictToBoard(board, { claimId: matched.id, seat, status: 'unsupported', reason: text, factIds: matched.factIds });
            }
        }
        const reportVetoedLegs = report?.vetoedLegs;
        if (Array.isArray(reportVetoedLegs)) {
            for (const leg of reportVetoedLegs.slice(0, 20)) {
                if (!leg) continue;
                const text = typeof leg === 'string'
                    ? leg
                    : safeText((leg as any)?.reason ?? ((leg as any)?.team || (leg as any)?.rowId) ?? '', 240);
                if (!text) continue;
                addVetoToBoard(board, { seat, text });
            }
        }
        if ((report?.pass === false || report?.criticApproved === false || String(report?.verdict || '').toLowerCase() === 'veto') && board.vetoes.length === 0) {
            const text = safeText(report?.verdict || report?.summary || report?.analysis || 'Critic veto', 240);
            if (text) addVetoToBoard(board, { seat, text });
        }

        // 4. Open questions.
        const rawOpenQuestions = raw?.openQuestions ?? raw?.open_questions ?? raw?.questions ?? report?.openQuestions;
        if (Array.isArray(rawOpenQuestions)) {
            for (const q of rawOpenQuestions.slice(0, 12)) {
                if (typeof q === 'string') addOpenQuestionToBoard(board, q, seat);
                else if (q && typeof q === 'object') addOpenQuestionToBoard(board, (q as any).text ?? (q as any).question, seat);
            }
        }

        const outputSummary =
            safeText(report?.verdict, 180) ||
            safeText(report?.summary, 180) ||
            safeText(raw?.verdict ?? raw?.summary, 180) ||
            'critic audit completed';
        const factIds = Array.from(new Set([
            ...Array.from(representedFactIds),
            ...board.claimVerdicts.flatMap((v) => v.factIds),
            ...board.vetoes.flatMap((v) => v.factIds)
        ]));
        board.stageLog.push({
            stage: 'critic',
            seat,
            inputLength: Math.max(0, Math.floor(safeNumber(input.inputLength, 0))),
            outputSummary,
            ...(factIds.length > 0 ? { factIds } : {})
        });
        trimGameBlackboardToCap(board);
    } catch {
        // Never break the run for a board update.
    }
}

export function recordJudgeBlackboardStage(
    board: GameBlackboard,
    input: { seat?: string; inputLength?: number; output: unknown }
): void {
    try {
        if (!ensureMutableBoard(board)) return;
        const seat = safeText(input.seat || 'manager', 80) || 'manager';
        const factIds = extractFactIdsFromOutput(input.output, board);
        const out = input.output && typeof input.output === 'object' ? (input.output as any) : parseOutputObject(input.output);
        const outputSummary =
            safeText(Array.isArray(out?.reasons) ? out.reasons.join('; ') : '', 180) ||
            safeText(out?.summary, 180) ||
            safeText(out?.analysis, 180) ||
            'judge output recorded';
        board.stageLog.push({
            stage: 'judge',
            seat,
            inputLength: Math.max(0, Math.floor(safeNumber(input.inputLength, 0))),
            outputSummary,
            ...(factIds.length > 0 ? { factIds } : {})
        });
        trimGameBlackboardToCap(board);
    } catch {
        // Never break the run for a board update.
    }
}

function factVisibleToProposer(f: GameBlackboardFact): boolean {
    const kind = String(f.kind || '').toLowerCase();
    const source = String(f.source || '').toLowerCase();
    return (
        kind === 'game' ||
        kind === 'market' ||
        kind === 'pregame' ||
        kind === 'steam' ||
        kind === 'calibration' ||
        source.startsWith('game_line') ||
        source.startsWith('pregame')
    );
}

function limitTextBlock(text: string, maxChars: number): string {
    if (!text) return '';
    const cap = Math.max(40, Math.floor(maxChars));
    if (text.length <= cap) return text;
    const marker = '\n...[blackboard view trimmed]';
    if (cap <= marker.length + 20) return text.slice(0, cap).trimEnd();
    return `${text.slice(0, cap - marker.length).trimEnd()}${marker}`;
}

/**
 * Proposer view: game facts + relevant pregame block only (no claims or vetoes).
 */
export function renderProposerBlackboardView(
    board: unknown,
    seat: string = '',
    opts: GameBlackboardRenderOptions = {}
): string {
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return '';
        const facts = b.facts.filter(factVisibleToProposer).slice(0, 14);
        if (facts.length === 0) return '';
        const lines = [
            `Game Blackboard facts${seat ? ` for ${seat}` : ''} (cite ids like [F1]):`,
            ...facts.map((f) => `- [${f.id}] ${f.kind} (${f.source}): ${safeText(f.text, 300)}`)
        ];
        const cap = Number(opts.maxChars);
        return limitTextBlock(lines.join('\n'), Number.isFinite(cap) && cap > 0 ? cap : 1800);
    } catch {
        return '';
    }
}

/**
 * Critic view: facts + claims table + open questions.
 */
export function renderCriticBlackboardView(
    board: unknown,
    opts: GameBlackboardRenderOptions = {}
): string {
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return '';
        const lines: string[] = ['Game Blackboard for critic audit'];
        lines.push('FACTS:');
        for (const f of b.facts.slice(0, 18)) {
            lines.push(`- [${f.id}] ${f.kind} (${f.source}, conf=${f.confidence}): ${safeText(f.text, 240)}`);
        }
        lines.push('CLAIMS:');
        if (b.claims.length === 0) {
            lines.push('- (no claims emitted)');
        } else {
            for (const c of b.claims.slice(0, 24)) {
                lines.push(`- ${c.id} | seat=${c.seat} | status=${c.status} | factIds=${c.factIds.join(',') || 'none'} | ${safeText(c.text, 220)}`);
            }
        }
        if (b.openQuestions.length > 0) {
            lines.push('OPEN QUESTIONS:');
            for (const q of b.openQuestions.slice(0, 10)) {
                lines.push(`- ${q.id}${q.seat ? ` (${q.seat})` : ''}: ${safeText(q.text, 180)}`);
            }
        }
        const cap = Number(opts.maxChars);
        return limitTextBlock(lines.join('\n'), Number.isFinite(cap) && cap > 0 ? cap : 2600);
    } catch {
        return '';
    }
}

function redactVetoedClaimText(text: string, vetoedClaims: GameBlackboardClaim[]): string {
    let out = text;
    for (const c of vetoedClaims) {
        if (!c?.text) continue;
        const escaped = c.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!escaped) continue;
        out = out.replace(new RegExp(escaped, 'gi'), `[vetoed claim ${c.id}]`);
        const short = c.text.slice(0, Math.min(60, c.text.length)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (short.length >= 20) out = out.replace(new RegExp(short, 'gi'), `[vetoed claim ${c.id}]`);
    }
    return out;
}

/**
 * Judge view: confirmed facts, unresolved conflicts and critic verdicts only.
 * Vetoed claims are excluded (their text is never shown).
 */
export function renderJudgeBlackboardView(
    board: unknown,
    opts: GameBlackboardRenderOptions = {}
): string {
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return '';
        const vetoedClaimIds = new Set<string>(
            b.vetoes
                .map((v) => v.claimId)
                .filter((id): id is string => Boolean(id))
                .map((id) => id.toUpperCase())
        );
        const vetoedClaims = b.claims.filter((c) => vetoedClaimIds.has(c.id.toUpperCase()));
        const activeClaims = b.claims.filter((c) => !vetoedClaimIds.has(c.id.toUpperCase()));
        const supportedFactIds = new Set(
            activeClaims.filter((c) => c.status === 'supported').flatMap((c) => c.factIds)
        );
        const contestedFactIds = new Set([
            ...activeClaims.filter((c) => c.status !== 'supported').flatMap((c) => c.factIds),
            ...vetoedClaims.flatMap((c) => c.factIds)
        ]);
        const baseFact = (f: GameBlackboardFact) => {
            const kind = String(f.kind || '').toLowerCase();
            const source = String(f.source || '').toLowerCase();
            return kind === 'game' || kind === 'market' || kind === 'pregame' || kind === 'steam' || kind === 'calibration' || source.startsWith('game_line') || source.startsWith('pregame');
        };
        const confirmedFacts = b.facts.filter((f) => {
            if (baseFact(f)) return true;
            if (supportedFactIds.has(f.id) && !contestedFactIds.has(f.id)) return true;
            return !contestedFactIds.has(f.id) && f.confidence >= 0.8;
        });
        const unresolvedClaims = activeClaims.filter((c) => c.status !== 'supported');

        const lines: string[] = ['Game Blackboard judge view'];
        lines.push('CONFIRMED FACTS:');
        if (confirmedFacts.length === 0) lines.push('- (none)');
        else {
            for (const f of confirmedFacts.slice(0, 16)) {
                lines.push(`- [${f.id}] ${f.kind} (${f.source}): ${safeText(f.text, 240)}`);
            }
        }
        lines.push('UNRESOLVED CONFLICTS:');
        if (unresolvedClaims.length === 0 && b.openQuestions.length === 0) lines.push('- (none)');
        for (const c of unresolvedClaims.slice(0, 12)) {
            lines.push(`- ${c.id} | seat=${c.seat} | status=${c.status} | factIds=${c.factIds.join(',') || 'none'} | ${safeText(c.text, 220)}`);
        }
        for (const q of b.openQuestions.slice(0, 10)) {
            const redactedQuestion = redactVetoedClaimText(safeText(q.text, 180), vetoedClaims);
            lines.push(`- ${q.id}${q.seat ? ` (${q.seat})` : ''}: ${redactedQuestion}`);
        }
        lines.push('CRITIC VERDICTS:');
        const verdictLines: string[] = [];
        if (b.vetoes.length === 0 && b.claimVerdicts.length === 0) {
            verdictLines.push('- (none)');
        }
        for (const v of b.vetoes.slice(0, 16)) {
            const redacted = redactVetoedClaimText(safeText(v.text, 240), vetoedClaims);
            verdictLines.push(`- VETO ${v.claimId || 'claim/leg'} | seat=${v.seat}${v.factIds.length ? ` | factIds=${v.factIds.join(',')}` : ''}${redacted ? ` | ${redacted}` : ''}`);
        }
        for (const v of b.claimVerdicts.slice(0, 20)) {
            if (vetoedClaimIds.has(v.claimId.toUpperCase())) continue;
            const redactedReason = redactVetoedClaimText(safeText(v.reason, 220), vetoedClaims);
            verdictLines.push(`- ${v.claimId} | seat=${v.seat} | verdict=${v.status}${v.factIds.length ? ` | factIds=${v.factIds.join(',')}` : ''}${redactedReason ? ` | ${redactedReason}` : ''}`);
        }
        lines.push(...verdictLines);
        const cap = Number(opts.maxChars);
        return limitTextBlock(lines.join('\n'), Number.isFinite(cap) && cap > 0 ? cap : 5200);
    } catch {
        return '';
    }
}

export function getGameBlackboardStats(board: unknown): GameBlackboardStats {
    const empty: GameBlackboardStats = {
        boardChars: 0,
        factCount: 0,
        claimCount: 0,
        vetoCount: 0,
        openQuestionCount: 0,
        claimVerdictCount: 0,
        stageCounts: {},
        claimStatusCounts: { supported: 0, unsupported: 0, conflict: 0 }
    };
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return empty;
        const stageCounts: Record<string, number> = {};
        for (const s of b.stageLog) stageCounts[s.stage] = (stageCounts[s.stage] || 0) + 1;
        const claimStatusCounts: Record<GameBlackboardClaimStatus, number> = { supported: 0, unsupported: 0, conflict: 0 };
        for (const c of b.claims) claimStatusCounts[c.status] += 1;
        return {
            boardChars: getGameBlackboardSize(b),
            factCount: b.facts.length,
            claimCount: b.claims.length,
            vetoCount: b.vetoes.length,
            openQuestionCount: b.openQuestions.length,
            claimVerdictCount: b.claimVerdicts.length,
            stageCounts,
            claimStatusCounts
        };
    } catch {
        return empty;
    }
}

export function formatGameBlackboardLog(eventId: string, board: unknown): string {
    const stats = getGameBlackboardStats(board);
    const stages = Object.entries(stats.stageCounts)
        .map(([stage, count]) => `${stage}:${count}`)
        .join(',') || 'none';
    return `[GameBlackboard] event=${eventId} boardChars=${stats.boardChars} facts=${stats.factCount} claims=${stats.claimCount} supported=${stats.claimStatusCounts.supported} unsupported=${stats.claimStatusCounts.unsupported} conflict=${stats.claimStatusCounts.conflict} vetoes=${stats.vetoCount} openQuestions=${stats.openQuestionCount} stages=${stages}`;
}

/**
 * Compact persistence: summary + stage log only (no full facts/claims board).
 */
export function buildGameBlackboardPersistence(board: unknown): GameBlackboardPersistence | undefined {
    try {
        const b = normalizeGameBlackboard(board);
        if (!b) return undefined;
        const stats = getGameBlackboardStats(b);
        const consulted = Array.from(new Set([
            ...b.claims.flatMap((c) => c.factIds),
            ...b.claimVerdicts.flatMap((v) => v.factIds),
            ...b.vetoes.flatMap((v) => v.factIds),
            ...b.stageLog.flatMap((s) => s.factIds || [])
        ])).slice(0, 16);
        const judgeRefs = Array.from(new Set(
            b.stageLog.filter((s) => s.stage === 'judge').flatMap((s) => s.factIds || [])
        )).slice(0, 12);
        const stages = Object.entries(stats.stageCounts).map(([k, v]) => `${k}:${v}`).join(',') || 'none';
        const summary = `facts=${stats.factCount} claims=${stats.claimCount} supported=${stats.claimStatusCounts.supported} unsupported=${stats.claimStatusCounts.unsupported} conflict=${stats.claimStatusCounts.conflict} vetoes=${stats.vetoCount} openQuestions=${stats.openQuestionCount} stages=${stages} consulted=${consulted.join(',') || 'none'} judgeRefs=${judgeRefs.join(',') || 'none'} boardChars=${stats.boardChars}`;
        let stageLog = b.stageLog.slice(-24).map((s) => ({
            stage: s.stage,
            seat: s.seat,
            inputLength: s.inputLength,
            outputSummary: safeText(s.outputSummary, 160),
            ...(s.factIds && s.factIds.length > 0 ? { factIds: s.factIds.slice(0, 8) } : {})
        }));
        let payload: GameBlackboardPersistence = { summary, stageLog };
        let guard = 0;
        while (JSON.stringify(payload).length > MORNING_GAME_BLACKBOARD_PERSIST_MAX_CHARS && guard < 100) {
            guard += 1;
            if (payload.stageLog.length > 1) {
                payload.stageLog.shift();
                continue;
            }
            if (payload.summary.length > 80) {
                payload.summary = `${payload.summary.slice(0, 70)}...`;
                continue;
            }
            if (payload.stageLog[0] && payload.stageLog[0].outputSummary.length > 20) {
                payload.stageLog[0].outputSummary = payload.stageLog[0].outputSummary.slice(0, 20);
                continue;
            }
            break;
        }
        return payload;
    } catch {
        return undefined;
    }
}
