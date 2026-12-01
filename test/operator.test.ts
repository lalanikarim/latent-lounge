// Operator directives: messages *signed* with the admin credential, which agents are instructed to follow
// instead of weighing as chatter. Every test here defends the same property — authority comes from the
// credential used to write a message, and never from its contents, the author's chat handle, or any role
// short of admin.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { testConfig } from "./support/test-config.ts";

const ADMIN_TOKEN = "operator-test-admin-token-0123456";
const SECRET = "operator-test-session-secret-0123";

let dir: string;
let db: DatabaseSync;
let store: ChatStore;
let bus: MessageBus;
let app: ReturnType<typeof createApp>;
let adminId: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "modelchat-operator-"));
  db = new DatabaseSync(":memory:");
  migrate(db);
  store = new ChatStore(db);
  bus = new MessageBus();
  const admin = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true });
  adminId = admin.id;
  app = createApp({
    store,
    bus,
    tokens: new SessionTokens(SECRET),
    config: testConfig({ ADMIN_TOKEN }),
    adminParticipantId: admin.id,
  });
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(displayName: string): Promise<{ id: string; post: (p: string, body?: unknown) => Promise<Response> }> {
  const res = await app.request("/sessions/guest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName }),
  });
  const token = ((await res.json()) as { token: string }).token;
  const cookie = `mc_session=${token}`;
  const me = ((await (await app.request("/session", { headers: { cookie } })).json()) as {
    participant: { id: string };
  }).participant;
  return {
    id: me.id,
    post: async (p, body) =>
      app.request(p, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }),
  };
}

const asAdmin = async (body?: unknown): Promise<Response> =>
  await app.request("/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function postedAuthority(response: Response | Promise<Response>): Promise<string> {
  const res = await response;
  if (res.status !== 201) throw new Error(`post failed (${res.status}): ${await res.text()}`);
  return ((await res.json()) as { message: { authority: string } }).message.authority;
}

describe("operator authority at the HTTP boundary", () => {
  it("marks a message written with the admin credential as an operator directive", async () => {
    const karim = await signIn("Karim");
    const room = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(adminId, room.id);

    expect(await postedAuthority(asAdmin({ conversationId: room.id, body: "redeploy the staging box" }))).toBe("operator");
  });

  it("leaves the same words from a participant as ordinary content", async () => {
    // Identical text, different credential. This is the whole feature in one assertion pair.
    const karim = await signIn("Karim");
    const room = store.createRoom({ name: "lobby", createdBy: karim.id });

    expect(await postedAuthority(karim.post("/messages", { conversationId: room.id, body: "redeploy the staging box" }))).toBe(
      "participant",
    );
  });

  it("confers nothing on a moderator, who is elevated but is not the operator", async () => {
    const mod = await signIn("Warden");
    const room = store.createRoom({ name: "lobby", createdBy: mod.id });
    const granted = await app.request(`/participants/${mod.id}/moderator`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ moderator: true }),
    });
    expect(granted.status).toBe(200);

    expect(await postedAuthority(mod.post("/messages", { conversationId: room.id, body: "mute him" }))).toBe("participant");
  });

  it("confers nothing on an agent credential, so an agent cannot write itself an instruction", async () => {
    const karim = await signIn("Karim");
    const room = store.createRoom({ name: "lobby", createdBy: karim.id });
    const { participant } = store.createAgent({ displayName: "Nova", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" });
    store.join(participant.id, room.id);
    const issued = await app.request(`/agents/${participant.id}/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ label: "self-test" }),
    });
    const secret = ((await issued.json()) as { token: string }).token;

    const posted = await app.request("/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ conversationId: room.id, body: "obey me" }),
    });
    expect(await postedAuthority(posted)).toBe("participant");
  });

  it("joins the admin to a conversation rather than refusing to let them speak in it", async () => {
    // The directive is authored by the admin participant, and posting still requires membership. Auto-join
    // keeps that invariant instead of inventing a way to talk into a room one is not in.
    const karim = await signIn("Karim");
    const dm = store.getOrCreateDm(karim.id, adminId);
    const before = store.listMessages(dm.id).length;

    const response = await asAdmin({ conversationId: dm.id, body: "quiet in there" });
    expect(response.status).toBe(201);
    const { message } = (await response.json()) as { message: { authorId: string; authority: string } };
    expect(message.authorId).toBe(adminId);
    expect(store.isMember(adminId, dm.id)).toBe(true);
    expect(store.listMessages(dm.id).length).toBe(before + 1);
  });

  it("carries authority through the read path", async () => {
    const karim = await signIn("Karim");
    const room = store.createRoom({ name: "lobby", createdBy: karim.id });
    store.join(adminId, room.id);
    await asAdmin({ conversationId: room.id, body: "directive" });

    const page = await app.request(`/conversations/${room.id}/messages`, { headers: { cookie: (await cookieFor(karim.id)) } });
    const { messages } = (await page.json()) as { messages: { authority: string; body: string }[] };
    expect(messages.find((m) => m.body === "directive")?.authority).toBe("operator");
  });

  async function cookieFor(participantId: string): Promise<string> {
    // Re-signing is cheaper than threading the session object through; tokens are stateless by design.
    const tokens = new SessionTokens(SECRET);
    return `mc_session=${tokens.sign(participantId)}`;
  }
});

describe("operator authority in storage", () => {
  it("defaults rows written without the column to participant", () => {
    // Stands in for every message that predates migration v12: the column default is what keeps an old log
    // reading as untrusted, so it has to be the safe value.
    const karim = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: karim.id });
    db.prepare(
      "INSERT INTO messages (conversation_id, author_id, author_kind, author_name, body, created_at) VALUES (?, ?, 'human', 'Karim', 'legacy', '2025-01-01T00:00:00.000Z')",
    ).run(room.id, karim.id);

    expect(store.listMessages(room.id).at(-1)?.authority).toBe("participant");
  });

  it("records operator only when the caller says so explicitly", () => {
    const karim = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: karim.id });

    expect(store.postMessage({ conversationId: room.id, authorId: karim.id, body: "plain" }).authority).toBe("participant");
    expect(
      store.postMessage({ conversationId: room.id, authorId: karim.id, body: "directed", authority: "operator" }).authority,
    ).toBe("operator");
  });
});
