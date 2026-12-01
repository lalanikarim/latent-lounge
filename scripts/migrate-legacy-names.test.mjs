/**
 * Tests for the identifier migration, against fixture databases shaped like the real ones (same CHECK
 * constraints, same column names) rather than a mock of them — the behavior under test is exactly "does this
 * rewrite survive contact with SQLite's own validation".
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { migrateDataDir } from "./migrate-legacy-names.mjs";

const LEGACY = ["modelchat", "mc_"];

function makeHarnessDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY,
      record TEXT NOT NULL CHECK (json_valid(record))
    ) STRICT;
    CREATE TABLE document_revisions (
      document_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL CHECK (json_valid(content)),
      PRIMARY KEY (document_id, seq)
    ) STRICT;
  `);
  const entry = db.prepare("insert into entries (record) values (?)");
  entry.run(JSON.stringify({ kind: "modelchat.chat_turn", data: { roomId: "r1", triggerMessage: 7 } }));
  entry.run(JSON.stringify({ kind: "pi.assistant", model: { provider: "mc_abc123", modelId: "M" }, content: [] }));
  entry.run(JSON.stringify({ kind: "pi.system", models: { "mc_abc123/M": { contextWindow: 128000 } } }));
  db.prepare("insert into document_revisions (document_id, seq, kind, content) values (?,?,?,?)").run(
    1,
    1,
    "base",
    JSON.stringify({
      model: { provider: "mc_abc123", modelId: "M" },
      extensions: { add: ["modelchat-memory", "modelchat-approvals"], remove: ["modelchat-fetch"] },
      instructions: "You are Ada.",
    }),
  );
  db.close();
}

/** A store database with tool-call history; `pending` is the case that must block a migration. */
function makeStoreDb(file, { pending = false, unapprovedTraffic = false } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL UNIQUE,
      agent_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      requires_approval INTEGER NOT NULL DEFAULT 0,
      approval_state TEXT CHECK (approval_state IN ('pending','approved','denied','expired')),
      requested_at TEXT NOT NULL,
      decided_at TEXT
    ) STRICT;
  `);
  const insert = db.prepare(
    "insert into tool_calls (task_id, agent_id, tool_name, requires_approval, approval_state, requested_at, decided_at) values (?,?,?,?,?,?,?)",
  );
  if (pending) insert.run("t_pending", "p_agent", "fetch_url", 1, "pending", "2026-01-01T00:00:00Z", null);
  // A call nobody had to approve: no approval_state, no decided_at. Must not be mistaken for a parked one.
  if (unapprovedTraffic) insert.run("t_plain", "p_agent", "remember", 0, null, "2026-01-01T00:00:00Z", null);
  insert.run("t_allowed", "p_agent", "fetch_url", 1, "approved", "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z");
  db.close();
}

function fixture(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ll-migrate-"));
  mkdirSync(path.join(dir, "agents"), { recursive: true });
  makeStoreDb(path.join(dir, "chat.sqlite"), overrides);
  makeHarnessDb(path.join(dir, "agents", "agents.sqlite"));
  return dir;
}

function readAll(dir) {
  const db = new DatabaseSync(path.join(dir, "agents", "agents.sqlite"));
  const rows = [
    ...db.prepare("select record v from entries").all().map((r) => String(r.v)),
    ...db.prepare("select content v from document_revisions").all().map((r) => String(r.v)),
  ];
  db.close();
  return rows.join("\n");
}

function legacyCount(text) {
  return LEGACY.reduce((total, token) => total + (text.split(token).length - 1), 0);
}

describe("migrate-legacy-names", () => {
  it("rewrites every stored identifier and is idempotent", () => {
    const dir = fixture();
    expect(legacyCount(readAll(dir))).toBeGreaterThan(0);

    // Dry run must be observably inert, not merely "we did not commit yet".
    migrateDataDir(dir, { apply: false });
    expect(legacyCount(readAll(dir))).toBeGreaterThan(0);

    const applied = migrateDataDir(dir, { apply: true });
    expect(legacyCount(readAll(dir))).toBe(0);
    const migrated = readAll(dir);
    expect(migrated).toContain("latentlounge.chat_turn");
    expect(migrated).toContain("latentlounge-memory");
    expect(migrated).toContain("latentlounge-fetch");
    expect(migrated).toContain("latentlounge-approvals");
    // Provider ids are rewritten whole, hash preserved, including inside pi-ai's provider/modelId key.
    expect(migrated).toContain("ll_abc123");
    expect(migrated).toContain('"ll_abc123/M"');
    // Payload that was never a legacy identifier is untouched.
    expect(migrated).toContain("You are Ada.");

    const again = migrateDataDir(dir, { apply: true });
    for (const result of Object.values(again)) expect(result.changed ?? 0).toBe(0);
    expect(applied).toBeTruthy();
  });

  it("refuses while a tool call awaits approval, and writes nothing", () => {
    const dir = fixture({ pending: true });
    const before = readAll(dir);
    expect(() => migrateDataDir(dir, { apply: true })).toThrow(/awaiting approval/);
    expect(readAll(dir)).toBe(before);
  });

  it("does not mistake tool calls that never needed approval for parked ones", () => {
    // The first version of this guard asked "has no decision", which is also true of every call nobody had to
    // approve — turning ordinary traffic into a permanent refusal to migrate.
    const dir = fixture({ unapprovedTraffic: true });
    expect(() => migrateDataDir(dir, { apply: true })).not.toThrow();
    expect(legacyCount(readAll(dir))).toBe(0);
  });

  it("refuses rather than half-rewriting a row whose identifier sits somewhere no rule reaches", () => {
    const dir = fixture();
    const db = new DatabaseSync(path.join(dir, "agents", "agents.sqlite"));
    // Id bounded by spaces instead of quotes/slashes: replacing it here would be a guess about prose.
    db.prepare("insert into entries (record) values (?)").run(
      JSON.stringify({ kind: "pi.assistant", content: [{ type: "text", text: "we were mc_zzz9 back then" }] }),
    );
    db.close();

    const before = readAll(dir);
    expect(() => migrateDataDir(dir, { apply: true })).toThrow(/legacy identifier/);
    expect(readAll(dir)).toBe(before);
  });
});
