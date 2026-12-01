// Admin inspection: reading a conversation you were never placed in. The point of these tests is the boundary —
// admins get an exception to membership, everyone else keeps getting 403, and no peek happens invisibly.
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { testConfig } from "./support/test-config.ts";
import { createApp } from "../src/http/app.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { ChatStore, migrate } from "../src/store/index.ts";

const ADMIN_TOKEN = "test-admin-token-0123456789";
const json = { "content-type": "application/json" };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

type Fixture = { app: Hono; store: ChatStore; roomId: string; dmId: string; alice: string; bob: string };

/** A server where the admin belongs to nothing: two people talk in a room and in a DM. */
function setup(overrides: Record<string, string | undefined> = {}): Fixture {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new ChatStore(db);
  const admin = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true });
  const app = createApp({
    store,
    bus: new MessageBus(),
    tokens: new SessionTokens("test-session-secret-0123456789"),
    config: testConfig({ ADMIN_TOKEN, ...overrides }),
    adminParticipantId: admin.id,
  });

  const alice = store.createParticipant({ kind: "guest", displayName: "Alice" });
  const bob = store.createParticipant({ kind: "guest", displayName: "Bob" });
  const room = store.createRoom({ name: "planning", createdBy: alice.id });
  const dm = store.getOrCreateDm(alice.id, bob.id);

  store.postMessage({ conversationId: room.id, authorId: alice.id, body: "room secret" });
  store.postMessage({ conversationId: dm.id, authorId: bob.id, body: "dm secret" });

  return { app, store, roomId: room.id, dmId: dm.id, alice: alice.id, bob: bob.id };
}

/** A guest's own session token, so a test can compare admin reads against participant reads. */
async function guestToken(app: Hono, name: string): Promise<string> {
  const res = await app.request("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: name }) });
  return ((await res.json()) as { token: string }).token;
}

describe("admin peek", () => {
  it("reads a room the admin was never added to, and marks the response", async () => {
    const { app, roomId } = setup();
    const res = await app.request(`/conversations/${roomId}/messages`, { headers: bearer(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: { body: string }[]; peek?: boolean };
    expect(body.messages.map((message) => message.body)).toEqual(["room secret"]);
    expect(body.peek).toBe(true);
  });

  it("reads other people's direct messages, marked the same way", async () => {
    const { app, dmId } = setup();
    const res = await app.request(`/conversations/${dmId}/messages`, { headers: bearer(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: { body: string }[]; peek?: boolean };
    expect(body.messages.map((message) => message.body)).toEqual(["dm secret"]);
    expect(body.peek).toBe(true);
  });

  it("keeps everyone else out — a non-member guest and no credential at all", async () => {
    const { app, roomId, dmId } = setup();
    const outsider = await guestToken(app, "Outsider");
    expect((await app.request(`/conversations/${roomId}/messages`, { headers: bearer(outsider) })).status).toBe(403);
    expect((await app.request(`/conversations/${dmId}/messages`, { headers: bearer(outsider) })).status).toBe(403);
    expect((await app.request(`/conversations/${roomId}/messages`)).status).toBe(401);
  });

  it("closes DMs to admins when ADMIN_PEEK_DMS=false, leaving rooms readable", async () => {
    const { app, roomId, dmId } = setup({ ADMIN_PEEK_DMS: "false" });
    expect((await app.request(`/conversations/${roomId}/messages`, { headers: bearer(ADMIN_TOKEN) })).status).toBe(200);
    const dm = await app.request(`/conversations/${dmId}/messages`, { headers: bearer(ADMIN_TOKEN) });
    expect(dm.status).toBe(403);
    // The browser reports the switch, so the UI can explain itself instead of showing a bare 403.
    const listed = (await (await app.request("/admin/conversations", { headers: bearer(ADMIN_TOKEN) })).json()) as { peekDmsEnabled: boolean };
    expect(listed.peekDmsEnabled).toBe(false);
  });

  it("writes the peek into an exported transcript, so provenance survives the download", async () => {
    const { app, dmId } = setup();
    const peeked = await app.request(`/conversations/${dmId}/export.md`, { headers: bearer(ADMIN_TOKEN) });
    expect(peeked.status).toBe(200);
    const text = await peeked.text();
    expect(text).toContain("admin_peek: true");
    expect(text).toContain("not a member of this conversation");

    // A participant exporting their own DM looks like an ordinary export — no implied admin involvement.
    const token = await guestToken(app, "Alice2");
    const own = await app.request(`/conversations/${dmId}/export.md`, { headers: bearer(token) });
    expect(own.status).toBe(403); // this Alice is a second participant, not the one in the DM
    expect(await own.text()).not.toContain("admin_peek");
  });

  it("does not mark reads by an admin who is actually a member", async () => {
    const { app, store, roomId } = setup();
    const admin = store.listParticipants().find((participant) => participant.isAdmin);
    expect(admin).toBeDefined();
    store.join(admin!.id, roomId);
    const body = (await (await app.request(`/conversations/${roomId}/messages`, { headers: bearer(ADMIN_TOKEN) })).json()) as {
      peek?: boolean;
    };
    expect(body.peek).toBeUndefined();
  });

  it("lists every conversation for the admin browser, rooms and DMs alike", async () => {
    const { app, roomId, dmId } = setup();
    const res = await app.request("/admin/conversations", { headers: bearer(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      peekDmsEnabled: boolean;
      conversations: { id: string; kind: string; title: string; messageCount: number; memberCount: number }[];
    };
    expect(body.peekDmsEnabled).toBe(true);

    const room = body.conversations.find((conversation) => conversation.id === roomId);
    expect(room?.kind).toBe("room");
    expect(room?.title).toBe("planning");
    expect(room?.messageCount).toBe(1);
    // The room's creator is its only member; the admin is not in it and never asked to be.
    expect(room?.memberCount).toBe(1);

    const dm = body.conversations.find((conversation) => conversation.id === dmId);
    expect(dm?.kind).toBe("dm");
    // A DM has no name, and the reader is neither party — so both sides are shown, in name order, so that the
    // title of an unchanged conversation cannot shuffle between reads.
    expect(dm?.title).toBe("Alice ↔ Bob");
    expect(dm?.memberCount).toBe(2);

    expect((await app.request("/admin/conversations", { headers: bearer(await guestToken(app, "Outsider")) })).status).toBe(403);
  });
});
