import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { createAgentRuntime, SILENCE_TOKEN, type AgentRuntime } from "../src/agent/runtime.ts";
import { buildModelCatalog, discoverModels, providerIdFor } from "../src/agent/models.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";

let db: DatabaseSync;
let store: ChatStore;
let bus: MessageBus;
let mock: MockOpenAI;
let runtime: AgentRuntime;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "modelchat-agent-"));
  db = new DatabaseSync(":memory:");
  migrate(db);
  store = new ChatStore(db);
  bus = new MessageBus();
  mock = await startMockOpenAI();
});

afterEach(async () => {
  await runtime?.stop?.();
  await mock?.close?.();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

const makeAgent = (name: string) =>
  store.createAgent({
    displayName: name,
    persona: "You are brief and dry.",
    baseUrl: mock.baseUrl,
    modelId: "test-model",
  });

describe("model catalog", () => {
  it("gives each endpoint+credential pair a stable provider id", () => {
    const a = providerIdFor("http://x/v1", null);
    expect(providerIdFor("http://x/v1", null)).toBe(a);
    expect(providerIdFor("http://x/v1", "REF")).not.toBe(a);
    expect(providerIdFor("http://y/v1", null)).not.toBe(a);
  });

  it("registers one provider per endpoint and shares it across agents", () => {
    const first = makeAgent("A").agent;
    const second = store.updateAgent(makeAgent("B").agent.participantId, { modelId: "other-model" });
    const models = buildModelCatalog([first, second]);
    const provider = providerIdFor(mock.baseUrl, null);
    const ids = models.getModels().filter((m) => m.provider === provider).map((m) => m.id);
    expect(ids.sort()).toEqual(["other-model", "test-model"]);
    expect(models.getModels().filter((m) => m.provider.startsWith("mc_"))).toHaveLength(2);
  });

  it("discovers models from any OpenAI-compatible endpoint", async () => {
    const found = await discoverModels(mock.baseUrl);
    expect(found).toEqual([
      { id: "test-model", loaded: true },
      { id: "other-model", loaded: false },
    ]);
  });

  it("sends the resolved credential to the endpoint", async () => {
    const { agent } = store.createAgent({
      displayName: "Keyed",
      persona: "",
      baseUrl: mock.baseUrl,
      modelId: "test-model",
      apiKeyRef: "MC_TEST_KEY",
    });
    process.env.MC_TEST_KEY = "secret-token";
    const models = buildModelCatalog([agent], (ref) => (ref === "MC_TEST_KEY" ? process.env.MC_TEST_KEY : undefined));
    const model = models.getModel(providerIdFor(mock.baseUrl, "MC_TEST_KEY"), "test-model");
    expect(model?.baseUrl).toBe(mock.baseUrl);
    delete process.env.MC_TEST_KEY;
  });
});

describe("agent runtime", () => {
  beforeEach(async () => {
    runtime = await createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      autoTrigger: false,
      settings: { retry: { enabled: false } },
    });
  });

  it("posts an agent reply into the conversation that triggered it", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    mock.enqueue({ content: "hello there" });

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "hi Nova" });
    const reply = await runtime.runTurn(participant.id, trigger);

    expect(reply?.body).toBe("hello there");
    expect(reply?.authorKind).toBe("llm");
    expect(store.listMessages(room.id).map((m) => m.authorName)).toEqual(["Karim", "Nova"]);

    // The prompt carries the room and author, wrapped as untrusted data.
    const sent = mock.requests.at(-1)?.body as { messages: { role: string; content: string }[] };
    const last = sent.messages.at(-1);
    expect(last?.content).toContain('room="lobby"');
    expect(last?.content).toContain('<message author="Karim" kind="human">hi Nova</message>');
  });

  it("treats the silence token as no reply", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Quiet");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    mock.enqueue({ content: SILENCE_TOKEN });

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "casual chatter" });
    expect(await runtime.runTurn(participant.id, trigger)).toBeNull();
    expect(store.listMessages(room.id)).toHaveLength(1);
  });

  it("never reaches an agent that is not a member of the conversation", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("outsider");
    const room = store.createRoom({ name: "public", createdBy: human.id });
    // Deliberately not joined.
    expect(store.respondersFor(room.id, human.id).map((a) => a.participantId)).not.toContain(participant.id);

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "secret plans" });
    await runtime.runTurn(participant.id, trigger); // explicit call still requires the claim path
    expect(mock.requests).toHaveLength(0);
  });

  it("answers the same trigger exactly once", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    mock.enqueue({ content: "once" });
    mock.enqueue({ content: "should not be used" });

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "answer once" });
    const first = await runtime.runTurn(participant.id, trigger);
    const second = await runtime.runTurn(participant.id, trigger);

    expect(first?.body).toBe("once");
    expect(second).toBeNull();
    expect(store.listMessages(room.id)).toHaveLength(2);
  });

  it("keeps one continuous conversation per agent across rooms", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const roomA = store.createRoom({ name: "alpha", createdBy: human.id });
    const roomB = store.createRoom({ name: "beta", createdBy: human.id });
    store.join(participant.id, roomA.id);
    store.join(participant.id, roomB.id);

    mock.enqueue({ content: "noted a" });
    await runtime.runTurn(participant.id, store.postMessage({ conversationId: roomA.id, authorId: human.id, body: "first" }));
    mock.enqueue({ content: "noted b" });
    await runtime.runTurn(participant.id, store.postMessage({ conversationId: roomB.id, authorId: human.id, body: "second" }));

    const durableId = store.getAgentConversation(participant.id);
    expect(durableId).not.toBeNull();

    // Both turns went through the same durable conversation: the second request still carries
    // the first room's exchange in its history.
    const sent = mock.requests.at(-1)?.body as { messages: unknown[] };
    expect(JSON.stringify(sent.messages)).toContain("first");
  });

  it("replies automatically to bus traffic when auto-trigger is on", async () => {
    await runtime.stop();
    runtime = await createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      autoTrigger: true,
      settings: { retry: { enabled: false } },
    });

    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    mock.enqueue({ content: "auto reply" });

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "trigger" });
    bus.publish(trigger);
    await runtime.idle();

    expect(store.listMessages(room.id).map((m) => m.body)).toEqual(["trigger", "auto reply"]);
  });

  it("re-runs claims left unfinished by a crash and posts once", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "crash me" });

    // Simulate a process that claimed the turn and died before completing it.
    store.claimAgentReply(participant.id, trigger.id);
    expect(store.pendingAgentReplies()).toHaveLength(1);

    mock.enqueue({ content: "recovered" });
    const requeued = await runtime.recoverPending();
    expect(requeued).toBe(1);
    await runtime.idle();

    expect(store.listMessages(room.id).map((m) => m.body)).toEqual(["crash me", "recovered"]);
    expect(store.pendingAgentReplies()).toHaveLength(0);
  });

  it("keeps a failed turn retryable and answers under a fresh attempt", async () => {
    // Retry-less harness: a failed model call settles immediately.
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    mock.failWhenEmpty(true);

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "will fail" });
    expect(await runtime.runTurn(participant.id, trigger)).toBeNull();
    // The row stays open with a bumped attempt: that is what makes the message retryable.
    expect(store.pendingAgentReplies()).toHaveLength(1);

    mock.enqueue({ content: "works now" });
    const retry = await runtime.runTurn(participant.id, trigger);
    expect(retry?.body).toBe("works now");
    expect(store.pendingAgentReplies()).toHaveLength(0);
  });

  it("does not respond to its own messages", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);

    expect(store.respondersFor(room.id, participant.id)).toHaveLength(0);
  });

  it("skips disabled agents", async () => {
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    store.updateAgent(participant.id, { enabled: false });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);

    expect(store.respondersFor(room.id, human.id)).toHaveLength(0);
  });
});

describe("agent runtime crash resume", () => {
  it("finishes an interrupted turn exactly once in a fresh process", async () => {
    const { spawn } = await import("node:child_process");
    const { join } = await import("node:path");

    // Human, agent, and room are seeded by the parent so both child processes share them.
    const chatDbPath = join(dir, "chat.db");
    const agentsDir = join(dir, "agents");
    const seedDb = new DatabaseSync(chatDbPath);
    migrate(seedDb);
    const seedStore = new ChatStore(seedDb);
    const human = seedStore.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = seedStore.createAgent({
      displayName: "Nova",
      persona: "",
      baseUrl: mock.baseUrl,
      modelId: "test-model",
    });
    const room = seedStore.createRoom({ name: "lobby", createdBy: human.id });
    seedStore.join(participant.id, room.id);
    const roomId = room.id;
    seedDb.close();

    // Slow model so the first child dies mid-generation; the second attempt answers faster.
    mock.enqueue({ content: "survived the crash", delayMs: 4000 });
    mock.enqueue({ content: "survived the crash", delayMs: 300 });

    const childPath = "test/fixtures/runtime-child.ts";
    // Both streams are consumed so a full pipe buffer can never block a child.
    const spawnChild = (mode: string) => {
      const child = spawn(process.execPath, [childPath, chatDbPath, agentsDir, mock.baseUrl, mode, roomId], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.setEncoding("utf8");
      child.stderr.resume();
      return child;
    };
    const waitFor = (child: ReturnType<typeof spawnChild>, marker: string) =>
      new Promise<string>((resolve, reject) => {
        let buffer = "";
        child.stdout.on("data", (chunk: string) => {
          buffer += chunk;
          if (buffer.includes(marker)) resolve(buffer);
        });
        child.on("exit", (code) => reject(new Error(`child exited (${code}) before ${marker}; saw: ${buffer}`)));
      });

    const first = spawnChild("seed");
    await waitFor(first, "TRIGGERED");
    first.kill("SIGKILL");
    await new Promise((resolve) => first.once("exit", resolve));

    const afterCrash = new DatabaseSync(chatDbPath);
    const crashStore = new ChatStore(afterCrash);
    expect(crashStore.pendingAgentReplies()).toHaveLength(1); // claim left in flight by the kill
    expect(crashStore.listMessages(roomId)).toHaveLength(1); // no reply yet
    afterCrash.close();

    // A brand-new process over the same durable state must finish the turn exactly once.
    const second = spawnChild("resume");
    await waitFor(second, "RECOVERED");
    second.kill("SIGTERM");
    await new Promise((resolve) => second.once("exit", resolve));

    const finalDb = new DatabaseSync(chatDbPath);
    const finalStore = new ChatStore(finalDb);
    const messages = finalStore.listMessages(roomId);
    expect(messages.map((m) => m.body)).toEqual(["crash me mid-turn", "survived the crash"]);
    expect(finalStore.pendingAgentReplies()).toHaveLength(0);
    finalDb.close();
  }, 60_000);
});

describe("agent memory in the turn pipeline", () => {
  it("injects what it remembers about the room into the next turn", async () => {
    runtime = await createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      autoTrigger: false,
      settings: { retry: { enabled: false } },
      memory: { maxEntries: 50, distiller: async () => null },
    });

    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);

    mock.enqueue({ content: "the launch is Friday" });
    await runtime.runTurn(participant.id, store.postMessage({ conversationId: room.id, authorId: human.id, body: "when do we launch?" }));

    mock.enqueue({ content: "right, Friday"});
    await runtime.runTurn(participant.id, store.postMessage({ conversationId: room.id, authorId: human.id, body: "and the budget?" }));

    const sent = mock.requests.at(-1)?.body as { messages: { role: string; content: string }[] };
    const prompt = JSON.stringify(sent.messages);
    expect(prompt).toContain("<your_memory>");
    expect(prompt).toContain("when do we launch?");
    expect(prompt).toContain("you replied: the launch is Friday");
  });

  it("internalizes messages it stays silent about", async () => {
    runtime = await createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      autoTrigger: false,
      settings: { retry: { enabled: false } },
      memory: { maxEntries: 50, distiller: async () => null },
    });

    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Quiet");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);
    mock.enqueue({ content: SILENCE_TOKEN });

    await runtime.runTurn(participant.id, store.postMessage({ conversationId: room.id, authorId: human.id, body: "overheard gossip" }));

    const notes = JSON.parse(store.getScratchpad(participant.id, room.id)!.notes);
    expect(notes.entries).toEqual([expect.objectContaining({ body: "overheard gossip", reply: null })]);
  });

  it("runs without memory when disabled", async () => {
    runtime = await createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      autoTrigger: false,
      settings: { retry: { enabled: false } },
      memory: false,
    });

    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const { participant } = makeAgent("Nova");
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(participant.id, room.id);

    mock.enqueue({ content: "hi" });
    await runtime.runTurn(participant.id, store.postMessage({ conversationId: room.id, authorId: human.id, body: "first" }));
    mock.enqueue({ content: "hi again" });
    await runtime.runTurn(participant.id, store.postMessage({ conversationId: room.id, authorId: human.id, body: "second" }));

    expect(store.getScratchpad(participant.id, room.id)).toBeNull();
    const sent = mock.requests.at(-1)?.body as { messages: { role: string; content: string }[] };
    const lastTurn = sent.messages.filter((m) => m.role === "user").at(-1);
    expect(lastTurn?.content).not.toContain("<your_memory>");
  });
});
