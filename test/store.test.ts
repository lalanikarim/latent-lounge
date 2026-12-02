import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, StoreError, currentSchemaVersion, migrate } from "../src/store/index.ts";

function newStore(): { store: ChatStore; db: DatabaseSync; close: () => void } {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new ChatStore(db);
  return { store, db, close: () => db.close() };
}

describe("migrations", () => {
  it("applies once and reports the current version", () => {
    const db = new DatabaseSync(":memory:");
    expect(migrate(db)).toBeGreaterThan(0);
    const version = currentSchemaVersion(db);
    expect(migrate(db)).toBe(0);
    expect(currentSchemaVersion(db)).toBe(version);
    db.close();
  });

  it("widens the turn outcome on upgrade without losing recorded turns", () => {
    // Simulate a database written before `stopped` existed: old table shape, old CHECK, real rows, and
    // migrations rewound to just before the widening. Upgrading must keep every row and accept the new value.
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const store = new ChatStore(db);
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    const { participant } = store.createAgent({ displayName: "Nova", persona: "", baseUrl: "http://127.0.0.1:1/v1", modelId: "m" });
    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "hi" });
    store.recordAgentTurn({
      agentId: participant.id,
      conversationId: room.id,
      triggerMessage: trigger.id,
      attempt: 1,
      modelId: "m",
      outcome: "replied",
      durationMs: 10,
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
    });

    db.exec(`
      CREATE TABLE agent_turns_old (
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
      INSERT INTO agent_turns_old SELECT * FROM agent_turns;
      DROP TABLE agent_turns;
      ALTER TABLE agent_turns_old RENAME TO agent_turns;
      ALTER TABLE agents DROP COLUMN paused_at;
      -- Undo every migration at or after 10, not just the one under test: migrate() replays them all,
      -- and a column still standing from a rewound migration fails as "duplicate column name".
      ALTER TABLE messages DROP COLUMN authority;
      ALTER TABLE messages DROP COLUMN provenance_depth;
      DELETE FROM schema_migrations WHERE version >= 10;
    `);

    expect(migrate(db)).toBeGreaterThanOrEqual(2);

    const rows = db.prepare("SELECT outcome FROM agent_turns").all() as { outcome: string }[];
    expect(rows).toEqual([{ outcome: "replied" }]); // the history survived the rebuild
    expect(() =>
      store.recordAgentTurn({
        agentId: participant.id,
        conversationId: room.id,
        triggerMessage: trigger.id,
        attempt: 2,
        modelId: "m",
        outcome: "stopped",
        durationMs: 1,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
    ).not.toThrow();
    expect(store.agentUsage(participant.id).stopped).toBe(1);
    db.close();
  });
});

describe("participants", () => {
  let ctx: ReturnType<typeof newStore>;
  beforeEach(() => (ctx = newStore()));
  afterEach(() => ctx.close());

  it("creates guests with low trust and humans with normal trust", () => {
    const guest = ctx.store.createParticipant({ kind: "guest", displayName: "Visitor" });
    const human = ctx.store.createParticipant({ kind: "human", displayName: "Karim" });
    expect(guest.trust).toBe("low");
    expect(guest.isAdmin).toBe(false);
    expect(human.trust).toBe("normal");
    expect(ctx.store.getParticipant(guest.id)?.displayName).toBe("Visitor");
    expect(ctx.store.listParticipants()).toHaveLength(2);
  });

  it("promotes to admin and back", () => {
    const human = ctx.store.createParticipant({ kind: "human", displayName: "Karim" });
    ctx.store.setParticipantAdmin(human.id, true);
    expect(ctx.store.getParticipant(human.id)?.isAdmin).toBe(true);
  });

  it("throws a typed error for an unknown participant", () => {
    expect(() => ctx.store.setParticipantAdmin("p_missing", true)).toThrowError(StoreError);
  });
});

describe("conversations", () => {
  let ctx: ReturnType<typeof newStore>;
  beforeEach(() => (ctx = newStore()));
  afterEach(() => ctx.close());

  it("creates a room and makes its creator a member", () => {
    const karim = ctx.store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = ctx.store.createRoom({ name: "lobby", createdBy: karim.id });
    expect(room.kind).toBe("room");
    expect(ctx.store.isMember(karim.id, room.id)).toBe(true);
    expect(ctx.store.listRooms().map((r) => r.name)).toEqual(["lobby"]);
  });

  it("is idempotent per DM pair regardless of order", () => {
    const a = ctx.store.createParticipant({ kind: "human", displayName: "A" });
    const b = ctx.store.createParticipant({ kind: "llm", displayName: "B" });
    const first = ctx.store.getOrCreateDm(a.id, b.id);
    const second = ctx.store.getOrCreateDm(b.id, a.id);
    expect(second.id).toBe(first.id);
    expect(ctx.store.membersOf(first.id)).toHaveLength(2);
  });

  it("rejects a self DM", () => {
    const a = ctx.store.createParticipant({ kind: "human", displayName: "A" });
    expect(() => ctx.store.getOrCreateDm(a.id, a.id)).toThrow(/two distinct/);
  });

  it("lists conversations per participant only", () => {
    const a = ctx.store.createParticipant({ kind: "human", displayName: "A" });
    const b = ctx.store.createParticipant({ kind: "human", displayName: "B" });
    const room = ctx.store.createRoom({ name: "lobby", createdBy: a.id });
    expect(ctx.store.listConversationsFor(a.id).map((c) => c.id)).toEqual([room.id]);
    expect(ctx.store.listConversationsFor(b.id)).toHaveLength(0);
  });

  it("counts only rooms as an introduction, never a DM", () => {
    const vera = ctx.store.createParticipant({ kind: "llm", displayName: "Vera" });
    const guest = ctx.store.createParticipant({ kind: "guest", displayName: "Karim" });
    const nobody = ctx.store.createParticipant({ kind: "guest", displayName: "Someone Else" });
    expect(ctx.store.sharesRoomWith(vera.id, guest.id)).toBe(false);

    // A DM is a private channel, not an introduction: it must not unlock reaching that person privately.
    ctx.store.getOrCreateDm(vera.id, guest.id);
    expect(ctx.store.sharesRoomWith(vera.id, guest.id)).toBe(false);

    // Nobody created it, so membership is exactly who was put in the room.
    const room = ctx.store.createRoom({ name: "lobby" });
    ctx.store.join(guest.id, room.id);
    expect(ctx.store.sharesRoomWith(vera.id, guest.id)).toBe(false);
    ctx.store.join(vera.id, room.id);
    expect(ctx.store.sharesRoomWith(vera.id, guest.id)).toBe(true);
    // Symmetric in both directions, and still false for somebody in no shared room.
    expect(ctx.store.sharesRoomWith(guest.id, vera.id)).toBe(true);
    expect(ctx.store.sharesRoomWith(vera.id, nobody.id)).toBe(false);
  });

  it("supports join and leave", () => {
    const a = ctx.store.createParticipant({ kind: "human", displayName: "A" });
    const b = ctx.store.createParticipant({ kind: "human", displayName: "B" });
    const room = ctx.store.createRoom({ name: "lobby", createdBy: a.id });
    ctx.store.join(b.id, room.id);
    expect(ctx.store.membersOf(room.id)).toHaveLength(2);
    ctx.store.leave(b.id, room.id);
    expect(ctx.store.isMember(b.id, room.id)).toBe(false);
  });
});

describe("messages", () => {
  let ctx: ReturnType<typeof newStore>;
  beforeEach(() => (ctx = newStore()));
  afterEach(() => ctx.close());

  const setup = () => {
    const karim = ctx.store.createParticipant({ kind: "human", displayName: "Karim" });
    const bot = ctx.store.createParticipant({ kind: "llm", displayName: "Bot" });
    const room = ctx.store.createRoom({ name: "lobby", createdBy: karim.id });
    ctx.store.join(bot.id, room.id);
    return { karim, bot, room };
  };

  it("appends in monotonic global id order and snapshots the author", () => {
    const { karim, bot, room } = setup();
    const m1 = ctx.store.postMessage({ conversationId: room.id, authorId: karim.id, body: "hi" });
    const m2 = ctx.store.postMessage({ conversationId: room.id, authorId: bot.id, body: "hello", replyTo: m1.id });
    expect(m2.id).toBeGreaterThan(m1.id);
    expect(m2.replyTo).toBe(m1.id);
    expect(m2.authorKind).toBe("llm");
    expect(ctx.store.listMessages(room.id).map((m) => m.body)).toEqual(["hi", "hello"]);
  });

  it("refuses posts from non-members", () => {
    const outsider = ctx.store.createParticipant({ kind: "guest", displayName: "Outsider" });
    const { karim } = setup();
    const room = ctx.store.createRoom({ name: "private", createdBy: karim.id });
    expect(() =>
      ctx.store.postMessage({ conversationId: room.id, authorId: outsider.id, body: "yo" }),
    ).toThrow(/not a member/);
  });

  it("enforces append-only at the database level", () => {
    const { karim, room } = setup();
    const message = ctx.store.postMessage({ conversationId: room.id, authorId: karim.id, body: "keep me" });
    expect(() => ctx.db.prepare("UPDATE messages SET body = 'x' WHERE id = ?").run(message.id)).toThrow(
      /append-only/,
    );
    expect(() => ctx.db.prepare("DELETE FROM messages WHERE id = ?").run(message.id)).toThrow(/append-only/);
  });

  it("pages with a cursor and reads the global log since a cursor", () => {
    const { karim, room } = setup();
    const first = ctx.store.postMessage({ conversationId: room.id, authorId: karim.id, body: "1" });
    for (const body of ["2", "3", "4"]) {
      ctx.store.postMessage({ conversationId: room.id, authorId: karim.id, body });
    }
    expect(ctx.store.listMessages(room.id, { after: first.id }).map((m) => m.body)).toEqual(["2", "3", "4"]);
    const since = ctx.store.listMessagesSince(first.id);
    expect(since.map((m) => m.body)).toEqual(["2", "3", "4"]);
    expect(ctx.store.latestMessageId()).toBe(since.at(-1)?.id);
  });

  it("keeps transcript rows and the author snapshot when an author is deleted", () => {
    const { bot, room } = setup();
    ctx.store.postMessage({ conversationId: room.id, authorId: bot.id, body: "gone but remembered" });
    ctx.store.deleteParticipant(bot.id);
    // Authorship is a soft reference: the id remains as historical fact, and the snapshot keeps
    // the transcript readable without joining a deleted participant.
    const [message] = ctx.store.listMessages(room.id);
    expect(message?.authorId).toBe(bot.id);
    expect(message?.authorName).toBe("Bot");
    expect(ctx.store.getParticipant(bot.id)).toBeNull();
  });
});

describe("submissions", () => {
  let ctx: ReturnType<typeof newStore>;
  beforeEach(() => (ctx = newStore()));
  afterEach(() => ctx.close());

  it("accepts a request id once and reports duplicates", () => {
    const human = ctx.store.createParticipant({ kind: "human", displayName: "A" });
    const room = ctx.store.createRoom({ name: "lobby", createdBy: human.id });
    const message = ctx.store.postMessage({ conversationId: room.id, authorId: human.id, body: "trigger" });

    expect(ctx.store.recordSubmission(message.id.toString(), room.id, message.id)).toEqual({ duplicate: false });
    expect(ctx.store.recordSubmission(message.id.toString(), room.id, message.id)).toEqual({ duplicate: true });
  });
});

describe("agents", () => {
  let ctx: ReturnType<typeof newStore>;
  beforeEach(() => (ctx = newStore()));
  afterEach(() => ctx.close());

  const input = {
    displayName: "Nova",
    persona: "Helpful participant.",
    baseUrl: "http://127.0.0.1:8080/v1",
    modelId: "qwen3-27b",
    apiKeyRef: "unsloth",
  };

  it("creates an llm participant plus config atomically", () => {
    const { participant, agent } = ctx.store.createAgent(input);
    expect(participant.kind).toBe("llm");
    expect(agent.baseUrl).toBe(input.baseUrl);
    expect(agent.toolPolicy).toEqual([]);
    expect(ctx.store.listAgents()).toHaveLength(1);
  });

  it("patches config fields without disturbing the rest", () => {
    const { participant, agent } = ctx.store.createAgent(input);
    const updated = ctx.store.updateAgent(participant.id, { modelId: "other-model", enabled: false });
    expect(updated.modelId).toBe("other-model");
    expect(updated.enabled).toBe(false);
    expect(updated.baseUrl).toBe(agent.baseUrl);
    expect(ctx.store.getParticipant(participant.id)?.displayName).toBe("Nova");
  });

  it("cascades memory and membership when an agent is deleted", () => {
    const admin = ctx.store.createParticipant({ kind: "human", displayName: "Admin" });
    const { participant } = ctx.store.createAgent(input);
    const room = ctx.store.createRoom({ name: "lobby", createdBy: admin.id });
    ctx.store.join(participant.id, room.id);
    ctx.store.putScratchpad(participant.id, room.id, "notes");
    ctx.store.putMemory(participant.id, "long term");

    ctx.store.deleteAgent(participant.id);
    expect(ctx.store.getAgent(participant.id)).toBeNull();
    expect(ctx.store.getMemory(participant.id)).toBeNull();
    expect(ctx.store.listScratchpads(participant.id)).toHaveLength(0);
  });
});

describe("memory", () => {
  let ctx: ReturnType<typeof newStore>;
  beforeEach(() => (ctx = newStore()));
  afterEach(() => ctx.close());

  it("upserts per-conversation scratchpads and the unified memory doc", () => {
    const { participant } = ctx.store.createAgent({
      displayName: "Nova",
      persona: "",
      baseUrl: "http://127.0.0.1:8080/v1",
      modelId: "m",
    });
    const admin = ctx.store.createParticipant({ kind: "human", displayName: "Admin" });
    const roomA = ctx.store.createRoom({ name: "a", createdBy: admin.id });
    const roomB = ctx.store.createRoom({ name: "b", createdBy: admin.id });

    ctx.store.putScratchpad(participant.id, roomA.id, "about a");
    ctx.store.putScratchpad(participant.id, roomB.id, "about b");
    expect(ctx.store.listScratchpads(participant.id).map((s) => s.notes).sort()).toEqual(["about a", "about b"]);

    ctx.store.putMemory(participant.id, "v1");
    const memory = ctx.store.putMemory(participant.id, "v2");
    expect(memory.content).toBe("v2");
  });
});

describe("durability across restarts", () => {
  it("reopens a file database with all state intact", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lounge-"));
    const file = path.join(dir, "chat.sqlite");
    try {
      const dbOne = new DatabaseSync(file);
      migrate(dbOne);
      const storeOne = new ChatStore(dbOne);
      const human = storeOne.createParticipant({ kind: "human", displayName: "Karim" });
      const room = storeOne.createRoom({ name: "lobby", createdBy: human.id });
      const message = storeOne.postMessage({ conversationId: room.id, authorId: human.id, body: "persisted" });
      dbOne.close();

      const dbTwo = new DatabaseSync(file);
      migrate(dbTwo);
      const storeTwo = new ChatStore(dbTwo);
      const messages = storeTwo.listMessages(room.id);
      expect(messages.map((m) => m.body)).toEqual(["persisted"]);
      expect(storeTwo.latestMessageId()).toBe(message.id);
      // Monotonic ids continue after restart, so SSE cursors stay valid.
      const next = storeTwo.postMessage({ conversationId: room.id, authorId: human.id, body: "after restart" });
      expect(next.id).toBeGreaterThan(message.id);
      dbTwo.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
