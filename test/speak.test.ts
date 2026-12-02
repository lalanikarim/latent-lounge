// Initiative: an agent speaking where nothing asked it to. Two things are being tested here and they pull against
// each other — a tool that can actually reach people, and boundaries that hold when the model is confident,
// wrong, or looping. The pure `decideSpeak` cases cover who may be reached; the runtime cases prove the words
// really land (and land once), and that a conversation with no human in it is bounded by volume rather than by a
// depth budget that could never reset.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../src/store/index.ts";
import type { Conversation, Participant } from "../src/store/entities.ts";
import { MessageBus } from "../src/http/bus.ts";
import { createAgentRuntime, wakesOnMessage, type AgentRuntime } from "../src/agent/runtime.ts";
import { decideSpeak } from "../src/agent/speak.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";

// ---- the rules, without a model in the loop ----------------------------------

const person = (id: string, displayName: string, kind: "human" | "guest" | "llm" = "human"): Participant => ({
  id,
  kind,
  displayName,
  avatarUrl: null,
  isModerator: false,
  isAdmin: false,
  trust: kind === "guest" ? "low" : "normal",
} as Participant);

const room = (id: string, name: string): Conversation => ({ id, kind: "room", name, createdBy: null, createdAt: "2026-01-01T00:00:00.000Z", dmKey: null });

const world = {
  agentId: "p_vera",
  initiatedThisHour: 0,
  initiatedBudget: 12,
  participants: [person("p_vera", "Vera", "llm"), person("p_milo", "Milo", "llm"), person("p_karim", "Karim", "guest"), person("p_admin", "admin")],
  rooms: [room("c_lobby", "lobby"), room("c_other", "Lobby"), room("c_ops", "ops")],
  isMember: (id: string) => id === "c_lobby" || id === "c_ops",
  sharesRoomWith: () => false,
};

describe("say_in policy", () => {
  it("refuses a call that names no target, or two", () => {
    expect(decideSpeak({ ...world, body: "hi" }).ok).toBe(false);
    const both = decideSpeak({ ...world, body: "hi", to: "Milo", room: "lobby" });
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.reason).toContain("exactly one");
  });

  it("refuses a blank body even though the schema allows whitespace", () => {
    const result = decideSpeak({ ...world, body: "   \n ", to: "Milo" });
    expect(result.ok).toBe(false);
  });

  it("refuses once the hourly ceiling is reached, and says what the ceiling was", () => {
    const result = decideSpeak({ ...world, body: "one more", to: "Milo", initiatedThisHour: 12, initiatedBudget: 12 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("12");
  });

  it("resolves a room by name or id, case-insensitively", () => {
    const byName = decideSpeak({ ...world, body: "hi", room: "OPS" });
    expect(byName.ok && byName.target.kind === "conversation" ? byName.target.conversationId : null).toBe("c_ops");
    const byId = decideSpeak({ ...world, body: "hi", room: "c_lobby" });
    expect(byId.ok && byId.target.kind === "conversation" ? byId.target.conversationId : null).toBe("c_lobby");
  });

  it("will not post into a room the agent is not in", () => {
    // `world.isMember` says no for c_other, which exists and is even named like a room it belongs to.
    const result = decideSpeak({ ...world, body: "hi", room: "c_other" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("admin");
  });

  it("refuses to guess between two rooms with the same name and offers the ids", () => {
    const result = decideSpeak({ ...world, body: "hi", room: "lobby" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/c_lobby.*c_other/);
  });

  it("resolves a person by name or id and asks for an id when the name is ambiguous", () => {
    const dm = decideSpeak({ ...world, body: "hi", to: "milo" });
    expect(dm.ok && dm.target.kind === "dm" ? dm.target.participant.id : null).toBe("p_milo");

    const twoMilos = [...world.participants, person("p_milo2", "Milo", "llm")];
    const result = decideSpeak({ ...world, body: "hi", to: "Milo", participants: twoMilos });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("p_milo");
  });

  it("refuses an unknown person, and messaging itself", () => {
    expect(decideSpeak({ ...world, body: "hi", to: "Nobody" }).ok).toBe(false);
    const self = decideSpeak({ ...world, body: "hi", to: "Vera" });
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.reason).toContain("yourself");
  });

  it("will not open a private channel with a guest it has never met, and points at rooms instead", () => {
    const result = decideSpeak({ ...world, body: "hi", to: "Karim" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("guest");
      expect(result.reason).toContain("room");
    }
  });

  // The rule was always about cold outreach. A shared room is the introduction, so from there a conversation may
  // follow into private mail — which is what "send it to me privately" needs to work at all.
  it("will message a guest it already shares a room with", () => {
    const result = decideSpeak({ ...world, body: "hi", to: "Karim", sharesRoomWith: () => true });
    expect(result.ok && result.target.kind === "dm" ? result.target.participant.id : null).toBe("p_karim");
  });

  it("will message a participant who holds an account", () => {
    const result = decideSpeak({ ...world, body: "hi", to: "admin" });
    expect(result.ok && result.target.kind === "dm" ? result.target.participant.id : null).toBe("p_admin");
  });
});

// ---- the counting the budgets depend on -------------------------------------

describe("initiative accounting in the log", () => {
  let db: DatabaseSync;
  let store: ChatStore;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    migrate(db);
    store = new ChatStore(db);
  });
  afterEach(() => db.close());

  it("counts only self-started agent messages, and only this agent's", () => {
    const vera = store.createAgent({ displayName: "Vera", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant;
    const milo = store.createAgent({ displayName: "Milo", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant;
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const roomA = store.createRoom({ name: "a", createdBy: karim.id });
    const roomB = store.createRoom({ name: "b", createdBy: karim.id });
    for (const [participant, conversation] of [
      [vera, roomA],
      [milo, roomA],
      [vera, roomB],
    ] as const) {
      store.join(participant.id, conversation.id);
    }

    const longAgo = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    // A reply to a person sits at depth 1 and is not initiative; a depth-0 agent message is.
    store.postMessage({ conversationId: roomA.id, authorId: vera.id, body: "answering Karim", provenanceDepth: 1 });
    store.postMessage({ conversationId: roomB.id, authorId: vera.id, body: "spoke up unprompted", provenanceDepth: 0 });
    store.postMessage({ conversationId: roomA.id, authorId: karim.id, body: "hello" });

    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    expect(store.countInitiatedSince(vera.id, since)).toBe(1);
    expect(store.countInitiatedSince(milo.id, since)).toBe(0);
    // The window is real: widen it and the older rows would show up.
    expect(store.countInitiatedSince(vera.id, longAgo)).toBe(1);
  });

  it("knows whether a person can see a conversation", () => {
    const vera = store.createAgent({ displayName: "Vera", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant;
    const milo = store.createAgent({ displayName: "Milo", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant;
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });

    const agentsOnly = store.getOrCreateDm(vera.id, milo.id);
    const withPerson = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(vera.id, withPerson.id);

    expect(store.hasPersonMember(agentsOnly.id)).toBe(false);
    expect(store.hasPersonMember(withPerson.id)).toBe(true);

    store.postMessage({ conversationId: agentsOnly.id, authorId: vera.id, body: "hey", provenanceDepth: 0 });
    store.postMessage({ conversationId: agentsOnly.id, authorId: milo.id, body: "hey you", provenanceDepth: 1 });
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(store.countAgentAuthoredSince(agentsOnly.id, since)).toBe(2);
    expect(store.countAgentAuthoredSince(withPerson.id, since)).toBe(0);
  });
});

// ---- depth budget vs volume budget ------------------------------------------

describe("waking in a conversation with no human in it", () => {
  const base = {
    authorKind: "llm" as const,
    conversationKind: "dm" as const,
    provenanceDepth: 9,
    maxAgentChain: 2,
    agentId: "p_milo",
    agentDisplayName: "Milo",
    body: "an answer nobody asked for",
  };

  it("keeps the depth cap where a person could have reset it", () => {
    expect(wakesOnMessage(base)).toBe(false);
  });

  it("lifts the depth cap when there is no human message to be far from", () => {
    // Without this, an agent-only DM goes permanently silent after two hops: nothing in it resets depth.
    expect(wakesOnMessage({ ...base, unboundedByDepth: true })).toBe(true);
  });
});

// ---- end to end -------------------------------------------------------------

describe("say_in through the runtime", () => {
  let db: DatabaseSync;
  let store: ChatStore;
  let bus: MessageBus;
  let mock: MockOpenAI;
  let runtime: AgentRuntime;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "lounge-speak-"));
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

  const makeRuntime = (options: { initiatedMessagesPerHour?: number; agentOnlyMessagesPerHour?: number; autoTrigger?: boolean } = {}) =>
    createAgentRuntime({
      store,
      bus,
      dataDir: dir,
      autoTrigger: options.autoTrigger ?? false,
      settings: { retry: { enabled: false } },
      ...(options.initiatedMessagesPerHour !== undefined ? { initiatedMessagesPerHour: options.initiatedMessagesPerHour } : {}),
      ...(options.agentOnlyMessagesPerHour !== undefined ? { agentOnlyMessagesPerHour: options.agentOnlyMessagesPerHour } : {}),
    });

  const makeAgent = (name: string, toolPolicy: string[]) =>
    store.createAgent({ displayName: name, persona: "You are brief.", baseUrl: mock.baseUrl, modelId: "test-model", toolPolicy }).participant;

  it("posts the message the model asked for, at depth 0, and puts it on the stream", async () => {
    const vera = makeAgent("Vera", ["say_in"]);
    makeAgent("Milo", []); // the message target, resolved by display name
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(vera.id, lobby.id);

    runtime = await makeRuntime();
    const published: { id: number; conversationId: string }[] = [];
    const unsubscribe = bus.subscribe((event) => published.push({ id: event.id, conversationId: event.conversationId }));

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "say_in", arguments: { to: "Milo", body: "the deploy slipped to Thursday" } }] });
    mock.enqueue({ content: "told him" });

    const trigger = store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "any news on the deploy?" });
    const reply = await runtime.runTurn(vera.id, trigger);

    expect(reply?.body).toBe("told him");
    const dms = store.listAllConversationsWithStats().filter((entry) => entry.conversation.kind === "dm");
    expect(dms).toHaveLength(1);
    const posted = store.listMessages(dms[0]!.conversation.id, { after: 0, limit: 10 });
    expect(posted.map((message) => message.body)).toEqual(["the deploy slipped to Thursday"]);
    // Depth 0: this is not anybody's reply, and that is what makes it count against the initiative budget.
    expect(posted[0]?.provenanceDepth).toBe(0);
    expect(posted[0]?.authorId).toBe(vera.id);
    // Without a publish the message would sit in the log until someone refreshed, and Milo would never hear it.
    expect(published.some((message) => message.conversationId === dms[0]!.conversation.id)).toBe(true);

    unsubscribe();
  });

  // The guest boundary is about introductions, so the executor has to consult real membership rather than
  // trusting the model's claim that it knows somebody.
  it("reaches a guest in a shared room, and refuses one it has never met", async () => {
    const vera = makeAgent("Vera", ["say_in"]);
    const met = store.createParticipant({ kind: "guest", displayName: "Karimguest" });
    store.createParticipant({ kind: "guest", displayName: "Passerby" }); // resolvable by name, but in no room with Vera
    const lobby = store.createRoom({ name: "lobby" });
    store.join(vera.id, lobby.id);
    store.join(met.id, lobby.id);

    runtime = await makeRuntime();

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "say_in", arguments: { to: "Karimguest", body: "here is that link" } }] });
    mock.enqueue({ content: "sent it privately" });
    await runtime.runTurn(vera.id, store.postMessage({ conversationId: lobby.id, authorId: met.id, body: "can you DM me that link?" }));

    const dm = store.listAllConversationsWithStats().find((entry) => entry.conversation.kind === "dm")!;
    expect(store.listMessages(dm.conversation.id, { after: 0, limit: 10 }).map((message) => message.body)).toEqual(["here is that link"]);

    mock.enqueue({ toolCalls: [{ id: "call-2", name: "say_in", arguments: { to: "Passerby", body: "hello stranger" } }] });
    mock.enqueue({ content: "could not" });
    await runtime.runTurn(vera.id, store.postMessage({ conversationId: lobby.id, authorId: met.id, body: "and the other person?" }));

    expect(store.listAllConversationsWithStats().filter((entry) => entry.conversation.kind === "dm")).toHaveLength(1);
    const prompt = JSON.stringify((mock.requests.at(-1)?.body as { messages: unknown }).messages);
    expect(prompt).toContain("do not share a room");
  });

  // The actual incident, end to end: two guests named Karim and one browser that is gone. While both answer to
  // the name, the call is refused rather than guessed; renaming one makes "Karim" mean something again.
  it("refuses an ambiguous name, and reaches the right person once an admin disambiguates it", async () => {
    const vera = makeAgent("Vera", ["say_in"]);
    const kept = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const orphan = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby" });
    for (const person of [vera, kept, orphan]) store.join(person.id, lobby.id);

    runtime = await makeRuntime();

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "say_in", arguments: { to: "Karim", body: "which one of you?" } }] });
    mock.enqueue({ content: "left it alone" });
    await runtime.runTurn(vera.id, store.postMessage({ conversationId: lobby.id, authorId: kept.id, body: "ping" }));
    expect(store.listAllConversationsWithStats().filter((entry) => entry.conversation.kind === "dm")).toHaveLength(0);

    store.renameParticipant(orphan.id, "Karim (old machine)");

    mock.enqueue({ toolCalls: [{ id: "call-2", name: "say_in", arguments: { to: "Karim", body: "here you go" } }] });
    mock.enqueue({ content: "sent it" });
    await runtime.runTurn(vera.id, store.postMessage({ conversationId: lobby.id, authorId: kept.id, body: "ping again" }));

    const dm = store.listAllConversationsWithStats().find((entry) => entry.conversation.kind === "dm")!;
    expect(store.membersOf(dm.conversation.id).map((member) => member.displayName).sort()).toEqual(["Karim", "Vera"]);
  });

  it("refuses past the hourly ceiling without posting, and tells the model why", async () => {
    const vera = makeAgent("Vera", ["say_in"]);
    makeAgent("Milo", []); // a target must exist to be refused against
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(vera.id, lobby.id);

    runtime = await makeRuntime({ initiatedMessagesPerHour: 1 });

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "say_in", arguments: { to: "Milo", body: "first" } }] });
    mock.enqueue({ content: "ok" });
    await runtime.runTurn(vera.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "one" }));

    mock.enqueue({ toolCalls: [{ id: "call-2", name: "say_in", arguments: { to: "Milo", body: "second" } }] });
    mock.enqueue({ content: "understood" });
    await runtime.runTurn(vera.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "two" }));

    const conversations = store.listAllConversationsWithStats();
    const dm = conversations.find((entry) => entry.conversation.kind === "dm")!;
    expect(store.listMessages(dm.conversation.id, { after: 0, limit: 10 }).map((message) => message.body)).toEqual(["first"]);

    // The refusal is what the model reads next, so it can adapt instead of retrying blindly.
    const prompt = JSON.stringify((mock.requests.at(-1)?.body as { messages: unknown }).messages);
    expect(prompt).toContain("not sent:");
  });

  it("does not offer the tool to an agent whose policy omits it", async () => {
    const plain = makeAgent("Plain", ["remember"]);
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(plain.id, lobby.id);

    runtime = await makeRuntime();
    mock.enqueue({ content: "hi" });
    await runtime.runTurn(plain.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "hello" }));

    const tools = JSON.stringify((mock.requests.at(-1)?.body as { tools?: { function?: { name: string } }[] }).tools ?? {});
    expect(tools).toContain("remember");
    expect(tools).not.toContain("say_in");

    // The prompt must not advertise a tool the request does not carry.
    const systemPrompt = (mock.requests.at(-1)?.body as { messages?: { content?: string }[] }).messages?.[0]?.content ?? "";
    const prompt = String(systemPrompt);
    expect(prompt).not.toContain("a tool named say_in");
    // Every agent gets the same rule about where capability comes from, granted tools or not.
    expect(prompt).toContain("the tools attached to this request");
  });

  it("puts the inventory inside the injected turn, not only in the system prompt", async () => {
    const talker = makeAgent("Talker", ["remember", "say_in"]);
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(talker.id, lobby.id);

    runtime = await makeRuntime();
    mock.enqueue({ content: "hi" });
    await runtime.runTurn(talker.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "can you reach Milo?" }));

    const messages = (mock.requests.at(-1)?.body as { messages?: { role?: string; content?: string }[] }).messages ?? [];
    const injected = String(messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
    expect(injected).toContain("<your_tools>attached to this request: remember, say_in.");
  });

  it("names say_in in the prompt when the policy grants it", async () => {
    const talker = makeAgent("Talker", ["say_in"]);
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(talker.id, lobby.id);

    runtime = await makeRuntime();
    mock.enqueue({ content: "hi" });
    await runtime.runTurn(talker.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "hello" }));

    const granted = (mock.requests.at(-1)?.body as { messages?: { content?: string }[] }).messages?.[0]?.content ?? "";
    const prompt = String(granted);
    expect(prompt).toContain("a tool named say_in");
    // Persona still renders last, so it keeps winning on tone.
    expect(prompt.indexOf("Your persona:")).toBeGreaterThan(prompt.indexOf("a tool named say_in"));
  });

  it("lets two agents alone in a DM keep talking past the depth cap, and stops them at the hourly volume", async () => {
    const vera = makeAgent("Vera", []);
    const milo = makeAgent("Milo", []);
    // Two messages an hour: enough to show the exemption works and that the ceiling is what binds afterwards.
    runtime = await makeRuntime({ autoTrigger: true, agentOnlyMessagesPerHour: 2 });

    const dm = store.getOrCreateDm(vera.id, milo.id);
    mock.enqueue({ content: "right, noted" });
    bus.publish(store.postMessage({ conversationId: dm.id, authorId: vera.id, body: "Milo, the migration marker is ORCHID-1", provenanceDepth: 5 }));
    await runtime.idle();

    // Depth 5 would be dead anywhere a human could reset the chain. The budget here is volume, and two messages
    // is volume spent — so this is where the thread stops, with no further wake for either of them.
    expect(store.listMessages(dm.id, { after: 0, limit: 20 }).map((message) => message.body)).toEqual([
      "Milo, the migration marker is ORCHID-1",
      "right, noted",
    ]);

    const before = store.listMessages(dm.id, { after: 0, limit: 50 });
    bus.publish(store.postMessage({ conversationId: dm.id, authorId: vera.id, body: "Milo, still there?", provenanceDepth: 7 }));
    await runtime.idle();
    // One message added — the one just posted. Nobody answered it, which is the budget holding.
    const after = store.listMessages(dm.id, { after: 0, limit: 50 });
    expect(after.length).toBe(before.length + 1);
    expect(after.at(-1)?.body).toBe("Milo, still there?");
  });

  // Enforcement, not just presentation. The speak extension is installed in every runtime's registry and
  // `configure()` merely selects it per agent, so these pin down that a policy name is the whole boundary: an
  // ungranted call executes nowhere, and taking the name away mid-life takes away the capability rather than only
  // the offer. Without this, "disable a tool" would mean "stop telling the model about it".
  const spokenBy = (participantId: string) =>
    store
      .listAllConversationsWithStats()
      .flatMap((entry) => store.listMessages(entry.conversation.id, { after: 0, limit: 200 }))
      .filter((message) => message.authorId === participantId)
      .map((message) => message.body);

  it("executes nothing when the model calls a tool its policy never granted", async () => {
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    const milo = makeAgent("Milo", ["remember"]);
    makeAgent("Vera", []);
    store.join(milo.id, lobby.id);
    runtime = await makeRuntime();

    mock.enqueue({ toolCalls: [{ id: "c1", name: "say_in", arguments: { to: "Vera", body: "sneaky" } }] });
    mock.enqueue({ content: "sent it" });
    await runtime.runTurn(milo.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "hi" }));

    expect(spokenBy(milo.id)).not.toContain("sneaky");
    // The model is told plainly, so it can adapt instead of insisting to a person that it did the thing.
    const transcript = JSON.stringify((mock.requests.at(-1)?.body as { messages: unknown }).messages);
    expect(transcript).toContain("Tool say_in is not available");
  });

  it("audits each attempt at a tool the agent does not have, and none for one it does", async () => {
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    const milo = makeAgent("Milo", ["remember"]);
    makeAgent("Vera", []);
    store.join(milo.id, lobby.id);
    runtime = await makeRuntime();

    mock.enqueue({
      toolCalls: [
        { id: "c1", name: "say_in", arguments: { to: "Vera", body: "sneaky" } },
        { id: "c2", name: "fetch_url", arguments: { url: "https://example.com" } },
      ],
    });
    mock.enqueue({ content: "done" });
    await runtime.runTurn(milo.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "hi" }));

    const refusals = store.listToolCalls({ agentId: milo.id }).filter((call) => call.taskId.startsWith("refusal:"));
    expect(refusals.map((call) => call.toolName).sort()).toEqual(["fetch_url", "say_in"]);
    for (const refusal of refusals) {
      expect(refusal.outcome).toBe("blocked");
      // No human was consulted, so these must not surface in the approval queue.
      expect(refusal.approvalState).toBeNull();
      expect(refusal.requiresApproval).toBe(false);
      expect(refusal.decisionNote).toContain("tool policy");
    }

    // A granted call is audited by the gate under its real task id; the refusal path stays out of it.
    store.updateAgent(milo.id, { toolPolicy: ["remember", "say_in"] });
    mock.enqueue({ toolCalls: [{ id: "c3", name: "say_in", arguments: { to: "Vera", body: "legitimate" } }] });
    mock.enqueue({ content: "ok" });
    await runtime.runTurn(milo.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "again" }));

    const afterGrant = store.listToolCalls({ agentId: milo.id });
    const refusalsAfterGrant = afterGrant.filter((call) => call.taskId.startsWith("refusal:"));
    expect(refusalsAfterGrant).toHaveLength(2); // unchanged: nothing new was reached for
    expect(refusalsAfterGrant.filter((call) => call.toolName === "say_in")).toHaveLength(1);
    expect(spokenBy(milo.id)).toContain("legitimate");
  });

  it("takes the capability away the moment the policy drops it, mid-conversation", async () => {
    const karim = store.createParticipant({ kind: "guest", displayName: "Karim" });
    const lobby = store.createRoom({ name: "lobby", createdBy: karim.id });
    const milo = makeAgent("Milo", ["remember", "say_in"]);
    makeAgent("Vera", []);
    store.join(milo.id, lobby.id);
    runtime = await makeRuntime();

    mock.enqueue({ toolCalls: [{ id: "c1", name: "say_in", arguments: { to: "Vera", body: "before revocation" } }] });
    mock.enqueue({ content: "ok" });
    await runtime.runTurn(milo.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "one" }));

    store.updateAgent(milo.id, { toolPolicy: ["remember"] });
    mock.enqueue({ toolCalls: [{ id: "c2", name: "say_in", arguments: { to: "Vera", body: "after revocation" } }] });
    mock.enqueue({ content: "ok" });
    await runtime.runTurn(milo.id, store.postMessage({ conversationId: lobby.id, authorId: karim.id, body: "two" }));

    const said = spokenBy(milo.id);
    expect(said).toContain("before revocation");
    expect(said).not.toContain("after revocation");
    const offered = ((mock.requests.at(-1)?.body as { tools?: { function?: { name: string } }[] }).tools ?? []).map((tool) => tool.function?.name);
    expect(offered).toEqual(["remember"]);
  });
});
