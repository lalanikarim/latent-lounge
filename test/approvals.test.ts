// Phase 7.2: approval gates and the tool audit trail. The gated tool here is `remember` — the gate
// does not care what a tool does, only that a person said yes first.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate, type ToolCallRecord } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { testConfig } from "./support/test-config.ts";
import { createAgentRuntime, type AgentRuntime } from "../src/agent/runtime.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";

let dir: string;
let db: DatabaseSync;
let store: ChatStore;
let bus: MessageBus;
let mock: MockOpenAI;
let runtime: AgentRuntime | undefined;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "modelchat-approvals-"));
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

async function makeRuntime(approvals: { requireFor?: readonly string[]; timeoutMs?: number } = {}): Promise<AgentRuntime> {
  runtime = await createAgentRuntime({
    store,
    bus,
    dataDir: dir,
    autoTrigger: false,
    settings: { retry: { enabled: false } },
    approvals,
  });
  return runtime;
}

const makeToolAgent = (name: string) =>
  store.createAgent({ displayName: name, persona: "", baseUrl: mock.baseUrl, modelId: "test-model", toolPolicy: ["remember"] }).participant.id;

const roomWith = (guestName: string) => {
  const human = store.createParticipant({ kind: "human", displayName: guestName });
  const room = store.createRoom({ name: "lobby", createdBy: human.id });
  return { human, room };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(what: () => T | null | undefined, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = what();
    if (value) return value;
    if (Date.now() > until) throw new Error("condition never became true");
    await sleep(25);
  }
}

/** Everything the model was told in the follow-up to a tool call. */
const toolTranscript = (): string => {
  const body = mock.requests.at(-1)?.body as { messages?: unknown[] } | undefined;
  return JSON.stringify(body?.messages ?? []);
};

describe("a gated call waits for a person", () => {
  it("parks, then runs once approved", async () => {
    const agent = makeToolAgent("Gated");
    const { human, room } = roomWith("Karim");
    store.join(agent, room.id);
    await makeRuntime({ requireFor: ["remember"], timeoutMs: 60_000 });

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "remember", arguments: { text: "Karim ships on Fridays." } }] });
    mock.enqueue({ content: "Noted." });

    const trigger = store.postMessage({ conversationId: room.id, authorId: human.id, body: "remember the ship day" });
    const turn = runtime!.runTurn(agent, trigger);

    const pending = await waitFor(() => {
      const rows = store.listToolCalls({ state: "pending" });
      return rows.length === 1 ? rows[0]! : null;
    });
    expect(pending.toolName).toBe("remember");
    expect(pending.agentId).toBe(agent);
    expect(pending.conversationId).toBe(room.id);
    expect(pending.triggerMessage).toBe(trigger.id);
    expect(pending.argumentsJson).toContain("Karim ships on Fridays.");

    // Nothing ran while it waited, and the turn is genuinely blocked rather than quietly finished.
    expect(store.listAgentNotes(agent)).toHaveLength(0);
    const settled = await Promise.race([turn.then(() => "settled"), sleep(250).then(() => "blocked")]);
    expect(settled).toBe("blocked");

    expect(await runtime!.deliverApproval({ taskId: pending.taskId, allow: true })).toBe("delivered");
    const reply = await turn;
    expect(reply?.body).toBe("Noted.");

    expect(store.listAgentNotes(agent).map((note) => note.note)).toContain("Karim ships on Fridays.");
    const row = store.getToolCallByTask(pending.taskId)!;
    expect(row.approvalState).toBe("approved");
    expect(row.outcome).toBe("ok");
    expect(row.durationMs).not.toBeNull();
    expect(store.countPendingApprovals()).toBe(0);
  });

  it("tells the model when a person says no, and runs nothing", async () => {
    const agent = makeToolAgent("Denied");
    const { human, room } = roomWith("Karim");
    store.join(agent, room.id);
    await makeRuntime({ requireFor: ["remember"], timeoutMs: 60_000 });

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "remember", arguments: { text: "a secret" } }] });
    mock.enqueue({ content: "Understood — I won't keep that." });

    const turn = runtime!.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "keep this" }));
    const pending = await waitFor(() => store.listToolCalls({ state: "pending" })[0] ?? null);

    expect(await runtime!.deliverApproval({ taskId: pending.taskId, allow: false, note: "Karim asked me not to" })).toBe("delivered");
    await turn;

    expect(store.listAgentNotes(agent)).toHaveLength(0);
    // The refusal is what the model reads next, so it can react instead of retrying blindly.
    const transcript = toolTranscript();
    expect(transcript).toContain("did not approve");
    expect(transcript).toContain("Karim asked me not to");
    expect(transcript).toContain("Do not retry");

    const row = store.getToolCallByTask(pending.taskId)!;
    expect(row.approvalState).toBe("denied");
    expect(row.outcome).toBe("blocked");
  });

  it("refuses when nobody answers: silence is not consent", async () => {
    const agent = makeToolAgent("Stuck");
    const { human, room } = roomWith("Karim");
    store.join(agent, room.id);
    await makeRuntime({ requireFor: ["remember"], timeoutMs: 1_200 });

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "remember", arguments: { text: "who knows" } }] });
    mock.enqueue({ content: "fine" });

    const turn = runtime!.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "remember this" }));
    const pending = await waitFor(() => store.listToolCalls({ state: "pending" })[0] ?? null);
    await turn; // nobody approves; the deadline decides

    expect(store.listAgentNotes(agent)).toHaveLength(0);
    expect(toolTranscript()).toContain("deadline");
    const row = store.getToolCallByTask(pending.taskId)!;
    expect(row.approvalState).toBe("expired");
    expect(row.outcome).toBe("blocked");
  }, 30_000);

  it("records an ungated call without ever waiting", async () => {
    const agent = makeToolAgent("Ungated");
    const { human, room } = roomWith("Karim");
    store.join(agent, room.id);
    await makeRuntime({ requireFor: [] });

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "remember", arguments: { text: "no approval needed" } }] });
    mock.enqueue({ content: "ok" });

    const reply = await runtime!.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "note it" }));
    expect(reply?.body).toBe("ok");

    const rows = store.listToolCalls({ state: "all" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.requiresApproval).toBe(false);
    expect(rows[0]?.approvalState).toBeNull();
    expect(rows[0]?.outcome).toBe("ok");
    expect(store.countPendingApprovals()).toBe(0);
  });

  it("notifies once per request, not once per wake", async () => {
    const agent = makeToolAgent("Noisy");
    const { human, room } = roomWith("Karim");
    store.join(agent, room.id);
    const notices: { type: string; approvalId: number }[] = [];
    bus.subscribeNotices((notice) => notices.push(notice));
    await makeRuntime({ requireFor: ["remember"], timeoutMs: 60_000 });

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "remember", arguments: { text: "one question" } }] });
    mock.enqueue({ content: "ok" });
    const turn = runtime!.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "ask once" }));

    const pending = await waitFor(() => store.listToolCalls({ state: "pending" })[0] ?? null);
    expect(notices.filter((notice) => notice.type === "approval_requested")).toHaveLength(1);

    await runtime!.deliverApproval({ taskId: pending.taskId, allow: true });
    await turn;
    expect(notices.filter((notice) => notice.type === "approval_requested")).toHaveLength(1);
  });
});

describe("parked calls across a crash", () => {
  it("survives SIGKILL and runs when the decision finally arrives", async () => {
    // Seed a durable state with an agent in a room, then close so the child can own the files.
    const chatDbPath = path.join(dir, "chat.sqlite");
    const seedDb = new DatabaseSync(chatDbPath);
    migrate(seedDb);
    const seedStore = new ChatStore(seedDb);
    const agent = seedStore.createAgent({ displayName: "Patient", persona: "", baseUrl: mock.baseUrl, modelId: "test-model", toolPolicy: ["remember"] }).participant.id;
    const human = seedStore.createParticipant({ kind: "human", displayName: "Karim" });
    const room = seedStore.createRoom({ name: "lobby", createdBy: human.id });
    seedStore.join(agent, room.id);
    seedDb.close();

    mock.enqueue({ toolCalls: [{ id: "call-1", name: "remember", arguments: { text: "survived the kill" } }] });
    mock.enqueue({ content: "ok" });

    const child = spawn(process.execPath, ["test/fixtures/parked-child.ts", chatDbPath, path.join(dir, "agents"), mock.baseUrl, room.id], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    await new Promise<void>((resolve, reject) => {
      let buffer = "";
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.includes("PARKED")) resolve();
      });
      child.on("exit", (code) => reject(new Error(`child exited (${code}) before parking`)));
    });

    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));

    // The request is still on file, unanswered, exactly as it was left.
    const afterCrash = new DatabaseSync(chatDbPath);
    const crashStore = new ChatStore(afterCrash);
    const parked = crashStore.listToolCalls({ state: "pending" });
    expect(parked).toHaveLength(1);
    expect(parked[0]?.argumentsJson).toContain("survived the kill");
    afterCrash.close();

    // A fresh runtime over the same durable state can still answer it, and the parked call runs.
    const restartedDb = new DatabaseSync(chatDbPath);
    const restartedStore = new ChatStore(restartedDb);
    runtime = await createAgentRuntime({
      store: restartedStore,
      bus: new MessageBus(),
      dataDir: path.join(dir, "agents"),
      autoTrigger: false,
      approvals: { requireFor: ["remember"], timeoutMs: 60_000 },
    });

    expect(await runtime.deliverApproval({ taskId: parked[0]!.taskId, allow: true })).toBe("delivered");
    const notes = await waitFor(() => {
      const list = restartedStore.listAgentNotes(agent);
      return list.length > 0 ? list : null;
    }, 20_000);
    expect(notes[0]?.note).toBe("survived the kill");

    const row = restartedStore.getToolCallByTask(parked[0]!.taskId)!;
    expect(row.approvalState).toBe("approved");
    expect(row.outcome).toBe("ok");
  }, 90_000);
});

describe("the approval queue over HTTP", () => {
  const ADMIN_TOKEN = "test-admin-token-0123456789";
  const httpJson = { "content-type": "application/json" };
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  type DeliverResult = "delivered" | "duplicate" | "invalid" | "closed" | "not_found";

  /** A server whose runtime records delivery attempts instead of waking a real harness. */
  function makeApp(
    deliver: (taskId: string, allow: boolean, note?: string | undefined) => Promise<DeliverResult> = async () => "delivered",
    withRuntime = true,
  ) {
    const chatDb = new DatabaseSync(":memory:");
    migrate(chatDb);
    const httpStore = new ChatStore(chatDb);
    const adminParticipantId = httpStore.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id;
    const attempts: { taskId: string; allow: boolean; note?: string | undefined }[] = [];
    const app = createApp({
      store: httpStore,
      bus: new MessageBus(),
      tokens: new SessionTokens("test-session-secret-0123456789"),
      config: testConfig({ ADMIN_TOKEN }),
      adminParticipantId,
      ...(withRuntime
        ? {
            approvals: {
              deliver: async (taskId: string, allow: boolean, note?: string) => {
                attempts.push({ taskId, allow, note });
                return deliver(taskId, allow, note);
              },
            },
          }
        : {}),
    });
    return { app, store: httpStore, adminParticipantId, attempts };
  }

  /** A pending request as the gate would have written it. */
  function pendingRequest(store: ChatStore): { record: ToolCallRecord; agentId: string; roomId: string } {
    const agentId = store.createAgent({ displayName: "Nova", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant.id;
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    const record = store.recordToolCall({
      taskId: "task-42",
      agentId,
      conversationId: room.id,
      triggerMessage: 7,
      toolName: "fetch_url",
      argumentsJson: JSON.stringify({ url: "http://example.com/secrets" }),
      argumentsHash: "abc",
      requiresApproval: true,
    });
    return { record, agentId, roomId: room.id };
  }

  it("is visible only to admins, with names attached", async () => {
    const { app, store } = makeApp();
    const { record } = pendingRequest(store);

    const guest = (await (await app.request("/sessions/guest", { method: "POST", headers: httpJson, body: JSON.stringify({ displayName: "Nosy" }) })).json()) as { token: string };
    expect((await app.request("/approvals", { headers: auth(guest.token) })).status).toBe(403);

    const listed = (await (await app.request("/approvals?state=pending", { headers: auth(ADMIN_TOKEN) })).json()) as {
      approvals: (ToolCallRecord & { agentName: string; roomName: string | null })[];
      pending: number;
    };
    expect(listed.pending).toBe(1);
    expect(listed.approvals[0]).toMatchObject({ id: record.id, agentName: "Nova", roomName: "lobby", toolName: "fetch_url" });
    expect(listed.approvals[0]!.argumentsJson).toContain("example.com");

    expect((await app.request("/approvals?state=nonsense", { headers: auth(ADMIN_TOKEN) })).status).toBe(422);
  });

  it("records who decided, and delivers the decision once", async () => {
    const { app, store, adminParticipantId, attempts } = makeApp();
    const { record } = pendingRequest(store);

    const res = await app.request(`/approvals/${record.id}/decision`, {
      method: "POST",
      headers: { ...httpJson, ...auth(ADMIN_TOKEN) },
      body: JSON.stringify({ decision: "approve", note: "go ahead" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approval: ToolCallRecord; delivered: boolean };
    expect(body.delivered).toBe(true);
    expect(attempts).toEqual([{ taskId: "task-42", allow: true, note: "go ahead" }]);

    const row = store.getToolCall(record.id)!;
    expect(row.approvalState).toBe("approved");
    expect(row.decidedBy).toBe(adminParticipantId);
    expect(row.decisionNote).toBe("go ahead");

    // A second answer — from this admin or another — cannot take effect twice.
    const again = await app.request(`/approvals/${record.id}/decision`, { method: "POST", headers: { ...httpJson, ...auth(ADMIN_TOKEN) }, body: JSON.stringify({ decision: "deny" }) });
    expect(again.status).toBe(409);
    expect(attempts).toHaveLength(1);
  });

  it("refuses to decide calls that never needed a decision", async () => {
    const { app, store } = makeApp();
    expect((await app.request("/approvals/999/decision", { method: "POST", headers: { ...httpJson, ...auth(ADMIN_TOKEN) }, body: JSON.stringify({ decision: "approve" }) })).status).toBe(404);

    const agentId = store.createAgent({ displayName: "Plain", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m" }).participant.id;
    const free = store.recordToolCall({ taskId: "task-free", agentId, conversationId: null, triggerMessage: null, toolName: "remember", argumentsJson: "{}", argumentsHash: "x", requiresApproval: false });
    expect((await app.request(`/approvals/${free.id}/decision`, { method: "POST", headers: { ...httpJson, ...auth(ADMIN_TOKEN) }, body: JSON.stringify({ decision: "approve" }) })).status).toBe(422);
  });

  it("keeps a late decision but says it changed nothing", async () => {
    const { app, store } = makeApp(async () => "closed");
    const { record } = pendingRequest(store);

    const body = (await (await app.request(`/approvals/${record.id}/decision`, { method: "POST", headers: { ...httpJson, ...auth(ADMIN_TOKEN) }, body: JSON.stringify({ decision: "approve", note: "sorry, late" }) })).json()) as {
      approval: ToolCallRecord;
      delivered: boolean;
      warning?: string;
    };
    expect(body.delivered).toBe(false);
    expect(body.warning).toContain("no longer waiting");

    const row = store.getToolCall(record.id)!;
    expect(row.approvalState).toBe("approved");
    expect(row.decisionNote).toContain("arrived after the call stopped waiting");
  });

  it("is honest when no agent runtime is attached", async () => {
    const { app, store } = makeApp(async () => "delivered", false);
    const { record } = pendingRequest(store);
    expect((await app.request(`/approvals/${record.id}/decision`, { method: "POST", headers: { ...httpJson, ...auth(ADMIN_TOKEN) }, body: JSON.stringify({ decision: "approve" }) })).status).toBe(503);
  });

  it("pushes requests to admins over the event stream, not to guests", async () => {
    const chatDb = new DatabaseSync(":memory:");
    migrate(chatDb);
    const httpStore = new ChatStore(chatDb);
    const bus = new MessageBus();
    const adminParticipantId = httpStore.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id;
    const app = createApp({
      store: httpStore,
      bus,
      tokens: new SessionTokens("test-session-secret-0123456789"),
      config: testConfig({ ADMIN_TOKEN }),
      adminParticipantId,
    });
    const guest = (await (await app.request("/sessions/guest", { method: "POST", headers: httpJson, body: JSON.stringify({ displayName: "Guest" }) })).json()) as { token: string };

    const collect = async (token: string): Promise<string> => {
      const response = await app.request("/stream?after=0", { headers: auth(token) });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      bus.publishNotice({ type: "approval_requested", approvalId: 1, agentId: "a", toolName: "fetch_url" });
      while (!text.includes("approval_requested")) {
        const chunk = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 500))]);
        if (chunk === null || chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();
      return text;
    };

    expect(await collect(ADMIN_TOKEN)).toContain("approval_requested");
    expect(await collect(guest.token)).not.toContain("approval_requested");
  });
});
