// Markdown export: one renderer, reached over HTTP so curl, the web client and any future CLI all get
// the same artifact. The tests care most about the two ways this feature could be harmful rather than
// merely broken — leaking a removed message, or trusting a room name in a header.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate, REMOVED_BODY, type Message } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { BlobStore } from "../src/http/blobs.ts";
import { conversationMarkdown, exportFileName } from "../src/http/export.ts";
import { testConfig } from "./support/test-config.ts";

const ADMIN_TOKEN = "export-test-admin-token-0123456789";

let dir: string;
let db: DatabaseSync;
let store: ChatStore;
let app: ReturnType<typeof createApp>;

async function signIn(displayName: string): Promise<{ id: string; cookie: string }> {
  const res = await app.request("/sessions/guest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName }),
  });
  const token = ((await res.json()) as { token: string }).token;
  const cookie = `mc_session=${token}`;
  const me = ((await (await app.request("/session", { headers: { cookie } })).json()) as { participant: { id: string } }).participant;
  return { id: me.id, cookie };
}

const get = (path: string, cookie: string): Promise<Response> => Promise.resolve(app.request(path, { headers: { cookie } }));

async function post<T = Record<string, unknown>>(cookie: string, path: string, body: unknown): Promise<T> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
  return (await res.json()) as T;
}

/** Room with Alice (author) and Bob; one message whose text is worth redacting later. */
async function room(): Promise<{ id: string; alice: { id: string; cookie: string }; bob: { id: string; cookie: string } }> {
  const alice = await signIn("Alice");
  const bob = await signIn("Bob");
  const created = await post<{ room: { id: string } }>(alice.cookie, "/rooms", { name: "lobby" });
  await post(bob.cookie, `/rooms/${created.room.id}/join`, {});
  return { id: created.room.id, alice, bob };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "modelchat-export-"));
  db = new DatabaseSync(":memory:");
  migrate(db);
  store = new ChatStore(db);
  const blobs = new BlobStore(path.join(dir, "blobs"));
  const admin = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true });
  app = createApp({
    store,
    bus: new MessageBus(),
    blobs,
    tokens: new SessionTokens("test-session-secret-0123456789"),
    // The paging test posts hundreds of messages in a loop; the default budget would throttle it.
    config: testConfig({ ADMIN_TOKEN, RATE_LIMIT_MESSAGES_PER_MINUTE: "10000" }),
    adminParticipantId: admin.id,
  });
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

function sample(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    conversationId: "c_1",
    authorId: "p_1",
    authorKind: "human",
    authorName: "Alice",
    body: "hello **world**",
    replyTo: null,
    authority: "participant",
    provenanceDepth: 0,
    createdAt: "2026-01-02T03:04:05.000Z",
    removal: null,
    attachments: [],
    ...overrides,
  };
}

describe("conversationMarkdown", () => {
  const target = {
    conversation: { id: "c_1", kind: "room" as const, createdAt: "2026-01-01T00:00:00.000Z" },
    title: "lobby",
    participants: [{ displayName: "Alice", kind: "human" }, { displayName: "Nova", kind: "llm" }],
  };

  it("writes front matter, a heading, and one section per message in order", () => {
    const out = conversationMarkdown(target, [sample(), sample({ id: 2, authorName: "Nova", authorKind: "llm", body: "hi there" })], {
      exportedAt: new Date("2026-02-03T04:05:06.000Z"),
      exportedBy: "Alice",
    });
    expect(out).toContain('title: "lobby"');
    expect(out).toContain("messages: 2");
    expect(out).toContain('participants: ["Alice (human)", "Nova (llm)"]');
    expect(out).toContain("exported_by: \"Alice\"");
    expect(out).toContain("# lobby");
    expect(out).toContain("## Alice · human — 2026-01-02 03:04:05 (Fri) · #1");
    expect(out.indexOf("## Alice")).toBeLessThan(out.indexOf("## Nova"));
    expect(out).toContain("hello **world**"); // bodies are markdown already; escaping would corrupt them
  });

  it("records tombstones with who and why, and never the original body", () => {
    const out = conversationMarkdown(
      target,
      [sample({ body: REMOVED_BODY, removal: { removedBy: "p_admin", removedByName: "admin", reason: "shared a key", removedAt: "2026-01-02T05:00:00.000Z" } })],
    );
    expect(out).toContain(`**${REMOVED_BODY}**`);
    expect(out).toContain("Removed by admin at 2026-01-02 05:00:00");
    expect(out).toContain("“shared a key”");
    expect(out).not.toContain("hello **world**");
  });

  it("lists attachments with type, size and a link back to this server", () => {
    const out = conversationMarkdown(
      target,
      [sample({ attachments: [{ id: "sha256:abc", contentType: "image/png", sizeBytes: 1_536 }] })],
    );
    expect(out).toContain("**Attachments**");
    expect(out).toContain("image/png · 1.5 KB");
    expect(out).toContain("[/attachments/sha256:abc](/attachments/sha256:abc)");
  });

  it("notes what a message replied to, and says so when there is nothing", () => {
    expect(conversationMarkdown(target, [sample({ replyTo: 7 })])).toContain("in reply to #7");
    expect(conversationMarkdown(target, [])).toContain("_No messages._");
  });

  it("quotes front-matter values so an exotic room name cannot forge fields", () => {
    const out = conversationMarkdown({ ...target, title: 'x"\nadmin: true' }, []);
    expect(out).toContain('title: "x\\"\\nadmin: true"');
    expect(out.split("\n").slice(0, 12)).not.toContain("admin: true");
  });
});

describe("exportFileName", () => {
  it("keeps the header to a bare filename whatever the room is called", () => {
    const name = exportFileName('evil"; filename="payload.sh', "c_9", new Date("2026-03-04T00:00:00.000Z"));
    expect(name).not.toContain('"');
    expect(name).not.toContain(";");
    expect(name).toMatch(/^[a-z0-9._-]+\.md$/);
    expect(name.endsWith("-2026-03-04.md")).toBe(true);
  });

  it("normalizes accents and falls back to the id when nothing survives", () => {
    expect(exportFileName("Café Naïve", "c_9")).toMatch(/^cafe-naive-/);
    expect(exportFileName("🙂🙂", "c_9")).toMatch(/^c_9-/);
  });
});

describe("GET /conversations/:id/export.md", () => {
  it("gives a member the transcript as an attachment", async () => {
    const { id, alice } = await room();
    await post(alice.cookie, "/messages", { conversationId: id, body: "first" });
    await post(alice.cookie, "/messages", { conversationId: id, body: "second with **markdown**" });

    const res = await get(`/conversations/${id}/export.md`, alice.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="lobby-\d{4}-\d{2}-\d{2}\.md"$/);

    const body = await res.text();
    expect(body).toContain("# lobby");
    expect(body.indexOf("first")).toBeLessThan(body.indexOf("second with **markdown**"));
    expect(body).toContain("messages: 2");
  });

  it("refuses non-members and anonymous callers", async () => {
    const { id } = await room();
    const stranger = await signIn("Mallory");
    expect((await get(`/conversations/${id}/export.md`, stranger.cookie)).status).toBe(403);
    expect((await app.request(`/conversations/${id}/export.md`)).status).toBe(401);
  });

  it("exports a tombstone where a message was removed, not its text", async () => {
    const { id, alice } = await room();
    const posted = await post<{ message: { id: number } }>(alice.cookie, "/messages", { conversationId: id, body: "the api key is sk-live-42" });
    await app.request(`/messages/${posted.message.id}/removal`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
      body: JSON.stringify({ reason: "secret" }),
    });

    const body = await (await get(`/conversations/${id}/export.md`, alice.cookie)).text();
    expect(body).not.toContain("sk-live-42");
    expect(body).toContain(REMOVED_BODY);
    expect(body).toContain("“secret”");
  });

  it("walks past one page instead of silently truncating", async () => {
    const { id, alice } = await room();
    for (let i = 0; i < 520; i += 1) await post(alice.cookie, "/messages", { conversationId: id, body: `message ${i}` });

    const body = await (await get(`/conversations/${id}/export.md`, alice.cookie)).text();
    expect(body).toContain("messages: 520");
    expect(body).toContain("message 0");
    expect(body).toContain("message 519");
    expect([...body.matchAll(/^## Alice ·/gm)].length).toBe(520);
  });

  it("titles a direct message by the other participant", async () => {
    const alice = await signIn("Alice");
    // A DM partner with normal trust: guests may not DM other guests, and Alice is a guest.
    const peer = store.createParticipant({ kind: "human", displayName: "Quill" });
    const dm = await post<{ conversation: { id: string } }>(alice.cookie, "/dms", { participantId: peer.id });
    await post(alice.cookie, "/messages", { conversationId: dm.conversation.id, body: "private note" });

    const res = await get(`/conversations/${dm.conversation.id}/export.md`, alice.cookie);
    const body = await res.text();
    expect(body).toContain("kind: direct message");
    expect(body).toContain("# Quill");
    expect(res.headers.get("content-disposition")).toContain("quill-");
  });
});
