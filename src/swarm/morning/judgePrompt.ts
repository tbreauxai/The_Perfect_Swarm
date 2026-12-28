import type { MorningArgument, MorningJudgeOutput, SlateGame } from './types.ts';
import { parseDeriveAndValidateJudgmentV2, type JudgmentV2, type JudgmentV2Result } from './judgment.ts';
import { REGISTRY_IDS } from './factorIds.ts';
import { getRoleToolNames } from '../engine/seatToolLoop.ts';

/**
 * Builds a single-line columnar representation for a slate game.
 */
export function formatGameToColumnar(game: SlateGame): string {
  const weatherStr = game.weatherSnapshot?.displayValue 
    ? `${game.weatherSnapshot.temperature ?? ''}F ${game.weatherSnapshot.displayValue}`
    : 'Dome/Indoor/N/A';
  const oddsStr = game.oddsSnapshot?.details || (game.oddsSnapshot?.spread != null ? `Spread ${game.oddsSnapshot.spread}` : 'No Lines');
  return `#GAME:EVENT_ID|SPORT|MATCHUP|COMMENCE|WEATHER|POSTED_ODDS\n${game.eventId}|${game.sport}|${game.awayTeam} @ ${game.homeTeam}|${game.commenceTime}|${weatherStr}|${oddsStr}`;
}

/**
 * Lean debater/proposer task prompt containing the game board, matchup, and baseline.
 * Does NOT contain the JSON pick schema contract (which is only needed by the GodView Compiler / manager).
 */
export function buildProposerPrompt(game: SlateGame): string {
  const weatherStr = game.weatherSnapshot?.displayValue 
    ? `${game.weatherSnapshot.temperature ?? ''}°F, ${game.weatherSnapshot.displayValue}` 
    : 'Indoor/Dome/Standard';
  const oddsStr = game.oddsSnapshot?.details || (game.oddsSnapshot?.spread != null ? `Spread ${game.oddsSnapshot.spread}, Total ${game.oddsSnapshot.overUnder ?? 'N/A'}` : 'No Lines Posted');

  return `EVENT: ${game.awayTeam} @ ${game.homeTeam}
SPORT: ${game.sport}
COMMENCE: ${game.commenceTime}
WEATHER: ${weatherStr}
POSTED BOARD: ${oddsStr}

Analyze this matchup thoroughly. Evaluate team strengths, injuries, market movement, and tempo to assess fair lines, spread, total, and win probability from your specialist perspective.`;
}

/**
 * Judgment v2 (JUDGMENT_SCHEMA_V2): same board, but proposers project the score; no probabilities or fair lines.
 */
export function buildProposerPromptV2(game: SlateGame): string {
  return buildProposerPrompt(game).replace(
    'to assess fair lines, spread, total, and win probability from your specialist perspective.',
    'to project the final margin (home minus away) and the game total from your specialist perspective.'
  );
}

export interface MorningSeatBriefOptions {
  v2?: boolean;
  factors?: boolean;
}

function morningSeatOutputContract(opts: MorningSeatBriefOptions): string {
  if (!opts.v2) {
    return 'JSON only, no markdown: {"side":"home"|"away"|"pass","winProbHome":0.01-0.99,"fairSpread":<home perspective>,"fairTotal":<number|null>,"totalLean":"over"|"under"|"none","summary":"...","insights":["..."],"anomalies":["..."]}. fairSpread negative = home favored.';
  }
  const factorPart = opts.factors
    ? ` Optional "factors": up to 4 {"id":"<registry id>","evidence":{"kind":"espn_field"|"url","ref":"..."}}; ids: ${REGISTRY_IDS.join(',')}.`
    : '';
  return `JSON only, no markdown: {"side":"home"|"away"|"pass","projMargin":<home minus away>,"projTotal":<number>,"totalLean":"over"|"under"|"pass","confidence":0-1,"reasons":["... 1-3"],"summary":"...","insights":["..."],"anomalies":["..."]}. side: home if projMargin >= 0.5, away if <= -0.5, else pass. No probabilities, fair lines, odds or stakes.${factorPart}`;
}

/**
 * AG3: deterministic role brief for a morning proposer seat. Sourced from the seat
 * tool map (getRoleToolNames), the supplied game/pregame context fields, and the
 * morning judgment contract. No LLM call builds this text.
 */
export function buildMorningSeatBrief(
  role: 'Quant Proposer' | 'Market Proposer',
  opts: MorningSeatBriefOptions = {}
): string {
  const output = morningSeatOutputContract(opts);
  if (role === 'Quant Proposer') {
    const tools = getRoleToolNames('Quant Proposer').join(', ');
    return `ROLE: Quant Proposer (seat a1) for the DuelOdds morning judge.
LOOK FOR: season and L5 form, net margin, home/away splits, player prop splits, rest/travel and schedule spots, and asymmetric roster health.
EVIDENCE YOU MUST USE: ${tools} tool results, supplied Injury evidence (Health Balance), the POSTED BOARD, and Team Calibration History. Use only tool or supplied facts; never invent a number, injury, or line.
DO NOT REPEAT: Do not restate, lead with, or copy the Market Proposer's steam, line-movement, or price-value case. Market movement may only confirm or contradict your fundamentals read. Give your own evidence even if both seats pick the same side.
OUTPUT MUST CONTAIN: ${output}
COMMON RULES: Never claim a health edge when Health Balance is symmetric (0 OUT, 0 Q) or uncertain_questionable; confirmed OUTs are priced in. Never flip a team or spread sign.`;
  }
  const tools = getRoleToolNames('Market Proposer').join(', ');
  return `ROLE: Market Proposer (seat a2) for the DuelOdds morning judge.
LOOK FOR: spread, total, and moneyline movement; steam direction and strength; book divergence; stale lines; whether posted price is ahead of or behind the move.
EVIDENCE YOU MUST USE: ${tools} tool results, the POSTED BOARD, and supplied Line Movement (Signal=home_steam|away_steam|neutral) and Team Calibration History. Read Steam and line deltas literally; use Injury evidence only to explain a move. Steam: neutral (0 pts) and Divergence: single_book are valid; never call market data missing when the tool returned data. Use only provided facts; never invent a number, injury, or line.
DO NOT REPEAT: Do not restate or copy the Quant Proposer's form, splits, net-margin, or roster-health case. Fundamentals may only confirm or contradict your market read. Give your own evidence even if both pick the same side.
OUTPUT MUST CONTAIN: ${output}
COMMON RULES: Never claim a health edge when Health Balance is uncertain_questionable. Never flip a team or spread sign.`;
}

/** System prompt overrides for the two morning proposer seats (keyed by id and role). */
export function morningSeatSystemPrompts(opts: MorningSeatBriefOptions = {}): Record<string, string> {
  const quant = buildMorningSeatBrief('Quant Proposer', opts);
  const market = buildMorningSeatBrief('Market Proposer', opts);
  return {
    a1: quant,
    'Quant Proposer': quant,
    a2: market,
    'Market Proposer': market
  };
}

/**
 * Clean judge prompt matching DuelOdds buildJudgePrompt.
 * Raw game data only; no prior verdict.
 */
export function buildJudgePrompt(
  game: SlateGame,
  transcriptA: string = '',
  transcriptB: string = '',
  criticReport: string = ''
): string {
  const weatherStr = game.weatherSnapshot?.displayValue 
    ? `${game.weatherSnapshot.temperature ?? ''}°F, ${game.weatherSnapshot.displayValue}` 
    : 'Indoor/Dome/Standard';

  return `You are the Morning Swarm Judge (GodView Compiler) for DuelOdds.
You must synthesize the full debate for ${game.awayTeam} @ ${game.homeTeam} (${game.sport}) and determine fair lines and win probabilities.

EVENT: ${game.awayTeam} @ ${game.homeTeam}
SPORT: ${game.sport}
COMMENCE: ${game.commenceTime}
WEATHER: ${weatherStr}

--- DEBATER A (Home + Over Case) ---
${transcriptA}

--- DEBATER B (Away + Under Case) ---
${transcriptB}

--- RISK CRITIC REPORT ---
${criticReport}

OUTPUT REQUIREMENT:
Output STRICT JSON ONLY. Do NOT wrap in markdown codeblocks (no \`\`\`json). Output a single raw JSON object matching this exact schema:

{
  "likelyWinner": "${game.homeTeam} or ${game.awayTeam}",
  "winProbHome": 0.55,
  "winProbAway": 0.45,
  "fairSpread": -3.5,
  "fairTotal": null,
  "totalLean": "over",
  "arguments": [
    {
      "claim": "Brief description of key claim that survived critic review",
      "advocate": "quant",
      "weight": "high",
      "supportingData": "Specific metric or injury evidence"
    }
  ],
  "invalidationConditions": [
    "Condition that would immediately nullify this judgment (e.g. key player scratch)"
  ],
  "dataAsOf": "${new Date().toISOString()}"
}

STRICT CONVENTIONS:
1. "fairSpread": MUST be from the HOME perspective (${game.homeTeam}).
   - Negative means HOME is favored (e.g., -4.5 means ${game.homeTeam} favored by 4.5).
   - Positive means AWAY is favored (e.g., +3.5 means ${game.awayTeam} favored by 3.5).
2. "winProbHome" and "winProbAway": Clamped between 0.01 and 0.99, summing to 1.00.
3. "fairTotal": Must be a realistic game total appropriate to this sport (e.g. NFL: 30-65, NCAAF: 30-80, NBA: 190-260, NCAAB: 110-180, MLB: 5-14, NHL: 4-8) or null if unable to estimate.
4. "totalLean": Must be strictly "over", "under", or "none".
5. "likelyWinner": Must strictly equal "${game.homeTeam}" or "${game.awayTeam}".
6. Do NOT output any explanatory text before or after the JSON.`;
}

/**
 * Judgment v2 manager contract (JUDGMENT_SCHEMA_V2). Code derives probabilities, fair lines and EV.
 * Keep it no longer than JUDGE_MANAGER_INSTRUCTION (Groq 7,000 TPM floor limiter in morningCacheBypass).
 */
export const JUDGE_MANAGER_INSTRUCTION_V2 = `You are the Morning Swarm Judge (GodView Compiler) for DuelOdds.
Synthesize the debate into a score projection. Code computes probabilities, fair lines and EV.
Output STRICT JSON ONLY, no markdown, one raw object with these keys:
{
  "side": "home",
  "projMargin": 3.5,
  "projTotal": 47.5,
  "totalLean": "over",
  "confidence": 0.6,
  "reasons": ["Key claim that survived critic review"]
}
RULES:
1. "projMargin": projected home score minus away score. Positive = home wins.
2. "side": "home", "away", or "pass". Code derives it from projMargin and the posted spread.
3. "projTotal": projected combined score, realistic for the sport.
4. "totalLean": "over", "under", or "pass". Code derives it from projTotal and the posted total.
5. "confidence": 0 to 1. "reasons": 1 to 3 strings, max 140 chars each.
6. No other keys: no probabilities, fair lines, odds, EV or stakes.`;

/**
 * JUDGMENT_FACTORS (default off, needs JUDGMENT_SCHEMA_V2): the v2 contract plus an optional "factors" list.
 * The judge names registry ids and cites the field; code (DuelOdds) derives sign and size. Ids: factorIds.ts.
 */
export const JUDGE_MANAGER_INSTRUCTION_V2_FACTORS = JUDGE_MANAGER_INSTRUCTION_V2.replace(
  '6. No other keys:',
  `6. Optional "factors": up to 4 of {"id","evidence":{"kind":"espn_field"|"url","ref"}} for facts in the game data. ids: ${REGISTRY_IDS.join(',')}. No sizes.

7. No other keys:`
);

export const JUDGE_MANAGER_INSTRUCTION = `You are the Morning Swarm Judge (GodView Compiler) for DuelOdds.
Synthesize the debate into fair lines and win probabilities.
Output STRICT JSON ONLY: one raw object, no markdown, no text outside the JSON, matching this exact schema:
{
  "likelyWinner": "<Home Team> or <Away Team>",
  "winProbHome": 0.55,
  "winProbAway": 0.45,
  "fairSpread": -3.5,
  "fairTotal": null,
  "totalLean": "over",
  "arguments": [
    {
      "claim": "Key claim that survived critic review",
      "advocate": "quant",
      "weight": "high",
      "supportingData": "Evidence"
    }
  ],
  "invalidationConditions": [
    "Condition that would immediately nullify this judgment"
  ],
  "dataAsOf": "${new Date().toISOString()}"
}
RULES:
1. "fairSpread": HOME perspective; negative = HOME favored, positive = AWAY favored. Never flip a team or spread sign.
2. "winProbHome" and "winProbAway": numbers 0.01-0.99, summing to 1.00.
3. "fairTotal": realistic sport total (NFL 30-65, NCAAF 30-80, NBA 190-260, NCAAB 110-180, WNBA 130-190, MLB 5-14, NCAA baseball 5-18, NHL 4-8) or null.
4. "totalLean": "over", "under", or "none".
5. "likelyWinner": either team's name.`;

/**
 * Normalizes a team name for comparison.
 */
export function normalizeTeamName(name: string): string {
  return (name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Compares two team names for loose equality.
 */
export function areTeamsEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const normA = normalizeTeamName(a);
  const normB = normalizeTeamName(b);
  if (normA === normB) return true;
  return normA.length > 2 && (normA.includes(normB) || normB.includes(normA));
}

/**
 * Helper to extract candidate judge JSON object from objects, results, judgments, or strings.
 */
function extractCandidateObject(raw: unknown): any {
  if (!raw) return null;

  // 1. Direct object inspection
  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as Record<string, any>;

    // Direct match if winProbHome / fairSpread exist on this object
    if ((obj.winProbHome !== undefined || obj.win_prob_home !== undefined) &&
        (obj.fairSpread !== undefined || obj.fair_spread !== undefined)) {
      return obj;
    }

    // Check obj.judgment
    if (obj.judgment && typeof obj.judgment === 'object') {
      const nested = extractCandidateObject(obj.judgment);
      if (nested) return nested;
    }

    // Check obj.result
    if (obj.result && typeof obj.result === 'object') {
      const nested = extractCandidateObject(obj.result);
      if (nested) return nested;
    }

    // Check obj.finalAnalysis
    if (obj.finalAnalysis && typeof obj.finalAnalysis === 'object') {
      const nested = extractCandidateObject(obj.finalAnalysis);
      if (nested) return nested;
    }

    // If components exist (e.g. Generative UI ManagerResponse)
    if (Array.isArray(obj.components)) {
      for (const comp of obj.components) {
        if (comp?.props) {
          if (Array.isArray(comp.props.insights)) {
            for (const ins of comp.props.insights) {
              const msg = typeof ins === 'string' ? ins : ins?.message;
              if (typeof msg === 'string') {
                const parsedFromMsg = extractCandidateFromString(msg);
                if (parsedFromMsg) return parsedFromMsg;
              }
            }
          }
          if (typeof comp.props.value === 'string') {
            const parsedVal = extractCandidateFromString(comp.props.value);
            if (parsedVal) return parsedVal;
          }
        }
      }
    }

    // Check obj.summary
    if (typeof obj.summary === 'string') {
      const parsedFromSummary = extractCandidateFromString(obj.summary);
      if (parsedFromSummary) return parsedFromSummary;
    }

    // If obj has string property judgment or result
    if (typeof obj.judgment === 'string') {
      const parsedStr = extractCandidateFromString(obj.judgment);
      if (parsedStr) return parsedStr;
    }
    if (typeof obj.result === 'string') {
      const parsedStr = extractCandidateFromString(obj.result);
      if (parsedStr) return parsedStr;
    }
    if (typeof obj.finalAnalysis === 'string') {
      const parsedStr = extractCandidateFromString(obj.finalAnalysis);
      if (parsedStr) return parsedStr;
    }
  }

  // 2. String inspection
  if (typeof raw === 'string') {
    return extractCandidateFromString(raw);
  }

  return null;
}

function extractCandidateFromString(str: string): any {
  if (!str || typeof str !== 'string') return null;

  // Check fenced code block ```json ... ```
  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced && fenced[1]) {
    try {
      const parsed = JSON.parse(fenced[1]);
      if (parsed && typeof parsed === 'object') {
        const nested = extractCandidateObject(parsed);
        if (nested) return nested;
      }
    } catch {
      // continue
    }
  }

  // Direct JSON parse
  try {
    const direct = JSON.parse(str);
    if (direct && typeof direct === 'object') {
      const nested = extractCandidateObject(direct);
      if (nested) return nested;
    }
  } catch {
    // continue
  }

  // Match largest { ... } substring
  const bracketMatch = str.match(/\{[\s\S]*\}/);
  if (bracketMatch) {
    try {
      const parsed = JSON.parse(bracketMatch[0]);
      if (parsed && typeof parsed === 'object') {
        const nested = extractCandidateObject(parsed);
        if (nested) return nested;
      }
    } catch {
      // continue
    }
  }

  return null;
}

/**
 * Livetest 2026-10-24 bug 1: per-sport total ranges (same numbers as DuelOdds src/utils/meritVerdict.ts SPORT_TOTAL_SANITY_RANGES).
 */
export const JUDGE_TOTAL_RANGES: Record<string, { min: number; max: number }> = {
  americanfootball_nfl: { min: 30, max: 65 },
  americanfootball_ncaaf: { min: 30, max: 80 },
  basketball_nba: { min: 190, max: 260 },
  basketball_ncaab: { min: 110, max: 180 },
  basketball_wnba: { min: 130, max: 190 },
  baseball_mlb: { min: 5, max: 14 },
  baseball_ncaa: { min: 5, max: 18 },
  icehockey_nhl: { min: 4, max: 8 },
};

/** Max |fair - market| before a judgment is rejected (same caps as DuelOdds MODEL_DISAGREEMENT_CAPS). */
export const JUDGE_MARKET_CAPS = { spread: 10, total: 12 };

/** Posted market lines for the cross-check. spread is HOME perspective (negative = home favored), like fairSpread. */
export type JudgeMarketLines = { spread?: number | null; total?: number | null } | null | undefined;

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Cross-checks a judgment's fields against each other, the sport and the market.
 * Returns the reason it must be rejected, or null when it is coherent.
 * - sign(fairSpread) (home perspective) must agree with winProbHome (> 0.5 = home favored) and with an explicitly named winner;
 * - |fairSpread - market spread| <= 10;
 * - fairTotal (when given) inside the sport's range and |fairTotal - market total| <= 12.
 */
export function crossCheckJudgeOutput(
  judgment: { winProbHome: number; fairSpread: number; fairTotal: number | null; namedWinner: 'home' | 'away' | null },
  sportKey?: string,
  market?: JudgeMarketLines
): string | null {
  const { winProbHome, fairSpread, fairTotal, namedWinner } = judgment;
  if (winProbHome > 0.5 && fairSpread > 0) {
    return `fairSpread ${fairSpread} favors the away team but winProbHome is ${winProbHome}`;
  }
  if (winProbHome < 0.5 && fairSpread < 0) {
    return `fairSpread ${fairSpread} favors the home team but winProbHome is ${winProbHome}`;
  }
  if (namedWinner === 'home' && winProbHome < 0.5) {
    return `likelyWinner is the home team but winProbHome is ${winProbHome}`;
  }
  if (namedWinner === 'away' && winProbHome > 0.5) {
    return `likelyWinner is the away team but winProbHome is ${winProbHome}`;
  }
  const marketSpread = finiteOrNull(market?.spread);
  if (marketSpread !== null && Math.abs(fairSpread - marketSpread) > JUDGE_MARKET_CAPS.spread) {
    return `fairSpread ${fairSpread} is ${Math.abs(fairSpread - marketSpread)} from the market ${marketSpread} (cap ${JUDGE_MARKET_CAPS.spread})`;
  }
  if (fairTotal !== null) {
    const range = sportKey ? JUDGE_TOTAL_RANGES[sportKey.toLowerCase().trim()] : undefined;
    if (range && (fairTotal < range.min || fairTotal > range.max)) {
      return `fairTotal ${fairTotal} is outside the ${sportKey} range ${range.min}-${range.max}`;
    }
    const marketTotal = finiteOrNull(market?.total);
    if (marketTotal !== null && Math.abs(fairTotal - marketTotal) > JUDGE_MARKET_CAPS.total) {
      return `fairTotal ${fairTotal} is ${Math.abs(fairTotal - marketTotal)} from the market ${marketTotal} (cap ${JUDGE_MARKET_CAPS.total})`;
    }
  }
  return null;
}

export interface MorningJudgeParseResult {
  output: MorningJudgeOutput | null;
  error: string | null;
}

/**
 * Safely parses and validates the judge output from the Swarm analysis.
 * Strict validation: never defaults missing probabilities or fair spread to 50%/0.
 * Returns the validation error so the morning judge can retry with that error.
 */
export function parseAndValidateJudgeOutputWithError(
  rawResponse: unknown,
  homeTeam: string,
  awayTeam: string,
  sportKey?: string,
  swarmWorkflowId?: string | null,
  market?: JudgeMarketLines
): MorningJudgeParseResult {
  if (!rawResponse) return { output: null, error: 'no judge output was returned' };

  const parsed = extractCandidateObject(rawResponse);
  if (!parsed || typeof parsed !== 'object') {
    return { output: null, error: 'judge output is not a valid JSON object or is missing winProbHome/fairSpread' };
  }

  // 1. Validate winProbHome: must be present, number, within 0.01 - 0.99
  const rawWinProbHome = parsed.winProbHome ?? parsed.win_prob_home;
  if (rawWinProbHome === undefined || rawWinProbHome === null || rawWinProbHome === '') {
    return { output: null, error: 'missing winProbHome' };
  }
  const winProbHomeNum = typeof rawWinProbHome === 'number' ? rawWinProbHome : Number(rawWinProbHome);
  if (!Number.isFinite(winProbHomeNum) || isNaN(winProbHomeNum) || winProbHomeNum < 0.01 || winProbHomeNum > 0.99) {
    return { output: null, error: 'winProbHome must be a number from 0.01 to 0.99' };
  }

  // 2. Validate fairSpread: must be present, valid finite number
  const rawFairSpread = parsed.fairSpread ?? parsed.fair_spread;
  if (rawFairSpread === undefined || rawFairSpread === null || rawFairSpread === '') {
    return { output: null, error: 'missing fairSpread' };
  }
  const fairSpreadNum = typeof rawFairSpread === 'number' ? rawFairSpread : Number(rawFairSpread);
  if (!Number.isFinite(fairSpreadNum) || isNaN(fairSpreadNum)) {
    return { output: null, error: 'fairSpread must be a finite number' };
  }

  // Win probability normalization & clamping
  let winProbAway = Number(parsed.winProbAway ?? parsed.win_prob_away);
  if (isNaN(winProbAway) || winProbAway <= 0 || winProbAway >= 1) {
    winProbAway = 1 - winProbHomeNum;
  }
  const sum = winProbHomeNum + winProbAway;
  const winProbHome = Math.round((winProbHomeNum / sum) * 1000) / 1000;
  const finalWinProbAway = Math.round((1 - winProbHome) * 1000) / 1000;

  const normHome = homeTeam.trim();
  const normAway = awayTeam.trim();

  // Likely Winner
  let likelyWinner = String(parsed.likelyWinner || parsed.winner || parsed.likely_winner || '').trim();
  let namedWinner: 'home' | 'away' | null = null;
  if (areTeamsEqual(likelyWinner, normHome)) {
    likelyWinner = normHome;
    namedWinner = 'home';
  } else if (areTeamsEqual(likelyWinner, normAway)) {
    likelyWinner = normAway;
    namedWinner = 'away';
  } else {
    // Names neither team (e.g. a verdict copied from another game): keep the probability-based pick, but say so.
    if (likelyWinner) {
      console.warn(`[MorningJudge] likelyWinner "${likelyWinner}" matches neither ${normAway} nor ${normHome}; using the winProbHome side instead.`);
    }
    likelyWinner = winProbHome >= 0.5 ? normHome : normAway;
  }

  // Fair total: null when absent or not a number (the prompt allows null); a numeric total must be > 0 and
  // inside the sport's range (cross-check below), so 135.5 for NCAAF is rejected instead of accepted as "> 0".
  let fairTotal: number | null = null;
  const rawTotal = parsed.fairTotal ?? parsed.fair_total;
  const totalNum = rawTotal == null || rawTotal === "" ? NaN : Number(rawTotal);
  if (Number.isFinite(totalNum)) {
    if (totalNum <= 0) {
      console.warn(
        `[MorningJudge] Rejected judgment for ${normAway} @ ${normHome}: fairTotal ${totalNum} is not positive`,
      );
      return { output: null, error: `fairTotal ${totalNum} is not positive` };
    }
    fairTotal = totalNum;
  }

  // Livetest 2026-10-24 bug 1: cross-check spread / win probability / winner / totals before anything is written
  const rejection = crossCheckJudgeOutput(
    { winProbHome, fairSpread: fairSpreadNum, fairTotal, namedWinner },
    sportKey,
    market,
  );
  if (rejection) {
    console.warn(
      `[MorningJudge] Rejected judgment for ${normAway} @ ${normHome}: ${rejection}`,
    );
    return { output: null, error: rejection };
  }

  // Total lean
  let totalLean: 'over' | 'under' | 'none' = 'none';
  const rawLean = String(parsed.totalLean || parsed.total_lean || '').toLowerCase().trim();
  if (rawLean === 'over' || rawLean === 'under') totalLean = rawLean;

  // Arguments
  const args: MorningArgument[] = [];
  if (Array.isArray(parsed.arguments)) {
    for (const a of parsed.arguments) {
      if (a && typeof a === 'object' && a.claim) {
        args.push({
          claim: String(a.claim).trim(),
          advocate: ['quant', 'market', 'critic', 'judge'].includes(a.advocate) ? a.advocate : 'judge',
          weight: ['high', 'medium', 'low'].includes(a.weight) ? a.weight : 'medium',
          supportingData: a.supportingData ? String(a.supportingData).trim() : undefined
        });
      }
    }
  }

  // Invalidation conditions
  const invalidationConditions: string[] = [];
  const rawInvalidations = parsed.invalidationConditions || parsed.invalidation_conditions;
  if (Array.isArray(rawInvalidations)) {
    for (const c of rawInvalidations) {
      if (typeof c === 'string' && c.trim()) {
        invalidationConditions.push(c.trim());
      }
    }
  }

  const rawDataAsOf = parsed.dataAsOf || parsed.data_as_of;
  const dataAsOf = rawDataAsOf && !isNaN(new Date(rawDataAsOf).getTime())
    ? new Date(rawDataAsOf).toISOString()
    : new Date().toISOString();

  let workflowId: string | null = null;
  if (typeof swarmWorkflowId === 'string' && swarmWorkflowId.trim() && !swarmWorkflowId.trim().startsWith('wf-judgment-')) {
    workflowId = swarmWorkflowId.trim();
  }

  return {
    output: {
      likelyWinner,
      winProbHome,
      winProbAway: finalWinProbAway,
      fairSpread: fairSpreadNum,
      fairTotal,
      totalLean,
      arguments: args,
      invalidationConditions,
      dataAsOf,
      workflowId,
      isExplicit: true
    },
    error: null
  };
}

/** Backwards-compatible wrapper: same validation, returns only the parsed output or null. */
export function parseAndValidateJudgeOutput(
  rawResponse: unknown,
  homeTeam: string,
  awayTeam: string,
  sportKey?: string,
  swarmWorkflowId?: string | null,
  market?: JudgeMarketLines
): MorningJudgeOutput | null {
  return parseAndValidateJudgeOutputWithError(
    rawResponse,
    homeTeam,
    awayTeam,
    sportKey,
    swarmWorkflowId,
    market
  ).output;
}

export type MorningPickSide = 'home' | 'away';

/** True for roles that do not make a side pick (critic, manager, pipeline). */
export function isMorningNonPickingRole(role: string): boolean {
  return /critic|\brisk\b|manager|godview|compiler|synthes|consensus|router|verif/i.test(String(role || ''));
}

/** Maps a side or team label to home/away. Non-moneyline markets return null. */
export function morningSideFromText(value: unknown, homeTeam: string, awayTeam: string): MorningPickSide | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'home' || lower === 'away') return lower;
  const homeAwayMoneyline = raw.match(/^(home|away)\s+(?:ml|moneyline|h2h|win)$/i);
  if (homeAwayMoneyline?.[1]) return homeAwayMoneyline[1].toLowerCase() as MorningPickSide;
  if (/\b(?:over|under|total|spread|runline|puckline|prop|parlay)\b/i.test(raw)) return null;
  if (/\s[+-]?\d+(?:\.\d+)?\s*$/.test(raw)) return null;
  if (homeTeam && areTeamsEqual(raw, homeTeam)) return 'home';
  if (awayTeam && areTeamsEqual(raw, awayTeam)) return 'away';
  const homeKey = normalizeTeamName(homeTeam);
  const awayKey = normalizeTeamName(awayTeam);
  const rawKey = normalizeTeamName(raw);
  if (!rawKey) return null;
  const homeMatch = homeKey.length >= 3 && (rawKey.includes(homeKey) || homeKey.includes(rawKey));
  const awayMatch = awayKey.length >= 3 && (rawKey.includes(awayKey) || awayKey.includes(rawKey));
  if (homeMatch && !awayMatch) return 'home';
  if (awayMatch && !homeMatch) return 'away';
  return null;
}

function morningSideFromLabeledText(text: string, homeTeam: string, awayTeam: string): MorningPickSide | 'pass' | null {
  const match = text.match(/(?:likely[_ ]?winner|predicted[_ ]?winner|winner|pick|lean|side|prediction|moneyline|ml)\s*[:\-]\s*["']?([^\n;|,]{1,80})/i);
  if (!match) return null;
  const candidate = (match[1] ?? '').replace(/["'.\s]+$/g, '').trim();
  if (/^(?:pass|no play|no bet|none)$/i.test(candidate)) return 'pass';
  return morningSideFromText(candidate, homeTeam, awayTeam);
}

/**
 * Reads one seat's pick from its structured output (or text). Returns `pass` when the seat
 * explicitly passed, and null when no side can be determined.
 */
export function resolveMorningSeatPick(
  input: unknown,
  homeTeam: string,
  awayTeam: string,
  eventId?: string,
  depth = 0
): MorningPickSide | 'pass' | null {
  if (depth > 4 || input === undefined || input === null) return null;

  if (typeof input === 'string') {
    const raw = input.trim();
    if (!raw) return null;
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try {
        return resolveMorningSeatPick(JSON.parse(raw), homeTeam, awayTeam, eventId, depth + 1);
      } catch {
        // fall through to text parsing
      }
    }
    const direct = morningSideFromText(raw, homeTeam, awayTeam);
    if (direct) return direct;
    const labeled = morningSideFromLabeledText(raw, homeTeam, awayTeam);
    if (labeled) return labeled;
    if (/^(?:pass|no play|no bet)$/i.test(raw)) return 'pass';
    return null;
  }

  if (Array.isArray(input)) {
    let sawPass = false;
    for (const item of input) {
      const side = resolveMorningSeatPick(item, homeTeam, awayTeam, eventId, depth + 1);
      if (side === 'home' || side === 'away') return side;
      if (side === 'pass') sawPass = true;
    }
    return sawPass ? 'pass' : null;
  }

  if (typeof input !== 'object') return null;
  const obj = input as Record<string, any>;

  for (const key of [
    'side',
    'pickSide',
    'pickedSide',
    'pick',
    'selection',
    'lean',
    'prediction',
    'likelyWinner',
    'likely_winner',
    'winner',
    'predictedWinner',
    'predicted_winner',
    'pickName',
    'pick_name'
  ]) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'pass' || lower === 'no_play' || lower === 'no play' || lower === 'none') return 'pass';
      const direct = morningSideFromText(value, homeTeam, awayTeam);
      if (direct) return direct;
    } else if (typeof value === 'object' && depth < 3) {
      const nested = resolveMorningSeatPick(value, homeTeam, awayTeam, eventId, depth + 1);
      if (nested) return nested;
    }
  }

  // Explicit side-labelled probability only (generic confidence is not a side).
  const readUnitProb = (value: unknown): number | null => {
    if (value === undefined || value === null || value === '') return null;
    const raw = Number(value);
    if (!Number.isFinite(raw)) return null;
    const prob = raw > 1 && raw <= 100 ? raw / 100 : raw;
    return prob > 0 && prob < 1 ? prob : null;
  };
  for (const key of [
    'winProbHome',
    'win_prob_home',
    'homeWinProbability',
    'home_win_probability',
    'homeProbability',
    'home_probability',
    'homeProb',
    'home_prob'
  ]) {
    const prob = readUnitProb(obj[key]);
    if (prob !== null && prob !== 0.5) return prob > 0.5 ? 'home' : 'away';
  }
  for (const key of ['awayProbability', 'away_probability', 'awayProb', 'away_prob']) {
    const prob = readUnitProb(obj[key]);
    if (prob !== null && prob !== 0.5) return prob > 0.5 ? 'away' : 'home';
  }

  for (const picksKey of ['picks', 'scorecards'] as const) {
    const list = obj[picksKey];
    if (!Array.isArray(list)) continue;
    let sawPass = false;
    for (const item of list) {
      if (!item) continue;
      if (typeof item === 'string') {
        const side = morningSideFromText(item, homeTeam, awayTeam);
        if (side) return side;
        if (/^(?:pass|none|no play|no bet)$/i.test(item.trim())) sawPass = true;
        continue;
      }
      if (typeof item !== 'object') continue;
      const itemEvent = item.eventId ?? item.event_id;
      if (eventId && itemEvent && String(itemEvent).trim().toLowerCase() !== String(eventId).trim().toLowerCase()) continue;
      const market = String(item.market ?? item.marketType ?? item.market_type ?? item.betType ?? item.bet_type ?? '').trim();
      if (market && !/^(?:h2h|ml|moneyline|money line|winner|match winner)$/i.test(market)) continue;
      const label = item.side ?? item.pick ?? item.selection ?? item.team ?? item.pickName ?? item.pick_name ?? item.winner ?? item.likelyWinner ?? item.likely_winner;
      if (typeof label === 'string') {
        const lower = label.trim().toLowerCase();
        if (lower === 'pass' || lower === 'no play' || lower === 'no_play' || lower === 'none') {
          sawPass = true;
          continue;
        }
        if (/\b(?:over|under|spread|total|prop|parlay)\b/i.test(label)) continue;
        const side = morningSideFromText(label, homeTeam, awayTeam);
        if (side) return side;
      }
      if (item.pick && typeof item.pick === 'object' && depth < 3) {
        const nested = resolveMorningSeatPick(item.pick, homeTeam, awayTeam, eventId, depth + 1);
        if (nested === 'home' || nested === 'away') return nested;
        if (nested === 'pass') sawPass = true;
      }
    }
    if (sawPass) return 'pass';
  }

  for (const nestedKey of ['scorecard', 'recommendation', 'metadata', 'judgment', 'result', 'finalAnalysis', 'output']) {
    const nestedValue = obj[nestedKey];
    if (nestedValue === undefined || nestedValue === null) continue;
    if ((typeof nestedValue === 'object' || typeof nestedValue === 'string') && depth < 3) {
      const nested = resolveMorningSeatPick(nestedValue, homeTeam, awayTeam, eventId, depth + 1);
      if (nested) return nested;
    }
  }

  for (const textKey of ['summary', 'analysis', 'insights', 'reason', 'rationale', 'verdict', 'notes']) {
    const value = obj[textKey];
    if (typeof value === 'string') {
      const side = morningSideFromLabeledText(value, homeTeam, awayTeam);
      if (side) return side;
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== 'string') continue;
        const side = morningSideFromLabeledText(item, homeTeam, awayTeam);
        if (side) return side;
      }
    }
  }

  if (obj.pass === true || obj.wageringPass === true) return 'pass';
  return null;
}

/** Final pick side of a game_judgments row: likely_winner team, with side as fallback. */
export function resolveJudgmentPickSide(judgment: any): MorningPickSide | 'pass' | null {
  if (!judgment || typeof judgment !== 'object') return null;
  const homeTeam = String(judgment.home_team ?? judgment.homeTeam ?? '');
  const awayTeam = String(judgment.away_team ?? judgment.awayTeam ?? '');
  for (const key of ['likely_winner', 'likelyWinner', 'winner', 'predicted_winner', 'predictedWinner']) {
    const value = judgment[key];
    if (value === undefined || value === null || value === '') continue;
    const lower = String(value).trim().toLowerCase();
    if (lower === 'pass') return 'pass';
    const side = morningSideFromText(String(value), homeTeam, awayTeam);
    if (side) return side;
  }
  const sideValue = judgment.side ?? judgment.pick ?? judgment.lean;
  if (typeof sideValue === 'string') {
    const lower = sideValue.trim().toLowerCase();
    if (lower === 'home' || lower === 'away') return lower;
    if (lower === 'pass') return 'pass';
    const side = morningSideFromText(sideValue, homeTeam, awayTeam);
    if (side) return side;
  }
  return null;
}

/** Reads model_snapshot.seat_picks (object or array) into a normalized seat -> side map. */
export function extractSeatPicksFromModelSnapshot(
  snapshot: any,
  homeTeam: string,
  awayTeam: string
): Record<string, MorningPickSide> {
  const picks: Record<string, MorningPickSide> = {};
  const openProb = (value: unknown): number | null => {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    const p = n > 1 && n <= 100 ? n / 100 : n;
    return p > 0 && p < 1 ? p : null;
  };
  const add = (seat: unknown, pick: unknown) => {
    if (typeof seat !== 'string' || !seat.trim()) return;
    const cleanSeat = seat.trim();
    if (isMorningNonPickingRole(cleanSeat)) return;
    let side: MorningPickSide | null = null;
    if (typeof pick === 'string') {
      side = morningSideFromText(pick, homeTeam, awayTeam);
    } else if (pick && typeof pick === 'object') {
      const record = pick as Record<string, any>;
      const label =
        record.pick ?? record.side ?? record.pickSide ?? record.pickedSide ?? record.lean ??
        record.prediction ?? record.selection ?? record.team;
      if (typeof label === 'string') side = morningSideFromText(label, homeTeam, awayTeam);
    }
    if (side) picks[cleanSeat] = side;
  };
  const addVoteEntry = (entry: Record<string, any>) => {
    const seat = entry.seat ?? entry.role ?? entry.agentRole;
    if (typeof seat !== 'string' || !seat.trim()) return;
    const cleanSeat = seat.trim();
    if (isMorningNonPickingRole(cleanSeat)) return;
    // Explicit side/pick labels always win over numeric probabilities.
    for (const key of ['pick', 'side', 'pickSide', 'pickedSide', 'lean', 'prediction', 'selection', 'team']) {
      const value = entry[key];
      if (typeof value !== 'string') continue;
      if (/^(?:pass|no_play|no play|none)$/i.test(value.trim())) return;
      const mapped = morningSideFromText(value, homeTeam, awayTeam);
      if (mapped) {
        picks[cleanSeat] = mapped;
        return;
      }
    }
    const homeProb = openProb(entry.homeProbability ?? entry.homeProb ?? entry.winProbHome ?? entry.win_prob_home);
    if (homeProb !== null && homeProb !== 0.5) {
      picks[cleanSeat] = homeProb > 0.5 ? 'home' : 'away';
      return;
    }
    const awayProb = openProb(entry.awayProbability ?? entry.awayProb);
    if (awayProb !== null && awayProb !== 0.5) {
      picks[cleanSeat] = awayProb > 0.5 ? 'away' : 'home';
      return;
    }
    const probSideRaw = entry.probSide ?? entry.probabilitySide ?? entry.perspectiveSide ?? entry.canonicalSide;
    const probSide = typeof probSideRaw === 'string' && /^(home|away)$/i.test(probSideRaw.trim())
      ? (probSideRaw.trim().toLowerCase() as MorningPickSide)
      : null;
    const prob = openProb(entry.prob ?? entry.probability);
    if (prob === null || prob === 0.5) return;
    if (probSide === 'home') picks[cleanSeat] = prob > 0.5 ? 'home' : 'away';
    else if (probSide === 'away') picks[cleanSeat] = prob > 0.5 ? 'away' : 'home';
    else picks[cleanSeat] = prob > 0.5 ? 'home' : 'away';
  };
  const source = snapshot?.seat_picks ?? snapshot?.seatPicks ?? snapshot?.seat_votes ?? snapshot?.seatVotes;
  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!entry || typeof entry !== 'object') continue;
      addVoteEntry(entry as Record<string, any>);
    }
  } else if (source && typeof source === 'object') {
    for (const [seat, pick] of Object.entries(source)) add(seat, pick);
  }
  return picks;
}

/**
 * Derives each participating seat's side pick from workflow completion events, with a fallback
 * to verdict_v1.picks[].seatVotes. Seats with no known pick are left out.
 */
export function deriveSeatPicksFromWorkflowEvents(
  events: unknown,
  participatingSeats: string[] | undefined,
  game: { eventId: string; homeTeam: string; awayTeam: string },
  finalAnalysis?: unknown
): Record<string, MorningPickSide> {
  const allowedSeats = (Array.isArray(participatingSeats) ? participatingSeats : [])
    .filter((seat): seat is string => typeof seat === 'string' && seat.trim().length > 0 && !isMorningNonPickingRole(seat))
    .map((seat) => seat.trim());
  const allowedSet = new Set(allowedSeats);
  const picks: Record<string, MorningPickSide> = {};
  const explicitNoPick = new Set<string>();

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    const role = String((event as any).agentRole ?? '').trim();
    if (!role) continue;
    if (allowedSet.size > 0 && !allowedSet.has(role)) continue;
    if (isMorningNonPickingRole(role)) continue;
    if (!String((event as any).action ?? '').startsWith('Completed execution')) continue;
    const side = resolveMorningSeatPick((event as any).output, game.homeTeam, game.awayTeam, game.eventId);
    if (side === 'home' || side === 'away') {
      picks[role] = side;
      explicitNoPick.delete(role);
    } else if (side === 'pass') {
      delete picks[role];
      explicitNoPick.add(role);
    }
  }

  let finalObj: any = finalAnalysis;
  if (typeof finalObj === 'string') {
    try {
      finalObj = JSON.parse(finalObj);
    } catch {
      finalObj = null;
    }
  }
  if (finalObj && typeof finalObj === 'object') {
    const verdict = finalObj.verdict_v1 ?? finalObj.verdictV1;
    const verdictPicks = Array.isArray(verdict?.picks) ? verdict.picks : [];
    const matchedPick =
      verdictPicks.find((pick: any) => String(pick?.eventId ?? pick?.event_id ?? '') === String(game.eventId)) ??
      (verdictPicks.length === 1 ? verdictPicks[0] : null);
    const matchedPickSide = (() => {
      for (const key of ['side', 'pick', 'selection', 'team', 'likelyWinner', 'likely_winner']) {
        const raw = matchedPick?.[key];
        if (typeof raw !== 'string') continue;
        const side = morningSideFromText(raw, game.homeTeam, game.awayTeam);
        if (side) return side;
      }
      return null;
    })();
    const oppositeSide = (side: MorningPickSide): MorningPickSide => (side === 'home' ? 'away' : 'home');
    const openUnitProb = (value: unknown): number | null => {
      if (value === undefined || value === null || value === '') return null;
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      const p = n > 1 && n <= 100 ? n / 100 : n;
      return p > 0 && p < 1 ? p : null;
    };
    const seatVotes = Array.isArray(matchedPick?.seatVotes) ? matchedPick.seatVotes : [];
    for (const vote of seatVotes) {
      const seat = String(vote?.seat ?? '').trim();
      if (!seat || picks[seat] || explicitNoPick.has(seat)) continue;
      if (allowedSet.size > 0 && !allowedSet.has(seat)) continue;
      if (isMorningNonPickingRole(seat)) continue;
      let voteSide: MorningPickSide | null = null;
      // Prefer the seat's explicit pick side; `prob` belongs to that side.
      for (const key of ['side', 'pickSide', 'pickedSide', 'pick', 'selection', 'lean', 'prediction', 'team']) {
        const raw = vote?.[key];
        if (typeof raw !== 'string') continue;
        voteSide = morningSideFromText(raw, game.homeTeam, game.awayTeam);
        if (voteSide) break;
      }
      if (!voteSide) {
        const homeProb = openUnitProb(vote?.homeProbability ?? vote?.homeProb);
        const awayProb = openUnitProb(vote?.awayProbability ?? vote?.awayProb);
        if (homeProb !== null && homeProb !== 0.5) {
          voteSide = homeProb > 0.5 ? 'home' : 'away';
        } else if (awayProb !== null && awayProb !== 0.5) {
          voteSide = awayProb > 0.5 ? 'away' : 'home';
        }
      }
      if (!voteSide) {
        const prob = openUnitProb(vote?.prob);
        if (prob === null || prob === 0.5) continue;
        const probSideRaw = vote?.probSide ?? vote?.probabilitySide ?? vote?.perspectiveSide ?? '';
        const probSide = typeof probSideRaw === 'string' && /^(home|away)$/i.test(probSideRaw.trim())
          ? (probSideRaw.trim().toLowerCase() as MorningPickSide)
          : null;
        if (probSide === 'home') voteSide = prob > 0.5 ? 'home' : 'away';
        else if (probSide === 'away') voteSide = prob > 0.5 ? 'away' : 'home';
        else if (matchedPickSide) voteSide = prob > 0.5 ? matchedPickSide : oppositeSide(matchedPickSide);
        else voteSide = prob > 0.5 ? 'home' : 'away';
      }
      if (voteSide) picks[seat] = voteSide;
    }
  }

  if (allowedSeats.length > 0) {
    const ordered: Record<string, MorningPickSide> = {};
    for (const seat of allowedSeats) {
      if (picks[seat]) ordered[seat] = picks[seat];
    }
    for (const [seat, side] of Object.entries(picks)) {
      if (!(seat in ordered)) ordered[seat] = side;
    }
    return ordered;
  }
  return picks;
}

/**
 * Computes model snapshot metrics for game_judgments, including participating Swarm seats
 * and argument advocate breakdown for per-seat Brier and accuracy attribution.
 */
export function computeModelSnapshot(
  game: SlateGame,
  winProbHome: number = 0.5,
  judgment?: MorningJudgeOutput | null,
  participatingSeats?: string[],
  seatPicks?: Record<string, MorningPickSide>
): Record<string, any> {
  const spread = game.oddsSnapshot?.spread ?? null;
  const total = game.oddsSnapshot?.overUnder ?? null;

  const advocateCounts: Record<string, number> = {};
  if (judgment?.arguments && Array.isArray(judgment.arguments)) {
    for (const arg of judgment.arguments) {
      const adv = arg.advocate || 'judge';
      advocateCounts[adv] = (advocateCounts[adv] || 0) + 1;
    }
  }

  return {
    model_win_prob_home: winProbHome,
    projected_margin: spread != null ? -spread : (winProbHome >= 0.5 ? 3.5 : -3.5),
    projected_total: total ?? 44.5,
    derived_from: 'swarm_analysis_composite',
    ...(Array.isArray(participatingSeats) && participatingSeats.length > 0
      ? { participating_seats: participatingSeats }
      : {}),
    ...(seatPicks && Object.keys(seatPicks).length > 0
      ? { seat_picks: seatPicks }
      : {}),
    ...(Object.keys(advocateCounts).length > 0
      ? { advocate_breakdown: advocateCounts }
      : {})
  };
}

/**
 * Judgment v2 parse (rule a) + validate (rules b, c). Replaces parseAndValidateJudgeOutput + crossCheckJudgeOutput
 * when JUDGMENT_SCHEMA_V2 is on. A rejection logs one warning and returns { ok: false }; the slate layer retries once.
 */
const ENGINE_META_KEYS = new Set([
  'diagnostics',
  'criticApproved',
  'criticVetoes',
  'vetoedLegs',
  'vetoedClaims',
  'criticFlags',
  'criticAuditFailed',
  'tools_called',
  'hop1Plan',
  'curatedDossier',
  'seat_visibility',
  'wageringPass',
  'verified',
  'verification',
  'evidencePlan',
  'evidencePlans',
  '_repaired'
]);

export function parseAndValidateJudgeOutputV2(
  raw: unknown,
  game: SlateGame,
  opts: { factors?: boolean } = {}
): JudgmentV2Result {
  const market = { spread: game.oddsSnapshot?.spread ?? null, total: game.oddsSnapshot?.overUnder ?? null };
  // side (ATS cover vs the home spread) and totalLean are derived from the numbers; a label mismatch is logged, not rejected.
  // The engine adds run metadata to finalAnalysis (diagnostics, criticApproved, ...); the strict judgment schema must see only the judge's keys.
  let rawObj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      rawObj = JSON.parse(raw);
    } catch {
      rawObj = raw;
    }
  }
  const clean = rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)
    ? Object.fromEntries(Object.entries(rawObj as Record<string, unknown>).filter(([k]) => !ENGINE_META_KEYS.has(k)))
    : rawObj;
  const r = parseDeriveAndValidateJudgmentV2(clean, { eventId: game.eventId, sport: game.sport }, market, opts);
  if (r.ok === false) {
    const f = r as { reason: string; detail: string };
    console.warn(`[MorningJudge] Rejected v2 judgment for ${game.awayTeam} @ ${game.homeTeam}: ${f.reason}: ${f.detail}`);
    return r;
  }
  const j = (r as { judgment: JudgmentV2 }).judgment;
  if (r.sideBasis === 'margin_fallback') {
    console.warn('[MorningJudge] v2 side from margin sign (no market spread)', JSON.stringify({
      eventId: game.eventId,
      sport: game.sport,
      matchup: `${game.awayTeam} @ ${game.homeTeam}`,
      projMargin: j.projMargin,
      side: j.side
    }));
  }
  for (const c of r.corrections ?? []) {
    console.warn('[MorningJudge] v2 label corrected', JSON.stringify({
      eventId: game.eventId,
      sport: game.sport,
      matchup: `${game.awayTeam} @ ${game.homeTeam}`,
      field: c.field,
      model: c.model,
      derived: c.derived,
      projMargin: j.projMargin,
      projTotal: j.projTotal,
      marketSpread: market.spread,
      marketTotal: market.total
    }));
  }
  return { ok: true, judgment: j };
}

/**
 * Judgment v2 model snapshot: the judge's own projections, no hardcoded 3.5 / 44.5 fallbacks and no
 * model_win_prob_home (DuelOdds derives win_prob_home_code from proj_margin).
 */
export function computeModelSnapshotV2(
  judgment: JudgmentV2,
  participatingSeats?: string[],
  seatPicks?: Record<string, MorningPickSide>
): Record<string, any> {
  return {
    projected_margin: judgment.projMargin,
    projected_total: judgment.projTotal,
    derived_from: 'swarm_judgment_v2',
    ...(Array.isArray(participatingSeats) && participatingSeats.length > 0
      ? { participating_seats: participatingSeats }
      : {}),
    ...(seatPicks && Object.keys(seatPicks).length > 0
      ? { seat_picks: seatPicks }
      : {})
  };
}

