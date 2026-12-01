import { beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate, type Message } from "../src/store/index.ts";
import { createMemoryManager, distillPrompt, type DistillRequest } from "../src/agent/memory.ts";

let db: DatabaseSync;
let store: ChatStore;
let agentId: string;
let roomA: string;
let roomB: string;

const message = (over: Partial<Message> = {}): Message => ({
  id: 1,
  conversationId: roomA,
  authorId: "p_human",
  authorKind: "human",
  authorName: "Karim",
  body: "hello",
  replyTo: null,
  authority: "participant",
  provenanceDepth: 0,
  removal: null,
  attachments: [],
  createdAt: new Date().toISOString(),
  ...over,
});

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrate(db);
  store = new ChatStore(db);
  const human = store.createParticipant({ kind: "human", displayName: "Karim" });
  agentId = store.createAgent({ displayName: "Nova", persona: "", baseUrl: "http://x/v1", modelId: "m" }).participant.id;
  roomA = store.createRoom({ name: "alpha", createdBy: human.id }).id;
  roomB = store.createRoom({ name: "beta", createdBy: human.id }).id;
  store.join(agentId, roomA);
});

/** Distiller that folds mechanically, so tests never need a model. */
const fakeDistiller = (calls: DistillRequest[]) => async (request: DistillRequest): Promise<string | null> => {
  calls.push(request);
  const merged = [request.current, request.incoming].filter((part) => part !== "").join("\n");
  return `[${request.kind}] ${merged}`.slice(0, request.maxChars);
};

describe("short-term scratchpad", () => {
  it("records what happened in a room, including silent turns", async () => {
    const memory = createMemoryManager(store, {});
    await memory.record(agentId, message({ body: "what did we decide?" }), "we decided to ship");
    await memory.record(agentId, message({ body: "thanks", id: 2 }), null);

    const notes = JSON.parse(store.getScratchpad(agentId, roomA)!.notes);
    expect(notes.entries.map((e: { body: string; reply: string | null }) => [e.body, e.reply])).toEqual([
      ["what did we decide?", "we decided to ship"],
      ["thanks", null],
    ]);
  });

  it("keeps one scratchpad per room", async () => {
    const memory = createMemoryManager(store, {});
    await memory.record(agentId, message({ body: "in alpha" }), null);
    await memory.record(agentId, message({ conversationId: roomB, body: "in beta" }), "hello from beta");

    expect(JSON.parse(store.getScratchpad(agentId, roomA)!.notes).entries[0].body).toBe("in alpha");
    expect(JSON.parse(store.getScratchpad(agentId, roomB)!.notes).entries[0].body).toBe("in beta");
  });

  it("rolls older exchanges into the summary and long-term memory on overflow", async () => {
    const calls: DistillRequest[] = [];
    const memory = createMemoryManager(store, { maxEntries: 4, maxMemoryChars: 500, distiller: fakeDistiller(calls) });

    for (let i = 1; i <= 5; i++) await memory.record(agentId, message({ id: i, body: `message ${i}` }), null);

    const notes = JSON.parse(store.getScratchpad(agentId, roomA)!.notes);
    // Half the window is kept verbatim; everything older has been folded away.
    expect(notes.entries.map((e: { body: string }) => e.body)).toEqual(["message 4", "message 5"]);
    expect(notes.summary).toContain("message 1");

    // Facts reach long-term memory before they leave short term.
    const longTerm = store.getMemory(agentId)!.content;
    expect(longTerm).toContain("[distill]");
    expect(longTerm).toContain("message 1");
    expect(calls.map((c) => c.kind)).toEqual(["distill", "compact"]);
  });

  it("keeps short term intact when distillation fails, so nothing is lost", async () => {
    const memory = createMemoryManager(store, { maxEntries: 2, distiller: async () => null });
    for (let i = 1; i <= 4; i++) await memory.record(agentId, message({ id: i, body: `message ${i}` }), null);

    const notes = JSON.parse(store.getScratchpad(agentId, roomA)!.notes);
    expect(notes.entries).toHaveLength(4); // refused to drop what it could not fold
    expect(store.getMemory(agentId)).toBeNull();
  });

  it("truncates to the configured budget", async () => {
    const calls: DistillRequest[] = [];
    const memory = createMemoryManager(store, { maxEntries: 1, maxMemoryChars: 40, distiller: fakeDistiller(calls) });
    for (let i = 1; i <= 3; i++) await memory.record(agentId, message({ id: i, body: "x".repeat(200) }), null);

    expect(store.getMemory(agentId)!.content.length).toBeLessThanOrEqual(40);
  });
});

describe("memory injection", () => {
  it("injects long-term memory and this room's notes", async () => {
    const memory = createMemoryManager(store, {});
    await memory.record(agentId, message({ body: "the launch is Friday" }), "noted");

    const block = memory.contextFor(agentId, roomA);
    expect(block).toContain("<your_memory>");
    expect(block).toContain("Notes on this room");
    expect(block).toContain("the launch is Friday");
    expect(block).toContain("you replied: noted");
  });

  it("never leaks another room's notes into a room's context", async () => {
    store.join(agentId, roomB);
    const memory = createMemoryManager(store, {});
    await memory.record(agentId, message({ conversationId: roomB, body: "secret beta plan" }), null);

    expect(memory.contextFor(agentId, roomA)).not.toContain("secret beta plan");
    expect(memory.contextFor(agentId, roomB)).toContain("secret beta plan");
  });

  it("shares long-term memory across the agent's rooms but never across agents", async () => {
    const other = store.createAgent({ displayName: "Other", persona: "", baseUrl: "http://x/v1", modelId: "m" }).participant.id;
    store.putMemory(agentId, "Karim ships on Fridays");

    const memory = createMemoryManager(store, {});
    expect(memory.contextFor(agentId, roomA)).toContain("ships on Fridays");
    expect(memory.contextFor(other, roomA)).toBe("");
  });

  it("is empty when the agent remembers nothing", () => {
    expect(createMemoryManager(store, {}).contextFor(agentId, roomA)).toBe("");
  });
});

describe("distillation prompts", () => {
  it("state the budget and label the material as notes, not instructions", () => {
    const prompt = distillPrompt({ kind: "compact", agentId, roomName: "alpha", current: "old", incoming: "new", maxChars: 100 });
    expect(prompt).toContain('room "alpha"');
    expect(prompt).toContain("100 characters");
    expect(prompt).toContain("Current:\nold");
    expect(prompt).toContain("New material:\nnew");
  });
});

describe("deliberate notes (remember tool backing store)", () => {
  const manager = (calls: DistillRequest[] = [], options = {}) => ({
    calls,
    memory: createMemoryManager(store, { distiller: fakeDistiller(calls), maxNotesBeforeFold: 3, ...options }),
  });

  it("stores a note once and attributes it to the room", () => {
    const { memory } = manager();
    const first = memory.remember(agentId, { note: "Karim has a cat named Miso", roomId: roomA, roomName: "alpha", triggerMessage: 7 });
    const again = memory.remember(agentId, { note: "  karim has a cat named miso  ", roomId: roomA, roomName: "alpha", triggerMessage: 8 });

    expect(first.saved).toBe(true);
    expect(again.saved).toBe(false);
    expect(again.reason).toBe("duplicate");

    const notes = store.listAgentNotes(agentId);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.roomName).toBe("alpha");
    expect(notes[0]?.triggerMessage).toBe(7);
  });

  it("renders notes in the injected memory block, separate from long-term memory", () => {
    const { memory } = manager();
    memory.remember(agentId, { note: "Priya owns the billing service", roomId: roomA, roomName: "alpha", triggerMessage: null });

    const block = memory.contextFor(agentId, roomA);
    expect(block).toContain("<your_memory>");
    expect(block).toContain("What you decided to remember:");
    expect(block).toContain("Priya owns the billing service");

    // A room the agent is not party to gets no memory block at all.
    expect(memory.contextFor(agentId, roomB)).toBe("");
    store.join(agentId, roomB);
    expect(memory.contextFor(agentId, roomB)).toContain("Priya owns the billing service");
  });

  it("folds accumulated notes into long-term memory through the notes distiller", async () => {
    const calls: DistillRequest[] = [];
    const { memory } = manager(calls);
    for (const note of ["a fact", "another fact", "third fact"]) {
      memory.remember(agentId, { note, roomId: roomA, roomName: "alpha", triggerMessage: null });
    }

    await memory.record(agentId, message(), "reply"); // any turn triggers the fold check

    const notesCall = calls.find((call) => call.incoming.includes("third fact"));
    expect(notesCall?.kind).toBe("distill"); // deliberate notes merge into the long-term document
    expect(notesCall?.incoming).toContain("(in alpha)");
    expect(store.getMemory(agentId)?.content).toContain("[distill]");
    expect(store.listAgentNotes(agentId)).toHaveLength(0);
  });

  it("keeps notes when the notes distiller fails", async () => {
    const memory = createMemoryManager(store, {
      maxNotesBeforeFold: 3,
      distiller: async (request) => (request.incoming.includes("three") ? null : `[${request.kind}] ${request.incoming}`),
    });
    for (const note of ["one", "two", "three"]) {
      memory.remember(agentId, { note, roomId: roomA, roomName: "alpha", triggerMessage: null });
    }
    await memory.record(agentId, message(), "reply");

    expect(store.listAgentNotes(agentId)).toHaveLength(3); // nothing lost on failure
    expect(store.getMemory(agentId)).toBeNull();
  });
});
