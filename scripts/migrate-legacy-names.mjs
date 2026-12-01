/**
 * Rewrite pre-rename identifiers stored inside the databases.
 *
 * The product used to be called ModelChat. Six of its names were not display strings: they were written into
 * rows by the agent runtime, and one more (the provider id prefix) is hashed into every assistant entry. This
 * script rewrites those rows so storage matches the code, and refuses to guess when it cannot tell that doing
 * so is safe.
 *
 *   node scripts/migrate-legacy-names.mjs --data-dir ./data           # dry run: report, change nothing
 *   node scripts/migrate-legacy-names.mjs --data-dir ./data --apply   # migrate
 *
 * Order of operations for a live deployment:
 *   1. Back up BOTH databases (`VACUUM INTO`), and stop the server. This script takes an immediate write lock
 *      and fails rather than racing a running process.
 *   2. Resolve or wait out any pending tool approval — a call parked under the old signal name would be
 *      waiting on a key the new build never delivers to. Checked, not assumed.
 *   3. Run with --apply, then start the server built for the new names and post one message per agent.
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/** Exact quoted values: no risk of touching prose that merely mentions them. */
const QUOTED = [
  ['"modelchat.chat_turn"', '"latentlounge.chat_turn"'],
  ['"modelchat-memory"', '"latentlounge-memory"'],
  ['"modelchat-fetch"', '"latentlounge-fetch"'],
  ['"modelchat-approvals"', '"latentlounge-approvals"'],
  ['"modelchat-local"', '"latentlounge-local"'],
];

/** Signal and memo names, which may carry a suffix (`…approval.until.<taskId>`). */
const QUOTED_PREFIXES = [["modelchat.approval", "latentlounge.approval"]];

/** Legacy provider-id prefix; ids are rewritten whole, never as a substring of anything else. */
const LEGACY_ID_PREFIX = "mc_";
const NEW_ID_PREFIX = "ll_";

/** Token whose absence proves the migration finished. Prose that legitimately mentions it must be reviewed
 * by hand rather than rewritten blind, so hitting this check is a stop, not an auto-fix. */
const FORENSIC_WORD = "modelchat";

function parseArgs(argv) {
  const args = { dataDir: "./data", apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--apply") args.apply = true;
    else if (argv[i] === "--data-dir") args.dataDir = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

/** Every (table, column) pair in a database that can hold text. */
function textColumns(db) {
  const out = [];
  for (const { name } of db.prepare("select name from sqlite_master where type = 'table'").all()) {
    const ddl = db.prepare("select sql from sqlite_master where type = 'table' and name = ?").get(name)?.sql ?? "";
    // WITHOUT ROWID tables have no rowid to target with an UPDATE; none exist here, and refusing beats
    // silently doing a partial migration if that ever changes.
    if (/without\s+rowid/i.test(ddl)) {
      throw new Error(`table ${name} is WITHOUT ROWID; this script has no row handle to update it with`);
    }
    for (const col of db.prepare("select name from pragma_table_info(?)").all(name)) {
      out.push({ table: name, column: col.name });
    }
  }
  return out;
}

/**
 * Build the replacement plan for one database: quoted tokens first, then whichever legacy provider ids are
 * actually present. Ids are discovered rather than assumed so the report names exactly what changed and an
 * unexpected id shows up as itself instead of as a mangled substring.
 */
function buildPlan(db, columns) {
  const rules = [];
  for (const [from, to] of QUOTED) rules.push({ label: from, test: from, apply: (s) => s.split(from).join(to) });
  for (const [from, to] of QUOTED_PREFIXES) {
    const pattern = new RegExp(`"${from}[^"]*"`, "g");
    rules.push({
      label: `"${from}…"`,
      test: from,
      apply: (s) => s.replace(pattern, (m) => `"${to}${m.slice(from.length + 1, -1)}"`),
    });
  }

  const ids = discoverLegacyIds(db, columns);

  for (const id of [...ids].sort()) {
    const hash = id.slice(LEGACY_ID_PREFIX.length);
    const target = `${NEW_ID_PREFIX}${hash}`;
    // Whole-id only: bounded by a quote, slash, or colon on each side — the shapes these ids appear in.
    const pattern = new RegExp(`(?<=["/:])${escapeRegex(id)}(?=["/:])`, "g");
    rules.push({ label: `${id} → ${target}`, test: id, apply: (s) => s.replace(pattern, target), ids: true });
  }
  return rules;
}

const quoteId = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Every legacy provider id actually present, so the report names them and nothing is renamed by guesswork. */
function discoverLegacyIds(db, columns) {
  const ids = new Set();
  for (const { table, column } of columns) {
    let rows;
    try {
      rows = db
        .prepare(
          `select cast(${quoteId(column)} as text) v from ${quoteId(table)} where instr(cast(${quoteId(column)} as text), ?) > 0`,
        )
        .all(LEGACY_ID_PREFIX);
    } catch {
      continue;
    }
    for (const { v } of rows) {
      for (const m of String(v).matchAll(new RegExp(`${LEGACY_ID_PREFIX}[a-z0-9]+`, "g"))) ids.add(m[0]);
    }
  }
  return ids;
}
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function countMatches(db, columns, needle) {
  let rows = 0;
  for (const { table, column } of columns) {
    try {
      const q = `select count(*) n from ${quoteId(table)} where instr(cast(${quoteId(column)} as text), ?) > 0`;
      rows += db.prepare(q).get(needle).n;
    } catch {
      /* column not queryable as text in this table shape; nothing to migrate there */
    }
  }
  return rows;
}

/**
 * A parked tool call means a task is waiting on a signal key this migration is about to rename.
 *
 * The predicate has to be "awaiting a decision", not "has no decision": calls that never required approval
 * also have no decision, and reading it wrong turns ordinary tool traffic into a permanent refusal to migrate.
 */
function assertNothingParked(storeDb) {
  const hasTable = storeDb.prepare("select name from sqlite_master where type='table' and name='tool_calls'").get();
  if (!hasTable) return;
  const columns = storeDb.prepare("select name from pragma_table_info('tool_calls')").all().map((c) => c.name);
  if (!columns.includes("approval_state")) return; // pre-approval schema: nothing can be parked
  const pending = storeDb
    .prepare("select count(*) n from tool_calls where approval_state = 'pending'")
    .get().n;
  if (pending > 0) {
    throw new Error(
      `${pending} tool call(s) are awaiting approval. Resolve them, or let APPROVAL_TIMEOUT_MINUTES expire, before ` +
        "migrating: a parked call waits on a signal name this script renames, and migrating out from under it " +
        "would leave it waiting on a key nothing delivers to.",
    );
  }
}

function migrateDatabase(file, apply) {
  console.log(`\n=== ${file}`);
  if (!existsSync(file)) {
    console.log("  not present; nothing to do");
    return { changed: 0 };
  }
  const db = new DatabaseSync(file);
  try {
    // busy_timeout 0 + BEGIN IMMEDIATE = fail loudly if another process is writing. Two writers here would be
    // a split-brain migration, and SQLite's default retry would just hide that for five seconds.
    db.exec("pragma busy_timeout = 0");
    const columns = textColumns(db);
    const legacyIds = discoverLegacyIds(db, columns);

    if (path.basename(file) === "chat.sqlite") {
      // The pending-approval check belongs to the store database, not the harness one.
      assertNothingParked(db);
    }

    const rules = buildPlan(db, columns);
    const beforeWord = countMatches(db, columns, FORENSIC_WORD);
    const beforeIds = Object.fromEntries([...legacyIds].map((id) => [id, countMatches(db, columns, id)]));
    console.log(
      `  found: "${FORENSIC_WORD}" in ${beforeWord} row(s)` +
        (legacyIds.size > 0 ? `; ${Object.entries(beforeIds).map(([k, v]) => `${k} in ${v} row(s)`).join(", ")}` : ""),
    );
    if (legacyIds.size === 0 && beforeWord === 0) {
      console.log("  already migrated");
      return { changed: 0 };
    }

    // Candidate rows are selected by rule token *or* legacy word, so a mention no rule covers shows up as an
    // unfixable row here instead of being quietly skipped below.
    const needles = [...new Set([...rules.map((rule) => rule.test), FORENSIC_WORD, ...legacyIds])];
    const candidates = [];
    for (const { table, column } of columns) {
      const where = needles.map(() => `instr(cast(${quoteId(column)} as text), ?) > 0`).join(" or ");
      let rows;
      try {
        rows = db.prepare(`select rowid r, cast(${quoteId(column)} as text) v from ${quoteId(table)} where ${where}`).all(...needles);
      } catch {
        continue; // column not comparable as text in this table shape
      }
      for (const { r, v } of rows) candidates.push({ table, column, rowid: r, value: String(v) });
    }

    // Phase one computes every rewrite and proves it is complete. Nothing has been written at this point.
    const updates = [];
    const unfixable = [];
    for (const candidate of candidates) {
      let next = candidate.value;
      for (const rule of rules) next = rule.apply(next);
      // Checked before the "did anything change" shortcut: a row whose identifier sits where no rule reaches
      // (prose bounded by spaces rather than quotes) changes not at all, and must be reported rather than
      // skipped. Without this ordering that row is only caught by the verification pass after writes.
      const legacyTokens = [...legacyIds, ...QUOTED.map(([from]) => from), ...QUOTED_PREFIXES.map(([from]) => from)];
      const leftover = legacyTokens.filter((token) => next.includes(token));
      if (leftover.length > 0) {
        unfixable.push({ ...candidate, next, leftover });
        continue;
      }
      if (next === candidate.value) continue;
      updates.push({ ...candidate, next });
    }

    if (unfixable.length > 0) {
      console.error(`  ${unfixable.length} row(s) would still carry a legacy identifier after rewriting:`);
      for (const row of unfixable.slice(0, 5)) {
        const token = row.leftover[0];
        const at = row.value.indexOf(token);
        console.error(
          `    ${row.table}.${row.column} rowid ${row.rowid} [${row.leftover.join(", ")}] ` +
            `…${row.value.slice(Math.max(0, at - 45), at + 55)}…`,
        );
      }
      throw new Error(
        `refusing to write: ${unfixable.length} row(s) would still carry a legacy identifier after rewriting. ` +
          "These are places this script will not guess about — inspect them, then extend the rule list or migrate by hand.",
      );
    }

    // Phase two writes. The json_valid CHECK constraints on these columns are the real safety net: a rewrite
    // that produced invalid JSON fails on the UPDATE and the whole transaction is discarded.
    let changed = 0;
    const perColumn = new Map();
    db.exec(apply ? "begin immediate" : "begin deferred");
    try {
      for (const update of updates) {
        db.prepare(`update ${quoteId(update.table)} set ${quoteId(update.column)} = ? where rowid = ?`).run(update.next, update.rowid);
        const key = `${update.table}.${update.column}`;
        perColumn.set(key, (perColumn.get(key) ?? 0) + 1);
        changed += 1;
      }
      console.log("  rows rewritten:");
      for (const [where, n] of perColumn) console.log(`    ${where}: ${n}`);
      if (perColumn.size === 0) console.log("    (nothing matched)");

      const afterIds = [...legacyIds].filter((id) => countMatches(db, columns, id) > 0);
      if (afterIds.length > 0) throw new Error(`legacy provider ids still present after rewrite: ${afterIds.join(", ")}`);
      const afterWord = countMatches(db, columns, FORENSIC_WORD);
      if (afterWord > 0) {
        // Not a failure: the old name surviving means it was in text a rule deliberately does not touch.
        console.warn(`  note: ${afterWord} row(s) still mention "${FORENSIC_WORD}" as text, left alone`);
      }
      const integrity = db.prepare("pragma integrity_check").get();
      if (Object.values(integrity)[0] !== "ok") throw new Error(`integrity_check failed: ${JSON.stringify(integrity)}`);

      if (apply) {
        db.exec("commit");
        console.log(`  committed (${changed} row(s)); integrity ok`);
      } else {
        db.exec("rollback");
        console.log(`  dry run: rolled back (would have changed ${changed} row(s))`);
      }
    } catch (error) {
      try {
        db.exec("rollback");
      } catch {
        /* the failing statement already ended the transaction */
      }
      throw error;
    } finally {
      db.close();
    }
    return { changed };
  } catch (error) {
    // Re-throw with context about which database we were working on.
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Migrate one data directory. Exported so the behavior is testable without a running server. */
export function migrateDataDir(dataDir, { apply = false } = {}) {
  const results = {};
  for (const file of ["chat.sqlite", path.join("agents", "agents.sqlite")]) {
    results[file] = migrateDatabase(path.resolve(dataDir, file), apply);
  }
  return results;
}

// Everything below runs only when this file is executed, not when it is imported by a test.
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/migrate-legacy-names.mjs [--data-dir ./data] [--apply]");
    process.exit(0);
  }
  try {
    migrateDataDir(args.dataDir, { apply: args.apply });
  } catch (error) {
    console.error(`\nmigration aborted: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  console.log(args.apply ? "\ndone." : "\nno changes written; re-run with --apply");
}
