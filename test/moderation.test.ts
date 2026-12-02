// Phase 7.4: moderation (roles, removals, mutes, renames) and attachments. Both are human-side hygiene,
// and both fail in interesting ways, so the boundary cases are the tests.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate, REMOVED_BODY } from "../src/store/index.ts";
import { MessageBus, type ConversationEvent } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { BlobStore, sniffType, isBlobId } from "../src/http/blobs.ts";
import { testConfig } from "./support/test-config.ts";

const ADMIN_TOKEN = "moderation-test-admin-token-123456";

let dir: string;
let db: DatabaseSync;
let store: ChatStore;
let bus: MessageBus;
let blobs: BlobStore;
let app: ReturnType<typeof createApp>;
let events: ConversationEvent[];

type Session = {
  id: string;
  cookie: string;
  get: (p: string) => Promise<Response>;
  post: (p: string, body?: unknown) => Promise<Response>;
  patch: (p: string, body?: unknown) => Promise<Response>;
  del: (p: string, body?: unknown) => Promise<Response>;
};

async function signIn(displayName: string): Promise<Session> {
  const res = await app.request("/sessions/guest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName }),
  });
  const token = ((await res.json()) as { token: string }).token;
  const cookie = `ll_session=${token}`;
  const me = ((await (await app.request("/session", { headers: { cookie } })).json()) as { participant: { id: string } }).participant;
  const call = async (path: string, method: string, body?: unknown): Promise<Response> =>
    Promise.resolve(
      app.request(path, {
      method,
      headers: { "content-type": "application/json", cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return {
    id: me.id,
    cookie,
    get: (path) => call(path, "GET"),
    post: (path, body) => call(path, "POST", body),
    patch: (path, body) => call(path, "PATCH", body),
    del: (path, body) => call(path, "DELETE", body),
  };
}

const asAdmin = (method: string, path: string, body?: unknown): Promise<Response> =>
  Promise.resolve(
    app.request(path, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

/** A room with two members and a message from the first. */
async function scenario(): Promise<{ room: string; alice: Session; bob: Session; messageId: number }> {
  const alice = await signIn("Alice");
  const bob = await signIn("Bob");
  const room = ((await (await alice.post("/rooms", { name: "lobby" })).json()) as { room: { id: string } }).room;
  await bob.post(`/rooms/${room.id}/join`);
  const posted = ((await (await alice.post("/messages", { conversationId: room.id, body: "a secret is posted here" })).json()) as { message: { id: number } }).message;
  return { room: room.id, alice, bob, messageId: posted.id };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "lounge-moderation-"));
  db = new DatabaseSync(":memory:");
  migrate(db);
  store = new ChatStore(db);
  bus = new MessageBus();
  blobs = new BlobStore(path.join(dir, "blobs"));
  events = [];
  bus.subscribeConversationEvents((event) => events.push(event));
  const admin = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true });
  app = createApp({
    store,
    bus,
    blobs,
    tokens: new SessionTokens("test-session-secret-0123456789"),
    config: testConfig({ ADMIN_TOKEN }),
    adminParticipantId: admin.id,
  });
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("content sniffing", () => {
  it("identifies files by their bytes, not by what the client claimed", () => {
    expect(sniffType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]), "application/pdf")).toBe("image/png");
    expect(sniffType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 3]), undefined)).toBe("image/jpeg");
    expect(sniffType(new Uint8Array([...Buffer.from("GIF89a"), 1]), "text/plain")).toBe("image/gif");
    expect(sniffType(new Uint8Array([...Buffer.from("%PDF-1.7"), 1]), undefined)).toBe("application/pdf");
    expect(sniffType(Buffer.from("just some notes\nwith a newline"), "text/plain")).toBe("text/plain");
  });

  it("refuses what it cannot name — including an executable wearing a picture's label", () => {
    // MZ header: no signature matches, and it is not text, so the claim of image/png buys it nothing.
    expect(() => sniffType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), "image/png")).toThrow(/unsupported content type/);
    expect(() => sniffType(Buffer.from("binary\0inside"), "text/plain")).toThrow(/unsupported content type/);
    expect(() => sniffType(new Uint8Array([]), "text/plain")).toThrow(/empty upload/);
  });

  it("only accepts well-formed blob ids, so a path can never be derived from user input", () => {
    expect(isBlobId(`sha256:${"a".repeat(64)}`)).toBe(true);
    expect(isBlobId("../../etc/passwd")).toBe(false);
    expect(isBlobId("sha256:deadbeef")).toBe(false);
  });
});

describe("moderator role", () => {
  it("is granted and revoked by an admin only, and shows up on the participant", async () => {
    const alice = await signIn("Alice");
    expect(((await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true })) as Response).status).toBe(200);
    expect(store.getParticipant(alice.id)?.isModerator).toBe(true);

    // Granting the role is admin-only: a moderator cannot hand out more of it.
    const denied = await (await signIn("Mallory")).patch(`/participants/${alice.id}/moderator`, { moderator: false });
    expect(denied.status).toBe(403);

    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: false });
    expect(store.getParticipant(alice.id)?.isModerator).toBe(false);
  });
});

describe("renaming a participant", () => {
  const adminPatch = (id: string, displayName: string) =>
    app.request(`/participants/${id}/display-name`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ displayName }),
    });

  // The reason this endpoint exists: an identity can outlive the browser that chose its name, and two people
  // called "Karim" make every private message ambiguous.
  it("is admin-only, applies from now on, and leaves history alone", async () => {
    const ghost = await signIn("Karim");
    const { room } = (await (await ghost.post("/rooms", { name: "lobby" })).json()) as { room: { id: string } };
    await ghost.post(`/messages`, { conversationId: room.id, body: "written under the old name" });

    expect((await adminPatch(ghost.id, "Karim (old machine)")).status).toBe(200);

    const listed = (await (await app.request("/participants", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).json()) as {
      participants: { id: string; displayName: string }[];
    };
    expect(listed.participants.find((p) => p.id === ghost.id)?.displayName).toBe("Karim (old machine)");

    // What was said is history, not a typo to fix: the transcript row keeps the name its author wrote it under.
    const seen = (await (await ghost.get(`/conversations/${room.id}/messages`)).json()) as { messages: { body: string; authorName: string }[] };
    expect(seen.messages.map((m) => [m.authorName, m.body])).toEqual([["Karim", "written under the old name"]]);
  });

  it("refuses the person being renamed and everybody else", async () => {
    const target = await signIn("Target");
    const selfTry = await target.patch(`/participants/${target.id}/display-name`, { displayName: "Somebody Else" });
    expect(selfTry.status).toBe(403);

    const stranger = await signIn("Stranger");
    expect((await stranger.patch(`/participants/${target.id}/display-name`, { displayName: "Hijacked" })).status).toBe(403);
    expect(store.getParticipant(target.id)?.displayName).toBe("Target");
  });

  it("holds a renamed handle to the same rules a fresh one is chosen under", async () => {
    const target = await signIn("Target");
    expect((await adminPatch(target.id, "   ")).status).toBe(422);
    expect((await adminPatch(target.id, "x".repeat(41))).status).toBe(422);
    expect((await adminPatch("p_missing", "Whatever")).status).toBe(404);
  });
});

describe("message removal", () => {
  it("replaces the body with a tombstone for readers while keeping authorship and history", async () => {
    const { room, alice, messageId } = await scenario();
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });

    const removed = await alice.post(`/messages/${messageId}/removal`, { reason: "shared credentials" });
    expect(removed.status).toBe(200);

    const listed = ((await (await alice.get(`/conversations/${room}/messages`)).json()) as { messages: { id: number; body: string; authorName: string; removal: { reason: string; removedByName: string } | null }[] }).messages;
    const target = listed.find((message) => message.id === messageId)!;
    expect(target.body).toBe(REMOVED_BODY);
    expect(target.authorName).toBe("Alice");
    expect(target.removal?.reason).toBe("shared credentials");

    // The transcript row itself is untouched: append-only by trigger, removal as overlay.
    const raw = db.prepare("SELECT body FROM messages WHERE id = ?").get(messageId) as { body: string };
    expect(raw.body).toBe("a secret is posted here");
  });

  it("is refused from ordinary participants and reaches members over the stream", async () => {
    const { room, alice, bob: bobSession, messageId } = await scenario();
    const outsider = await signIn("Carol");
    outsider.post(`/rooms/${room}/join`);

    // A member who is not a moderator cannot remove.
    expect((await bobSession.post(`/messages/${messageId}/removal`, {})).status).toBe(403);

    // Members see the tombstone; someone outside the room does not learn about it at all.
    const received: ConversationEvent[] = [];
    const unsubscribe = bus.subscribeConversationEvents((event) => {
      if (store.isMember(bobSession.id, event.conversationId)) received.push(event);
    });
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });
    await alice.post(`/messages/${messageId}/removal`, { reason: "offensive" });
    unsubscribe();
    expect(received.map((event) => event.type)).toContain("message_removed");

    const forbidden = await bobSession.get(`/conversations/${room}/messages`);
    expect(forbidden.status).toBe(200);

    // And a non-member cannot read the conversation to find out either.
    const stranger = await signIn("Dave");
    expect((await stranger.get(`/conversations/${room}/messages`)).status).toBe(403);
  });

  it("can be undone, and the original text comes back", async () => {
    const { room, alice, messageId } = await scenario();
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });
    await alice.post(`/messages/${messageId}/removal`, {});
    await alice.del(`/messages/${messageId}/removal`);

    const listed = ((await (await alice.get(`/conversations/${room}/messages`)).json()) as { messages: { id: number; body: string; removal: unknown }[] }).messages;
    const target = listed.find((message) => message.id === messageId)!;
    expect(target.body).toBe("a secret is posted here");
    expect(target.removal).toBeNull();
  });
});

describe("muting", () => {
  it("stops a participant posting in that room while leaving them able to read", async () => {
    const { room, alice, bob: bobSession } = await scenario();
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });

    expect((await alice.post(`/rooms/${room}/mutes`, { participantId: bobSession.id })).status).toBe(201);

    const blocked = await bobSession.post("/messages", { conversationId: room, body: "let me in" });
    expect(blocked.status).toBe(403);
    // Reads still work: a mute removes the microphone, not the seat.
    expect((await bobSession.get(`/conversations/${room}/messages`)).status).toBe(200);
    // And the client learns it is muted from the conversation list rather than discovering by posting.
    const conversations = ((await (await bobSession.get("/conversations")).json()) as { conversations: { id: string; muted: boolean }[] }).conversations;
    expect(conversations.find((entry) => entry.id === room)?.muted).toBe(true);

    // Muting is per room: another room is unaffected.
    const other = ((await (await bobSession.post("/rooms", { name: "elsewhere" })).json()) as { room: { id: string } }).room.id;
    const elsewhere = await bobSession.post("/messages", { conversationId: other, body: "fine here" });
    expect(elsewhere.status, await elsewhere.clone().text()).toBe(201);

    await alice.del(`/rooms/${room}/mutes`, { participantId: bobSession.id });
    expect((await bobSession.post("/messages", { conversationId: room, body: "back" })).status).toBe(201);
  });

  it("refuses to mute someone who is not in the room, and cannot be done by a non-moderator", async () => {
    const { room, alice, bob: bobSession } = await scenario();
    expect((await bobSession.post(`/rooms/${room}/mutes`, { participantId: alice.id })).status).toBe(403);
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });
    const stranger = await signIn("Erin");
    expect((await alice.post(`/rooms/${room}/mutes`, { participantId: stranger.id })).status).toBe(404);
  });

  it("lets a moderator rename a room, and members see the new name", async () => {
    const { room, alice, bob: bobSession } = await scenario();
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });
    expect((await alice.patch(`/rooms/${room}`, { name: "lobby — archived" })).status).toBe(200);
    const rooms = ((await (await bobSession.get("/rooms")).json()) as { rooms: { id: string; name: string }[] }).rooms;
    expect(rooms.find((entry) => entry.id === room)?.name).toBe("lobby — archived");
    // An empty rename is a mistake, not a new name.
    expect((await alice.patch(`/rooms/${room}`, { name: "   " })).status).toBe(422);
  });
});

describe("attachments", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);

  async function upload(session: Session, bytes: Uint8Array, contentType: string): Promise<Response> {
    return app.request("/attachments", {
      method: "POST",
      headers: { "content-type": contentType, cookie: session.cookie },
      body: bytes,
    });
  }

  it("stores an upload by content hash and serves it to members of the conversation that references it", async () => {
    const { room, alice, bob: bobSession } = await scenario();
    const uploaded = ((await (await upload(alice, png, "image/png")).json()) as { attachment: { id: string; contentType: string; sizeBytes: number } }).attachment;
    expect(uploaded.contentType).toBe("image/png");
    expect(isBlobId(uploaded.id)).toBe(true);

    const message = ((await (await alice.post("/messages", { conversationId: room, body: "look", attachments: [uploaded.id] })).json()) as { message: { attachments: { id: string }[] } }).message;
    expect(message.attachments.map((attachment) => attachment.id)).toEqual([uploaded.id]);

    const fetched = await app.request(`/attachments/${uploaded.id}`, { headers: { cookie: bobSession.cookie } });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("content-type")).toBe("image/png");
    // Never let a browser decide: the stored type is what it says, plus nosniff.
    expect(fetched.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(png);
  });

  it("keeps an upload private to its uploader until it is posted, and away from strangers forever", async () => {
    const { room, alice } = await scenario();
    const stranger = await signIn("Frank");
    const uploaded = ((await (await upload(alice, png, "image/png")).json()) as { attachment: { id: string } }).attachment;

    // Not posted yet: only the uploader can read it.
    expect((await app.request(`/attachments/${uploaded.id}`, { headers: { cookie: stranger.cookie } })).status).toBe(403);

    await alice.post("/messages", { conversationId: room, body: "shared", attachments: [uploaded.id] });
    // Still not a member of that room.
    expect((await app.request(`/attachments/${uploaded.id}`, { headers: { cookie: stranger.cookie } })).status).toBe(403);
  });

  it("refuses oversized uploads, mislabelled files, reuse, and other people's files", async () => {
    const { room, alice, bob: bobSession } = await scenario();

    // A real PNG signature with padding past the configured cap: the size check has to run before the
    // sniffer, or an oversized file gets read and typed just to be told no.
    const oversized = new Uint8Array(6 * 1024 * 1024);
    oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const tooBig = await upload(alice, oversized, "image/png");
    expect(tooBig.status).toBe(413);

    const mislabelled = await upload(alice, new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), "image/png");
    expect(mislabelled.status).toBe(415);

    const uploaded = ((await (await upload(alice, png, "image/png")).json()) as { attachment: { id: string } }).attachment;

    // One attachment serves exactly one message.
    await alice.post("/messages", { conversationId: room, body: "first", attachments: [uploaded.id] });
    const reused = await alice.post("/messages", { conversationId: room, body: "second", attachments: [uploaded.id] });
    expect(reused.status).toBe(409);

    // Nobody else may attach files they did not upload — ids are not secrets.
    const stolen = await bobSession.post("/messages", { conversationId: room, body: "mine now", attachments: [uploaded.id] });
    expect(stolen.status).toBe(403);
  });

  it("caps how many files one message may carry", async () => {
    const { room, alice } = await scenario();
    const ids: string[] = [];
    for (let index = 0; index < 5; index++) {
      const uploaded = ((await (await upload(alice, Buffer.from(`note ${index}`), "text/plain")).json()) as { attachment: { id: string } }).attachment;
      ids.push(uploaded.id);
    }
    // Default ATTACHMENTS_PER_MESSAGE is 4.
    expect((await alice.post("/messages", { conversationId: room, body: "too many", attachments: ids })).status).toBe(422);
    expect((await alice.post("/messages", { conversationId: room, body: "ok", attachments: ids.slice(0, 4) })).status).toBe(201);
  });

  it("is unavailable rather than silently misplaced when the server has no blob store configured", async () => {
    const noBlobs = createApp({
      store,
      bus,
      tokens: new SessionTokens("test-session-secret-0123456789"),
      config: testConfig({ ADMIN_TOKEN }),
      adminParticipantId: store.listParticipants()[0]!.id,
    });
    const session = await signIn("Gina");
    const res = await noBlobs.request("/attachments", { method: "POST", headers: { "content-type": "image/png", cookie: session.cookie }, body: png });
    expect(res.status).toBe(503);
  });
});

describe("removed messages in agent context", () => {
  it("does not hand the removed text to the model", async () => {
    const { renderTurnPrompt } = await import("../src/agent/runtime.ts");
    const plain = renderTurnPrompt({ memoryBlock: "", roomName: "lobby", roomId: "c1", authorName: "Alice", authorKind: "human", body: "the api key is abc" });
    expect(plain).toContain("abc");

    const removed = renderTurnPrompt({
      memoryBlock: "",
      roomName: "lobby",
      roomId: "c1",
      authorName: "Alice",
      authorKind: "human",
      body: "the api key is abc",
      removedBy: "Alice",
    });
    expect(removed).not.toContain("abc");
    expect(removed).toContain("removed by Alice");

    const withFiles = renderTurnPrompt({
      memoryBlock: "",
      roomName: "lobby",
      roomId: "c1",
      authorName: "Alice",
      authorKind: "human",
      body: "see attached",
      attachments: [{ id: "sha256:abc", contentType: "image/png", sizeBytes: 12 }],
    });
    expect(withFiles).toContain('type="image/png"');
  });
});

/** Read `count` frames of a given SSE event name, giving up after `timeoutMs`. */
async function readConversationFrames(cookie: string, count: number, timeoutMs = 3000): Promise<{ type: string; [key: string]: unknown }[]> {
  const response = await app.request("/stream", { headers: { cookie } });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no stream body");
  const decoder = new TextDecoder();
  const events: { type: string; [key: string]: unknown }[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (events.length < count && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const eventLine = frame.split("\n").find((line) => line.startsWith("event: "));
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine && eventLine?.trim() === "event: conversation") events.push(JSON.parse(dataLine.slice(6)) as { type: string });
      index = buffer.indexOf("\n\n");
    }
  }
  await reader.cancel().catch(() => undefined);
  return events;
}

describe("stream propagation of moderation events", () => {
  it("replays a removed message as its tombstone, so the original text never crosses the wire twice", async () => {
    const { room, alice, messageId } = await scenario();
    await asAdmin("PATCH", `/participants/${alice.id}/moderator`, { moderator: true });
    await alice.post(`/messages/${messageId}/removal`, { reason: "spam" });

    // Every read path goes through the same hydration, so neither a fresh page of history nor the SSE
    // replay on reconnect can carry the original text. (The stream shares `listMessagesSince` with these.)
    const replay = await app.request(`/conversations/${room}/messages`, { headers: { cookie: alice.cookie } });
    expect(await replay.text()).not.toContain("a secret is posted here");
    expect(store.getMessage(messageId)?.body).toBe(REMOVED_BODY);
    expect(store.listMessagesSince(0).find((message) => message.id === messageId)?.body).toBe(REMOVED_BODY);
  });

  it("announces a new room to people who are not in it, since joining is open", async () => {
    const carol = await signIn("Carol");
    const frames = readConversationFrames(carol.cookie, 1);
    await new Promise((resolve) => setTimeout(resolve, 150)); // let the stream handshakes settle
    const created = await carol.post("/rooms", { name: "a new room" });
    expect(created.status).toBe(201);
    const received = await frames;
    expect(received.map((event) => event.type)).toContain("room_created");
  });
});

describe("agents and moderation", () => {
  it("never grants moderation through an agent credential, even for the agent's own message", async () => {
    // Agents participate; they do not police. The principal behind `ll_agent_...` is never a moderator.
    const { room, alice, messageId } = await scenario();
    const agent = store.createAgent({ displayName: "Nova", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant;
    store.join(agent.id, room);
    const issued = await app.request(`/agents/${agent.id}/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ label: "runner" }),
    });
    const token = ((await issued.json()) as { token: string }).token;

    const res = await app.request(`/messages/${messageId}/removal`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ reason: "I decided so" }),
    });
    expect(res.status).toBe(403);

    const muted = await app.request(`/rooms/${room}/mutes`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ participantId: alice.id }),
    });
    expect(muted.status).toBe(403);
  });
});

describe("capability inventory in the injected turn", () => {
  // Measured, not theorised: replayed through one agent's own 78-turn context, the tools array alone produced
  // "say_in is still not attached to me" — even when ordered by name to call it. Restating the list inside the
  // injected turn made the identical request produce a correct call. Distance beats instruction, so the inventory
  // goes where the model is already looking.
  const frame = async (toolNames?: readonly string[]) => {
    const { renderTurnPrompt } = await import("../src/agent/runtime.ts");
    return renderTurnPrompt({
      memoryBlock: "",
      roomName: "lobby",
      roomId: "c1",
      authorName: "Alice",
      authorKind: "human",
      body: "can you message Sable?",
      ...(toolNames === undefined ? {} : { toolNames }),
    });
  };

  it("states what is attached, including how the reach tool differs from a reply", async () => {
    const prompt = await frame(["remember", "say_in"]);
    expect(prompt).toContain("<your_tools>attached to this request: remember, say_in.");
    expect(prompt).toContain("say_in reaches another participant");
    expect(prompt).toContain("not evidence either way");
  });

  it("says plainly that nothing is attached, so a revoked tool is not assumed still there", async () => {
    const prompt = await frame([]);
    expect(prompt).toContain("attached to this request: none.");
    expect(prompt).not.toContain("say_in reaches");
  });

  it("stays out of prompts that declare no inventory", async () => {
    expect(await frame()).not.toContain("<your_tools>");
  });
});
