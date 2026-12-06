/**
 * Team abbreviation normalisation for sports tool inputs.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */

type ShortSportKey = 'nba' | 'nfl' | 'nhl' | 'mlb' | 'wnba' | 'ncaaf' | 'ncaab';

const SPORT_SCOPED_TEAM_ABBR_ALIASES: Readonly<Record<ShortSportKey, Readonly<Record<string, string>>>> = {
  nba: {
    NO: 'NOP',
    NOP: 'NOP',
    NY: 'NYK',
    NYK: 'NYK',
    GS: 'GSW',
    GSW: 'GSW',
    SA: 'SAS',
    SAS: 'SAS',
    UTAH: 'UTA',
    UTH: 'UTA',
    UTA: 'UTA',
    WSH: 'WAS',
    WAS: 'WAS',
    PHO: 'PHX',
    PHX: 'PHX',
    BK: 'BKN',
    BRK: 'BKN',
    BKN: 'BKN',
    CHO: 'CHA',
    CHA: 'CHA',
  },
  nfl: {
    NO: 'NO',
    NOR: 'NO',
    NOP: 'NO',
    TB: 'TB',
    TAM: 'TB',
    TBL: 'TB',
    SF: 'SF',
    SFO: 'SF',
    KC: 'KC',
    KAN: 'KC',
    GB: 'GB',
    GNB: 'GB',
    NE: 'NE',
    NWE: 'NE',
    LV: 'LV',
    LVR: 'LV',
    JAC: 'JAX',
    JAX: 'JAX',
    WSH: 'WAS',
    WAS: 'WAS',
    LA: 'LAR',
    LAK: 'LA',
  },
  nhl: {
    TB: 'TBL',
    TBL: 'TBL',
    SJ: 'SJS',
    SJS: 'SJS',
    LA: 'LAK',
    LAK: 'LAK',
    NJ: 'NJD',
    NJD: 'NJD',
    MON: 'MTL',
    MTL: 'MTL',
    UTAH: 'UTA',
    UTH: 'UTA',
    UTA: 'UTA',
    WSH: 'WSH',
    WAS: 'WSH',
  },
  mlb: {
    CWS: 'CHW',
    CHW: 'CHW',
    AZ: 'ARI',
    ARI: 'ARI',
    KC: 'KCR',
    KCR: 'KCR',
    SD: 'SDP',
    SDP: 'SDP',
    SF: 'SFG',
    SFG: 'SFG',
    TB: 'TBR',
    TBR: 'TBR',
  },
  wnba: {},
  ncaaf: {},
  ncaab: {},
};

const FALLBACK_TEAM_ABBR_ALIASES: Readonly<Record<string, string>> = {
  GS: 'GSW',
  SA: 'SAS',
  UTAH: 'UTA',
  UTH: 'UTA',
  GNB: 'GB',
  KAN: 'KC',
  NWE: 'NE',
  SFO: 'SF',
  JAC: 'JAX',
  LVR: 'LV',
  BK: 'BKN',
  BRK: 'BKN',
  CHO: 'CHA',
  PHO: 'PHX',
};

function inferShortSportFromHint(sportOrGameId?: string): ShortSportKey | null {
  const raw = String(sportOrGameId || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'nba' || raw === 'basketball_nba' || raw.startsWith('nba-')) return 'nba';
  if (raw === 'nfl' || raw === 'americanfootball_nfl' || raw.startsWith('nfl-')) return 'nfl';
  if (raw === 'nhl' || raw === 'icehockey_nhl' || raw.startsWith('nhl-')) return 'nhl';
  if (raw === 'mlb' || raw === 'baseball_mlb' || raw.startsWith('mlb-')) return 'mlb';
  if (raw === 'wnba' || raw === 'basketball_wnba' || raw.startsWith('wnba-')) return 'wnba';
  if (raw.includes('ncaaf') || raw.includes('college-football')) return 'ncaaf';
  if (raw.includes('ncaab') || raw.includes('college-basketball')) return 'ncaab';
  return null;
}

/**
 * Normalizes team abbreviations strictly within their sport context so cross-sport
 * collisions (e.g. NFL New Orleans 'NO' vs NBA 'NOP', NFL 'TB' vs NHL 'TBL') never leak.
 */
export function normalizeSportTeamAbbr(rawAbbr: string, sportOrGameId?: string): string {
  const trimmed = String(rawAbbr || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return trimmed;
  if (trimmed === 'Home' || trimmed === 'Away' || trimmed === 'Unknown' || trimmed === 'N/A') {
    return trimmed;
  }
  const upper = trimmed.toUpperCase();
  const sport = inferShortSportFromHint(sportOrGameId);
  const map = sport ? SPORT_SCOPED_TEAM_ABBR_ALIASES[sport] : FALLBACK_TEAM_ABBR_ALIASES;
  if (map && map[upper]) return map[upper];
  return upper;
}
