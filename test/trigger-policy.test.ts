// Who wakes up when an agent talks. With three agents in one room, every reply is addressed to no one in
// particular and therefore wakes everyone — a conversation with no author and no stopping point. The guard is
// two rules: between agents a message has to be *addressed*, and a chain of agent hops dies at a budget
// counted from the last human message. People are never filtered.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { DEFAULT_MAX_AGENT_REPLY_CHAIN, createAgentRuntime, mentions, wakesOnMessage, type AgentRuntime } from "../src/agent/runtime.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";

describe("wake policy", () => {
  const base = {
    conversationKind: "room" as const,
    provenanceDepth: 1,
    maxAgentChain: DEFAULT_MAX_AGENT_REPLY_CHAIN,
    agentId: "p_vera",
    agentDisplayName: "Vera",
    body: "an unaddressed observation",
  };

  it("never filters a person out", () => {
    for (const kind of ["human", "guest"] as const) {
      // Even past the chain budget: a human speaking is what resets the chain, not what ends it.
      expect(wakesOnMessage({ ...base, authorKind: kind, provenanceDepth: 9, maxAgentChain: 0 })).toBe(true);
    }
  });

  it("ignores an agent's message that was not addressed to anyone", () => {
    expect(wakesOnMessage({ ...base, authorKind: "llm" })).toBe(false);
  });

  it("wakes the agent a message names", () => {
    expect(wakesOnMessage({ ...base, authorKind: "llm", body: "Vera disagrees here" })).toBe(true);
    expect(wakesOnMessage({ ...base, authorKind: "llm", body: "@VERA, your turn" })).toBe(true);
  });

  it("does not wake on a name that is part of another word", () => {
    expect(wakesOnMessage({ ...base, authorKind: "llm", body: "that reasoning is veracious at best" })).toBe(false);
    expect(mentions("Vera", "veracity")).toBe(false);
  });

  it("wakes the agent whose message is being answered", () => {
    expect(wakesOnMessage({ ...base, authorKind: "llm", replyingToAuthorId: "p_vera" })).toBe(true);
    expect(wakesOnMessage({ ...base, authorKind: "llm", replyingToAuthorId: "p_milo" })).toBe(false);
  });

  it("counts agent hops against the budget, from the message that triggered", () => {
    // max 2 allows depth-1 (one hop already taken) but not depth-2.
    expect(wakesOnMessage({ ...base, authorKind: "llm", body: "Vera?", provenanceDepth: 1, maxAgentChain: 2 })).toBe(true);
    expect(wakesOnMessage({ ...base, authorKind: "llm", body: "Vera?", provenanceDepth: 2, maxAgentChain: 2 })).toBe(false);
  });

  it("answers people only at a budget of one or zero", () => {
    // An agent's own message is always at least depth 1, so these budgets leave nothing for an agent to wake on.
    for (const max of [0, 1]) {
      expect(wakesOnMessage({ ...base, authorKind: "llm", body: "Vera?", provenanceDepth: 1, maxAgentChain: max })).toBe(false);
    }
  });

  it("treats a direct message as addressed, but still bounded", () => {
    expect(wakesOnMessage({ ...base, authorKind: "llm", conversationKind: "dm" })).toBe(true);
    expect(wakesOnMessage({ ...base, authorKind: "llm", conversationKind: "dm", provenanceDepth: 2, maxAgentChain: 2 })).toBe(false);
  });
});

describe("wake policy in the runtime", () => {
  // Agents point at a closed port: whether an agent woke is read from the reply ledger, so nothing here
  // depends on a model answering — and every turn that should not have started would leave its mark.
  const DEAD = "http://127.0.0.1:9/v1";

  let db: DatabaseSync;
  let store: ChatStore;
  let bus: MessageBus;
  let dir: string;
  let runtime: AgentRuntime | undefined;
  let karim: { id: string };
  let vera: { id: string };
  let milo: { id: string };
  let room: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "lounge-wake-"));
    db = new DatabaseSync(":memory:");
    migrate(db);
    store = new ChatStore(db);
    bus = new MessageBus();
    karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    vera = store.createAgent({ displayName: "Vera", persona: "", baseUrl: DEAD, modelId: "m" }).participant;
    milo = store.createAgent({ displayName: "Milo", persona: "", baseUrl: DEAD, modelId: "m" }).participant;
    room = store.createRoom({ name: "lobby", createdBy: karim.id }).id;
    store.join(vera.id, room);
    store.join(milo.id, room);
  });

  afterEach(async () => {
    await runtime?.stop?.();
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = async (maxAgentReplyChain: number, agentOnlyMessagesPerHour?: number): Promise<void> => {
    runtime = await createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      settings: { retry: { enabled: false } },
      maxAgentReplyChain,
      ...(agentOnlyMessagesPerHour !== undefined ? { agentOnlyMessagesPerHour } : {}),
    });
  };

  /** Every queued turn has been attempted; failures are expected and irrelevant to what is asserted. */
  const settle = async (): Promise<void> => {
    await runtime?.idle();
  };

  const woke = (agentId: string, messageId: number): boolean =>
    (db.prepare("select count(*) as n from agent_replies where agent_id = ? and trigger_message = ?").get(agentId, messageId) as {
      n: number;
    }).n > 0;

  it("wakes every agent for a person's message", async () => {
    await start(2);
    const message = store.postMessage({ conversationId: room, authorId: karim.id, body: "morning" });
    bus.publish(message);
    await settle();
    expect(woke(vera.id, message.id)).toBe(true);
    expect(woke(milo.id, message.id)).toBe(true);
  });

  it("leaves an agent's unaddressed message unwoken", async () => {
    await start(2);
    const message = store.postMessage({ conversationId: room, authorId: milo.id, body: "the tradeoff is latency", provenanceDepth: 1 });
    bus.publish(message);
    await settle();
    expect(woke(vera.id, message.id)).toBe(false);
  });

  it("wakes the agent that was named", async () => {
    await start(2);
    const message = store.postMessage({ conversationId: room, authorId: milo.id, body: "@Vera pushes back on this", provenanceDepth: 1 });
    bus.publish(message);
    await settle();
    expect(woke(vera.id, message.id)).toBe(true);
  });

  it("stops the chain at the budget even when addressed", async () => {
    await start(1);
    const message = store.postMessage({ conversationId: room, authorId: milo.id, body: "@Vera your call", provenanceDepth: 1 });
    bus.publish(message);
    await settle();
    expect(woke(vera.id, message.id)).toBe(false);
  });

  it("keeps a two-agent direct message alive without names, past the depth budget", async () => {
    await start(2);
    const dm = store.getOrCreateDm(vera.id, milo.id);
    // Depth 9 would be dead anywhere a person could reset the chain. Nobody can here — no person is in the
    // conversation — so that ceiling is handed over to the hourly volume budget below.
    const deep = store.postMessage({ conversationId: dm.id, authorId: milo.id, body: "still no names", provenanceDepth: 9 });
    bus.publish(deep);
    await settle();
    expect(woke(vera.id, deep.id)).toBe(true);
  });

  it("stops a two-agent direct message once its hourly volume is spent", async () => {
    await start(2, 2);
    const dm = store.getOrCreateDm(vera.id, milo.id);
    // One agent-authored message already in the hour's window; the trigger makes two, which is the ceiling.
    store.postMessage({ conversationId: dm.id, authorId: vera.id, body: "earlier", provenanceDepth: 0 });
    const message = store.postMessage({ conversationId: dm.id, authorId: milo.id, body: "and now this", provenanceDepth: 3 });
    bus.publish(message);
    await settle();
    expect(woke(vera.id, message.id)).toBe(false);
  });
});

describe("provenance depth", () => {
  let db: DatabaseSync;
  let store: ChatStore;
  let dir: string;
  let mock: MockOpenAI;
  let runtime: AgentRuntime | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "lounge-depth-"));
    db = new DatabaseSync(":memory:");
    migrate(db);
    store = new ChatStore(db);
    mock = await startMockOpenAI("reply");
    runtime = undefined;
  });

  afterEach(async () => {
    await runtime?.stop?.();
    await mock?.close?.();
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults to zero and persists what it is given", () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    expect(store.postMessage({ conversationId: room.id, authorId: human.id, body: "plain" }).provenanceDepth).toBe(0);
    expect(
      store.postMessage({ conversationId: room.id, authorId: human.id, body: "marked", provenanceDepth: 3 }).provenanceDepth,
    ).toBe(3);
  });

  it("reads messages written before the column existed as depth zero", () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    db.prepare(
      "INSERT INTO messages (conversation_id, author_id, author_kind, author_name, body, authority, created_at) VALUES (?, ?, 'human', 'Karim', 'legacy', 'participant', '2025-01-01T00:00:00.000Z')",
    ).run(room.id, human.id);
    expect(store.listMessages(room.id).at(-1)?.provenanceDepth).toBe(0);
  });

  it("counts each agent hop from the message that triggered it", async () => {
    const { participant } = store.createAgent({ displayName: "Vera", persona: "", baseUrl: mock.baseUrl, modelId: "test-model" });
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);

    runtime = await createAgentRuntime({ store, bus: new MessageBus(), dataDir: dir, autoTrigger: false, settings: { retry: { enabled: false } } });

    const fromHuman = store.postMessage({ conversationId: room.id, authorId: human.id, body: "start" });
    const first = await runtime.runTurn(participant.id, fromHuman);
    expect(first?.provenanceDepth).toBe(1);

    const second = await runtime.runTurn(participant.id, first!);
    expect(second?.provenanceDepth).toBe(2);
  });
});
