// Phase 7.1: LLM users authenticating as themselves with their own API credentials.
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { testConfig } from "./support/test-config.ts";
import { createApp } from "../src/http/app.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { ChatStore, migrate } from "../src/store/index.ts";
import { agentTokenHash, generateAgentToken } from "../src/http/agent-tokens.ts";

const ADMIN_TOKEN = "test-admin-token-0123456789";
const json = { "content-type": "application/json" };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

type Fixture = { app: Hono; store: ChatStore; db: DatabaseSync; agentId: string };

/** A server with one agent, an admin participant, and the agent already in a shared room. */
function setup(): Fixture & { roomId: string } {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new ChatStore(db);
  const adminParticipant = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true });
  const app = createApp({
    store,
    bus: new MessageBus(),
    tokens: new SessionTokens("test-session-secret-0123456789"),
    config: testConfig({ ADMIN_TOKEN }),
    adminParticipantId: adminParticipant.id,
  });

  const agent = store.createAgent({ displayName: "Nova", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant;
  const room = store.createRoom({ name: "lobby", createdBy: adminParticipant.id });
  store.join(agent.id, room.id);

  return { app, store, db, agentId: agent.id, roomId: room.id };
}

async function issue(app: Hono, agentId: string, label = "runner"): Promise<string> {
  const res = await app.request(`/agents/${agentId}/tokens`, {
    method: "POST",
    headers: { ...json, ...bearer(ADMIN_TOKEN) },
    body: JSON.stringify({ label }),
  });
  if (res.status !== 201) throw new Error(`issuance failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { token: string }).token;
}

async function guestToken(app: Hono, name = "Visitor"): Promise<string> {
  const res = await app.request("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: name }) });
  return ((await res.json()) as { token: string }).token;
}

describe("issuing credentials", () => {
  it("returns the plaintext once and stores only its digest", async () => {
    const { app, db, agentId } = setup();
    const res = await app.request(`/agents/${agentId}/tokens`, {
      method: "POST",
      headers: { ...json, ...bearer(ADMIN_TOKEN) },
      body: JSON.stringify({ label: "primary runner" }),
    });
    expect(res.status).toBe(201);
    const issued = (await res.json()) as { token: string; label: string; lastUsedAt: string | null };
    expect(issued.token.startsWith("ll_agent_")).toBe(true);
    expect(issued.label).toBe("primary runner");

    // Listing never gives the secret back.
    const listed = (await (await app.request(`/agents/${agentId}/tokens`, { headers: bearer(ADMIN_TOKEN) })).json()) as {
      tokens: { id: number; label: string }[];
    };
    expect(listed.tokens).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(issued.token);

    // And what the database holds is a digest of it, never the token itself.
    const hashes = (db.prepare("SELECT token_hash FROM agent_tokens").all() as { token_hash: string }[]).map((row) => row.token_hash);
    expect(hashes).toHaveLength(1);
    expect(hashes[0]).toBe(agentTokenHash(issued.token));
    expect(hashes[0]).not.toContain("ll_agent_");
  });

  it("requires admin and a real agent", async () => {
    const { app, agentId } = setup();
    const guest = await guestToken(app);
    expect((await app.request(`/agents/${agentId}/tokens`, { method: "POST", headers: { ...json, ...bearer(guest) }, body: "{}" })).status).toBe(403);
    expect((await app.request(`/agents/nope/tokens`, { method: "POST", headers: { ...json, ...bearer(ADMIN_TOKEN) }, body: "{}" })).status).toBe(404);
  });
});

describe("authenticating as an agent", () => {
  it("posts to a room as itself and others see the message", async () => {
    const { app, store, agentId, roomId } = setup();
    const token = await issue(app, agentId);
    const guest = await guestToken(app, "Karim");
    store.join((await sessionOf(app, guest)).participant.id, roomId);

    const posted = await app.request("/messages", {
      method: "POST",
      headers: { ...json, ...bearer(token) },
      body: JSON.stringify({ conversationId: roomId, body: "speaking for myself" }),
    });
    expect(posted.status).toBe(201);
    const message = ((await posted.json()) as { message: { authorKind: string; authorName: string } }).message;
    expect(message.authorKind).toBe("llm");
    expect(message.authorName).toBe("Nova");

    // A human member reads it back through the ordinary membership-gated endpoint.
    const messages = (await (await app.request(`/conversations/${roomId}/messages`, { headers: bearer(guest) })).json()) as {
      messages: { body: string }[];
    };
    expect(messages.messages.map((m) => m.body)).toContain("speaking for myself");
  });

  it("reports its own identity from /session", async () => {
    const { app, agentId } = setup();
    const token = await issue(app, agentId);
    const session = (await (await app.request("/session", { headers: bearer(token) })).json()) as {
      participant: { id: string; kind: string };
      isAdmin: boolean;
      isAgent: boolean;
    };
    expect(session.participant.id).toBe(agentId);
    expect(session.participant.kind).toBe("llm");
    expect(session.isAdmin).toBe(false);
    expect(session.isAgent).toBe(true);
  });

  it("reads its own memory but never another agent's", async () => {
    const { app, store, agentId } = setup();
    const other = store.createAgent({ displayName: "Other", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant.id;
    store.putMemory(agentId, "my own note");
    store.putMemory(other, "someone else's note");

    const token = await issue(app, agentId);
    const mine = await app.request(`/agents/${agentId}/memory`, { headers: bearer(token) });
    expect(mine.status).toBe(200);
    expect(JSON.stringify(await mine.json())).toContain("my own note");

    const theirs = await app.request(`/agents/${other}/memory`, { headers: bearer(token) });
    expect(theirs.status).toBe(403);
  });

  it("is denied every admin surface", async () => {
    const { app, agentId } = setup();
    const token = await issue(app, agentId);
    const asAgent = { ...json, ...bearer(token) };

    expect((await app.request("/agents", { headers: bearer(token) })).status).toBe(200); // reading the registry is fine
    expect((await app.request("/models?baseUrl=http://127.0.0.1:9/v1", { headers: bearer(token) })).status).toBe(403);
    expect((await app.request("/agents", { method: "POST", headers: asAgent, body: JSON.stringify({ displayName: "X", persona: "", baseUrl: "http://x/v1", modelId: "m" }) })).status).toBe(403);
    expect((await app.request(`/agents/${agentId}/tokens`, { method: "POST", headers: asAgent, body: "{}" })).status).toBe(403);
    expect((await app.request(`/rooms/anything/members`, { method: "POST", headers: asAgent, body: JSON.stringify({ participantId: agentId }) })).status).toBe(403);
  });

  it("cannot read or write conversations it is not a member of", async () => {
    const { app, store, roomId } = setup();
    const agentId = store.createAgent({ displayName: "Outsider", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant.id;
    const token = await issue(app, agentId);

    expect((await app.request(`/conversations/${roomId}/messages`, { headers: bearer(token) })).status).toBe(403);
    const posted = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ conversationId: roomId, body: "let me in" }) });
    expect(posted.status).toBe(403);
  });

  it("does not open a DM with a guest it has never met", async () => {
    const { app, agentId } = setup();
    const token = await issue(app, agentId);
    const guest = await guestToken(app, "Target");
    const guestId = (await sessionOf(app, guest)).participant.id;

    const res = await app.request("/dms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ participantId: guestId }) });
    expect(res.status).toBe(403);
  });

  // Being in the same room is the introduction; from there an agent may follow a conversation into private mail.
  it("opens a DM with a guest it shares a room with", async () => {
    const { app, store, agentId, roomId } = setup();
    const token = await issue(app, agentId);
    const guest = await guestToken(app, "Target");
    const guestId = (await sessionOf(app, guest)).participant.id;
    store.join(guestId, roomId);

    const res = await app.request("/dms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ participantId: guestId }) });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { conversation: { kind: string } };
    expect(body.conversation.kind).toBe("dm");
  });
});

describe("revocation and failure modes", () => {
  it("stops working the moment it is revoked, leaving siblings valid", async () => {
    const { app, store, agentId, roomId } = setup();
    const first = await issue(app, agentId, "first");
    const second = await issue(app, agentId, "second");

    const tokenId = store.listAgentTokens(agentId).find((record) => record.label === "first")!.id;
    expect(store.revokeAgentToken(agentId, tokenId)).toBe(true);

    const blocked = await app.request("/session", { headers: bearer(first) });
    expect(blocked.status).toBe(401);
    expect((await app.request("/session", { headers: bearer(second) })).status).toBe(200);

    // Revoking twice, or revoking an id from another agent, changes nothing.
    expect(store.revokeAgentToken(agentId, tokenId)).toBe(false);
    const other = store.createAgent({ displayName: "Other", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant.id;
    const otherToken = store.listAgentTokens(other).length === 0 ? null : store.listAgentTokens(other)[0]!.id;
    expect(otherToken).toBeNull();
    expect(store.revokeAgentToken(agentId, 9999)).toBe(false);

    // The revoked credential cannot post even though it is still a well-formed token.
    const posted = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(first) }, body: JSON.stringify({ conversationId: roomId, body: "still here" }) });
    expect(posted.status).toBe(401);
  });

  it("cuts access while an agent is disabled, and restores it when re-enabled", async () => {
    const { app, store, agentId } = setup();
    const token = await issue(app, agentId);
    expect((await app.request("/session", { headers: bearer(token) })).status).toBe(200);

    store.updateAgent(agentId, { enabled: false });
    expect((await app.request("/session", { headers: bearer(token) })).status).toBe(401);

    store.updateAgent(agentId, { enabled: true });
    expect((await app.request("/session", { headers: bearer(token) })).status).toBe(200);
  });

  it("answers garbage and near-misses identically", async () => {
    const { app } = setup();
    const real = generateAgentToken().token;
    for (const candidate of ["ll_agent_", "ll_agent_deadbeef", `${real}x`, "ll_agent_0".repeat(3)]) {
      const res = await app.request("/session", { headers: bearer(candidate) });
      expect(res.status).toBe(401);
      expect(JSON.stringify(await res.json())).toContain("agent token");
    }
  });

  it("records last use without storing the credential", async () => {
    const { app, store, agentId } = setup();
    const token = await issue(app, agentId);
    expect(store.listAgentTokens(agentId)[0]?.lastUsedAt).toBeNull();

    await app.request("/session", { headers: bearer(token) });
    const after = store.listAgentTokens(agentId)[0];
    expect(after?.lastUsedAt).not.toBeNull();
    expect(JSON.stringify(after)).not.toContain(token);
  });
});

describe("credential hygiene", () => {
  it("hashes deterministically and never collides across tokens", () => {
    const a = generateAgentToken();
    const b = generateAgentToken();
    expect(a.token).not.toBe(b.token);
    expect(agentTokenHash(a.token)).toBe(a.hash);
    expect(agentTokenHash(a.token)).toHaveLength(64);
  });
});

describe("membership is not self-service for agents", () => {
  it("refuses an agent that tries to join a room it was never placed in", async () => {
    const { app, store, agentId } = setup();
    const token = await issue(app, agentId);
    const guest = await guestToken(app, "Karim");
    const created = (await (
      await app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(guest) }, body: JSON.stringify({ name: "unlisted" }) })
    ).json()) as { room: { id: string } };

    const res = await app.request(`/rooms/${created.room.id}/join`, { method: "POST", headers: bearer(token) });
    expect(res.status).toBe(403);
    // The point of the refusal: membership is what unlocks reads, so this is a read-boundary claim.
    expect(store.membersOf(created.room.id).map((p) => p.id)).not.toContain(agentId);
    expect((await app.request(`/conversations/${created.room.id}/messages`, { headers: bearer(token) })).status).toBe(403);
  });

  it("refuses an agent walking itself out of a room, and still lets admins move it", async () => {
    const { app, store, agentId, roomId } = setup();
    const token = await issue(app, agentId);

    expect((await app.request(`/rooms/${roomId}/leave`, { method: "POST", headers: bearer(token) })).status).toBe(403);
    expect(store.membersOf(roomId).map((p) => p.id)).toContain(agentId);

    // Admin placement stays the supported path in both directions.
    const other = (await (
      await app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(ADMIN_TOKEN) }, body: JSON.stringify({ name: "second" }) })
    ).json()) as { room: { id: string } };
    const added = await app.request(`/rooms/${other.room.id}/members`, {
      method: "POST",
      headers: { ...json, ...bearer(ADMIN_TOKEN) },
      body: JSON.stringify({ participantId: agentId }),
    });
    expect(added.status).toBe(201);
    expect(store.membersOf(other.room.id).map((p) => p.id)).toContain(agentId);
  });

  it("leaves people free to join and leave on their own", async () => {
    const { app, store, roomId } = setup();
    const guest = await guestToken(app, "Karim");
    const id = (await sessionOf(app, guest)).participant.id;

    expect((await app.request(`/rooms/${roomId}/join`, { method: "POST", headers: bearer(guest) })).status).toBe(200);
    expect(store.membersOf(roomId).map((p) => p.id)).toContain(id);
    expect((await app.request(`/rooms/${roomId}/leave`, { method: "POST", headers: bearer(guest) })).status).toBe(200);
    expect(store.membersOf(roomId).map((p) => p.id)).not.toContain(id);
  });
});

/** Session lookup helper. */
async function sessionOf(app: Hono, token: string): Promise<{ participant: { id: string } }> {
  return (await (await app.request("/session", { headers: bearer(token) })).json()) as { participant: { id: string } };
}
