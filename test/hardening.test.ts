// Phase 6 hardening: request ceilings, rate limits, session lifetime, and response headers.
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { testConfig } from "./support/test-config.ts";
import { createApp } from "../src/http/app.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { ChatStore, migrate } from "../src/store/index.ts";
import { clientKey, createRateLimiter } from "../src/http/rate-limit.ts";

const ADMIN_TOKEN = "test-admin-token-0123456789";
const json = { "content-type": "application/json" };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** A server with specific limits, since these tests are about the limits themselves. */
function makeApp(overrides: Record<string, string | undefined> = {}): { app: Hono; store: ChatStore } {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new ChatStore(db);
  const adminParticipantId = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id;
  const app = createApp({
    store,
    bus: new MessageBus(),
    tokens: new SessionTokens("test-session-secret-0123456789"),
    config: testConfig({ ADMIN_TOKEN, ...overrides }),
    adminParticipantId,
  });
  return { app, store };
}

async function signIn(app: Hono, name = "Visitor"): Promise<string> {
  const res = await app.request("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: name }) });
  return ((await res.json()) as { token: string }).token;
}

async function roomFor(app: Hono, token: string): Promise<string> {
  const res = await app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ name: "lobby" }) });
  return ((await res.json()) as { room: { id: string } }).room.id;
}

describe("request ceilings", () => {
  it("refuses a declared body over the cap without parsing it", async () => {
    const { app } = makeApp({ MAX_BODY_BYTES: "2048" });
    const token = await signIn(app);
    const room = await roomFor(app, token);

    const res = await app.request("/messages", {
      method: "POST",
      headers: { ...json, ...bearer(token) },
      body: JSON.stringify({ conversationId: room, body: "x".repeat(5000) }),
    });
    expect(res.status).toBe(413);
    expect(String(await res.text())).toContain("2048");
  });

  it("refuses an undeclared (streamed) body once it passes the cap", async () => {
    const { app } = makeApp({ MAX_BODY_BYTES: "2048" });
    const token = await signIn(app);
    const room = await roomFor(app, token);

    const payload = JSON.stringify({ conversationId: room, body: "y".repeat(10_000) });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Chunked upload: no Content-Length, so only a running total can catch this.
        for (let offset = 0; offset < payload.length; offset += 512) {
          controller.enqueue(new TextEncoder().encode(payload.slice(offset, offset + 512)));
        }
        controller.close();
      },
    });
    const res = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(token) }, body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
  });

  it("still answers schema violations with 422 under the cap", async () => {
    const { app } = makeApp({ MAX_BODY_BYTES: "2048" });
    const token = await signIn(app);
    const res = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ body: 3 }) });
    expect(res.status).toBe(422);
  });
});

describe("rate limits", () => {
  it("lets a participant post up to the burst allowance, then answers 429 with retry-after", async () => {
    // Sustained rate 3/min, bucket capacity 6 (double), so a fresh participant may send six at once.
    const { app, store } = makeApp({ RATE_LIMIT_MESSAGES_PER_MINUTE: "3" });
    const host = await signIn(app, "Host");
    const room = ((await (await app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(host) }, body: JSON.stringify({ name: "lobby" }) })).json()) as { room: { id: string } }).room.id;

    for (let index = 0; index < 6; index += 1) {
      const res = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(host) }, body: JSON.stringify({ conversationId: room, body: `m${index}` }) });
      expect(res.status).toBe(201);
    }

    const blocked = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(host) }, body: JSON.stringify({ conversationId: room, body: "one too many" }) });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(store.listMessages(room)).toHaveLength(6);
  });

  it("limits per participant, not globally", async () => {
    const { app } = makeApp({ RATE_LIMIT_MESSAGES_PER_MINUTE: "1" });
    const a = await signIn(app, "A");
    const b = await signIn(app, "B");
    const room = await roomFor(app, a);

    // The second guest needs to be in the room; admin adds them since guests cannot invite.
    const session = (await (await app.request("/session", { headers: bearer(b) })).json()) as { participant: { id: string } };
    const joined = await app.request(`/rooms/${room}/members`, {
      method: "POST",
      headers: { ...json, ...bearer(ADMIN_TOKEN) },
      body: JSON.stringify({ participantId: session.participant.id }),
    });
    expect(joined.status).toBe(201);

    const first = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(a) }, body: JSON.stringify({ conversationId: room, body: "mine" }) });
    const second = await app.request("/messages", { method: "POST", headers: { ...json, ...bearer(b) }, body: JSON.stringify({ conversationId: room, body: "theirs" }) });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
  });

  it("caps guest sign-ups per client", async () => {
    const { app } = makeApp({ RATE_LIMIT_WRITES_PER_MINUTE: "2" });
    const statuses: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      statuses.push((await app.request("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: `G${index}` }) })).status);
    }
    // Two per minute sustained, bucket of four: the fifth sign-up in a burst is refused.
    expect(statuses).toEqual([201, 201, 201, 201, 429]);
  });

  it("refills over time", async () => {
    let clock = 0;
    const limiter = createRateLimiter({ perMinute: 60, now: () => clock }); // one token per second
    expect(limiter.check("k").allowed).toBe(true);
    while (limiter.check("k").allowed) {
      /* drain the burst */
    }
    expect(limiter.check("k").allowed).toBe(false);
    clock += 60_000;
    expect(limiter.check("k").allowed).toBe(true);
  });

  it("ignores a spoofable forwarded header unless the proxy is trusted", () => {
    expect(clientKey("1.2.3.4", false)).toBe("unauthenticated");
    expect(clientKey("1.2.3.4, 10.0.0.1", true)).toBe("1.2.3.4");
    expect(clientKey(undefined, true)).toBe("unknown-address");
  });
});

describe("session lifetime and cookie flags", () => {
  it("expires signed tokens", () => {
    const tokens = new SessionTokens("test-session-secret-0123456789");
    const now = new Date("2026-01-01T00:00:00Z");
    const token = tokens.sign("p_1", new Date(now.getTime() + 60_000));

    expect(tokens.verify(token, now)).toBe("p_1");
    expect(tokens.verify(token, new Date(now.getTime() + 61_000))).toBeNull();
  });

  it("rejects a tampered or truncated token", () => {
    const tokens = new SessionTokens("test-session-secret-0123456789");
    const token = tokens.sign("p_1");
    expect(tokens.verify(`${token}x`)).toBeNull();
    expect(tokens.verify(token.replace(/^[^.]+/, "cG9pc29u"))).toBeNull();
    expect(tokens.verify("only.one")).toBeNull();
  });

  it("marks the session cookie Secure when configured", async () => {
    const plain = makeApp();
    const insecure = await plain.app.request("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: "Plain" }) });
    expect(insecure.headers.get("set-cookie")).not.toContain("Secure");

    const tls = makeApp({ COOKIE_SECURE: "true" });
    const secure = await tls.app.request("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: "Secure" }) });
    expect(secure.headers.get("set-cookie")).toContain("Secure");
    const body = (await secure.json()) as { expiresAt: string };
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });
});

describe("response headers", () => {
  it("sets baseline security headers on API and HTML responses", async () => {
    const { app } = makeApp();
    const health = await app.request("/healthz");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBe("DENY");
    expect(health.headers.get("referrer-policy")).toBe("same-origin");
    expect(health.headers.get("cache-control")).toBe("no-store");

    const failure = await app.request("/conversations");
    expect(failure.status).toBe(401);
    expect(failure.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("operational visibility", () => {
  it("reports turn accounting to admins only", async () => {
    const { app, store } = makeApp();
    const agentId = store.createAgent({ displayName: "Nova", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant.id;
    const room = store.createRoom({ name: "lobby", createdBy: store.listParticipants()[0]!.id });
    for (const [outcome, tokens] of [["replied", 30], ["silent", 5], ["failed", 0]] as const) {
      store.recordAgentTurn({ agentId, conversationId: room.id, triggerMessage: 1, attempt: 1, modelId: "m", outcome, durationMs: 120, totalTokens: tokens });
    }

    const usage = (await (await app.request(`/agents/${agentId}/usage`, { headers: bearer(ADMIN_TOKEN) })).json()) as {
      totals: { turns: number; replied: number; silent: number; failed: number; totalTokens: number };
      byRoom: { roomName: string; turns: number }[];
      recent: unknown[];
    };
    expect(usage.totals).toMatchObject({ turns: 3, replied: 1, silent: 1, failed: 1, totalTokens: 35 });
    expect(usage.byRoom[0]).toMatchObject({ roomName: "lobby", turns: 3 });
    expect(usage.recent).toHaveLength(3);

    const guest = await signIn(app);
    const denied = await app.request(`/agents/${agentId}/usage`, { headers: bearer(guest) });
    expect(denied.status).toBe(403);
  });

  it("exposes operational counters and a request id without leaking identity", async () => {
    const { app } = makeApp();
    const health = (await (await app.request("/healthz")).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, agents: 0, pendingTurns: 0, streams: 0 });
    expect(typeof health.uptimeSeconds).toBe("number");

    const res = await app.request("/healthz");
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f]{10}$/);
  });
});
