import { describe, it, expect, vi, afterEach } from "vitest";
import {
  annotateRowsWithVigFreeMarketProbability,
  formatCompactDossierRows,
  getVigFreeMarketProbabilitiesByRow,
} from "./unifiedDossier.ts";

function makeHeader(options: Array<{ id: string; text: string }>): any {
  return {
    eventId: "E1",
    sport: "basketball_nba",
    away: "Away",
    home: "Home",
    options,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Vig-free market grouping", () => {
  it("gives ML, SPR and TOT pairs their own 100% sums and never shares a TOT pool with ML", () => {
    const header = makeHeader([
      { id: "R1", text: "ML Home (-200)" },
      { id: "R2", text: "ML Away (+170)" },
      { id: "R3", text: "SPR Home -3.5 (-110)" },
      { id: "R4", text: "SPR Away +3.5 (-110)" },
      { id: "R5", text: "TOT O 220.5 (-110)" },
      { id: "R6", text: "TOT U 220.5 (-110)" },
    ]);
    const fair = getVigFreeMarketProbabilitiesByRow(header);
    const ml = (fair.get("R1") ?? 0) + (fair.get("R2") ?? 0);
    const spr = (fair.get("R3") ?? 0) + (fair.get("R4") ?? 0);
    const tot = (fair.get("R5") ?? 0) + (fair.get("R6") ?? 0);
    expect(ml).toBeCloseTo(100, 1);
    expect(spr).toBeCloseTo(100, 1);
    expect(tot).toBeCloseTo(100, 1);
    expect(fair.get("R1")).toBeCloseTo(64.3, 1);
    expect(fair.get("R2")).toBeCloseTo(35.7, 1);
    // A two-way total pair is 50/50 at equal prices, not the 64.3/35.7 ML split.
    expect(fair.get("R5")).toBeCloseTo(50, 1);
    expect(fair.get("R6")).toBeCloseTo(50, 1);
    expect(fair.get("R5")).not.toBeCloseTo(fair.get("R1")!, 1);
    expect(fair.get("R6")).not.toBeCloseTo(fair.get("R2")!, 1);

    const compact = formatCompactDossierRows(header);
    expect(compact).toContain("R5:TOT O 220.5 mkt=50.0%");
    expect(compact).toContain("R6:TOT U 220.5 mkt=50.0%");
  });

  it("maps TOT, TOTAL, O/U, Over/Under and Total Runs labels to total pools", () => {
    const variants: Array<[string, string, string]> = [
      ["TOT Over 220.5 (-110)", "TOT Under 220.5 (-110)", "220.5"],
      ["TOTAL Over 220.5 (-110)", "TOTAL Under 220.5 (-110)", "220.5"],
      ["O/U 220.5 (-110)", "O/U 220.5 (-110)", "220.5"],
      ["Over/Under 220.5 (-110)", "Over/Under 220.5 (-110)", "220.5"],
      ["Total Runs Over 8.5 (-110)", "Total Runs Under 8.5 (-110)", "8.5"],
    ];
    for (const [overText, underText] of variants) {
      const header = makeHeader([
        { id: "R1", text: "ML Home (-200)" },
        { id: "R2", text: "ML Away (+170)" },
        { id: "R3", text: overText },
        { id: "R4", text: underText },
      ]);
      const fair = getVigFreeMarketProbabilitiesByRow(header);
      expect(fair.get("R1")).toBeCloseTo(64.3, 1);
      expect(fair.get("R2")).toBeCloseTo(35.7, 1);
      expect((fair.get("R3") ?? 0) + (fair.get("R4") ?? 0)).toBeCloseTo(100, 1);
      expect(fair.get("R3")).toBeCloseTo(50, 1);
    }
  });

  it("leaves a one-sided total row unset instead of normalizing it with the ML pair", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const header = makeHeader([
      { id: "R1", text: "ML Home (-200)" },
      { id: "R2", text: "ML Away (+170)" },
      { id: "R3", text: "TOT O 220.5 (-110)" },
    ]);
    const fair = getVigFreeMarketProbabilitiesByRow(header);
    expect((fair.get("R1") ?? 0) + (fair.get("R2") ?? 0)).toBeCloseTo(100, 1);
    expect(fair.get("R3")).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("expected exactly 2 priced rows, got 1"));
    const compact = formatCompactDossierRows(header);
    expect(compact).not.toContain("R3:TOT O 220.5 mkt=");
  });

  it("leaves a three-row total group unset and logs the reason", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const header = makeHeader([
      { id: "R1", text: "ML Home (-200)" },
      { id: "R2", text: "ML Away (+170)" },
      { id: "R3", text: "TOT O 220.5 (-110)" },
      { id: "R4", text: "TOT U 220.5 (-110)" },
      { id: "R5", text: "TOT O 220.5 (+120)" },
    ]);
    const fair = getVigFreeMarketProbabilitiesByRow(header);
    expect((fair.get("R1") ?? 0) + (fair.get("R2") ?? 0)).toBeCloseTo(100, 1);
    expect(fair.get("R3")).toBeUndefined();
    expect(fair.get("R4")).toBeUndefined();
    expect(fair.get("R5")).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("got 3"));
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("Market pct left unset"));
  });

  it("annotates ML and TOT row strings without merging their pools", () => {
    const annotated = annotateRowsWithVigFreeMarketProbability(
      "R1: ML Home(-200) | R2: ML Away(+170) | R5: TOT O 220.5(-110) | R6: TOT U 220.5(-110)",
    );
    expect(annotated).toContain("R1: ML Home(-200) mkt=64.3%");
    expect(annotated).toContain("R2: ML Away(+170) mkt=35.7%");
    expect(annotated).toContain("R5: TOT O 220.5(-110) mkt=50.0%");
    expect(annotated).toContain("R6: TOT U 220.5(-110) mkt=50.0%");
  });
});
