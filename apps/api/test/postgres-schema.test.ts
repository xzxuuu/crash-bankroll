import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { RoundStatus } from "@crash/shared";

const migration = (): string =>
  readFileSync(
    fileURLToPath(new URL("../../../migrations/001_init.sql", import.meta.url)),
    "utf8"
  );

// Scanning the source for table names catches a query against a table the migration never
// creates. The comments are stripped first, because prose about a driver reads much like
// sql to a regular expression, and a test that fails on a rewritten comment is a test that
// teaches the next person to avoid writing the explanation.
const persistence = (): string =>
  readFileSync(fileURLToPath(new URL("../src/postgres-persistence.ts", import.meta.url)), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");

// The schema is checked here by reading it, which holds whether or not a database is
// available. Each constraint below is one the layer's correctness rests on, and each one
// failing is silent: the code carries on and the damage only shows up as a duplicated
// payout or a bet that cannot be found. postgres-persistence.integration.test.ts runs the
// same schema against a real database and is the stronger of the two.
describe("the schema the postgres persistence depends on", () => {
  it("has a table for every one the persistence layer writes to", () => {
    const created = new Set(
      [...migration().matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1] ?? "")
    );
    const referenced = new Set(
      [...persistence().matchAll(/\b(?:insert into|update|from|delete from) (\w+)/gi)].map(
        (m) => (m[1] ?? "").toLowerCase()
      )
    );
    // schema_migrations is applied by the migration runner rather than by the layer
    referenced.delete("schema_migrations");
    expect([...referenced].filter((table) => !created.has(table))).toEqual([]);
    expect(referenced.size).toBeGreaterThan(3);
  });

  it("allows every round status the engine can persist", () => {
    // The engine maps a voided round to settled before it writes, so "voided" is
    // deliberately absent. If a status is ever added to the engine without the constraint
    // following, every write of a round in that state fails against a real database.
    const check = /rounds \([\s\S]*?status TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/.exec(
      migration()
    );
    expect(check).not.toBeNull();
    const allowed = new Set(
      (check?.[1] ?? "").split(",").map((value) => value.trim().replace(/'/g, ""))
    );
    const persisted: RoundStatus[] = [
      "waiting",
      "countdown",
      "active",
      "crashed",
      "settled"
    ];
    expect([...persisted].filter((status) => !allowed.has(status))).toEqual([]);
    expect(allowed.has("voided")).toBe(false);
  });

  it("keeps the constraints that make recording an event idempotent", () => {
    // Every write path in the layer ends in an on conflict clause, and each one only
    // suppresses a duplicate because the named constraint exists. Dropping a constraint
    // turns a replayed chain event into a second payout rather than a no-op.
    const sql = migration();
    const conflicts = new Set(
      [...persistence().matchAll(/on conflict \(([a-z_, ]+)\)/gi)].map((m) =>
        (m[1] ?? "").replace(/\s+/g, " ").trim()
      )
    );
    expect([...conflicts].sort()).toEqual(["bet_id", "event_id", "round_id"]);
    const flattened = sql.replace(/\s+/g, " ");
    for (const column of conflicts) {
      // Both forms have to count. Most of these are declared on the column itself
      // ("event_id TEXT PRIMARY KEY"), and a primary key is a unique constraint too.
      const unique = new RegExp(
        `\\b${column}\\b[^,;)]*?\\b(UNIQUE|PRIMARY KEY)\\b`,
        "i"
      );
      expect(flattened).toMatch(unique);
    }
  });

  it("binds a settlement to the bet it pays, so a payout cannot be attached elsewhere", () => {
    // The layer writes a settlement keyed on the bet and relies on the composite foreign
    // key to refuse one whose round, player or amount disagree with the bet.
    const sql = migration();
    expect(sql).toMatch(/CONSTRAINT settlements_bet_consistency_fk/);
    expect(sql).toMatch(/FOREIGN KEY \(bet_id, round_id, player, amount\)/i);
    expect(sql).toMatch(/bets_settlement_identity_unique UNIQUE \(id, round_id, player, amount\)/i);
  });
});
