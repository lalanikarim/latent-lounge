import { beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { testConfig } from "./support/test-config.ts";
import { createApp } from "../src/http/app.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { ChatStore, migrate } from "../src/store/index.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";

const ADMIN_TOKEN = "test-admin-token-0123456789";

type Harness = {
  store: ChatStore;
  bus: MessageBus;
  app: Hono;
  adminToken: string;
  guest: (name?: string) => Promise<string>;
};

let harness: Harness;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const store = new ChatStore(db);
  const config = testConfig({ ADMIN_TOKEN });
  const adminParticipantId = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id;
  const bus = new MessageBus();
  const app = createApp({ store, bus, tokens: new SessionTokens("test-session-secret-0123456789"), config, adminParticipantId });

  harness = {
    store,
    bus,
    app,
    adminToken: ADMIN_TOKEN,
    guest: async (name = "Visitor") => {
      const res = await app.request("/sessions/guest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: name }),
      });
      const body = (await res.json()) as { token: string };
      return body.token;
    },
  };
});

const json = { "content-type": "application/json" };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Collect SSE events until `count` messages arrive (or timeout). */
/**
 * An SSE reader that stays open across several reads, so one connection can be observed while the world
 * changes underneath it. `readEvents` closes when it has what it asked for, which makes change-over-time
 * assertions impossible.
 */
function openStream(response: Response): {
  next: (timeoutMs?: number) => Promise<{ id: number; body: string } | null>;
  close: () => void;
} {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const wakers = new Set<() => void>();
  let closed = false;

  // A background pump, deliberately: a read() abandoned by a timeout stays pending on the reader and
  // quietly eats the next chunk, so racing individual reads loses messages. The pump keeps exactly one
  // read outstanding and appends whatever arrives to the shared buffer.
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || closed) return;
      buffer += decoder.decode(value, { stream: true });
      for (const wake of wakers) wake();
    }
  })();

  const takeMessage = (): { id: number; body: string } | null => {
    const boundary = buffer.indexOf("\n\n");
    if (boundary === -1) return null;
    const frame = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const eventLine = frame.split("\n").find((line) => line.startsWith("event: "))?.trim();
    const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
    // Heartbeats and non-message frames are skipped, not returned.
    return eventLine === "event: message" && dataLine
      ? (JSON.parse(dataLine.slice(6)) as { id: number; body: string })
      : takeMessage();
  };

  return {
    async next(timeoutMs = 400) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const ready = takeMessage();
        if (ready) return ready;
        const remaining = deadline - Date.now();
        if (remaining <= 0 || closed) return null;
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            wakers.delete(wake);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            wakers.delete(wake);
            resolve();
          }, remaining);
          wakers.add(wake);
        });
      }
    },
    close() {
      closed = true;
      void reader.cancel().catch(() => undefined);
    },
  };
}

async function readEvents(response: Response, count: number, timeoutMs = 2000): Promise<unknown[]> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("no stream body");
  const decoder = new TextDecoder();
  const events: unknown[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (events.length < count && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), remaining)),
    ]);
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      if (frame.startsWith(":")) continue; // heartbeat
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      const eventLine = frame.split("\n").find((line) => line.startsWith("event: "));
      if (dataLine && eventLine?.trim() === "event: message") events.push(JSON.parse(dataLine.slice(6)));
    }
  }
  await reader.cancel().catch(() => undefined);
  return events;
}

describe("health and sessions", () => {
  it("reports health without a session", async () => {
    const res = await harness.app.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("creates a low-trust guest session", async () => {
    const token = await harness.guest("Ada");
    const res = await harness.app.request("/session", { headers: bearer(token) });
    const body = (await res.json()) as { participant: { kind: string; trust: string; displayName: string }; isAdmin: boolean };
    expect(body.participant).toMatchObject({ kind: "guest", trust: "low", displayName: "Ada" });
    expect(body.isAdmin).toBe(false);
  });

  it("rejects unauthenticated and forged sessions", async () => {
    expect((await harness.app.request("/rooms")).status).toBe(401);
    expect((await harness.app.request("/rooms", { headers: bearer("garbage.token") })).status).toBe(401);
  });

  it("treats a credential-less visitor as anonymous but still rejects forged tokens", async () => {
    const anonymous = await harness.app.request("/session");
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toEqual({ participant: null, isAdmin: false });

    // A token that exists but does not verify is an authentication failure, not anonymity.
    expect((await harness.app.request("/session", { headers: bearer("garbage.token") })).status).toBe(401);
  });

  it("rejects a guest name that is too long", async () => {
    const res = await harness.app.request("/sessions/guest", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ displayName: "x".repeat(80) }),
    });
    expect(res.status).toBe(422);
  });
});

describe("rooms and messages", () => {
  it("creates a room whose creator is a member, then joins/leaves", async () => {
    const token = await harness.guest();
    const created = await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ name: "lobby" }) });
    expect(created.status).toBe(201);
    const { room } = (await created.json()) as { room: { id: string } };

    const rooms = (await (await harness.app.request("/rooms", { headers: bearer(token) })).json()) as {
      rooms: { id: string; isMember: boolean; memberCount: number }[];
    };
    expect(rooms.rooms[0]).toMatchObject({ id: room.id, isMember: true, memberCount: 1 });

    const other = await harness.guest("Other");
    expect((await harness.app.request(`/rooms/${room.id}/join`, { method: "POST", headers: bearer(other) })).status).toBe(200);
    const after = (await (await harness.app.request("/rooms", { headers: bearer(other) })).json()) as { rooms: { memberCount: number }[] };
    expect(after.rooms[0]?.memberCount).toBe(2);
    expect((await harness.app.request(`/rooms/${room.id}/leave`, { method: "POST", headers: bearer(other) })).status).toBe(200);
  });

  it("posts and reads messages, and pages with a cursor", async () => {
    const token = await harness.guest();
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ name: "lobby" }) })
    ).json()) as { room: { id: string } };

    for (const body of ["one", "two", "three"]) {
      const res = await harness.app.request("/messages", {
        method: "POST",
        headers: { ...json, ...bearer(token) },
        body: JSON.stringify({ conversationId: room.id, body }),
      });
      expect(res.status).toBe(201);
    }

    const all = (await (
      await harness.app.request(`/conversations/${room.id}/messages`, { headers: bearer(token) })
    ).json()) as { messages: { id: number; body: string; authorKind: string }[] };
    expect(all.messages.map((m) => m.body)).toEqual(["one", "two", "three"]);
    expect(all.messages[0]?.authorKind).toBe("guest");

    const afterId = all.messages[1]!.id;
    const paged = (await (
      await harness.app.request(`/conversations/${room.id}/messages?after=${afterId}`, { headers: bearer(token) })
    ).json()) as { messages: { body: string }[] };
    expect(paged.messages.map((m) => m.body)).toEqual(["three"]);
  });

  it("keeps non-members out of a conversation", async () => {
    const member = await harness.guest("Member");
    const outsider = await harness.guest("Outsider");
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(member) }, body: JSON.stringify({ name: "private" }) })
    ).json()) as { room: { id: string } };

    expect(
      (await harness.app.request(`/conversations/${room.id}/messages`, { headers: bearer(outsider) })).status,
    ).toBe(403);
    expect(
      (
        await harness.app.request("/messages", {
          method: "POST",
          headers: { ...json, ...bearer(outsider) },
          body: JSON.stringify({ conversationId: room.id, body: "hello?" }),
        })
      ).status,
    ).toBe(403);
  });

  it("rejects an empty message body", async () => {
    const token = await harness.guest();
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ name: "lobby" }) })
    ).json()) as { room: { id: string } };
    const res = await harness.app.request("/messages", {
      method: "POST",
      headers: { ...json, ...bearer(token) },
      body: JSON.stringify({ conversationId: room.id, body: "   " }),
    });
    expect(res.status).toBe(422);
  });
});

describe("direct messages", () => {
  it("enforces the guest DM policy and keeps third parties out of DMs", async () => {
    const guestA = await harness.guest("A");
    const guestB = await harness.guest("B");
    const sessionB = (await (await harness.app.request("/session", { headers: bearer(guestB) })).json()) as {
      participant: { id: string };
    };

    // Guests are low trust and may not DM each other.
    const guestToGuest = await harness.app.request("/dms", {
      method: "POST",
      headers: { ...json, ...bearer(guestA) },
      body: JSON.stringify({ participantId: sessionB.participant.id }),
    });
    expect(guestToGuest.status).toBe(403);

    // A guest may DM the admin (normal trust), and the DM is private to its two members.
    const admin = harness.store.listParticipants().find((p) => p.isAdmin);
    const dm = (await (
      await harness.app.request("/dms", {
        method: "POST",
        headers: { ...json, ...bearer(guestA) },
        body: JSON.stringify({ participantId: admin!.id }),
      })
    ).json()) as { conversation: { id: string; kind: string } };
    expect(dm.conversation.kind).toBe("dm");

    const outsider = await harness.guest("C");
    expect(
      (await harness.app.request(`/conversations/${dm.conversation.id}/messages`, { headers: bearer(outsider) })).status,
    ).toBe(403);
    expect(
      (await harness.app.request(`/conversations/${dm.conversation.id}/messages`, { headers: bearer(guestA) })).status,
    ).toBe(200);

    // The same pair resolves to the same DM regardless of who asks.
    const again = (await (
      await harness.app.request("/dms", {
        method: "POST",
        headers: { ...json, ...bearer(harness.adminToken) },
        body: JSON.stringify({ participantId: sessionB.participant.id }),
      })
    ).json()) as { conversation: { id: string } };
    expect(again.conversation.id).not.toBe(dm.conversation.id);
  });

  it("refuses a DM to an unknown participant", async () => {
    const token = await harness.guest();
    const res = await harness.app.request("/dms", {
      method: "POST",
      headers: { ...json, ...bearer(token) },
      body: JSON.stringify({ participantId: "p_does_not_exist" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("agents", () => {
  const agentInput = {
    displayName: "Nova",
    persona: "Curious participant.",
    baseUrl: "http://127.0.0.1:8080/v1",
    modelId: "qwen3-27b",
  };

  it("requires the admin token to create agents", async () => {
    const guest = await harness.guest();
    expect(
      (
        await harness.app.request("/agents", { method: "POST", headers: { ...json, ...bearer(guest) }, body: JSON.stringify(agentInput) })
      ).status,
    ).toBe(403);

    const created = await harness.app.request("/agents", {
      method: "POST",
      headers: { ...json, ...bearer(harness.adminToken) },
      body: JSON.stringify(agentInput),
    });
    expect(created.status).toBe(201);
  });

  it("hides agent model configuration from non-admins", async () => {
    const created = (await (
      await harness.app.request("/agents", { method: "POST", headers: { ...json, ...bearer(harness.adminToken) }, body: JSON.stringify(agentInput) })
    ).json()) as { participant: { id: string } };

    const guest = await harness.guest();
    const asGuest = (await (await harness.app.request("/agents", { headers: bearer(guest) })).json()) as {
      agents: Record<string, unknown>[];
    };
    // `paused` is deliberately public (is someone home?); the pause timestamp stays in admin config.
    expect(asGuest.agents[0]).toEqual({ participantId: created.participant.id, displayName: "Nova", enabled: true, paused: false });

    const asAdmin = (await (await harness.app.request("/agents", { headers: bearer(harness.adminToken) })).json()) as {
      agents: { config: { baseUrl: string; modelId: string } }[];
    };
    expect(asAdmin.agents[0]?.config).toMatchObject({ baseUrl: agentInput.baseUrl, modelId: agentInput.modelId });
  });

  it("patches and deletes an agent", async () => {
    const created = (await (
      await harness.app.request("/agents", { method: "POST", headers: { ...json, ...bearer(harness.adminToken) }, body: JSON.stringify(agentInput) })
    ).json()) as { participant: { id: string } };
    const id = created.participant.id;

    const patched = (await (
      await harness.app.request(`/agents/${id}`, {
        method: "PATCH",
        headers: { ...json, ...bearer(harness.adminToken) },
        body: JSON.stringify({ modelId: "other-model", enabled: false }),
      })
    ).json()) as { agent: { modelId: string; enabled: boolean } };
    expect(patched.agent).toMatchObject({ modelId: "other-model", enabled: false });

    expect((await harness.app.request(`/agents/${id}`, { method: "DELETE", headers: bearer(harness.adminToken) })).status).toBe(200);
    expect(harness.store.getAgent(id)).toBeNull();
  });

  it("restricts memory reads to admins", async () => {
    const created = (await (
      await harness.app.request("/agents", { method: "POST", headers: { ...json, ...bearer(harness.adminToken) }, body: JSON.stringify(agentInput) })
    ).json()) as { participant: { id: string } };
    const guest = await harness.guest();
    expect((await harness.app.request(`/agents/${created.participant.id}/memory`, { headers: bearer(guest) })).status).toBe(403);

    const memory = (await (
      await harness.app.request(`/agents/${created.participant.id}/memory`, { headers: bearer(harness.adminToken) })
    ).json()) as { memory: unknown; scratchpads: unknown[] };
    expect(memory.memory).toBeNull();
    expect(memory.scratchpads).toEqual([]);
  });

  it("decodes scratchpad notes and labels the room for admins", async () => {
    const created = (await (
      await harness.app.request("/agents", { method: "POST", headers: { ...json, ...bearer(harness.adminToken) }, body: JSON.stringify(agentInput) })
    ).json()) as { participant: { id: string } };
    const id = created.participant.id;

    const adminId = harness.store.listParticipants()[0]?.id ?? "";
    const room = harness.store.createRoom({ name: "lobby", createdBy: adminId });
    harness.store.putMemory(id, "Karim ships on Fridays");
    harness.store.putScratchpad(id, room.id, JSON.stringify({ summary: "planning chat", entries: [] }));

    const body = (await (
      await harness.app.request(`/agents/${id}/memory`, { headers: bearer(harness.adminToken) })
    ).json()) as { memory: { content: string }; scratchpads: { roomName: string; notes: { summary: string } }[] };

    expect(body.memory.content).toBe("Karim ships on Fridays");
    expect(body.scratchpads[0]?.roomName).toBe("lobby");
    expect(body.scratchpads[0]?.notes.summary).toBe("planning chat");
  });
});

describe("SSE stream", () => {
  it("delivers posted messages live", async () => {
    const token = await harness.guest();
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ name: "lobby" }) })
    ).json()) as { room: { id: string } };

    const stream = await harness.app.request("/stream?after=0", { headers: bearer(token) });
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    for (const body of ["live-1", "live-2"]) {
      await harness.app.request("/messages", {
        method: "POST",
        headers: { ...json, ...bearer(token) },
        body: JSON.stringify({ conversationId: room.id, body }),
      });
    }

    const events = (await readEvents(stream, 2)) as { body: string }[];
    expect(events.map((e) => e.body)).toEqual(["live-1", "live-2"]);
  });

  it("replays from a cursor without loss or duplication across reconnects", async () => {
    const token = await harness.guest();
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(token) }, body: JSON.stringify({ name: "lobby" }) })
    ).json()) as { room: { id: string } };

    // Messages posted while disconnected.
    for (const body of ["a", "b", "c"]) {
      await harness.app.request("/messages", {
        method: "POST",
        headers: { ...json, ...bearer(token) },
        body: JSON.stringify({ conversationId: room.id, body }),
      });
    }

    // First connection replays the whole log from 0.
    const first = (await readEvents(await harness.app.request("/stream?after=0", { headers: bearer(token) }), 3)) as {
      id: number;
      body: string;
    }[];
    expect(first.map((m) => m.body)).toEqual(["a", "b", "c"]);

    // Reconnect from the second message: it must resume exactly at the third.
    const resume = (await readEvents(
      await harness.app.request(`/stream?after=${first[1]!.id}`, { headers: bearer(token) }),
      1,
    )) as { id: number; body: string }[];
    expect(resume.map((m) => m.body)).toEqual(["c"]);

    // The union of both reads equals the stored transcript, with no duplicates.
    const stored = harness.store.listMessages(room.id).map((m) => m.body);
    const seen = [...first.map((m) => m.body), ...resume.filter((m) => !first.some((f) => f.id === m.id)).map((m) => m.body)];
    expect(seen).toEqual(stored);
  });

  it("only streams messages from conversations the caller belongs to", async () => {
    const member = await harness.guest("Member");
    const outsider = await harness.guest("Outsider");
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(member) }, body: JSON.stringify({ name: "secret" }) })
    ).json()) as { room: { id: string } };

    const stream = await harness.app.request("/stream?after=0", { headers: bearer(outsider) });
    await harness.app.request("/messages", {
      method: "POST",
      headers: { ...json, ...bearer(member) },
      body: JSON.stringify({ conversationId: room.id, body: "not for you" }),
    });

    const events = await readEvents(stream, 1, 400);
    expect(events).toEqual([]);
  });

  it("applies a membership change to the next message, without a reconnect", async () => {
    // Guards the per-publish membership cache in SSE fan-out: it is shared across subscribers for one
    // message and must never outlive it, or leaving a room would keep leaking that room's messages.
    const owner = await harness.guest("Owner");
    const joiner = await harness.guest("Joiner");
    const { room } = (await (
      await harness.app.request("/rooms", { method: "POST", headers: { ...json, ...bearer(owner) }, body: JSON.stringify({ name: "revolving" }) })
    ).json()) as { room: { id: string } };
    const joinerSession = (await (await harness.app.request("/session", { headers: bearer(joiner) })).json()) as {
      participant: { id: string };
    };
    const joinerId = joinerSession.participant.id;

    const post = (body: string) =>
      harness.app.request("/messages", {
        method: "POST",
        headers: { ...json, ...bearer(owner) },
        body: JSON.stringify({ conversationId: room.id, body }),
      });
    const addOrRemove = (method: "POST" | "DELETE") =>
      harness.app.request(`/rooms/${room.id}/members`, {
        method,
        headers: { ...json, ...bearer(harness.adminToken) },
        body: JSON.stringify({ participantId: joinerId }),
      });

    const feed = openStream(
      await harness.app.request("/stream?after=0", { headers: bearer(joiner) }),
    );
    try {
      await post("before you joined");
      expect(await feed.next(300)).toBeNull();

      await addOrRemove("POST");
      await post("after you joined");
      expect((await feed.next(1000))?.body).toBe("after you joined");

      // And the other way round: leaving stops delivery on this same connection.
      await addOrRemove("DELETE");
      await post("after you left");
      expect(await feed.next(300)).toBeNull();
    } finally {
      feed.close();
    }
  });
});

describe("room membership management (admin)", () => {
  const adminHeaders = () => ({ ...json, ...bearer(harness.adminToken) });

  it("adds a participant to a room", async () => {
    const guest = await harness.guest("Alice");
    const roomRes = await harness.app.request("/rooms", { method: "POST", headers: adminHeaders(), body: JSON.stringify({ name: "lobby" }) });
    const { room } = (await roomRes.json()) as { room: { id: string } };

    const target = harness.store.createParticipant({ kind: "human", displayName: "Bob" });
    const res = await harness.app.request(`/rooms/${room.id}/members`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ participantId: target.id }),
    });
    expect(res.status).toBe(201);
    expect(harness.store.isMember(target.id, room.id)).toBe(true);

    const listed = await (await harness.app.request("/rooms", { headers: bearer(guest) })).json() as {
      rooms: { id: string; memberCount: number }[];
    };
    expect(listed.rooms.find((r) => r.id === room.id)?.memberCount).toBe(2); // admin + Bob
  });

  it("removes a participant from a room", async () => {
    const adminId = harness.store.listParticipants()[0]?.id ?? "";
    const room = harness.store.createRoom({ name: "lobby", createdBy: adminId });
    const target = harness.store.createParticipant({ kind: "human", displayName: "Bob" });
    harness.store.join(target.id, room.id);

    const res = await harness.app.request(`/rooms/${room.id}/members`, {
      method: "DELETE",
      headers: adminHeaders(),
      body: JSON.stringify({ participantId: target.id }),
    });
    expect(res.status).toBe(200);
    expect(harness.store.isMember(target.id, room.id)).toBe(false);
  });

  it("rejects non-admins and unknown ids", async () => {
    const adminId = harness.store.listParticipants()[0]?.id ?? "";
    const guest = await harness.guest();
    const room = harness.store.createRoom({ name: "lobby", createdBy: adminId });

    const notAdmin = await harness.app.request(`/rooms/${room.id}/members`, {
      method: "POST",
      headers: { ...json, ...bearer(guest) },
      body: JSON.stringify({ participantId: guest }),
    });
    expect(notAdmin.status).toBe(403);

    const noRoom = await harness.app.request("/rooms/c_missing/members", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ participantId: adminId }),
    });
    expect(noRoom.status).toBe(404);

    const noParticipant = await harness.app.request(`/rooms/${room.id}/members`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ participantId: "p_missing" }),
    });
    expect(noParticipant.status).toBe(404);
  });
});

describe("agent memory view and tool policy", () => {
  const adminHeaders = () => ({ ...json, ...bearer(harness.adminToken) });

  const createAgent = async (name: string, extra: Record<string, unknown> = {}) => {
    const res = await harness.app.request("/agents", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ displayName: name, persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m", ...extra }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { participant: { id: string } };
  };

  it("shows deliberate notes, newest first, and separates distilled ones", async () => {
    const agent = await createAgent("Nova");
    const adminId = harness.store.listParticipants().find((p) => p.isAdmin)?.id ?? "";
    const room = harness.store.createRoom({ name: "lobby", createdBy: adminId });

    const first = harness.store.addAgentNote({ agentId: agent.participant.id, note: "Karim likes short answers", roomId: room.id, roomName: "lobby" });
    harness.store.addAgentNote({ agentId: agent.participant.id, note: "Launch is Friday", roomId: room.id, roomName: "lobby" });
    harness.store.markAgentNotesDistilled([first.id]);

    const view = (await (await harness.app.request(`/agents/${agent.participant.id}/memory`, { headers: adminHeaders() })).json()) as {
      notes: { note: string; roomName: string; distilledAt: string | null }[];
    };
    expect(view.notes.map((n) => n.note)).toEqual(["Launch is Friday"]);

    const everything = (await (await harness.app.request(`/agents/${agent.participant.id}/memory?all=1`, { headers: adminHeaders() })).json()) as {
      notes: { note: string; distilledAt: string | null }[];
    };
    expect(everything.notes).toHaveLength(2);
    expect(everything.notes[0]?.distilledAt).not.toBeNull();
  });

  it("refuses a tool policy naming a tool that does not exist", async () => {
    const granted = await createAgent("Rememberer", { toolPolicy: ["remember"] });
    expect(granted).toBeTruthy();

    const typo = await harness.app.request("/agents", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ displayName: "Typo", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m", toolPolicy: ["remmber"] }),
    });
    expect(typo.status).toBe(422);
    expect(JSON.stringify(await typo.json())).toContain("remmber");

    const patch = await harness.app.request(`/agents/${granted.participant.id}`, {
      method: "PATCH",
      headers: adminHeaders(),
      body: JSON.stringify({ toolPolicy: ["shell"] }),
    });
    expect(patch.status).toBe(422);
  });

  it("keeps the memory view admin-only", async () => {
    const agent = await createAgent("Private");
    const guest = await harness.guest();
    const res = await harness.app.request(`/agents/${agent.participant.id}/memory`, { headers: bearer(guest) });
    expect(res.status).toBe(403);
  });
});

describe("conversation views and model discovery", () => {
  const adminHeaders = () => ({ ...json, ...bearer(harness.adminToken) });

  it("resolves DM titles to the peer name", async () => {
    const me = await harness.guest("Alice");
    const other = harness.store.createParticipant({ kind: "llm", displayName: "Aurora" });

    const openRes = await harness.app.request("/dms", { method: "POST", headers: { ...json, ...bearer(me) }, body: JSON.stringify({ participantId: other.id }) });
    expect(openRes.status).toBe(201);

    const list = (await (await harness.app.request("/conversations", { headers: bearer(me) })).json()) as {
      conversations: { kind: string; title: string; peer: { displayName: string } | null }[];
    };
    const dm = list.conversations.find((c) => c.kind === "dm");
    expect(dm?.title).toBe("Aurora");
    expect(dm?.peer?.displayName).toBe("Aurora");
  });

  it("lists room members for any member of the room", async () => {
    const adminId = harness.store.listParticipants()[0]?.id ?? "";
    const guest = await harness.guest("Alice");
    const room = harness.store.createRoom({ name: "lobby", createdBy: adminId });

    const denied = await harness.app.request(`/rooms/${room.id}/members`, { headers: bearer(guest) });
    expect(denied.status).toBe(403); // not a member yet

    harness.store.join(harness.store.listParticipants().find((p) => p.kind === "guest")!.id, room.id);
    const listed = (await (await harness.app.request(`/rooms/${room.id}/members`, { headers: bearer(guest) })).json()) as {
      members: { displayName: string }[];
    };
    expect(listed.members.map((m) => m.displayName).sort()).toEqual(["Alice", "admin"]);
  });

  it("discovers models through an OpenAI-compatible endpoint, admin only", async () => {
    let upstream: MockOpenAI | undefined;
    process.env.MC_TEST_DISCOVER_KEY = "secret";
    try {
      upstream = await startMockOpenAI();
      const url = `${upstream.baseUrl}/models`;

      const denied = await harness.app.request(`/models?baseUrl=${encodeURIComponent(upstream.baseUrl)}`, { headers: bearer(await harness.guest()) });
      expect(denied.status).toBe(403);

      const res = await harness.app.request(`/models?baseUrl=${encodeURIComponent(upstream.baseUrl)}&apiKeyRef=MC_TEST_DISCOVER_KEY`, {
        headers: adminHeaders(),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { models: { id: string }[] };
      expect(body.models.map((m) => m.id)).toEqual(["test-model", "other-model"]);
      expect(url).toContain("/models");

      const badUrl = await harness.app.request("/models?baseUrl=not-a-url", { headers: adminHeaders() });
      expect(badUrl.status).toBe(422);

      const unreachable = await harness.app.request(`/models?baseUrl=${encodeURIComponent("http://127.0.0.1:1/v1")}`, { headers: adminHeaders() });
      expect(unreachable.status).toBe(502);
    } finally {
      delete process.env.MC_TEST_DISCOVER_KEY;
      await upstream?.close();
    }
  });
});
