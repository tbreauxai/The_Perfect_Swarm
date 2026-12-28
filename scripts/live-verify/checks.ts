import { FIXTURE_EXPECTATIONS, type FixtureKind } from './fixtures.ts';
import { NVIDIA_REASONING_SEAT_TIMEOUT_MS } from '../../src/swarm/providers/profiles/registry.ts';
import type { LiveRunSummary, SeatVisibilitySummary } from './sse.ts';
import type { LearningMorningProbeSummary } from './serviceProbes.ts';

export type CheckId = 'L42' | 'L39c' | 'L41' | 'L27d' | 'L40b' | 'L27c' | 'L31' | 'L30' | 'L40' | 'L44' | 'L78' | 'L76';

export const CHECK_IDS: readonly CheckId[] = [
  'L42',
  'L39c',
  'L41',
  'L27d',
  'L40b',
  'L27c',
  'L31',
  'L30',
  'L40',
  'L44',
  'L78',
  'L76',
];

export interface AssertionResult {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface CheckInput {
  main?: LiveRunSummary;
  single?: LiveRunSummary;
  learningMorning?: LearningMorningProbeSummary;
}

export interface CheckOutcome {
  assertions: AssertionResult[];
  notes?: string[];
}

export interface CheckDefinition {
  id: CheckId;
  title: string;
  fixtures: readonly FixtureKind[];
  paths: readonly RegExp[];
  run(input: CheckInput): CheckOutcome;
}

export interface CheckResult {
  id: CheckId;
  title: string;
  status: 'PASS' | 'FAIL' | 'SKIP';
  reason?: string;
  assertions: AssertionResult[];
  notes: string[];
  fixtures: readonly FixtureKind[];
}

const ROW_ID_RE = /^R\d+$/;
// Prompt/dossier contract bounds mirrored from app constants in
// src/swarm/promptFitPolicy.ts, src/swarm/providers/limiter.ts, and
// src/swarm/providers/groq.ts. Checks assert these bounds and structural
// invariants, not baseline prompt/dossier snapshots, so retrieved lesson-text
// size changes do not cause false failures.
const GROQ_SEAT_MAX_PROMPT_CHARS = 5600;
const GROQ_TPM_TOKEN_BUDGET = 7000;
const GROQ_MIN_COMPLETION_TOKENS = 800;
const GROQ_SINGLE_CALL_MAX_INPUT_TOKENS = GROQ_TPM_TOKEN_BUDGET - GROQ_MIN_COMPLETION_TOKENS;
const GROQ_PAGED_TOTAL_INPUT_TOKENS = GROQ_TPM_TOKEN_BUDGET - 400;
const MAIN_FIXTURE = FIXTURE_EXPECTATIONS.main;
const SINGLE_FIXTURE = FIXTURE_EXPECTATIONS.single;
const MAIN_FULL_SLATE_PARTS = 3;
const MAIN_PAGED_MAX_INPUT_CHARS = MAIN_FULL_SLATE_PARTS * GROQ_SEAT_MAX_PROMPT_CHARS;
const SIDE_MISMATCH_VETO_REASON_RE =
  /side[\s_-]*mismatch|spread[\s_-]*(?:value|side|sign)?[\s_-]*mismatch|row[\s_-]*side[\s_-]*mismatch/i;

function assertion(name: string, ok: boolean, detail?: string): AssertionResult {
  return detail ? { name, ok, detail } : { name, ok };
}

function passStatus(assertions: readonly AssertionResult[]): 'PASS' | 'FAIL' {
  return assertions.every((item) => item.ok) ? 'PASS' : 'FAIL';
}

function summaryFor(input: CheckInput, fixture: FixtureKind): LiveRunSummary | undefined {
  return fixture === 'main' ? input.main : input.single;
}

function seatVisibility(summary: LiveRunSummary, seat: string): SeatVisibilitySummary | undefined {
  const matches = summary.seatVisibility.filter(
    (item) => item.seat.toLowerCase() === seat.toLowerCase()
  );
  return matches[matches.length - 1];
}

function baseAssertions(fixture: FixtureKind, summary: LiveRunSummary | undefined): AssertionResult[] {
  if (!summary) {
    return [assertion(`${fixture}: live run summary present`, false, 'no SSE summary captured')];
  }
  return [
    assertion(`${fixture}: HTTP 200`, summary.httpStatus === 200, `httpStatus=${summary.httpStatus}`),
    assertion(`${fixture}: transport completed`, !summary.transportError, summary.transportError),
    assertion(`${fixture}: swarm_complete present`, summary.completePresent),
  ];
}

function analystCitedRows(summary: LiveRunSummary): string[] {
  const rows = new Set<string>();
  for (const card of summary.blackboard.scorecards) {
    if (card.unstructured) continue;
    for (const row of [...card.picks, ...card.parlayRows]) {
      if (row) rows.add(row);
    }
  }
  return Array.from(rows).sort();
}

function validRiskEntries(summary: LiveRunSummary): boolean {
  return summary.blackboard.critic.rowRisks.every(
    (risk) => ROW_ID_RE.test(risk.row) && risk.key_risk.trim().length > 0
  );
}

function normalizeRowId(value: unknown): string | null {
  const row = String(value ?? '').trim().toUpperCase();
  return ROW_ID_RE.test(row) ? row : null;
}

function vetoReason(entry: any): string {
  if (typeof entry === 'string') return entry;
  return String(entry?.reason ?? entry?.key_risk ?? '');
}

function vetoTargetRow(entry: any): string | null {
  if (entry && typeof entry === 'object') {
    const direct = normalizeRowId(entry.rowId ?? entry.row ?? entry.id ?? '');
    if (direct) return direct;
  }
  const match = vetoReason(entry).match(/\bR\d+\b/i);
  return match ? match[0].toUpperCase() : null;
}

function isSideMismatchReason(reason: unknown): boolean {
  return SIDE_MISMATCH_VETO_REASON_RE.test(String(reason ?? ''));
}

const L42_MAX_SEAT_MS = NVIDIA_REASONING_SEAT_TIMEOUT_MS;

const checkL42: CheckDefinition = {
  id: 'L42',
  title: 'Analyst deadlines: no timeout/deadline/all-failed, within 360s',
  fixtures: ['main'],
  paths: [
    /^src\/swarm\/agent\.ts$/,
    /^src\/swarm\/agentResolution\.ts$/,
    /^src\/swarm\/providers\//,
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/partialResult\.ts$/,
    /^src\/swarm\/engine\/scorecard\.ts$/,
    /^src\/swarm\/engine\/index\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const maxSeatMs = summary.diagnostics.seatTimings.reduce(
        (max, item) => Math.max(max, item.durationMs),
        0
      );
      assertions.push(
        assertion('main: no run_timeout', !summary.signals.hasRunTimeout),
        assertion('main: no run_deadline_exceeded', !summary.signals.hasRunDeadlineExceeded),
        assertion('main: no All analysts failed', !summary.signals.hasAllAnalystsFailed),
        assertion(
          `main: elapsed <= ${L42_MAX_SEAT_MS}ms`,
          summary.elapsedMs <= L42_MAX_SEAT_MS,
          `elapsedMs=${summary.elapsedMs}`
        ),
        assertion(
          `main: diagnostics.totalMs present and <= ${L42_MAX_SEAT_MS}ms`,
          summary.diagnostics.totalMs !== null && summary.diagnostics.totalMs <= L42_MAX_SEAT_MS,
          `totalMs=${summary.diagnostics.totalMs ?? 'null'}`
        ),
        assertion(
          `main: seat timings <= ${L42_MAX_SEAT_MS}ms`,
          summary.diagnostics.seatTimings.every((item) => item.durationMs <= L42_MAX_SEAT_MS),
          `maxSeatMs=${maxSeatMs}`
        )
      );
      notes.push(`elapsedMs=${summary.elapsedMs}`, `totalMs=${summary.diagnostics.totalMs ?? 'null'}`);
    }
    return { assertions, notes };
  },
};

const checkL39c: CheckDefinition = {
  id: 'L39c',
  title: 'Critic cited R# rows, no blanket veto on clean legs, row_risks, compaction/failover',
  fixtures: ['main', 'single'],
  paths: [
    /^src\/swarm\/agent\.ts$/,
    /^src\/swarm\/agentResolution\.ts$/,
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/blackboard\.ts$/,
    /^src\/swarm\/engine\/constants\.ts$/,
    /^src\/swarm\/engine\/index\.ts$/,
    /^src\/swarm\/engine\/scorecard\.ts$/,
    /^src\/swarm\/engine\/scorecardCritic\.ts$/,
    /^src\/swarm\/tools\/criticAudit\.ts$/,
    /^src\/swarm\/tools\/criticEvidence\.ts$/,
  ],
  run(input) {
    const assertions: AssertionResult[] = [];
    const notes: string[] = [];
    for (const fixture of ['main', 'single'] as const) {
      const summary = summaryFor(input, fixture);
      assertions.push(...baseAssertions(fixture, summary));
      if (!summary) continue;

      const cited = summary.blackboard.citedRows;
      const analystRows = analystCitedRows(summary);
      const scorecards = summary.blackboard.scorecards;
      const critic = summary.blackboard.critic;
      const allNoPlayAnalysts =
        analystRows.length === 0 &&
        scorecards.length > 0 &&
        scorecards.every(
          (card) =>
            card.picks.length === 0 &&
            card.parlayRows.length === 0 &&
            (card.unstructured || String(card.status).trim().toLowerCase() === 'no_play')
        );
      const criticNoPlayConsistent =
        critic.present &&
        String(critic.status).trim().toLowerCase() === 'no_play' &&
        critic.picks.length === 0;
      const allAnalystPass =
        allNoPlayAnalysts && cited.length === 0 && criticNoPlayConsistent;
      const citedValid = allAnalystPass
        ? cited.every(
            (entry) =>
              ROW_ID_RE.test(entry.row) &&
              entry.line.trim().startsWith(entry.row) &&
              entry.line.trim().length > entry.row.length
          )
        : cited.length > 0 &&
          cited.every(
            (entry) =>
              ROW_ID_RE.test(entry.row) &&
              entry.line.trim().startsWith(entry.row) &&
              entry.line.trim().length > entry.row.length
          );
      assertions.push(
        assertion(
          `${fixture}: citedRows nonempty with valid R# ids`,
          citedValid,
          `count=${cited.length} rows=${cited.map((entry) => entry.row).join(',') || '(none)'}`
        ),
        assertion(
          `${fixture}: citedRows cover analyst scorecard rows`,
          citedValid && analystRows.every((row) => cited.some((entry) => entry.row === row)),
          `cited=${cited.map((entry) => entry.row).join(',') || '(none)'} analyst=${analystRows.join(',') || '(none)'}`
        ),
        assertion(
          `${fixture}: zero blanket veto when cited legs are clean`,
          allAnalystPass || (citedValid && summary.signals.blanketVetoCount === 0),
          `blanketVetoCount=${summary.signals.blanketVetoCount} allAnalystPass=${String(allAnalystPass)}`
        )
      );

      const rowRisks = summary.blackboard.critic.rowRisks;
      const rowRisksOk =
        summary.blackboard.critic.rowRisksPresent &&
        validRiskEntries(summary) &&
        (allAnalystPass
          ? true
          : fixture === 'main'
            ? rowRisks.length > 0
            : summary.blackboard.critic.picks.length === 0 || rowRisks.length > 0);
      assertions.push(
        assertion(
          `${fixture}: critic row_risks valid`,
          rowRisksOk,
          `present=${summary.blackboard.critic.rowRisksPresent} count=${rowRisks.length} criticPicks=${summary.blackboard.critic.picks.length}`
        )
      );

      const compactions = summary.signals.criticCompactions;
      const firstCompaction = compactions[0];
      const firstCompactionSwappedOk =
        compactions.length === 0 || firstCompaction?.systemSwapped === true;
      const compactionsFitOk = compactions.every((event) => event.fits === true);
      const compactionsOk = firstCompactionSwappedOk && compactionsFitOk;
      assertions.push(
        assertion(
          `${fixture}: first critic compaction event has systemSwapped:true and all fits:true`,
          compactionsOk,
          compactions.length === 0
            ? 'no compaction event (not-triggered)'
            : compactions
                .map(
                  (event, index) =>
                    `${index === 0 ? 'first ' : ''}${event.provider ?? ''}/${event.model ?? ''} swapped=${event.systemSwapped} fits=${event.fits}`
                )
                .join('; ')
        )
      );

      const recovered =
        summary.signals.criticFailoverSuccessCount +
          summary.signals.criticProviderFailoverSuccessCount +
          summary.signals.criticReuseCount >
        0;
      assertions.push(
        assertion(
          `${fixture}: critic recovery when failure signals present`,
          !summary.signals.criticFailureDetected || recovered,
          summary.signals.criticFailureDetected
            ? `failure=true failover=${summary.signals.criticFailoverSuccessCount} providerFailover=${summary.signals.criticProviderFailoverSuccessCount} reuse=${summary.signals.criticReuseCount} triggers=${summary.signals.criticFailoverTriggerCount}`
            : 'no critic failure signals (not-triggered)'
        )
      );

      assertions.push(
        assertion(
          `${fixture}: critic available and not degraded`,
          !summary.signals.criticUnavailable &&
            !summary.degraded.includes('critic') &&
            summary.blackboard.critic.present &&
            summary.blackboard.critic.status !== 'unavailable',
          `unavailableEvent=${summary.signals.criticUnavailable} degraded=${summary.degraded.join(',') || '[]'} present=${summary.blackboard.critic.present} status=${summary.blackboard.critic.status || '(empty)'}`
        )
      );

      notes.push(
        `${fixture}: cited=${cited.length}`,
        `${fixture}: allPass=${String(allAnalystPass)}`,
        `${fixture}: compactions=${compactions.length}`,
        `${fixture}: recovery failover=${summary.signals.criticFailoverSuccessCount} provider=${summary.signals.criticProviderFailoverSuccessCount} reuse=${summary.signals.criticReuseCount}`
      );
    }
    return { assertions, notes };
  },
};

const checkL41: CheckDefinition = {
  id: 'L41',
  title: 'Single-game a2 keeps full dossier within prompt contract bounds',
  fixtures: ['single'],
  paths: [
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/unifiedDossier\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
    /^src\/swarm\/engine\/constants\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
  ],
  run(input) {
    const summary = input.single;
    const assertions = baseAssertions('single', summary);
    const notes: string[] = [];
    if (summary) {
      const a2 = seatVisibility(summary, 'a2');
      assertions.push(assertion('single: a2 seat_visibility present', Boolean(a2)));
      if (a2) {
        assertions.push(
          assertion(
            'single: a2 full dossier present',
            a2.dossierChars > 0 && a2.dossierTruncated === false,
            `dossierChars=${a2.dossierChars} truncated=${String(a2.dossierTruncated)}`
          ),
          assertion(
            'single: a2 dossierSectionsIncluded === 1',
            a2.dossierSectionsIncluded === 1,
            `actual=${String(a2.dossierSectionsIncluded)}`
          ),
          assertion(
            'single: a2 dossierFullSectionsIncluded === 1',
            a2.dossierFullSectionsIncluded === 1,
            `actual=${String(a2.dossierFullSectionsIncluded)}`
          ),
          assertion(
            'single: a2 dossierTruncated false',
            a2.dossierTruncated === false,
            `actual=${String(a2.dossierTruncated)}`
          ),
          assertion(
            `single: a2 rIdCount === ${SINGLE_FIXTURE.rows}`,
            a2.rIdCount === SINGLE_FIXTURE.rows,
            `actual=${String(a2.rIdCount)}`
          ),
          assertion(
            'single: a2 slateChars present',
            a2.slateChars > 0,
            `actual=${String(a2.slateChars)}`
          ),
          assertion(
            'single: a2 inputChars covers slate and dossier',
            a2.inputChars >= a2.dossierChars + a2.slateChars,
            `inputChars=${a2.inputChars} dossierChars=${a2.dossierChars} slateChars=${a2.slateChars}`
          ),
          assertion(
            'single: a2 inputChars within seat prompt budget',
            a2.inputChars > 0 && a2.inputChars <= GROQ_SEAT_MAX_PROMPT_CHARS,
            `actual=${a2.inputChars} max=${GROQ_SEAT_MAX_PROMPT_CHARS}`
          ),
          assertion(
            'single: a2 inputTokens within provider call capacity',
            a2.inputTokens > 0 && a2.inputTokens <= GROQ_SINGLE_CALL_MAX_INPUT_TOKENS,
            `actual=${a2.inputTokens} max=${GROQ_SINGLE_CALL_MAX_INPUT_TOKENS}`
          )
        );
        notes.push(
          `a2 dossierChars=${a2.dossierChars}`,
          `inputChars=${a2.inputChars}`,
          `inputTokens=${a2.inputTokens}`,
          `slateChars=${a2.slateChars}`
        );
      }
    }
    return { assertions, notes };
  },
};

const checkL27d: CheckDefinition = {
  id: 'L27d',
  title: 'Main a1 sees 131 rows, 20 full dossiers, 3 pages',
  fixtures: ['main'],
  paths: [
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/unifiedDossier\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
    /^src\/swarm\/engine\/constants\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const a1 = seatVisibility(summary, 'a1');
      assertions.push(assertion('main: a1 seat_visibility present', Boolean(a1)));
      if (a1) {
        const expected: Array<[string, number | boolean | null, number | boolean | null]> = [
          ['rIdCount', a1.rIdCount, MAIN_FIXTURE.rows],
          ['dossierSectionsIncluded', a1.dossierSectionsIncluded, MAIN_FIXTURE.games],
          ['dossierFullSectionsIncluded', a1.dossierFullSectionsIncluded, MAIN_FIXTURE.games],
          ['dossierTruncated', a1.dossierTruncated, false],
          ['fullSlateParts', a1.fullSlateParts, MAIN_FULL_SLATE_PARTS],
          ['fullSlateGames', a1.fullSlateGames, MAIN_FIXTURE.games],
        ];
        for (const [field, actual, wanted] of expected) {
          assertions.push(
            assertion(
              `main: a1 ${field} === ${String(wanted)}`,
              actual === wanted,
              `actual=${String(actual)}`
            )
          );
        }
        notes.push(
          `a1 rows=${a1.rIdCount}`,
          `dossiers=${a1.dossierFullSectionsIncluded}/${a1.dossierSectionsIncluded}`,
          `pages=${a1.fullSlateParts ?? 'null'}`,
          `eventGaps=${a1.gapEventCount}`
        );
      }
    }
    return { assertions, notes };
  },
};

const checkL40b: CheckDefinition = {
  id: 'L40b',
  title: 'Main a2 paging stays under caps with zero prompt_exceeds skips',
  fixtures: ['main'],
  paths: [
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/unifiedDossier\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
    /^src\/swarm\/engine\/constants\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const a2 = seatVisibility(summary, 'a2');
      assertions.push(assertion('main: a2 seat_visibility present', Boolean(a2)));
      if (a2) {
        const expected: Array<[string, number | boolean | null, number | boolean | null]> = [
          ['fullSlateParts', a2.fullSlateParts, MAIN_FULL_SLATE_PARTS],
          ['fullSlateGames', a2.fullSlateGames, MAIN_FIXTURE.games],
          ['rIdCount', a2.rIdCount, MAIN_FIXTURE.rows],
          ['dossierSectionsIncluded', a2.dossierSectionsIncluded, MAIN_FIXTURE.games],
          ['dossierFullSectionsIncluded', a2.dossierFullSectionsIncluded, MAIN_FIXTURE.games],
          ['dossierTruncated', a2.dossierTruncated, false],
        ];
        for (const [field, actual, wanted] of expected) {
          assertions.push(
            assertion(
              `main: a2 ${field} === ${String(wanted)}`,
              actual === wanted,
              `actual=${String(actual)}`
            )
          );
        }
        assertions.push(
          assertion(
            `main: a2 inputTokens <= ${GROQ_PAGED_TOTAL_INPUT_TOKENS}`,
            a2.inputTokens <= GROQ_PAGED_TOTAL_INPUT_TOKENS,
            `actual=${a2.inputTokens} max=${GROQ_PAGED_TOTAL_INPUT_TOKENS}`
          ),
          assertion(
            `main: a2 inputChars <= ${MAIN_PAGED_MAX_INPUT_CHARS}`,
            a2.inputChars <= MAIN_PAGED_MAX_INPUT_CHARS,
            `actual=${a2.inputChars} max=${MAIN_PAGED_MAX_INPUT_CHARS}`
          ),
          assertion(
            'main: zero a2 prompt_exceeds_provider_limit skips',
            summary.signals.a2PromptExceedsSkipCount === 0,
            `actual=${summary.signals.a2PromptExceedsSkipCount} total=${summary.signals.promptExceedsSkipCount}`
          )
        );
        notes.push(
          `a2 pages=${a2.fullSlateParts ?? 'null'}`,
          `inputTokens=${a2.inputTokens}`,
          `inputChars=${a2.inputChars}`,
          `a2PromptExceedsSkips=${summary.signals.a2PromptExceedsSkipCount}`
        );
      }
    }
    return { assertions, notes };
  },
};

const checkL27c: CheckDefinition = {
  id: 'L27c',
  title: 'Main a2 compact dossier keeps all rows, games, and full dossier sections',
  fixtures: ['main'],
  paths: [
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/unifiedDossier\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
    /^src\/swarm\/engine\/constants\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const a2 = seatVisibility(summary, 'a2');
      assertions.push(assertion('main: a2 seat_visibility present', Boolean(a2)));
      if (a2) {
        const expected: Array<[string, number | boolean | null, number | boolean | null]> = [
          ['fullSlateParts', a2.fullSlateParts, MAIN_FULL_SLATE_PARTS],
          ['fullSlateGames', a2.fullSlateGames, MAIN_FIXTURE.games],
          ['rIdCount', a2.rIdCount, MAIN_FIXTURE.rows],
          ['dossierSectionsIncluded', a2.dossierSectionsIncluded, MAIN_FIXTURE.games],
          ['dossierFullSectionsIncluded', a2.dossierFullSectionsIncluded, MAIN_FIXTURE.games],
          ['dossierTruncated', a2.dossierTruncated, false],
        ];
        for (const [field, actual, wanted] of expected) {
          assertions.push(
            assertion(
              `main: a2 ${field} === ${String(wanted)}`,
              actual === wanted,
              `actual=${String(actual)}`
            )
          );
        }
        notes.push(
          `a2 rows=${a2.rIdCount}`,
          `dossiers=${a2.dossierFullSectionsIncluded}/${a2.dossierSectionsIncluded}`,
          `pages=${a2.fullSlateParts ?? 'null'}`,
          `eventGaps=${a2.gapEventCount}`
        );
      }
    }
    return { assertions, notes };
  },
};

const checkL31: CheckDefinition = {
  id: 'L31',
  title: 'Lessons contain no stale R# ids',
  fixtures: ['main', 'single'],
  paths: [
    /^src\/swarm\/engine\/memoryGrounding\.ts$/,
    /^src\/swarm\/memory\.ts$/,
    /^src\/swarm\/memory\//,
    /^src\/swarm\/contract\/wireContract\.ts$/,
    /^src\/swarm\/engine\/analystExecution\.ts$/,
  ],
  run(input) {
    const assertions: AssertionResult[] = [];
    const notes: string[] = [];
    for (const fixture of ['main', 'single'] as const) {
      const summary = summaryFor(input, fixture);
      assertions.push(...baseAssertions(fixture, summary));
      if (!summary) continue;
      const blocks = summary.signals.lessonsBlocks;
      const lessonRowIds = blocks.flatMap((block) => block.rowIds);
      assertions.push(
        assertion(
          `${fixture}: lessons blocks present`,
          blocks.length >= 1,
          `blocks=${blocks.length}`
        ),
        assertion(
          `${fixture}: zero prior-slate lines carry R# ids`,
          summary.signals.priorSlateRowLinesWithRowId === 0,
          `priorSlateRowLines=${summary.signals.priorSlateRowLines} withRowId=${summary.signals.priorSlateRowLinesWithRowId}`
        ),
        assertion(
          `${fixture}: zero R# row ids inside lessons blocks`,
          lessonRowIds.length === 0,
          `rowIds=${lessonRowIds.join(',') || '(none)'}`
        )
      );
      notes.push(
        `${fixture}: priorSlateLines=${summary.signals.priorSlateRowLines}`,
        `${fixture}: lessonBlocks=${blocks.length}`
      );
    }
    return { assertions, notes };
  },
};

const checkL30: CheckDefinition = {
  id: 'L30',
  title: 'Scorecard-mode passResult counts match analyst scorecards',
  fixtures: ['main', 'single'],
  paths: [
    /^src\/swarm\/communication\/messageBus\.ts$/,
    /^src\/swarm\/engine\/scorecard\.ts$/,
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/blackboard\.ts$/,
    /^src\/swarm\/engine\/index\.ts$/,
    /^src\/swarm\/cache\/cachePayload\.ts$/,
  ],
  run(input) {
    const assertions: AssertionResult[] = [];
    const notes: string[] = [];
    for (const fixture of ['main', 'single'] as const) {
      const summary = summaryFor(input, fixture);
      assertions.push(...baseAssertions(fixture, summary));
      if (!summary) continue;
      const passResult = summary.finalAnalysis.passResult;
      const hasPassResult =
        Boolean(passResult) &&
        typeof passResult === 'object' &&
        typeof passResult.specialistSeats === 'number' &&
        typeof passResult.specialistProposals === 'number' &&
        typeof passResult.specialistPasses === 'number' &&
        typeof passResult.allSpecialistsPassed === 'boolean' &&
        typeof passResult.passReason === 'string';
      if (!hasPassResult) {
        assertions.push(
          assertion(`${fixture}: passResult shape present`, false, `passResult=${JSON.stringify(passResult)}`)
        );
        continue;
      }

      const cards = summary.blackboard.scorecards;
      const seatsExpected = cards.length;
      const proposalsExpected = cards.filter(
        (card) => !card.unstructured && (card.picks.length > 0 || card.parlayRows.length > 0)
      ).length;
      const passesExpected = cards.filter(
        (card) => !card.unstructured && card.picks.length === 0 && card.parlayRows.length === 0
      ).length;
      const allPassedExpected =
        seatsExpected > 0 && proposalsExpected === 0 && passesExpected === seatsExpected;
      assertions.push(
        assertion(
          `${fixture}: specialistSeats matches analyst scorecards`,
          passResult.specialistSeats === seatsExpected,
          `passResult=${passResult.specialistSeats} scorecards=${seatsExpected}`
        ),
        assertion(
          `${fixture}: specialistProposals matches proposing cards`,
          passResult.specialistProposals === proposalsExpected,
          `passResult=${passResult.specialistProposals} expected=${proposalsExpected}`
        ),
        assertion(
          `${fixture}: specialistPasses matches passing cards`,
          passResult.specialistPasses === passesExpected,
          `passResult=${passResult.specialistPasses} expected=${passesExpected}`
        ),
        assertion(
          `${fixture}: allSpecialistsPassed matches seat counts`,
          passResult.allSpecialistsPassed === allPassedExpected,
          `passResult=${String(passResult.allSpecialistsPassed)} expected=${String(allPassedExpected)} seats=${seatsExpected} passes=${passesExpected} proposals=${proposalsExpected}`
        ),
        assertion(
          `${fixture}: passReason not all_specialists_passed when false`,
          passResult.allSpecialistsPassed === true ||
            passResult.passReason !== 'all_specialists_passed',
          `passReason=${passResult.passReason}`
        ),
        assertion(
          `${fixture}: final picks imply at least one specialist proposal`,
          summary.finalAnalysis.picks.length === 0 || passResult.specialistProposals >= 1,
          `finalPicks=${summary.finalAnalysis.picks.length} proposals=${passResult.specialistProposals}`
        )
      );
      notes.push(
        `${fixture}: seats=${passResult.specialistSeats} proposals=${passResult.specialistProposals} passes=${passResult.specialistPasses} allPassed=${String(passResult.allSpecialistsPassed)}`
      );
    }
    return { assertions, notes };
  },
};

const checkL40: CheckDefinition = {
  id: 'L40',
  title: 'Main a2 pages successfully into 3 pages',
  fixtures: ['main'],
  paths: [
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/unifiedDossier\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
    /^src\/swarm\/engine\/constants\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const a2 = seatVisibility(summary, 'a2');
      assertions.push(assertion('main: a2 seat_visibility present', Boolean(a2)));
      if (a2) {
        const a2Card = summary.blackboard.scorecards.find(
          (card) => card.seat.toLowerCase() === 'a2'
        );
        assertions.push(
          assertion(
            `main: a2 fullSlateParts === ${MAIN_FULL_SLATE_PARTS}`,
            a2.fullSlateParts === MAIN_FULL_SLATE_PARTS,
            `actual=${String(a2.fullSlateParts)}`
          ),
          assertion(
            `main: a2 fullSlateGames === ${MAIN_FIXTURE.games}`,
            a2.fullSlateGames === MAIN_FIXTURE.games,
            `actual=${String(a2.fullSlateGames)}`
          ),
          assertion(
            'main: a2 produced a structured scorecard',
            Boolean(a2Card) && a2Card?.unstructured === false,
            a2Card ? `seat=${a2Card.seat} unstructured=${a2Card.unstructured}` : 'no a2 scorecard'
          ),
          assertion(
            'main: a2 not degraded',
            !summary.degraded.includes('a2'),
            `degraded=${summary.degraded.join(',') || '[]'}`
          )
        );
        notes.push(
          `a2 pages=${a2.fullSlateParts ?? 'null'}`,
          `a2 scorecard=${a2Card ? 'structured' : 'missing'}`
        );
      }
    }
    return { assertions, notes };
  },
};

const checkL44: CheckDefinition = {
  id: 'L44',
  title: 'Manager JSON recovery keeps approved picks and drops foreign side-mismatch vetoes',
  fixtures: ['main'],
  paths: [
    /^src\/swarm\/agent\.ts$/,
    /^src\/swarm\/lifecycle\.ts$/,
    /^src\/swarm\/parser\/managerGuards\.ts$/,
    /^src\/swarm\/engine\/synthesisPipeline\.ts$/,
    /^src\/swarm\/engine\/verificationPipeline\.ts$/,
    /^src\/swarm\/engine\/scorecardManager\.ts$/,
    /^src\/swarm\/tools\/criticAudit\.ts$/,
    /^src\/swarm\/tools\/marketRowBinding\.ts$/,
    /^src\/swarm\/tools\/verdictV1\.ts$/,
    /^src\/swarm\/contract\//,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const final = summary.finalAnalysis;
      const pickRows = final.picks
        .map((pick) => String(pick.row ?? '').trim().toUpperCase())
        .filter(Boolean);
      const sortedPickRows = [...new Set(pickRows)].sort();
      const finalPickRowSet = new Set(pickRows);
      const validPickRows = pickRows.length > 0 && pickRows.every((row) => ROW_ID_RE.test(row));
      const verdict = final.verdict;
      const verdictPicks = Array.isArray(verdict?.picks) ? verdict.picks : [];
      const verdictPickRows = verdictPicks
        .map((pick: any) =>
          String(typeof pick === 'string' ? pick : pick?.row ?? '').trim().toUpperCase()
        )
        .filter(Boolean);
      const sortedVerdictPickRows = [...new Set(verdictPickRows)].sort();
      const vetoedLegs = Array.isArray(verdict?.vetoedLegs) ? verdict.vetoedLegs : null;
      const managerPath =
        summary.signals.managerRecoveryCount > 0 || final.managerSynthesisRecovered
          ? 'recovered'
          : summary.signals.managerFailoverCount > 0
            ? 'failover'
            : 'direct';
      const analystRows = new Set(
        analystCitedRows(summary)
          .map((row) => normalizeRowId(row))
          .filter((row): row is string => Boolean(row))
      );
      const criticRows = new Set(
        summary.blackboard.critic.picks
          .map((row) => normalizeRowId(row))
          .filter((row): row is string => Boolean(row))
      );
      const proposedRows = new Set([...analystRows, ...criticRows]);
      const picksBackedByProposals =
        pickRows.length > 0 && pickRows.every((row) => proposedRows.has(row));
      const recoveredFromAnalyst = pickRows.every((row) => analystRows.has(row));
      const sideMismatchVetoes: Array<{ row: string | null }> = (vetoedLegs ?? [])
        .filter((entry: any) => isSideMismatchReason(vetoReason(entry)))
        .map((entry: any) => ({ row: vetoTargetRow(entry) }));
      const foreignSideMismatchVetoes = sideMismatchVetoes.filter(
        ({ row }: { row: string | null }) => {
          if (!row) return false;
          return !finalPickRowSet.has(row) && !proposedRows.has(row);
        }
      );
      const sameRowSet =
        sortedPickRows.length > 0 &&
        sortedPickRows.length === sortedVerdictPickRows.length &&
        sortedPickRows.every((row, index) => row === sortedVerdictPickRows[index]);

      assertions.push(
        assertion(
          'main: manager output not repaired into null/empty picks',
          summary.signals.managerNullRepairCount === 0,
          `nullRepairCount=${summary.signals.managerNullRepairCount}`
        ),
        assertion(
          'main: final picks non-empty',
          pickRows.length > 0,
          `picks=${pickRows.join(',') || 'none'}`
        ),
        assertion(
          'main: final picks have valid R# row ids',
          validPickRows,
          `picks=${pickRows.join(',') || 'none'}`
        ),
        assertion(
          'main: final picks are backed by analyst or critic rows',
          picksBackedByProposals,
          `picks=${pickRows.join(',') || 'none'} approved=${[...proposedRows].sort().join(',') || 'none'}`
        ),
        assertion(
          'main: wageringPass false',
          final.wageringPass === false,
          `actual=${String(final.wageringPass)}`
        ),
        assertion(
          'main: criticApproved true',
          final.criticApproved === true,
          `actual=${String(final.criticApproved)}`
        ),
        assertion(
          'main: verdict_v1 present',
          Boolean(verdict),
          verdict ? `contractVersion=${String(verdict.contractVersion ?? 'n/a')}` : 'no verdict_v1'
        ),
        assertion(
          'main: verdict_v1 picks match final picks',
          sameRowSet,
          `final=${sortedPickRows.join(',') || 'none'} verdict=${sortedVerdictPickRows.join(',') || 'none'}`
        ),
        assertion(
          'main: verdict_v1 criticApproved true and wageringPass false',
          verdict?.criticApproved === true && verdict?.wageringPass === false,
          `criticApproved=${String(verdict?.criticApproved)} wageringPass=${String(verdict?.wageringPass)}`
        ),
        assertion(
          'main: verdict_v1.vetoedLegs excludes foreign side-mismatch vetoes',
          Array.isArray(vetoedLegs) && foreignSideMismatchVetoes.length === 0,
          `vetoedLegs=${Array.isArray(vetoedLegs) ? vetoedLegs.length : 'missing'} sideMismatch=${sideMismatchVetoes.length} foreign=${foreignSideMismatchVetoes.map((item: { row: string | null }) => item.row || '(unknown)').join(',') || 'none'}`
        ),
        assertion(
          'main: recovered manager picks come from analyst scorecards',
          managerPath !== 'recovered' ||
            (recoveredFromAnalyst &&
              Boolean(final.summary && /Recovered from specialist scorecards/i.test(final.summary))),
          managerPath === 'recovered'
            ? `fromAnalyst=${recoveredFromAnalyst} summary=${final.summary ? 'present' : 'missing'}`
            : `managerPath=${managerPath}`
        )
      );
      notes.push(
        `managerPath=${managerPath} failovers=${summary.signals.managerFailoverCount} recoveries=${summary.signals.managerRecoveryCount} nullRepairs=${summary.signals.managerNullRepairCount}`,
        `picks=${pickRows.join(',') || 'none'}`,
        `vetoedLegs=${Array.isArray(vetoedLegs) ? vetoedLegs.length : 'missing'} foreignSideMismatch=${foreignSideMismatchVetoes.length}`
      );
    }
    return { assertions, notes };
  },
};

const checkL78: CheckDefinition = {
  id: 'L78',
  title: 'Scorecard win_probability populates per-row ensemble, consensus side/Home/Away, manager prompt block and verdict ensemble fields',
  fixtures: ['main', 'single'],
  paths: [
    /^src\/swarm\/engine\/predictionEnsemble\.ts$/,
    /^src\/swarm\/engine\/consensusPipeline\.ts$/,
    /^src\/swarm\/engine\/scorecard\.ts$/,
    /^src\/swarm\/engine\/analystExecution\.ts$/,
    /^src\/swarm\/engine\/index\.ts$/,
    /^src\/swarm\/engine\/scorecardManager\.ts$/,
    /^src\/swarm\/engine\/blackboard\.ts$/,
    /^src\/swarm\/promptFitPolicy\.ts$/,
    /^src\/swarm\/types\.ts$/,
  ],
  run(input) {
    const summary = input.main;
    const assertions = baseAssertions('main', summary);
    const notes: string[] = [];
    if (summary) {
      const consensus = summary.consensus;
      const scorecardWinProbCount = summary.blackboard.scorecards.reduce(
        (count, card) => count + (card.winProbabilityCount ?? 0),
        0
      );
      const verdict = summary.finalAnalysis.verdict;
      const verdictPicks = Array.isArray(verdict?.picks) ? verdict.picks : [];
      const pickHasEnsemble =
        (pick: any): boolean =>
          typeof pick?.ensembleProb === 'number' &&
          Number.isFinite(pick.ensembleProb) &&
          pick.ensembleProb > 0 &&
          pick.ensembleProb < 1 &&
          typeof pick?.ensembleSide === 'string' &&
          pick.ensembleSide.trim().length > 0 &&
          Array.isArray(pick?.seatVotes) &&
          pick.seatVotes.length > 0;
      const analystRows = new Set(
        summary.blackboard.scorecards
          .flatMap((card) => card.picks)
          .map((row) => String(row).trim().toUpperCase())
          .filter(Boolean)
      );
      const analystBackedVerdictPicks = verdictPicks.filter((pick: any) =>
        analystRows.has(String(pick?.row ?? '').trim().toUpperCase())
      );
      const analystBackedWithEnsemble = analystBackedVerdictPicks.filter(pickHasEnsemble).length;
      assertions.push(
        assertion(
          'main: analyst scorecard picks carry win_probability',
          scorecardWinProbCount > 0,
          `count=${scorecardWinProbCount}`
        ),
        assertion(
          'main: per-row ensemble rows populated',
          consensus.perRowRowCount > 0,
          `rows=${consensus.perRowRowCount}`
        ),
        assertion(
          'main: per-row ensemble rows carry side attribution',
          consensus.perRowWithSideCount > 0,
          `rowsWithSide=${consensus.perRowWithSideCount}`
        ),
        assertion(
          'main: per-row ensemble rows carry Home/Away probabilities',
          consensus.perRowWithHomeAwayCount > 0,
          `rowsWithHomeAway=${consensus.perRowWithHomeAwayCount}`
        ),
        assertion(
          'main: calibrated ensemble seat probabilities populated',
          consensus.calibratedSeatProbabilityCount > 0,
          `seatsWithProbability=${consensus.calibratedSeatProbabilityCount} side=${consensus.calibratedSide ?? 'none'}`
        ),
        assertion(
          'main: verdict_v1 analyst-backed picks carry ensembleProb, ensembleSide and seatVotes',
          analystBackedVerdictPicks.length > 0 &&
            analystBackedWithEnsemble === analystBackedVerdictPicks.length,
          `verdictPicks=${verdictPicks.length} analystBacked=${analystBackedVerdictPicks.length} withEnsemble=${analystBackedWithEnsemble}`
        )
      );
      notes.push(
        `scorecardWinProbPicks=${scorecardWinProbCount}`,
        `ensembleRows=${consensus.perRowRowCount} withSide=${consensus.perRowWithSideCount} withHomeAway=${consensus.perRowWithHomeAwayCount}`,
        `seatProbabilities=${consensus.calibratedSeatProbabilityCount}`
      );
    }
    const single = input.single;
    assertions.push(...baseAssertions('single', single));
    for (const fixture of ['main', 'single'] as const) {
      const runSummary = fixture === 'main' ? summary : single;
      if (!runSummary) continue;
      const consensus = runSummary.consensus;
      assertions.push(
        assertion(
          `${fixture}: scorecard manager prompt present`,
          consensus.managerPromptPresent,
          `promptPresent=${String(consensus.managerPromptPresent)}`
        ),
        assertion(
          `${fixture}: scorecard manager prompt includes consensus header and Brier-Calibrated block`,
          consensus.managerPromptConsensusHeader && consensus.managerPromptBrierCalibrated,
          `header=${String(consensus.managerPromptConsensusHeader)} brier=${String(consensus.managerPromptBrierCalibrated)}`
        ),
        assertion(
          `${fixture}: scorecard manager prompt includes side/Home/Away, Pooled Probability and Credible Band lines`,
          consensus.managerPromptPooledProbabilityLines > 0 &&
            consensus.managerPromptSideLines > 0 &&
            consensus.managerPromptHomeAwayLines > 0 &&
            consensus.managerPromptCredibleBandLines > 0,
          `pooled=${consensus.managerPromptPooledProbabilityLines} side=${consensus.managerPromptSideLines} homeAway=${consensus.managerPromptHomeAwayLines} credibleBand=${consensus.managerPromptCredibleBandLines}`
        )
      );
      notes.push(
        `${fixture}: managerPrompt pooled=${consensus.managerPromptPooledProbabilityLines} side=${consensus.managerPromptSideLines} homeAway=${consensus.managerPromptHomeAwayLines} credibleBand=${consensus.managerPromptCredibleBandLines}`
      );
    }
    return { assertions, notes };
  },
};

const checkL76: CheckDefinition = {
  id: 'L76',
  title: 'Learning/morning live probes: calibration, diagnostics, morning readiness',
  fixtures: [],
  paths: [
    /^src\/swarm\/morning\//,
    /^src\/swarm\/feedback\//,
    /^src\/swarm\/feedback\.ts$/,
    /^src\/swarm\/learning-persistence\.ts$/,
    /^src\/swarm\/engine\/learningPipeline\.ts$/,
    /^src\/swarm\/server\/learningState\.ts$/,
    /^src\/swarm\/server\/routes\/morning\.ts$/,
    /^src\/swarm\/server\/routes\/feedback\.ts$/,
  ],
  run(input) {
    const probe = input.learningMorning;
    if (!probe) {
      return {
        assertions: [
          assertion('L76: learning/morning live probes present', false, 'no probe summary captured'),
        ],
        notes: [],
      };
    }
    const lc = probe.learningCalibration;
    const cd = probe.cortexDiagnostics;
    const mr = probe.morningReadiness;
    const assertions = [
      assertion(
        'learning: /calibrate HTTP 200 and probe ok',
        lc.httpStatus === 200 && lc.ok,
        `httpStatus=${lc.httpStatus} ${lc.detail}`
      ),
      assertion(
        'learning: /calibrate returns currentWeights and graded count',
        lc.ok,
        lc.detail
      ),
      assertion(
        'learning: /cortex/diagnostics HTTP 200 and probe ok',
        cd.httpStatus === 200 && cd.ok,
        `httpStatus=${cd.httpStatus} ${cd.detail}`
      ),
      assertion(
        'learning: diagnostics learningTelemetry has calibration, seatAccuracy, brierTrend',
        cd.ok && cd.hasCalibration && cd.seatAccuracyCount !== null && cd.brierTrendCount !== null,
        cd.detail
      ),
      assertion(
        'morning: self profile advertises morning capability',
        mr.ok && mr.morningCapability && mr.learningCalibrate,
        `app=${mr.appId ?? 'unknown'} morning=${String(mr.morningCapability)} learningCalibrate=${String(mr.learningCalibrate)}`
      ),
      assertion(
        'morning: capabilities advertises morningV2 feature',
        mr.ok && mr.morningV2Feature,
        `morningV2=${String(mr.morningV2Feature)}`
      ),
      assertion(
        'morning: capabilities lists POST /api/swarm/morning',
        mr.ok && mr.morningEndpointListed,
        `morningEndpoint=${String(mr.morningEndpointListed)}`
      ),
    ];
    const notes = [
      `calibration=${lc.detail}`,
      `diagnostics=${cd.detail}`,
      `morning=${mr.detail}`,
    ];
    return { assertions, notes };
  },
};

export const CHECKS: readonly CheckDefinition[] = [
  checkL42,
  checkL39c,
  checkL41,
  checkL27d,
  checkL40b,
  checkL27c,
  checkL31,
  checkL30,
  checkL40,
  checkL44,
  checkL78,
  checkL76,
];

export function getCheck(id: CheckId): CheckDefinition {
  const found = CHECKS.find((check) => check.id === id);
  if (!found) throw new Error(`Unknown check id: ${id}`);
  return found;
}

export function normalizeChangedPath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function checksForPaths(changedPaths: readonly string[]): CheckId[] {
  const normalized = changedPaths.map(normalizeChangedPath).filter(Boolean);
  return CHECKS.filter((check) =>
    normalized.some((path) => check.paths.some((pattern) => pattern.test(path)))
  ).map((check) => check.id);
}

export function evaluateCheck(
  definition: CheckDefinition,
  input: CheckInput
): CheckResult {
  try {
    const outcome = definition.run(input);
    return {
      id: definition.id,
      title: definition.title,
      status: passStatus(outcome.assertions),
      assertions: outcome.assertions,
      notes: outcome.notes ?? [],
      fixtures: definition.fixtures,
    };
  } catch (err: any) {
    return {
      id: definition.id,
      title: definition.title,
      status: 'FAIL',
      assertions: [
        assertion(
          `${definition.id}: check execution`,
          false,
          err?.message ? String(err.message) : String(err)
        ),
      ],
      notes: [],
      fixtures: definition.fixtures,
    };
  }
}

export function parseCheckIds(raw: string): CheckId[] {
  const ids = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const out: CheckId[] = [];
  for (const token of ids) {
    const match = CHECK_IDS.find((id) => id.toLowerCase() === token.toLowerCase());
    if (!match) {
      throw new Error(`Unknown check '${token}'. Expected one of: ${CHECK_IDS.join(', ')}`);
    }
    if (!out.includes(match)) out.push(match);
  }
  return out;
}
