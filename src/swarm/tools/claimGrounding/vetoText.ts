/**
 * Veto message canonicalisation, dedupe and scorecard normalisation.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import type { VetoedLegTarget } from './groundingRules.ts';

function normalizeGrammaticalSentence(raw: string): string {
  let out = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  if (/^[a-z]/.test(out)) {
    out = out.charAt(0).toUpperCase() + out.slice(1);
  }
  if (!/[.!?]$/.test(out)) {
    out = `${out}.`;
  }
  return out;
}

const VETO_PREFIX_STRIP_REGEX =
  /^(?:\[UNVERIFIED\]\s*)?(?:Veto(?:\s*\([^)]*\))?\s*[:\-—–]\s*)*(?:(?:Row\s+side\s+mismatch|row_side_mismatch|contra_steam_misread|neutral_steam_misread|taxed_late_steam_chase|all_taxed_parlay_blocked|sharp_contra_steam|symmetric_injury_misread|model_signal_misread|duplicate_leg|injury_misattribution)\s*[:\-—–]\s*)*/i;

const COMPOUND_VETO_SPLIT_REGEX =
  /\s+\|\s+|\s+(?=Veto(?:\s*\([^)]*\))?\s*[:\-—–])/gi;

/**
 * Strips repeated deterministic prefixes (`Veto:`, `Veto (GROUNDING):`, `Veto (PREMISE):`,
 * `Row side mismatch —`, `row_side_mismatch:`) and normalizes whitespace/punctuation for dedupe keying.
 */
export function canonicalizeVetoCore(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/^[-•*\s]+/, '')
    .replace(VETO_PREFIX_STRIP_REGEX, '')
    .replace(/[.!?]+$/, '')
    .trim();
}

/**
 * S3.1: Splits compound/pipe-joined/multi-prefixed veto strings and deduplicates by normalized core text
 * so any single deterministic violation (e.g. R4 row_side_mismatch) is emitted exactly once.
 */
export function dedupeVetoMessages(messages: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  const seenKeys = new Set<string>();

  for (const raw of messages) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const segments = raw
      .split(COMPOUND_VETO_SPLIT_REGEX)
      .map(s => s.trim())
      .filter(Boolean);

    for (const seg of segments) {
      // Skip bare flag-list trailers (e.g. "row_side_mismatch" or "row_side_mismatch, contra_steam_misread")
      if (/^[a-z0-9_]+(?:\s*,\s*[a-z0-9_]+)*$/i.test(seg)) continue;
      const core = canonicalizeVetoCore(seg);
      if (!core || core.length < 4) continue;
      const key = core.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (!key || seenKeys.has(key)) continue;
      // Also drop near-duplicate truncated copies (prefix of an already-recorded longer reason or vice versa)
      let subsumed = false;
      for (const existing of seenKeys) {
        if (existing.includes(key) || (key.length > 24 && key.includes(existing))) {
          if (key.length > existing.length) {
            // Upgrade to the more complete non-truncated message
            const idx = out.findIndex(m => canonicalizeVetoCore(m).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === existing);
            if (idx >= 0) {
              out[idx] = seg.replace(/\s+/g, ' ').replace(/^[-•*\s]+/, '').replace(/[.!?]+$/, '').trim();
              seenKeys.delete(existing);
              seenKeys.add(key);
            }
          }
          subsumed = true;
          break;
        }
      }
      if (subsumed) continue;
      seenKeys.add(key);
      out.push(seg.replace(/\s+/g, ' ').replace(/^[-•*\s]+/, '').replace(/[.!?]+$/, '').trim());
    }
  }

  return out;
}

function cleanVetoReasonText(raw: string): string {
  const deduped = dedupeVetoMessages([raw]);
  if (deduped.length > 0) {
    return deduped.join('; ');
  }
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/^[-•*\s]+/, '')
    .replace(/[.!?]+$/, '')
    .trim();
}

export function ensureRiskCriticVetoScorecard<T extends Record<string, any>>(
  report: T,
  options?: {
    vetoReason?: string;
    seatScorecards?: any[];
  }
): T {
  if (!report || typeof report !== 'object') return report;
  const rep = report as Record<string, any>;
  const existing = Array.isArray(rep.scorecards) ? [...rep.scorecards] : [];
  const incoming = Array.isArray(options?.seatScorecards) ? options!.seatScorecards : [];

  const merged: any[] = [...existing];
  for (const sc of incoming) {
    if (!sc || typeof sc !== 'object') continue;
    const seatName = String(sc.seat || sc.role || '').trim().toLowerCase();
    const alreadyPresent = seatName
      ? merged.some((m) => m && typeof m === 'object' && String(m.seat || m.role || '').trim().toLowerCase() === seatName)
      : false;
    if (!alreadyPresent) {
      merged.push({ ...sc });
    }
  }

  const criticIdx = merged.findIndex(
    (sc) =>
      sc &&
      typeof sc === 'object' &&
      (/risk\s*critic|^critic$/i.test(String(sc.seat || sc.role || '').trim()) ||
        (String(sc.verdict || '').toLowerCase() === 'veto' && !sc.seat && !sc.role))
  );

  const dedupedVetoReason = dedupeVetoMessages([options?.vetoReason || ''])[0] || '';
  const vetoNotes = cleanVetoReasonText(dedupedVetoReason);
  if (criticIdx >= 0) {
    const prev = merged[criticIdx];
    const prevWasVeto = String(prev.verdict || '').trim().toLowerCase() === 'veto';
    const rawPrevNotes = prevWasVeto && typeof prev.notes === 'string' && prev.notes.trim()
      ? dedupeVetoMessages([prev.notes])[0] || ''
      : '';
    const cleanedPrevNotes = rawPrevNotes ? cleanVetoReasonText(rawPrevNotes) : '';
    const finalNotes = cleanedPrevNotes || vetoNotes;
    merged[criticIdx] = {
      ...prev,
      seat: prev.seat || 'Risk Critic',
      verdict: 'veto',
      criticApproved: false,
      wageringPass: true,
      ...(finalNotes ? { notes: normalizeGrammaticalSentence(finalNotes) } : {})
    };
  } else {
    merged.push({
      seat: 'Risk Critic',
      verdict: 'veto',
      criticApproved: false,
      wageringPass: true,
      ...(vetoNotes ? { notes: normalizeGrammaticalSentence(vetoNotes) } : {})
    });
  }

  rep.scorecards = merged;
  return report;
}

/**
 * Normalizes a report into a clean, grammatical deterministic pass if all proposed picks
 * were removed by Critic vetoes, preserving seat scorecards and Risk Critic veto metadata.
 */
export function normalizePassIfAllLegsVetoed<T extends Record<string, any>>(
  report: T,
  initialPickCount: number,
  hadVetoes: boolean,
  options?: {
    vetoTexts?: string[];
    vetoedLegs?: VetoedLegTarget[];
    seatScorecards?: any[];
    criticApproved?: boolean;
  }
): T {
  if (!report || typeof report !== 'object') return report;
  const rep = report as Record<string, any>;
  const isZeroPicks = Array.isArray(rep.picks) && rep.picks.length === 0;
  const criticRejected = options?.criticApproved === false || rep.criticApproved === false;
  const hadVetoedLegs =
    hadVetoes ||
    criticRejected ||
    (Array.isArray(options?.vetoedLegs) && options!.vetoedLegs.length > 0) ||
    (Array.isArray(options?.vetoTexts) && options!.vetoTexts.length > 0);
  const hadCandidateActivity =
    initialPickCount > 0 ||
    criticRejected ||
    (Array.isArray(options?.vetoedLegs) && options!.vetoedLegs.length > 0);

  if (isZeroPicks && hadVetoedLegs && hadCandidateActivity) {
    rep.pass = true;
    rep.status = 'no_play';
    rep.criticApproved = false;
    rep.wageringPass = true;
    if (!rep.ui_title || !/insufficient|pass|no play/i.test(String(rep.ui_title))) {
      rep.ui_title = 'Pass';
    }

    const rawReasonCandidates: string[] = [];
    for (const vt of options?.vetoTexts || []) {
      if (typeof vt === 'string' && vt.trim()) rawReasonCandidates.push(vt);
    }
    for (const vl of options?.vetoedLegs || []) {
      if (vl?.reason && !/^pruned from final picks/i.test(vl.reason.trim())) {
        rawReasonCandidates.push(vl.reason);
      }
    }
    if (Array.isArray(rep.scorecards)) {
      for (const sc of rep.scorecards) {
        if (
          sc &&
          typeof sc === 'object' &&
          /risk\s*critic|critic/i.test(String(sc.seat || sc.role || '')) &&
          String(sc.verdict || '').trim().toLowerCase() === 'veto'
        ) {
          const note = sc.notes || sc.reason || sc.summary;
          if (typeof note === 'string' && note.trim()) rawReasonCandidates.push(note);
        }
      }
    }
    const vetoReasons = dedupeVetoMessages(rawReasonCandidates);

    const vetoedLegLabels = Array.from(
      new Set(
        (options?.vetoedLegs || [])
          .map((vl) => [vl?.teamLabel, vl?.rowId ? `(${vl.rowId})` : ''].filter(Boolean).join(' ').trim())
          .filter(Boolean)
      )
    );

    const primaryReason = vetoReasons[0] || '';
    const legsPhrase =
      vetoedLegLabels.length > 0
        ? ` (${vetoedLegLabels.join(', ')})`
        : '';

    const summaryText = primaryReason
      ? `Bottom-line call: pass. The Risk Critic vetoed all proposed selections${legsPhrase} because ${primaryReason.charAt(0).toLowerCase() + primaryReason.slice(1)}.`
      : `Bottom-line call: pass. The Risk Critic vetoed all proposed selections${legsPhrase}, leaving no qualified plays on this slate.`;

    const analysisParts = [
      `Bottom-line call: pass.`,
      primaryReason
        ? `The Risk Critic vetoed all proposed selections${legsPhrase}: ${primaryReason}.`
        : `The Risk Critic vetoed all proposed selections${legsPhrase} after reviewing the available evidence.`,
      `No wagers meet verification standards on this slate, so all capital is preserved.`
    ];
    const analysisText = analysisParts.map(normalizeGrammaticalSentence).join(' ');

    const insightStrings: string[] = [
      normalizeGrammaticalSentence(
        `The Risk Critic vetoed all proposed selections${legsPhrase}, resulting in a pass.`
      )
    ];
    if (vetoReasons.length > 0) {
      for (const r of vetoReasons.slice(0, 3)) {
        insightStrings.push(normalizeGrammaticalSentence(`Risk Critic veto rationale: ${r}`));
      }
    } else if (vetoedLegLabels.length > 0) {
      insightStrings.push(
        normalizeGrammaticalSentence(`Excluded selections: ${vetoedLegLabels.join(', ')}.`)
      );
    }

    rep.summary = normalizeGrammaticalSentence(summaryText);
    rep.analysis = analysisText;
    rep.reason = primaryReason
      ? normalizeGrammaticalSentence(primaryReason)
      : 'All proposed selections were vetoed by the Risk Critic.';
    rep.insights = insightStrings;

    if (Array.isArray(rep.components)) {
      for (const comp of rep.components) {
        if (!comp || typeof comp !== 'object' || !comp.props) continue;
        if (comp.type === 'InsightList' && Array.isArray(comp.props.insights)) {
          const hasObjects = comp.props.insights.some((i: any) => i && typeof i === 'object');
          comp.props.insights = hasObjects
            ? insightStrings.map((msg) => ({ type: 'warning', message: msg }))
            : [...insightStrings];
        } else if (comp.type === 'DataTable' && Array.isArray(comp.props.rows)) {
          const title = String(comp.props.title || '');
          if (/\b(?:selected|recommended)\s+(?:wagers?|bets?|picks?|plays?)|parlay\s+legs?\b/i.test(title)) {
            comp.props.rows = [];
          }
        }
      }
    }

    ensureRiskCriticVetoScorecard(rep, {
      vetoReason: primaryReason || 'All proposed selections were vetoed.',
      seatScorecards: options?.seatScorecards
    });
  }
  return report;
}
