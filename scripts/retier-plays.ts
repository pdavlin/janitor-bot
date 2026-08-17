#!/usr/bin/env bun
/**
 * One-shot migration that recomputes `tier` for every stored play using
 * the current `calculateTier` rules and rewrites the rows whose tier
 * changed.
 *
 * Why: tier is computed once at detection and never revisited. When a
 * scoring input is dropped (the video-availability bonus, removed because
 * clip availability says nothing about the throw) or a rule changes,
 * history keeps the old tiers and the site shows plays that no longer
 * match the rules it describes. This script brings stored rows back in
 * line with the scorer.
 *
 * Only mechanics feed the tier (target base, credit chain, overturn,
 * throw velocity), so re-tiering history is safe: nothing about a play's
 * mechanics changes after the fact.
 *
 * Run after deploy:
 *
 *   PATH=/home/exedev/.bun/bin:$PATH bun run scripts/retier-plays.ts
 *
 * Idempotent: a second run finds zero changed rows.
 *
 * Pass `--dry-run` to print the transition report without writing.
 */

import { Database } from "bun:sqlite";
import { calculateTier } from "../src/detection/ranking";
import type { Tier } from "../src/types/play";

interface PlayRow {
  id: number;
  game_pk: number;
  play_index: number;
  target_base: string;
  credit_chain: string;
  is_overturned: number;
  throw_velocity: number | null;
  tier: Tier;
}

interface RecomputedRow {
  id: number;
  game_pk: number;
  play_index: number;
  oldTier: Tier;
  newTier: Tier;
  changed: boolean;
}

function loadRows(db: Database): PlayRow[] {
  return db
    .prepare(
      `SELECT id, game_pk, play_index, target_base, credit_chain,
              is_overturned, throw_velocity, tier
       FROM plays
       ORDER BY id ASC;`,
    )
    .all() as PlayRow[];
}

function recomputeTiers(rows: PlayRow[]): RecomputedRow[] {
  return rows.map((r) => {
    const newTier = calculateTier({
      targetBase: r.target_base,
      creditChain: r.credit_chain,
      isOverturned: r.is_overturned === 1,
      throwVelocity: r.throw_velocity,
    });
    return {
      id: r.id,
      game_pk: r.game_pk,
      play_index: r.play_index,
      oldTier: r.tier,
      newTier,
      changed: r.tier !== newTier,
    };
  });
}

function applyRetier(db: Database, recomputed: RecomputedRow[]): number {
  const changed = recomputed.filter((r) => r.changed);
  const update = db.prepare(`UPDATE plays SET tier = $tier WHERE id = $id;`);
  const tx = db.transaction((items: RecomputedRow[]) => {
    for (const r of items) update.run({ $id: r.id, $tier: r.newTier });
  });
  tx(changed);
  return changed.length;
}

function summarize(recomputed: RecomputedRow[]): {
  total: number;
  retiered: number;
  byTransition: Record<string, number>;
} {
  const byTransition: Record<string, number> = {};
  let retiered = 0;
  for (const r of recomputed) {
    if (!r.changed) continue;
    retiered++;
    const key = `${r.oldTier} -> ${r.newTier}`;
    byTransition[key] = (byTransition[key] ?? 0) + 1;
  }
  return { total: recomputed.length, retiered, byTransition };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const dbPath = process.env.DB_PATH ?? "./janitor-throws.db";

  const db = new Database(dbPath);
  try {
    const recomputed = recomputeTiers(loadRows(db));
    const summary = summarize(recomputed);

    process.stdout.write(
      `Scored ${summary.total} plays. ${summary.retiered} would change tier:\n`,
    );
    for (const [transition, count] of Object.entries(summary.byTransition)) {
      process.stdout.write(`  ${transition}: ${count}\n`);
    }

    if (dryRun) {
      process.stdout.write("\n--dry-run: no rows updated\n");
      return;
    }

    const written = applyRetier(db, recomputed);
    process.stdout.write(`\nUpdated ${written} rows.\n`);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`retier-plays failed: ${String(err)}\n`);
    process.exit(1);
  });
}

export { loadRows, recomputeTiers, applyRetier, summarize };
