// SQLite connection for Latent Lounge's chat domain, using Node's built-in driver (no native build).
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
  // busy_timeout before anything else. Switching to WAL needs an exclusive lock, and without a timeout
  // that pragma fails outright (SQLITE_BUSY) if another process holds the file — normally this same
  // server's previous instance still shutting down, which made restarts intermittently fatal.
  db.exec("PRAGMA busy_timeout = 5000");
  // WAL: readers never block the writer, which matters once SSE subscribers poll the log.
  for (let attempt = 1; ; attempt += 1) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      break;
    } catch (error) {
      // The busy timeout covers ordinary contention; a lock held longer than that gets a clear message
      // instead of an opaque pragma failure at boot.
      if (attempt >= 3) {
        throw new Error(
          `could not enable WAL mode on ${file}: another process holds the database. `
          + "Run one server per DATA_DIR (see SPIKE-HA.md).",
          { cause: error },
        );
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * attempt);
    }
  }
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}
