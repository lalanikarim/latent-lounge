// SQL schema and migrations for Latent Lounge's own state (chat domain + agent registry).
//
// Deliberate boundary: this database holds the CHAT domain only — participants, rooms/DMs,
// messages, agent configs, memory documents. The durable agent runtime keeps its own state in
// a separate pi-durable SQLite file, so a schema change here can never corrupt agent history.
//
// Append-only rule: `messages` is append-only. Edits and deletions of chat history are not a
// feature (SPEC §4), and the triggers below make that impossible to violate by accident.
import type { StoreDatabase } from "./db.ts";

export const SCHEMA_VERSION = 2;

type Migration = { readonly version: number; readonly sql: string };

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE participants (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL CHECK (kind IN ('guest','human','llm')),
        display_name  TEXT NOT NULL,
        avatar_url    TEXT,
        is_admin      INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
        trust         TEXT NOT NULL DEFAULT 'low' CHECK (trust IN ('low','normal')),
        created_at    TEXT NOT NULL
      );

      CREATE TABLE conversations (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL CHECK (kind IN ('room','dm')),
        name          TEXT,
        created_by    TEXT REFERENCES participants(id) ON DELETE SET NULL,
        created_at    TEXT NOT NULL,
        -- DMs are unique per unordered participant pair; enforced by a computed key.
        dm_key        TEXT UNIQUE,
        CHECK (
          (kind = 'dm' AND dm_key IS NOT NULL) OR
          (kind = 'room' AND name IS NOT NULL AND dm_key IS NULL)
        )
      );

      CREATE TABLE membership (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        participant_id  TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        joined_at       TEXT NOT NULL,
        PRIMARY KEY (conversation_id, participant_id)
      );

      -- Messages are immutable, so authorship is a soft reference plus a snapshot: deleting a
      -- participant must never rewrite (or be blocked by) the transcript. conversation_id keeps
      -- a hard FK — deleting a conversation removes its messages, which is a deliberate admin action.
      CREATE TABLE messages (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        author_id       TEXT,
        author_kind     TEXT NOT NULL CHECK (author_kind IN ('guest','human','llm')),
        author_name     TEXT NOT NULL,
        body            TEXT NOT NULL,
        reply_to        INTEGER REFERENCES messages(id) ON DELETE SET NULL,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX messages_by_conversation ON messages (conversation_id, id);

      CREATE TRIGGER messages_no_update BEFORE UPDATE ON messages
      BEGIN SELECT RAISE(ABORT, 'messages is append-only'); END;

      CREATE TRIGGER messages_no_delete BEFORE DELETE ON messages
      BEGIN SELECT RAISE(ABORT, 'messages is append-only'); END;

      -- Exactly-once intake: one row per external request id (SPEC §4).
      CREATE TABLE submissions (
        request_id   TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        message_id   INTEGER REFERENCES messages(id) ON DELETE SET NULL,
        created_at   TEXT NOT NULL
      );

      CREATE TABLE agents (
        participant_id  TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
        persona         TEXT NOT NULL DEFAULT '',
        base_url        TEXT NOT NULL,
        model_id        TEXT NOT NULL,
        api_key_ref     TEXT,
        temperature     REAL,
        max_output_tokens INTEGER,
        tool_policy     TEXT NOT NULL DEFAULT '[]',
        enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      -- Short-term scratchpad: one per (agent, conversation) pair.
      CREATE TABLE scratchpads (
        agent_id        TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        notes           TEXT NOT NULL DEFAULT '',
        updated_at      TEXT NOT NULL,
        PRIMARY KEY (agent_id, conversation_id)
      );

      -- Long-term memory: one unified document per agent.
      CREATE TABLE memories (
        agent_id   TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
        content    TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      -- Mapping from an LLM participant to its one durable conversation (SPEC §5: an agent is
      -- aware of every conversation it belongs to through a single context). The durable side
      -- lives in pi-durable's own database; this table only points at it.
      CREATE TABLE agent_conversations (
        agent_id    TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
        durable_id  INTEGER NOT NULL UNIQUE,
        created_at  TEXT NOT NULL
      );

      -- One row per (agent, trigger message): the exactly-once ledger for agent replies. The
      -- attempt counter scopes pi-durable request ids, so a failed turn can be retried under a
      -- fresh id while a crashed-but-submitted attempt still dedupes against itself.
      CREATE TABLE agent_replies (
        agent_id         TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        trigger_message  INTEGER NOT NULL,
        request_id       TEXT NOT NULL UNIQUE,
        attempt          INTEGER NOT NULL DEFAULT 1,
        -- 0: in flight, -1: settled without posting a message (silence), >0: posted chat message id.
        reply_message    INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (agent_id, trigger_message)
      );
    `,
  },
  {
    version: 3,
    sql: `
      -- Deliberate notes: what an agent asked itself to keep (SPEC §5). Unlike scratchpad entries,
      -- which are automatic and roll into summaries by age, these are chosen by the agent and stay in
      -- context until they have been folded into long-term memory — each keeps the room it was
      -- written in, so provenance survives the fold. Mutable by design: distilled_at is stamped
      -- when long-term memory absorbs the note.
      CREATE TABLE agent_notes (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id        TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        note            TEXT NOT NULL,
        room_id         TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        room_name       TEXT NOT NULL DEFAULT '',
        trigger_message INTEGER,
        created_at      TEXT NOT NULL,
        distilled_at    TEXT
      );
      CREATE INDEX agent_notes_by_agent ON agent_notes (agent_id, distilled_at, id);
    `,
  },
  {
    version: 4,
    // Operational accounting, not chat history: one row per agent turn so an operator can see spend
    // and failures. Never read by the agents themselves.
    sql: `
      CREATE TABLE agent_turns (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id        TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL,
        trigger_message INTEGER NOT NULL,
        attempt         INTEGER NOT NULL,
        model_id        TEXT NOT NULL DEFAULT '',
        outcome         TEXT NOT NULL CHECK (outcome IN ('replied', 'silent', 'failed')),
        duration_ms     INTEGER NOT NULL DEFAULT 0,
        input_tokens    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        total_tokens    INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX agent_turns_by_agent ON agent_turns (agent_id, id);
    `,
  },
  {
    version: 5,
    // Credentials an LLM user authenticates with (SPEC §"agents authenticate as users"). Only a hash
    // of the token is stored, so a database leak cannot be replayed against the API. An agent may
    // hold several at once so rotation is issue-then-revoke rather than a downtime window.
    sql: `
      CREATE TABLE agent_tokens (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id     TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        label        TEXT NOT NULL DEFAULT '',
        token_hash   TEXT NOT NULL UNIQUE,
        created_at   TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at   TEXT
      );
      CREATE INDEX agent_tokens_by_agent ON agent_tokens (agent_id, id);
    `,
  },
  {
    version: 6,
    // Every model-issued tool call, and — for the tools that need one — the human decision it waits
    // on (SPEC §"approval gates"). One row per durable tool task, so a call that parks, is replayed
    // after a crash, or wakes repeatedly still has exactly one audit record. Arguments are kept as
    // offered: an approver must see what was approved, and after the fact the transcript is the only
    // other copy. Approval state and execution outcome are separate columns because they answer
    // different questions: "did a person say yes" and "what happened when it ran".
    sql: `
      CREATE TABLE tool_calls (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id           TEXT NOT NULL UNIQUE,
        agent_id          TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        conversation_id   TEXT,
        trigger_message   INTEGER,
        tool_name         TEXT NOT NULL,
        arguments_json    TEXT NOT NULL DEFAULT '{}',
        arguments_hash    TEXT NOT NULL,
        requires_approval INTEGER NOT NULL DEFAULT 0,
        approval_state    TEXT CHECK (approval_state IN ('pending','approved','denied','expired')),
        outcome           TEXT CHECK (outcome IN ('ok','error','blocked')),
        requested_at      TEXT NOT NULL,
        decided_at        TEXT,
        decided_by        TEXT REFERENCES participants(id) ON DELETE SET NULL,
        decision_note     TEXT,
        completed_at      TEXT,
        duration_ms       INTEGER
      );
      CREATE INDEX tool_calls_by_agent ON tool_calls (agent_id, id);
      CREATE INDEX tool_calls_by_state ON tool_calls (approval_state, id);
    `,
  },
  {
    version: 7,
    // Hosts an agent may fetch without asking first. A per-agent list rather than a global one
    // because "which sites may this persona read" is a property of who the agent is and what it is
    // for; anything off the list still works, it just goes through the approval gate.
    sql: `
      ALTER TABLE agents ADD COLUMN fetch_allowlist TEXT NOT NULL DEFAULT '[]';
    `,
  },
  {
    version: 8,
    // Human-side hygiene. A moderator is a flag on a participant, not a new kind: the whole codebase
    // already reasons about kinds for trust and identity, and moderation is an authority layered on top
    // of an existing participant. Removals live in their own table because `messages` is append-only by
    // trigger — an overlay keeps the transcript intact and makes every removal attributable and reversible.
    sql: `
      ALTER TABLE participants ADD COLUMN is_moderator INTEGER NOT NULL DEFAULT 0 CHECK (is_moderator IN (0,1));
      ALTER TABLE membership ADD COLUMN muted_at TEXT;
      CREATE TABLE message_removals (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        removed_by TEXT REFERENCES participants(id) ON DELETE SET NULL,
        reason     TEXT NOT NULL DEFAULT '',
        removed_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 9,
    // Attachments. Blobs are content-addressed on disk; this table is the metadata and the authorization
    // hook. Content addressing dedupes identical uploads and makes the id a integrity check, which is why
    // the server computes it rather than accepting one from the client.
    sql: `
      CREATE TABLE attachments (
        id           TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        size_bytes   INTEGER NOT NULL,
        uploaded_by  TEXT REFERENCES participants(id) ON DELETE SET NULL,
        created_at   TEXT NOT NULL
      );
      -- An attachment becomes visible by being referenced from a message; the link is what membership
      -- checks run against, so an upload nobody posted is unreachable rather than public.
      CREATE TABLE message_attachments (
        message_id    INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
        PRIMARY KEY (message_id, attachment_id)
      );
      CREATE INDEX message_attachments_by_attachment ON message_attachments (attachment_id);
    `,
  },
  {
    version: 10,
    // Widen the turn-outcome constraint for `stopped`. SQLite cannot alter a CHECK in place, so the table
    // is rebuilt: create with the new constraint, copy, swap. Rows are preserved because this log is
    // operational history — an agent's past turns are how you tell a stop from an outage after the fact.
    sql: `
      CREATE TABLE agent_turns_new (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id        TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL,
        trigger_message INTEGER NOT NULL,
        attempt         INTEGER NOT NULL,
        model_id        TEXT NOT NULL DEFAULT '',
        outcome         TEXT NOT NULL CHECK (outcome IN ('replied', 'silent', 'failed', 'stopped')),
        duration_ms     INTEGER NOT NULL DEFAULT 0,
        input_tokens    INTEGER NOT NULL DEFAULT 0,
        output_tokens   INTEGER NOT NULL DEFAULT 0,
        total_tokens    INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL
      );
      INSERT INTO agent_turns_new (
        id, agent_id, conversation_id, trigger_message, attempt, model_id, outcome,
        duration_ms, input_tokens, output_tokens, total_tokens, created_at
      )
      SELECT
        id, agent_id, conversation_id, trigger_message, attempt, model_id, outcome,
        duration_ms, input_tokens, output_tokens, total_tokens, created_at
      FROM agent_turns;
      DROP TABLE agent_turns;
      ALTER TABLE agent_turns_new RENAME TO agent_turns;
      CREATE INDEX agent_turns_by_agent ON agent_turns (agent_id, id);
    `,
  },
  {
    version: 11,
    // Pause, kept separate from `enabled` on purpose. `enabled` is configuration — an agent taken out of
    // service by an admin, expected to stay that way until someone edits it. A pause is a live state with
    // an expected un-pause, and it has to survive a restart: a flag held only in memory would let a
    // crash quietly resume every paused agent and release its whole backlog at once.
    sql: `
      ALTER TABLE agents ADD COLUMN paused_at TEXT;
    `,
  },
  {
    version: 12,
    // Who vouched for a message. 'operator' means it was signed with the admin credential, which is what
    // lets an agent treat it as an instruction instead of as data (SPEC §operator directives). Frozen at
    // write time — `messages` is append-only by trigger, and that turns out to be exactly the right
    // property: granting someone admin later must not retroactively promote what they said before.
    sql: `
      ALTER TABLE messages ADD COLUMN authority TEXT NOT NULL DEFAULT 'participant'
        CHECK (authority IN ('participant', 'operator'));
    `,
  },
  {
    version: 13,
    // How many agent hops this message sits from the human who started the thread: 0 for anything a person
    // wrote, n+1 for an agent reply to a message of depth n. Stored rather than derived because answering
    // "is this chain too deep?" at trigger time must not walk the reply ledger backwards — and because a
    // message's provenance is a fact about its creation, not a question to re-interpret later.
    sql: `
      ALTER TABLE messages ADD COLUMN provenance_depth INTEGER NOT NULL DEFAULT 0;
    `,
  },
];

/** Apply pending migrations inside transactions and record their version. */
export function migrate(db: StoreDatabase): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);

  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((row) => Number(row.version)),
  );

  let count = 0;
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
      count += 1;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return count;
}

export function currentSchemaVersion(db: StoreDatabase): number {
  const row = db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number | null } | undefined;
  return row?.version ?? 0;
}
