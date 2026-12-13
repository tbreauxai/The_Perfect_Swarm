/**
 * get_market_movement tool.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import type { SwarmTool } from '../types.ts';
import { matchTeamByLabel } from '../injuryAttribution.ts';
import { callSupabaseRpc, isCanonicalOrHexId, isOptionCitationId, isRpcEmptyResult } from './rpcClient.ts';

/** Compact cross-book consensus stored on each FanDuel line snapshot. */
interface SnapshotConsensusMeta {
  books_n: number;
  med_spread: number | null;
  med_total: number | null;
  med_devig_home: number | null;
  iqr_prob: number | null;
}

/** A consensus or line sample older than this cannot read as the current line. */
const SNAPSHOT_MAX_AGE_HOURS = 6;
const SNAPSHOT_MAX_AGE_MS = SNAPSHOT_MAX_AGE_HOURS * 60 * 60 * 1000;
const STALE_LABEL = `STALE: older than ${SNAPSHOT_MAX_AGE_HOURS}h`;

function readSnapshotAt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function readSnapshotConsensus(value: unknown): SnapshotConsensusMeta | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const num = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const books = num(raw.books_n);
  if (books === null || books < 1) return null;
  return {
    books_n: Math.floor(books),
    med_spread: num(raw.med_spread),
    med_total: num(raw.med_total),
    med_devig_home: num(raw.med_devig_home),
    iqr_prob: num(raw.iqr_prob)
  };
}

/**
 * Tool 5: get_market_movement
 * Parameters: game_id: string, market_type: string
 */
export const getMarketMovementTool: SwarmTool = {
  name: 'get_market_movement',
  description: 'Pulls line movement, steam, and cross-book divergence.',
  parameters: {
    game_id: {
      type: 'string',
      description: 'Game ID',
      required: true
    },
    market_type: {
      type: 'string',
      description: 'Market (spread, total, ml)',
      required: true
    }
  },
  execute: async (args: Record<string, any>, context?: { fetchFn?: typeof fetch; env?: Record<string, string | undefined> }) => {
    if (!args || typeof args.game_id !== 'string' || !args.game_id.trim()) {
      return {
        success: false,
        error: 'invalid_game_id',
        message: 'Missing or empty game_id parameter.',
        summary: 'Error: Missing or empty game_id parameter.'
      };
    }
    const gameId = args.game_id.trim();

    if (isOptionCitationId(gameId)) {
      return {
        success: false,
        error: 'unresolved_game_id',
        message: `Game ID '${gameId}' is an option citation ID, not a canonical event ID.`,
        summary: `Error: Game ID '${gameId}' is an option citation ID, not a canonical event ID.`
      };
    }

    if (typeof args.market_type !== 'string' || !args.market_type.trim()) {
      return {
        success: false,
        error: 'invalid_market_type',
        message: 'Missing or empty market_type parameter.',
        summary: 'Error: Missing or empty market_type parameter.'
      };
    }
    const marketType = args.market_type.trim();

    const rpcRes = await callSupabaseRpc(
      'get_market_movement_v1',
      { p_game_id: gameId, p_market_type: marketType },
      { fetchFn: context?.fetchFn, env: context?.env }
    );

    if (!rpcRes.ok) {
      return {
        success: false,
        error: rpcRes.error,
        message: rpcRes.message,
        summary: `Error fetching market movement for ${gameId} (${marketType}): ${rpcRes.message}`
      };
    }

    const d = rpcRes.data || {};
    if (isRpcEmptyResult(d) && !isCanonicalOrHexId(gameId)) {
      return {
        success: false,
        error: 'unresolved_game_id',
        message: `Game ID '${gameId}' could not be resolved to a canonical event.`,
        summary: `Error: Game ID '${gameId}' could not be resolved to canonical event.`
      };
    }
    const lineSnapshots = Array.isArray(d.line_snapshots) ? d.line_snapshots : [];
    const sortedSnapshots = lineSnapshots.length > 0
      ? [...lineSnapshots].sort((a: any, b: any) => {
          const ta = a?.snapshot_at ? Date.parse(String(a.snapshot_at)) : NaN;
          const tb = b?.snapshot_at ? Date.parse(String(b.snapshot_at)) : NaN;
          if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
          return 0;
        })
      : [];
    const firstSnap = sortedSnapshots[0] || {};
    const lastSnap = sortedSnapshots[sortedSnapshots.length - 1] || {};
    // Only the newest snapshot owns consensus; an older row's meta is stale.
    const consensusMeta =
      readSnapshotConsensus((d as any).consensus_meta) ??
      readSnapshotConsensus(lastSnap?.consensus_meta) ??
      null;
    const consensusSnapshotAt = consensusMeta
      ? (readSnapshotAt((d as any).consensus_snapshot_at) ?? readSnapshotAt(lastSnap?.snapshot_at) ?? null)
      : null;
    const consensusBookTotal = consensusMeta ? consensusMeta.books_n + 1 : 0;

    const opening = typeof d.opening === 'object' && d.opening !== null ? d.opening : {};
    const latest = typeof d.latest === 'object' && d.latest !== null ? d.latest : {};

    const hasVal = (v: unknown): boolean => v !== null && v !== undefined && v !== '';
    const pickFirst = (...vals: unknown[]) => vals.find(hasVal);

    const normMarket = marketType.toLowerCase();
    const isMlRequested = normMarket === 'ml' || normMarket === 'moneyline' || normMarket === 'h2h';
    const isTotalRequested = normMarket === 'total' || normMarket === 'totals';
    const isSpreadRequested = normMarket === 'spread' || normMarket === 'spreads';

    const explicitOpenSpreadHome = pickFirst(opening.spread_home, d.opening_spread_home);
    const explicitCurrSpreadHome = pickFirst(latest.spread_home, d.current_spread_home);
    const openSpreadAway = pickFirst(opening.spread_away, d.opening_spread_away, firstSnap.spread_away);
    const currSpreadAway = pickFirst(latest.spread_away, d.current_spread_away, lastSnap.spread_away);
    const bareOpenSpread = pickFirst(opening.spread, d.opening_spread, firstSnap.spread);
    const bareCurrSpread = pickFirst(latest.spread, d.current_spread, lastSnap.spread);
    const openSpreadHome = pickFirst(explicitOpenSpreadHome, firstSnap.spread_home, bareOpenSpread);
    const currSpreadHome = pickFirst(explicitCurrSpreadHome, lastSnap.spread_home, bareCurrSpread);

    const openTotal = pickFirst(opening.total, d.opening_total, firstSnap.total);
    const currTotal = pickFirst(latest.total, d.current_total, lastSnap.total);

    const openMlHome = pickFirst(
      opening.ml_home,
      d.opening_ml_home,
      firstSnap.ml_home,
      sortedSnapshots.find((s: any) => hasVal(s?.ml_home))?.ml_home,
      d.ml_home
    );
    const currMlHome = pickFirst(
      latest.ml_home,
      d.current_ml_home,
      lastSnap.ml_home,
      [...sortedSnapshots].reverse().find((s: any) => hasVal(s?.ml_home))?.ml_home,
      d.ml_home
    );
    const openMlAway = pickFirst(
      opening.ml_away,
      d.opening_ml_away,
      firstSnap.ml_away,
      sortedSnapshots.find((s: any) => hasVal(s?.ml_away))?.ml_away,
      d.ml_away
    );
    const currMlAway = pickFirst(
      latest.ml_away,
      d.current_ml_away,
      lastSnap.ml_away,
      [...sortedSnapshots].reverse().find((s: any) => hasVal(s?.ml_away))?.ml_away,
      d.ml_away
    );

    const hasAnyOddsData = hasVal(openSpreadHome) || hasVal(currSpreadHome) || hasVal(openSpreadAway) || hasVal(currSpreadAway)
      || hasVal(openTotal) || hasVal(currTotal)
      || hasVal(openMlHome) || hasVal(currMlHome) || hasVal(openMlAway) || hasVal(currMlAway)
      || hasVal(opening.line) || hasVal(latest.line) || hasVal(d.open_line) || hasVal(d.current_line);

    const rawTracked = typeof d.snapshots_tracked === 'number'
      ? d.snapshots_tracked
      : (d.snapshots_tracked !== undefined && d.snapshots_tracked !== null ? Number(d.snapshots_tracked) : NaN);
    const snapshotsTracked = Number.isFinite(rawTracked)
      ? (rawTracked > 0 ? rawTracked : (lineSnapshots.length > 0 ? lineSnapshots.length : 0))
      : (lineSnapshots.length || (hasAnyOddsData ? 1 : 0));

    if (!snapshotsTracked || snapshotsTracked === 0) {
      return {
        success: true,
        empty: true,
        game_id: gameId,
        market_type: marketType,
        markets_covered: [],
        data: d,
        summary: `[MARKET MOVEMENT: ${gameId} | ${marketType}] no FanDuel snapshots tracked (0 snapshots).`
      };
    }

    const marketsCovered: string[] = [];
    if (hasVal(openSpreadHome) || hasVal(currSpreadHome) || hasVal(openSpreadAway) || hasVal(currSpreadAway)) {
      marketsCovered.push('spread');
    }
    if (hasVal(openTotal) || hasVal(currTotal)) marketsCovered.push('total');
    if (hasVal(openMlHome) || hasVal(currMlHome) || hasVal(openMlAway) || hasVal(currMlAway)) marketsCovered.push('ml');

    const homeLabel = d.home_team ?? (context as any)?.game?.home_team ?? d.home_team_abbr ?? (context as any)?.game?.home_team_abbr ?? 'HOME';
    const awayLabel = d.away_team ?? (context as any)?.game?.away_team ?? d.away_team_abbr ?? (context as any)?.game?.away_team_abbr ?? 'AWAY';
    const fmtSigned = (n: number): string => (n > 0 ? `+${n}` : `${n}`);
    const fmtOddsOrLine = (v: unknown): string => {
      if (!hasVal(v)) return 'N/A';
      if (typeof v === 'number' && Number.isFinite(v)) return fmtSigned(v);
      const parsed = Number(v);
      if (Number.isFinite(parsed) && String(v).trim() !== '') return fmtSigned(parsed);
      return String(v);
    };
    const snapshotAgeMs = (iso: string): number | null => {
      const ms = Date.now() - Date.parse(iso);
      return Number.isFinite(ms) ? Math.max(0, ms) : null;
    };
    const snapshotAge = (ms: number): string => {
      const mins = Math.floor(ms / 60000);
      if (mins < 60) return `${mins}m old`;
      const hours = Math.floor(mins / 60);
      if (hours < 48) return `${hours}h old`;
      return `${Math.floor(hours / 24)}d old`;
    };
    const consensusAgeMsValue = consensusSnapshotAt ? snapshotAgeMs(consensusSnapshotAt) : null;
    const consensusStale = consensusAgeMsValue !== null && consensusAgeMsValue > SNAPSHOT_MAX_AGE_MS;
    // The newest FanDuel row owns the Open/Current line, so its time shows the line age.
    const lineSnapshotAt =
      readSnapshotAt((d as any).latest_snapshot_at) ?? readSnapshotAt(lastSnap?.snapshot_at);
    const lineAgeMs = lineSnapshotAt ? snapshotAgeMs(lineSnapshotAt) : null;
    const lineStale = lineAgeMs !== null && lineAgeMs > SNAPSHOT_MAX_AGE_MS;
    const consensusParts: string[] = [];
    if (consensusMeta) {
      consensusParts.push(`${consensusMeta.books_n}-book sample`);
      if (consensusMeta.med_spread !== null) consensusParts.push(`med spread ${fmtSigned(consensusMeta.med_spread)}`);
      if (consensusMeta.med_total !== null) consensusParts.push(`med total ${consensusMeta.med_total}`);
      if (consensusMeta.med_devig_home !== null) consensusParts.push(`home devig ${(consensusMeta.med_devig_home * 100).toFixed(1)}%`);
      if (consensusMeta.iqr_prob !== null) consensusParts.push(`IQR ${(consensusMeta.iqr_prob * 100).toFixed(1)}pp`);
      if (consensusSnapshotAt && consensusAgeMsValue !== null) {
        consensusParts.push(`as of ${consensusSnapshotAt.replace('.000Z', 'Z')} (${snapshotAge(consensusAgeMsValue)})`);
      }
      if (consensusStale) consensusParts.push(STALE_LABEL);
    }
    const consensusDisplay = consensusParts.length > 0 ? `Consensus: ${consensusParts.join(' | ')}` : null;
    // The header keeps the stale warning next to the event id after evidence compaction.
    const staleHeaderParts: string[] = [];
    if (lineStale) staleHeaderParts.push('line');
    if (consensusStale) staleHeaderParts.push('consensus');
    const staleHeaderSuffix = staleHeaderParts.length > 0
      ? ` STALE: ${staleHeaderParts.join(' and ')} older than ${SNAPSHOT_MAX_AGE_HOURS}h - do not use for a pick`
      : '';
    const summaryHeader = `[MARKET MOVEMENT: ${gameId} | ${marketType}]${staleHeaderSuffix}`;

    const formatMlPair = (homeVal: unknown, awayVal: unknown): string => {
      const parts: string[] = [];
      if (hasVal(homeVal)) parts.push(`ml_home ${homeLabel} ${fmtOddsOrLine(homeVal)}`);
      if (hasVal(awayVal)) parts.push(`ml_away ${awayLabel} ${fmtOddsOrLine(awayVal)}`);
      return parts.length > 0 ? parts.join(' / ') : 'N/A';
    };

    const steamDirHint = String(d.steam_direction || d.steam_dir || '').toLowerCase();

    // Infer whether a bare `spread` number belongs to Home or Away using slate rows, spread_team, or ML favorite/underdog
    const gameOptions: Array<{ id?: string; text?: string }> = Array.isArray((context as any)?.game?.options)
      ? (context as any).game.options
      : [];
    const awayCandidates = Array.from(
      new Set(
        [awayLabel, (context as any)?.game?.away_team, (context as any)?.game?.away_team_abbr]
          .filter((x): x is string => typeof x === 'string' && x.trim().length >= 2 && !/^away$/i.test(x.trim()))
          .map(s => s.trim())
      )
    );
    const homeCandidates = Array.from(
      new Set(
        [homeLabel, (context as any)?.game?.home_team, (context as any)?.game?.home_team_abbr]
          .filter((x): x is string => typeof x === 'string' && x.trim().length >= 2 && !/^home$/i.test(x.trim()))
          .map(s => s.trim())
      )
    );

    const inferSlateHomeSpread = (): number | null => {
      if (gameOptions.length === 0) return null;
      const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const gameSport = (context as any)?.game?.sport;
      const awayEntries = awayCandidates.map(c => matchTeamByLabel(c, gameSport)).filter((e): e is NonNullable<typeof e> => Boolean(e));
      const homeEntries = homeCandidates.map(c => matchTeamByLabel(c, gameSport)).filter((e): e is NonNullable<typeof e> => Boolean(e));
      const sharedCity = awayEntries.some(a => homeEntries.some(h => a.city && h.city && a.city.toLowerCase() === h.city.toLowerCase()));
      const stopAliases = new Set(['la', 'ny', 'sa', 'sd', 'sf', 'gb', 'kc', 'lv', 'ne', 'tb', 'no', 'as', 'in', 'or', 'at', 'by', 'to', 'on', 'of']);

      const collectTeamMatchers = (cands: string[], entries: typeof awayEntries): { words: string[]; abbrs: string[] } => {
        const words = new Set<string>();
        const abbrs = new Set<string>();
        for (const c of cands) {
          if (/^[A-Z]{2,4}$/.test(c.trim())) abbrs.add(c.trim());
          for (const w of c.toLowerCase().split(/\s+/)) {
            if (w.length >= 3) words.add(w);
          }
        }
        for (const e of entries) {
          words.add(e.name.toLowerCase());
          if (e.nickname) words.add(e.nickname.toLowerCase());
          if (e.abbr && e.abbr.length >= 2) abbrs.add(e.abbr.toUpperCase());
          if (e.city && !sharedCity) words.add(e.city.toLowerCase());
          for (const a of e.aliases || []) {
            const al = a.toLowerCase().trim();
            if (!al || al.length < 3 || stopAliases.has(al)) continue;
            if (sharedCity && e.city && al === e.city.toLowerCase()) continue;
            words.add(al);
          }
        }
        return { words: Array.from(words), abbrs: Array.from(abbrs) };
      };

      const awayMatchers = collectTeamMatchers(awayCandidates, awayEntries);
      const homeMatchers = collectTeamMatchers(homeCandidates, homeEntries);

      let rowHome: number | null = null;
      let rowAway: number | null = null;
      for (const opt of gameOptions) {
        const txt = String(opt?.text || '');
        if (!txt || /\b(?:ml|moneyline|over|under)\b/i.test(txt)) continue;
        const cleaned = txt.replace(/\([+-]\d{3,4}\)/g, ' ');
        const m = cleaned.match(/([+-]\d+(?:\.\d+)?)\b/);
        if (!m) continue;
        const rawVal = m[1];
        if (!rawVal) continue;
        const val = parseFloat(rawVal);
        if (!Number.isFinite(val) || Math.abs(val) >= 100) continue;
        const lower = cleaned.toLowerCase();
        const matchesHome =
          homeMatchers.words.some(tok => new RegExp(`\\b${escapeRx(tok)}\\b`, 'i').test(lower)) ||
          homeMatchers.abbrs.some(ab => new RegExp(`\\b${escapeRx(ab)}\\b`).test(cleaned));
        const matchesAway =
          awayMatchers.words.some(tok => new RegExp(`\\b${escapeRx(tok)}\\b`, 'i').test(lower)) ||
          awayMatchers.abbrs.some(ab => new RegExp(`\\b${escapeRx(ab)}\\b`).test(cleaned));
        if (matchesHome && !matchesAway) rowHome = val;
        else if (matchesAway && !matchesHome) rowAway = val;
      }
      if (rowHome !== null) return rowHome;
      if (rowAway !== null) return rowAway === 0 ? 0 : -rowAway;
      return null;
    };
    const slateHomeSpread = inferSlateHomeSpread();

    const toNum = (v: unknown): number | null => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    };

    const bareOpenNum = toNum(bareOpenSpread ?? opening.line ?? d.open_line);
    const bareCurrNum = toNum(bareCurrSpread ?? latest.line ?? d.current_line);
    const bareSpreadDelta = toNum(d.line_delta) ?? (
      bareOpenNum !== null && bareCurrNum !== null
        ? Number((bareCurrNum - bareOpenNum).toFixed(2))
        : null
    );

    const resolveSpreadPair = (
      explicitHome: unknown,
      explicitAway: unknown,
      bareSpread: unknown,
      mlHomeVal: unknown,
      mlAwayVal: unknown
    ): { home: number; away: number } | { raw: number } | null => {
      const eHome = toNum(explicitHome);
      const eAway = toNum(explicitAway);
      if (eHome !== null || eAway !== null) {
        const h = eHome !== null ? eHome : (eAway! === 0 ? 0 : -eAway!);
        const a = eAway !== null ? eAway : (h === 0 ? 0 : -h);
        return { home: h, away: a };
      }

      const bare = toNum(bareSpread);
      if (bare === null) return null;

      // 1. Check slate row options: if slate matches bare or -bare explicitly, honor slate sign
      if (slateHomeSpread !== null && bare !== 0) {
        if (Math.abs(slateHomeSpread - bare) <= 3 && Math.sign(slateHomeSpread) === Math.sign(bare)) {
          return { home: bare, away: -bare };
        }
        if (Math.abs(-slateHomeSpread - bare) <= 3 && Math.sign(-slateHomeSpread) === Math.sign(bare)) {
          return { home: -bare, away: bare };
        }
      }

      // 2. Check explicit spread_team hint
      const spreadTeamRaw = String(d.spread_team ?? latest.spread_team ?? opening.spread_team ?? '').toLowerCase().trim();
      if (spreadTeamRaw) {
        const matchesAway = awayCandidates.some(c => {
          const cl = c.toLowerCase();
          return spreadTeamRaw.includes(cl) || cl.includes(spreadTeamRaw);
        });
        const matchesHome = homeCandidates.some(c => {
          const cl = c.toLowerCase();
          return spreadTeamRaw.includes(cl) || cl.includes(spreadTeamRaw);
        });
        if (matchesAway && !matchesHome) {
          return { home: bare === 0 ? 0 : -bare, away: bare };
        }
        if (matchesHome && !matchesAway) {
          return { home: bare, away: bare === 0 ? 0 : -bare };
        }
      }

      // 3. Check moneyline favorite/underdog consistency BEFORE steam_direction:
      //    negative spread = favorite, positive spread = underdog
      const mlH = toNum(mlHomeVal);
      const mlA = toNum(mlAwayVal);
      if (bare !== 0) {
        if (mlH !== null && mlA !== null && mlH !== mlA) {
          const homeIsFav = mlH < mlA;
          const bareIsUnderdogLine = bare > 0;
          // Home favored & bare positive => bare belongs to away underdog; Home dog & bare negative => bare belongs to away fav
          if ((homeIsFav && bareIsUnderdogLine) || (!homeIsFav && !bareIsUnderdogLine)) {
            return { home: -bare, away: bare };
          }
          return { home: bare, away: -bare };
        }
        if (mlH !== null) {
          if (mlH <= -115) {
            return bare > 0 ? { home: -bare, away: bare } : { home: bare, away: -bare };
          }
          if (mlH >= 115) {
            return bare < 0 ? { home: -bare, away: bare } : { home: bare, away: -bare };
          }
        }
        if (mlA !== null) {
          if (mlA <= -115) {
            return bare < 0 ? { home: -bare, away: bare } : { home: bare, away: -bare };
          }
          if (mlA >= 115) {
            return bare > 0 ? { home: -bare, away: bare } : { home: bare, away: -bare };
          }
        }
      }

      // 4. Steam direction + movement sign fallback: infer column perspective only when movement delta confirms it
      if (bareSpreadDelta !== null && bareSpreadDelta !== 0 && (steamDirHint.includes('home') || steamDirHint.includes('away'))) {
        const isHomePerspective =
          (steamDirHint.includes('home') && bareSpreadDelta < 0) ||
          (steamDirHint.includes('away') && bareSpreadDelta > 0);
        if (isHomePerspective) {
          return { home: bare, away: bare === 0 ? 0 : -bare };
        }
        return { home: bare === 0 ? 0 : -bare, away: bare };
      }

      // 5. Unattributed bare spread with no explicit home/away row/ML signal: emit raw spread without flipping
      return { raw: bare };
    };

    let openLine: unknown;
    let currLine: unknown;
    let isSpreadPrimary = false;

    if (isMlRequested) {
      openLine = hasVal(openMlHome) || hasVal(openMlAway) ? formatMlPair(openMlHome, openMlAway) : (opening.line ?? d.open_line ?? 'N/A');
      currLine = hasVal(currMlHome) || hasVal(currMlAway) ? formatMlPair(currMlHome, currMlAway) : (latest.line ?? d.current_line ?? 'N/A');
    } else if (isTotalRequested) {
      openLine = openTotal ?? opening.line ?? d.open_line ?? 'N/A';
      currLine = currTotal ?? latest.line ?? d.current_line ?? 'N/A';
    } else if (isSpreadRequested || hasVal(openSpreadHome) || hasVal(currSpreadHome) || hasVal(openSpreadAway) || hasVal(currSpreadAway)) {
      isSpreadPrimary = isSpreadRequested || hasVal(openSpreadHome) || hasVal(currSpreadHome) || hasVal(openSpreadAway) || hasVal(currSpreadAway);
      openLine = openSpreadHome ?? opening.line ?? d.open_line ?? 'N/A';
      currLine = currSpreadHome ?? latest.line ?? d.current_line ?? 'N/A';
    } else if (hasVal(openTotal) || hasVal(currTotal)) {
      openLine = openTotal ?? 'N/A';
      currLine = currTotal ?? 'N/A';
    } else if (hasVal(openMlHome) || hasVal(currMlHome) || hasVal(openMlAway) || hasVal(currMlAway)) {
      openLine = formatMlPair(openMlHome, openMlAway);
      currLine = formatMlPair(currMlHome, currMlAway);
    } else {
      openLine = opening.line ?? d.open_line ?? 'N/A';
      currLine = latest.line ?? d.current_line ?? 'N/A';
    }

    const rawOpenPrice = isSpreadPrimary
      ? pickFirst(opening.price, d.open_price, d.opening_price, opening.spread_home_price, firstSnap.spread_home_price)
      : isTotalRequested
        ? pickFirst(opening.price, d.open_price, d.opening_price, opening.total_over_price, firstSnap.total_over_price)
        : pickFirst(opening.price, d.open_price, d.opening_price);
    const rawCurrPrice = isSpreadPrimary
      ? pickFirst(latest.price, d.current_price, latest.spread_home_price, lastSnap.spread_home_price)
      : isTotalRequested
        ? pickFirst(latest.price, d.current_price, latest.total_over_price, lastSnap.total_over_price)
        : pickFirst(latest.price, d.current_price);
    const openPrice = rawOpenPrice ?? 'N/A';
    const currPrice = rawCurrPrice ?? 'N/A';
    const formatPriceSuffix = (val: unknown): string => {
      if (!hasVal(val)) return '';
      const str = String(val).trim();
      if (/^n\/a$/i.test(str)) return '';
      return ` (${fmtOddsOrLine(val)})`;
    };
    const openPriceSuffix = formatPriceSuffix(rawOpenPrice);
    const currPriceSuffix = formatPriceSuffix(rawCurrPrice);
    const lineFreshness = lineSnapshotAt && lineAgeMs !== null
      ? ` | as of ${lineSnapshotAt.replace('.000Z', 'Z')} (${snapshotAge(lineAgeMs)})${lineStale ? ` | ${STALE_LABEL}` : ''}`
      : '';

    const openResolved = isSpreadPrimary
      ? resolveSpreadPair(explicitOpenSpreadHome ?? firstSnap.spread_home, openSpreadAway, bareOpenSpread ?? opening.line ?? d.open_line, openMlHome ?? currMlHome, openMlAway ?? currMlAway)
      : null;
    const currResolved = isSpreadPrimary
      ? resolveSpreadPair(explicitCurrSpreadHome ?? lastSnap.spread_home, currSpreadAway, bareCurrSpread ?? latest.line ?? d.current_line, currMlHome ?? openMlHome, currMlAway ?? openMlAway)
      : null;

    const formatResolvedLine = (resolved: { home: number; away: number } | { raw: number } | null, fallbackVal: unknown): string => {
      if (isSpreadPrimary && resolved) {
        if ('raw' in resolved) {
          const teamPrefix = homeLabel !== 'HOME' && awayLabel !== 'AWAY'
            ? `${awayLabel} @ ${homeLabel} `
            : '';
          return `${teamPrefix}spread ${fmtSigned(resolved.raw)}`;
        }
        return `home ${homeLabel} ${fmtSigned(resolved.home)} / away ${awayLabel} ${fmtSigned(resolved.away)}`;
      }
      return String(fallbackVal);
    };

    const openDisplay = formatResolvedLine(openResolved, openLine);
    const currDisplay = formatResolvedLine(currResolved, currLine);

    // When requesting 'all' (or when multiple markets exist alongside spread/total), emit Total and ML explicitly
    const extraMarketParts: string[] = [];
    if (!isSpreadRequested && !isTotalRequested && !isMlRequested) {
      if (isSpreadPrimary && (hasVal(openTotal) || hasVal(currTotal))) {
        const totalStr = hasVal(openTotal) && hasVal(currTotal) && openTotal !== currTotal
          ? `${openTotal} -> ${currTotal}`
          : String(currTotal ?? openTotal);
        extraMarketParts.push(`Total: ${totalStr}`);
      }
      if ((hasVal(currMlHome) || hasVal(openMlHome) || hasVal(currMlAway) || hasVal(openMlAway)) && !(openDisplay.includes('ml_home') || currDisplay.includes('ml_home'))) {
        const currMlStr = formatMlPair(currMlHome ?? openMlHome, currMlAway ?? openMlAway);
        const openMlStr = (hasVal(openMlHome) || hasVal(openMlAway)) ? formatMlPair(openMlHome, openMlAway) : '';
        const mlStr = openMlStr && currMlStr !== openMlStr
          ? `${currMlStr} (open ${openMlStr})`
          : currMlStr;
        extraMarketParts.push(`ML: ${mlStr}`);
      }
    }

    if (snapshotsTracked === 1 || snapshotsTracked < 2) {
      const lineDisplay = currLine !== 'N/A' || currPrice !== 'N/A'
        ? `Current: ${currDisplay}${currPriceSuffix}${lineFreshness}`
        : `Line: ${openDisplay}${openPriceSuffix}${lineFreshness}`;
      const summaryLines = [
        `${summaryHeader} 1 snapshot, no history.`,
        lineDisplay
      ];
      if (extraMarketParts.length > 0) {
        summaryLines.push(extraMarketParts.join(' | '));
      }
      if (consensusDisplay) summaryLines.push(consensusDisplay);

      return {
        success: true,
        game_id: gameId,
        market_type: marketType,
        markets_covered: marketsCovered,
        consensus_meta: consensusMeta,
        consensus_snapshot_at: consensusSnapshotAt,
        consensus_stale: consensusMeta ? consensusStale : null,
        line_snapshot_at: lineSnapshotAt,
        line_stale: lineSnapshotAt ? lineStale : null,
        data: d,
        summary: summaryLines.join('\n')
      };
    }

    const delta = d.line_delta ?? (
      openResolved && currResolved && 'home' in openResolved && 'home' in currResolved
        ? Number((currResolved.home - openResolved.home).toFixed(2))
        : (typeof openLine === 'number' && typeof currLine === 'number'
            ? Number((currLine - openLine).toFixed(2))
            : 'N/A')
    );

    const inferSportKey = (): string => {
      const raw = String(d.sport ?? (context as any)?.game?.sport ?? gameId ?? '').toLowerCase();
      if (raw.includes('ncaaf') || raw.startsWith('college-football')) return 'americanfootball_ncaaf';
      if (raw.includes('ncaab') || raw.startsWith('mens-college-basketball') || raw.startsWith('college-basketball')) return 'basketball_ncaab';
      if (raw.includes('nfl') || raw.startsWith('nfl-')) return 'americanfootball_nfl';
      if (raw.includes('nba') || raw.startsWith('nba-')) return 'basketball_nba';
      if (raw.includes('nhl') || raw.startsWith('nhl-') || raw.includes('hockey')) return 'icehockey_nhl';
      if (raw.includes('mlb') || raw.startsWith('mlb-') || raw.includes('baseball')) return 'baseball_mlb';
      return 'unknown';
    };
    const sportKey = inferSportKey();
    const explicitNonNeutralSteam =
      typeof (d.steam_direction || d.steam_dir) === 'string' &&
      String(d.steam_direction || d.steam_dir).trim() !== '' &&
      !/^neutral$/i.test(String(d.steam_direction || d.steam_dir).trim())
        ? String(d.steam_direction || d.steam_dir).trim()
        : null;
    // Spread steam threshold is 1.0 pt across NCAAF/NCAAB/NFL/NBA/NHL/MLB (and unknown sports without an explicit backend direction; or >= 0.5 key-number move in NFL/NHL/MLB).
    const spreadThreshold = (
      sportKey === 'basketball_nba' ||
      sportKey === 'basketball_ncaab' ||
      sportKey === 'americanfootball_nfl' ||
      sportKey === 'americanfootball_ncaaf' ||
      sportKey === 'icehockey_nhl' ||
      sportKey === 'baseball_mlb' ||
      !explicitNonNeutralSteam
    )
      ? 1.0
      : 1.5;
    const totalThreshold = (sportKey === 'icehockey_nhl' || sportKey === 'baseball_mlb') ? 0.5 : 1.0;

    const americanToImpliedProb = (odds: number): number | null => {
      if (!Number.isFinite(odds) || odds === 0) return null;
      if (odds <= -100) return Math.abs(odds) / (Math.abs(odds) + 100);
      if (odds >= 100) return 100 / (odds + 100);
      return null;
    };
    const toCentScale = (ml: number): number => (ml < 0 ? ml + 100 : ml - 100);

    const spreadDeltaHome =
      openResolved && currResolved && 'home' in openResolved && 'home' in currResolved
        ? Number((currResolved.home - openResolved.home).toFixed(2))
        : (typeof delta === 'number' && isSpreadPrimary ? delta : null);

    const openTotalNum = toNum(openTotal);
    const currTotalNum = toNum(currTotal);
    const totalDeltaVal = openTotalNum !== null && currTotalNum !== null
      ? Number((currTotalNum - openTotalNum).toFixed(2))
      : null;

    const openMlHomeNum = toNum(openMlHome);
    const currMlHomeNum = toNum(currMlHome);
    const openMlAwayNum = toNum(openMlAway);
    const currMlAwayNum = toNum(currMlAway);

    const crossesNflKeyNumber = (): boolean => {
      if (sportKey !== 'americanfootball_nfl' || !openResolved || !currResolved || !('home' in openResolved) || !('home' in currResolved)) {
        return false;
      }
      const a = Math.abs(openResolved.home);
      const b = Math.abs(currResolved.home);
      if (Math.abs(a - b) < 0.5) return false;
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      return (lo <= 3 && hi >= 3 && (a === 3 || b === 3 || (lo < 3 && hi > 3))) ||
        (lo <= 7 && hi >= 7 && (a === 7 || b === 7 || (lo < 7 && hi > 7)));
    };

    const detectSpreadSteam = (): string | null => {
      if (spreadDeltaHome === null) return null;
      const absMove = Math.abs(spreadDeltaHome);
      const qualifies = absMove >= spreadThreshold || (absMove >= 0.5 && (crossesNflKeyNumber() || sportKey === 'icehockey_nhl' || sportKey === 'baseball_mlb'));
      if (!qualifies) return null;
      const pts = absMove.toFixed(1);
      const ptUnit = pts === '1.0' ? 'pt' : 'pts';
      if (openResolved && currResolved && 'home' in openResolved && 'home' in currResolved) {
        const homeRange = `${fmtSigned(openResolved.home)} -> ${fmtSigned(currResolved.home)}`;
        const awayRange = `${fmtSigned(openResolved.away)} -> ${fmtSigned(currResolved.away)}`;
        if (spreadDeltaHome < 0) {
          return `TOWARD home ${homeLabel} (${homeRange}, ${pts} ${ptUnit}) | AGAINST away ${awayLabel} (${awayRange})`;
        }
        return `TOWARD away ${awayLabel} (${awayRange}, ${pts} ${ptUnit}) | AGAINST home ${homeLabel} (${homeRange})`;
      }
      if (spreadDeltaHome < 0) {
        return `TOWARD home ${homeLabel} (${pts} ${ptUnit}) | AGAINST away ${awayLabel}`;
      }
      return `TOWARD away ${awayLabel} (${pts} ${ptUnit}) | AGAINST home ${homeLabel}`;
    };

    const detectMlSteam = (): { text: string; impShiftAbs: number } | null => {
      const useHome = openMlHomeNum !== null && currMlHomeNum !== null && openMlHomeNum !== currMlHomeNum;
      const useAway = openMlAwayNum !== null && currMlAwayNum !== null && openMlAwayNum !== currMlAwayNum;
      if (!useHome && !useAway) return null;

      let homeImpShiftPct = 0;
      let awayImpShiftPct = 0;
      let inMidBand = false;
      let centShift = 0;
      if (useHome && openMlHomeNum !== null && currMlHomeNum !== null) {
        const pOpen = americanToImpliedProb(openMlHomeNum);
        const pCurr = americanToImpliedProb(currMlHomeNum);
        if (pOpen !== null && pCurr !== null) {
          homeImpShiftPct = (pCurr - pOpen) * 100;
        }
        inMidBand = Math.abs(openMlHomeNum) <= 150 && Math.abs(currMlHomeNum) <= 150;
        centShift = Math.max(centShift, Math.abs(toCentScale(currMlHomeNum) - toCentScale(openMlHomeNum)));
      }
      if (useAway && openMlAwayNum !== null && currMlAwayNum !== null) {
        const pOpen = americanToImpliedProb(openMlAwayNum);
        const pCurr = americanToImpliedProb(currMlAwayNum);
        if (pOpen !== null && pCurr !== null) {
          awayImpShiftPct = (pCurr - pOpen) * 100;
        }
        inMidBand = inMidBand || (Math.abs(openMlAwayNum) <= 150 && Math.abs(currMlAwayNum) <= 150);
        centShift = Math.max(centShift, Math.abs(toCentScale(currMlAwayNum) - toCentScale(openMlAwayNum)));
      }

      const impShiftPct =
        useHome && (!useAway || Math.abs(homeImpShiftPct) >= Math.abs(awayImpShiftPct))
          ? homeImpShiftPct
          : -awayImpShiftPct;
      const impShiftAbs = Math.abs(impShiftPct);

      if (impShiftAbs < 2.5 && !(inMidBand && centShift >= 15)) {
        return null;
      }
      const impAbs = impShiftAbs.toFixed(1);
      const isHomeFavoredMove =
        impShiftPct > 0 ||
        (useHome && !useAway && openMlHomeNum !== null && currMlHomeNum !== null && toCentScale(currMlHomeNum) < toCentScale(openMlHomeNum));
      if (isHomeFavoredMove) {
        const toward = openMlHomeNum !== null && currMlHomeNum !== null
          ? `TOWARD home ${homeLabel} ML (${fmtOddsOrLine(openMlHomeNum)} -> ${fmtOddsOrLine(currMlHomeNum)}, +${impAbs}pp implied)`
          : `TOWARD home ${homeLabel} ML (+${impAbs}pp implied)`;
        const against = openMlAwayNum !== null && currMlAwayNum !== null
          ? `AGAINST away ${awayLabel} ML (${fmtOddsOrLine(openMlAwayNum)} -> ${fmtOddsOrLine(currMlAwayNum)})`
          : `AGAINST away ${awayLabel} ML`;
        return { text: `${toward} | ${against}`, impShiftAbs };
      }
      const toward = openMlAwayNum !== null && currMlAwayNum !== null
        ? `TOWARD away ${awayLabel} ML (${fmtOddsOrLine(openMlAwayNum)} -> ${fmtOddsOrLine(currMlAwayNum)}, +${impAbs}pp implied)`
        : openMlHomeNum !== null && currMlHomeNum !== null
          ? `TOWARD away ${awayLabel} ML (home ${fmtOddsOrLine(openMlHomeNum)} -> ${fmtOddsOrLine(currMlHomeNum)}, +${impAbs}pp implied)`
          : `TOWARD away ${awayLabel} ML (+${impAbs}pp implied)`;
      const against = openMlHomeNum !== null && currMlHomeNum !== null
        ? `AGAINST home ${homeLabel} ML (${fmtOddsOrLine(openMlHomeNum)} -> ${fmtOddsOrLine(currMlHomeNum)})`
        : `AGAINST home ${homeLabel} ML`;
      return { text: `${toward} | ${against}`, impShiftAbs };
    };

    const detectTotalSteam = (): string | null => {
      if (totalDeltaVal === null || Math.abs(totalDeltaVal) < totalThreshold) return null;
      const side = totalDeltaVal > 0 ? 'Over' : 'Under';
      const signed = totalDeltaVal > 0 ? `+${totalDeltaVal.toFixed(1)}` : totalDeltaVal.toFixed(1);
      return `TOWARD ${side} (${openTotalNum} -> ${currTotalNum}, ${signed} pts)`;
    };

    const spreadSteamText = detectSpreadSteam();
    const mlSteamObj = detectMlSteam();
    const totalSteamText = detectTotalSteam();

    // P0-3: Compute side steam (spread or ML) and total steam independently.
    // Whenever BOTH move, emit both on the Steam: line instead of letting one hide the other.
    let sideSteamText: string | null = null;
    let sideSteamKind: 'spread' | 'ml' | null = null;
    if (isMlRequested) {
      if (mlSteamObj) { sideSteamText = mlSteamObj.text; sideSteamKind = 'ml'; }
      else if (spreadSteamText) { sideSteamText = spreadSteamText; sideSteamKind = 'spread'; }
    } else {
      if (spreadSteamText) { sideSteamText = spreadSteamText; sideSteamKind = 'spread'; }
      else if (mlSteamObj) { sideSteamText = mlSteamObj.text; sideSteamKind = 'ml'; }
    }

    let orderedSteam: string | null = null;
    let activeSteamKind: 'spread' | 'ml' | 'total' | null = null;
    if (sideSteamText && totalSteamText) {
      orderedSteam = isTotalRequested
        ? `Total ${totalSteamText} | Side ${sideSteamText}`
        : `Side ${sideSteamText} | Total ${totalSteamText}`;
      activeSteamKind = sideSteamKind;
    } else if (sideSteamText) {
      orderedSteam = sideSteamText;
      activeSteamKind = sideSteamKind;
    } else if (totalSteamText) {
      orderedSteam = totalSteamText;
      activeSteamKind = 'total';
    }

    const steamMag = d.steam_magnitude ?? (typeof delta === 'number' ? Math.abs(delta) : 'N/A');
    const steamDisplay = orderedSteam
      ? orderedSteam
      : explicitNonNeutralSteam
        ? `${explicitNonNeutralSteam}${typeof steamMag === 'number' ? ` (${steamMag} pts)` : ''}`
        : `neutral${typeof steamMag === 'number' ? ` (${steamMag} pts)` : ''}`;

    const distinctBooksFromSnaps = new Set(
      lineSnapshots
        .map((s: any) => String(s?.book ?? '').trim().toLowerCase())
        .filter(Boolean)
    );
    const booksTrackedRaw = toNum(d.books_tracked ?? d.distinct_books);
    const booksTracked = Math.max(
      booksTrackedRaw !== null
        ? booksTrackedRaw
        : (distinctBooksFromSnaps.size > 0 ? distinctBooksFromSnaps.size : 1),
      consensusBookTotal,
      1
    );
    const rawBook = String(d.book ?? '').trim().toLowerCase();
    // The RPC may already send a "Divergence: ..." label; keep one label in the summary.
    const rawDivergence = typeof (d.cross_book_divergence || d.divergence) === 'string'
      ? String(d.cross_book_divergence || d.divergence).trim()
      : '';
    const cleanedDivergence = rawDivergence.replace(/^divergence:\s*/i, '');
    const explicitDivergenceText =
      cleanedDivergence !== '' && !/^none$/i.test(cleanedDivergence)
        ? cleanedDivergence
        : null;
    // A stored multi-book consensus outranks an RPC default of single_book.
    const explicitIsSingleBook =
      Boolean(explicitDivergenceText) && /^single_book$/i.test(explicitDivergenceText || '');
    const explicitDivergence =
      explicitDivergenceText && !(explicitIsSingleBook && consensusBookTotal >= 2)
        ? explicitDivergenceText
        : null;
    const isSingleBook =
      booksTracked < 2 ||
      (rawBook === 'fanduel' && distinctBooksFromSnaps.size < 2 && consensusBookTotal < 2);
    const divergence = explicitDivergence ?? (isSingleBook ? 'single_book' : 'none');

    const isNbaOrNfl =
      sportKey === 'basketball_nba' ||
      sportKey === 'americanfootball_nfl' ||
      /^(?:nba|nfl)-/i.test(gameId);
    const isExtendedSingleBookSpread =
      isSingleBook &&
      activeSteamKind === 'spread' &&
      isNbaOrNfl &&
      spreadDeltaHome !== null &&
      Math.abs(spreadDeltaHome) >= 2.0;
    const isExtendedSingleBookMl =
      isSingleBook &&
      activeSteamKind === 'ml' &&
      mlSteamObj !== null &&
      mlSteamObj.impShiftAbs >= 5.0;
    const extendedMoveTag =
      isExtendedSingleBookSpread || isExtendedSingleBookMl
        ? ' [extended_move: verify remaining value]'
        : '';

    const deltaSuffix = typeof delta === 'number' ? ` | Delta: ${delta}` : '';
    const summaryLines = [
      summaryHeader,
      `Open: ${openDisplay}${openPriceSuffix} -> Current: ${currDisplay}${currPriceSuffix}${deltaSuffix}${lineFreshness}`
    ];
    if (extraMarketParts.length > 0) {
      summaryLines.push(extraMarketParts.join(' | '));
    }
    summaryLines.push(`Steam: ${steamDisplay} | Divergence: ${divergence}${extendedMoveTag}`);
    if (consensusDisplay) summaryLines.push(consensusDisplay);

    return {
      success: true,
      game_id: gameId,
      market_type: marketType,
      markets_covered: marketsCovered,
      consensus_meta: consensusMeta,
      consensus_snapshot_at: consensusSnapshotAt,
      consensus_stale: consensusMeta ? consensusStale : null,
      line_snapshot_at: lineSnapshotAt,
      line_stale: lineSnapshotAt ? lineStale : null,
      data: d,
      summary: summaryLines.join('\n')
    };
  }
};
