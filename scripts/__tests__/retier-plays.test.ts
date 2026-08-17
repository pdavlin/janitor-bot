import { test, expect, describe, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { createDatabase, insertPlay } from "../../src/storage/db";
import { loadRows, recomputeTiers, applyRetier, summarize } from "../retier-plays";
import type { DetectedPlay } from "../../src/types/play";

let db: Database;

function makePlay(overrides: Partial<DetectedPlay> = {}): DetectedPlay {
  return {
    gamePk: 100,
    playIndex: 1,
    date: "2026-08-14",
    fielderId: 7,
    fielderName: "Jake Mangum",
    fielderPosition: "CF",
    runnerId: 1,
    runnerName: "Some Runner",
    targetBase: "Home",
    batterName: "Some Batter",
    inning: 4,
    halfInning: "top",
    awayScore: 0,
    homeScore: 1,
    awayTeam: "BOS",
    homeTeam: "PIT",
    description: "CF -> SS -> C",
    creditChain: "CF -> SS -> C",
    tier: "medium",
    outs: 3,
    runnersOn: "1st",
    playId: null,
    fetchStatus: null,
    videoUrl: null,
    videoTitle: null,
    ...overrides,
  };
}

beforeEach(() => {
  db = createDatabase(":memory:");
});

describe("retier-plays", () => {
  test("a relay-to-Home stored as medium (old video bonus) re-tiers to low", () => {
    // Play 568's shape: CF -> SS -> C, tiered medium only because an MLB
    // clip existed at detection. Home(4) + relay(-2) = 2 -> low.
    insertPlay(db, makePlay({ tier: "medium", videoUrl: "https://mlb.example/clip.mp4" }));

    const recomputed = recomputeTiers(loadRows(db));
    expect(recomputed).toHaveLength(1);
    expect(recomputed[0]!.oldTier).toBe("medium");
    expect(recomputed[0]!.newTier).toBe("low");
    expect(recomputed[0]!.changed).toBe(true);
  });

  test("rows already matching the scorer are left alone", () => {
    insertPlay(db, makePlay({ playIndex: 1, creditChain: "RF -> C", tier: "high" }));
    insertPlay(db, makePlay({ playIndex: 2, runnerId: 2, tier: "low" }));

    const recomputed = recomputeTiers(loadRows(db));
    expect(recomputed.every((r) => !r.changed)).toBe(true);
    expect(summarize(recomputed)).toEqual({ total: 2, retiered: 0, byTransition: {} });
  });

  test("applyRetier writes only changed rows and is idempotent", () => {
    insertPlay(db, makePlay({ playIndex: 1, tier: "medium" }));
    insertPlay(db, makePlay({ playIndex: 2, runnerId: 2, creditChain: "RF -> C", tier: "high" }));

    const first = applyRetier(db, recomputeTiers(loadRows(db)));
    expect(first).toBe(1);

    const tiers = db
      .prepare("SELECT play_index, tier FROM plays ORDER BY play_index;")
      .all() as Array<{ play_index: number; tier: string }>;
    expect(tiers).toEqual([
      { play_index: 1, tier: "low" },
      { play_index: 2, tier: "high" },
    ]);

    const second = applyRetier(db, recomputeTiers(loadRows(db)));
    expect(second).toBe(0);
  });

  test("summarize groups changed rows by transition", () => {
    insertPlay(db, makePlay({ playIndex: 1, tier: "medium" }));
    insertPlay(db, makePlay({ playIndex: 2, runnerId: 2, tier: "medium" }));
    insertPlay(db, makePlay({ playIndex: 3, runnerId: 3, creditChain: "RF -> C", tier: "medium" }));

    const summary = summarize(recomputeTiers(loadRows(db)));
    expect(summary.total).toBe(3);
    expect(summary.retiered).toBe(3);
    expect(summary.byTransition).toEqual({ "medium -> low": 2, "medium -> high": 1 });
  });
});
