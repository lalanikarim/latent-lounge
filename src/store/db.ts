// SQLite connection for ModelChat's chat domain, using Node's built-in driver (no native build).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

/** The subset of `node:sqlite` the repositories use; keeps tests able to substitute. */
export type StoreDatabase = DatabaseSync;

export type OpenStoreOptions = {
  /** File path, or ":memory:" for an ephemeral database (tests). */
  file: string;
};

/** Open (creating parents as needed) the chat-domain database with durability-friendly pragmas. */
export function openStoreDatabase({ file }: OpenStoreOptions): StoreDatabase {
  if (file !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new DatabaseSync(file);
  // WAL: readers never block the writer, which matters once SSE subscribers poll the log.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}
