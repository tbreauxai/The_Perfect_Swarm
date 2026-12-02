import { describe, expect, it, vi } from "vitest";
import { parseAndValidateJudgeOutputV2 } from "./judgePrompt.ts";

// Dec 1 repro: every Swarm morning judgment since Nov 25 ~1:20 PM CT is rejected with
//   [MorningJudge] Rejected v2 judgment ...: schema: (root): Unrecognized key: "diagnostics"
//   (and Unrecognized keys: "criticApproved", "diagnostics" on Nov 30)
// The engine attaches finalAnalysis.diagnostics (engine/index.ts:1242, commit ee78862 Nov 25 13:11 CT) and criticApproved,
// morning/index.ts:271-276 strips only tools_called, and JudgmentV2Schema is .strict() (morning/judgment.ts:59).
// A valid v2 judgment plus engine metadata must still validate.
const game: any = {
  eventId: "nba-401910068",
  sport: "basketball_nba",
  homeTeam: "Cleveland Cavaliers",
  awayTeam: "Indiana Pacers",
  gameDate: "2026-12-01",
  oddsSnapshot: null,
};
const valid = {
  schemaVersion: 2,
  eventId: "nba-401910068",
  sport: "NBA",
  side: "home",
  projMargin: 6.5,
  projTotal: 228.5,
  totalLean: "over",
  confidence: 0.6,
  reasons: ["Cleveland home edge with better recent form"],
};

describe("morning v2 parser vs engine metadata keys", () => {
  it("accepts a valid v2 judgment carrying engine diagnostics/criticApproved", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const baseline: any = parseAndValidateJudgeOutputV2(valid, game);
    expect(baseline.ok).toBe(true); // control: the same object without engine keys passes
    const withMeta: any = parseAndValidateJudgeOutputV2(
      { ...valid, diagnostics: { totalMs: 21000, seats: [] }, criticApproved: true },
      game,
    );
    expect(withMeta.ok).toBe(true); // fails on main: Unrecognized keys "criticApproved", "diagnostics"
  });
});
