// Operator control over running agents. The interesting cases are all timing races, because that is what
// "pause" and "stop" actually are: a person deciding something while a model is already answering.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { createAgentRuntime, type AgentRuntime } from "../src/agent/runtime.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";
import { testConfig } from "./support/test-config.ts";

const ADMIN_TOKEN = "control-test-admin-token-0123456789";

let dir: string;
let db: DatabaseSync;
let store: ChatStore;
let bus: MessageBus;
let mock: MockOpenAI;
let runtime: AgentRuntime | undefined;
let agentId: string;
let roomId: string;
let humanId: string;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, withinMs = 5_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Post as the human and let the bus reach the runtime. */
function say(body: string): number {
  const message = store.postMessage({ conversationId: roomId, authorId: humanId, body });
  bus.publish(message);
  return message.id;
}

const agentReplies = (): string[] =>
  store.listMessages(roomId).filter((m) => m.authorKind === "llm").map((m) => m.body);

async function startRuntime(extra: { recoverOnStart?: boolean } = {}): Promise<AgentRuntime> {
  runtime = await createAgentRuntime({ store, bus, dataDir: dir, ...extra });
  return runtime;
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "modelchat-control-"));
  db = new DatabaseSync(":memory:");
  migrate(db);
  store = new ChatStore(db);
  bus = new MessageBus();
  mock = await startMockOpenAI();

  humanId = store.createParticipant({ kind: "human", displayName: "Karim" }).id;
  const agent = store.createAgent({
    displayName: "Nova",
    persona: "You are brief.",
    baseUrl: mock.baseUrl,
    modelId: "test-model",
  });
  agentId = agent.participant.id;
  roomId = store.createRoom({ name: "lobby", createdBy: humanId }).id;
  store.join(agentId, roomId);
});

afterEach(async () => {
  await runtime?.stop?.();
  await mock?.close?.();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("pause", () => {
  it("stops new turns and opens no obligation for what it skips", async () => {
    const rt = await startRuntime();
    expect(rt.pauseAgent(agentId)).toBe(true);

    say("are you there?");
    await rt.idle();
    await sleep(50);

    expect(mock.requests).toHaveLength(0); // the model was never asked
    expect(agentReplies()).toEqual([]);
    // The point of not claiming: a pause accumulates no debt, so resuming cannot release a flood.
    expect(store.pendingAgentReplies()).toHaveLength(0);
  });

  it("answers again once resumed", async () => {
    const rt = await startRuntime();
    rt.pauseAgent(agentId);
    say("ignored");
    await sleep(50);

    mock.enqueue({ content: "back now" });
    expect(await rt.resumeAgent(agentId)).toBe(0); // nothing was held
    say("still here?");
    await until(() => agentReplies().length === 1, 5_000, "reply after resume");
    expect(agentReplies()).toEqual(["back now"]);
  });

  it("holds a turn that was queued behind the one already running", async () => {
    const rt = await startRuntime();
    mock.enqueue({ content: "long answer in progress", delayMs: 250 });
    say("first");
    await until(() => mock.requests.length === 1, 5_000, "first request to reach the model");

    say("second while the first is generating"); // claimed at accept time, then queued
    rt.pauseAgent(agentId);

    await until(() => agentReplies().includes("long answer in progress"), 5_000, "the in-flight turn to finish");
    expect(agentReplies()).toHaveLength(1); // pause did not interrupt it, and nothing new started

    // Held, not dropped and not forgotten: still owed, and only because the operator paused.
    expect(store.pendingAgentReplies()).toHaveLength(1);

    mock.enqueue({ content: "the held one" });
    expect(await rt.resumeAgent(agentId)).toBe(1);
    await until(() => agentReplies().includes("the held one"), 5_000, "held turn after resume");
    expect(store.pendingAgentReplies()).toHaveLength(0);
  });

  it("is still paused after a restart, and its held turn is still only held", async () => {
    const rt = await startRuntime();
    mock.enqueue({ content: "long answer", delayMs: 250 });
    say("first");
    await until(() => mock.requests.length === 1, 5_000, "first request");
    say("second");
    rt.pauseAgent(agentId);
    await until(() => agentReplies().includes("long answer"), 5_000, "in-flight turn");

    // Simulate the process dying and coming back with the pause in force.
    await rt.stop();
    runtime = undefined;
    const requestsBeforeRestart = mock.requests.length;

    const revived = await startRuntime({ recoverOnStart: true });
    await sleep(150);
    expect(store.getAgent(agentId)?.pausedAt).not.toBeNull(); // pause is durable state
    expect(mock.requests).toHaveLength(requestsBeforeRestart); // recovery respected it
    expect(store.pendingAgentReplies()).toHaveLength(1);

    mock.enqueue({ content: "after restart" });
    await revived.resumeAgent(agentId);
    await until(() => agentReplies().includes("after restart"), 5_000, "held turn after a resumed restart");
  });

  it("reports an unknown agent as nothing done", async () => {
    const rt = await startRuntime();
    expect(rt.pauseAgent("p_nobody")).toBe(false);
    expect(await rt.resumeAgent("p_nobody")).toBe(0);
  });
});

describe("stop", () => {
  it("ends the running turn in place and posts nothing", async () => {
    const rt = await startRuntime();
    mock.enqueue({ content: "answer that will never land", delayMs: 4_000 });
    say("start talking");
    await until(() => mock.requests.length === 1, 5_000, "request to reach the model");

    const result = await rt.stopAgent(agentId);
    expect(result).toEqual({ settled: 1, aborted: true });

    await rt.idle();
    expect(agentReplies()).toEqual([]);
    // Settling is what makes the stop survive a restart; an abort alone would be re-run on boot.
    expect(store.pendingAgentReplies()).toHaveLength(0);

    const turns = store.listAgentTurns(agentId, 5);
    expect(turns.map((t) => t.outcome)).toContain("stopped"); // recorded as stopped, not as a failure
  });

  it("drops work queued behind the turn it stopped", async () => {
    const rt = await startRuntime();
    mock.enqueue({ content: "slow one", delayMs: 1_500 });
    say("first");
    await until(() => mock.requests.length === 1, 5_000, "first request");
    say("second queued");
    say("third queued");

    const result = await rt.stopAgent(agentId);
    expect(result.settled).toBe(3); // the running one plus two queued
    await rt.idle();
    await sleep(100);

    expect(agentReplies()).toEqual([]);
    expect(store.pendingAgentReplies()).toHaveLength(0);
  });

  it("wins even when the answer was already generated", async () => {
    const rt = await startRuntime();
    mock.enqueue({ content: "too late for this", delayMs: 150 });
    say("ask");
    await until(() => mock.requests.length === 1, 5_000, "request");

    // The operator stops while the model is still answering; the conclusion must not appear anyway.
    expect(store.settleOpenAgentReplies(agentId)).toBe(1);
    await rt.idle();
    await sleep(80);

    expect(agentReplies()).toEqual([]);
    expect(store.listAgentTurns(agentId, 5).map((t) => t.outcome)).toContain("stopped");
  });

  it("leaves the agent able to answer afterwards", async () => {
    const rt = await startRuntime();
    mock.enqueue({ content: "never finished", delayMs: 2_000 });
    say("rambling request");
    await until(() => mock.requests.length === 1, 5_000, "request");
    await rt.stopAgent(agentId);
    await rt.idle();

    mock.enqueue({ content: "fresh start" });
    say("new topic");
    await until(() => agentReplies().includes("fresh start"), 5_000, "reply to a post-stop message");
  });

  it("is safe when nothing is running", async () => {
    const rt = await startRuntime();
    expect(await rt.stopAgent(agentId)).toEqual({ settled: 0, aborted: false });
    expect(await rt.stopAgent("p_nobody")).toEqual({ settled: 0, aborted: false });
  });
});

describe("control over HTTP", () => {
  const controlCalls: string[] = [];
  const stubControl = {
    pause: (id: string) => {
      controlCalls.push(`pause:${id}`);
      store.setAgentPaused(id, true);
      return true;
    },
    resume: async (id: string) => {
      controlCalls.push(`resume:${id}`);
      store.setAgentPaused(id, false);
      return Promise.resolve(0);
    },
    stop: async (id: string) => {
      controlCalls.push(`stop:${id}`);
      return Promise.resolve({ settled: 2, aborted: true });
    },
  };

  let adminId: string | undefined;

  function appWith(control: typeof stubControl | undefined) {
    adminId ??= store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id;
    const admin = adminId;
    return createApp({
      store,
      bus,
      tokens: new SessionTokens("test-session-secret-0123456789"),
      config: testConfig({ ADMIN_TOKEN }),
      adminParticipantId: admin,
      ...(control === undefined ? {} : { agentControl: control }),
    });
  }

  const asAdmin = (app: ReturnType<typeof createApp>, method: string, path: string): Promise<Response> =>
    Promise.resolve(app.request(path, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }));

  it("lets an admin pause, read, and resume an agent", async () => {
    controlCalls.length = 0;
    const app = appWith(stubControl);

    expect((await asAdmin(app, "POST", `/agents/${agentId}/pause`)).status).toBe(200);
    expect(store.getAgent(agentId)?.pausedAt).not.toBeNull();

    const listing = (await (await asAdmin(app, "GET", "/agents")).json()) as { agents: { paused: boolean }[] };
    expect(listing.agents[0]?.paused).toBe(true);

    expect((await asAdmin(app, "POST", `/agents/${agentId}/resume`)).status).toBe(200);
    expect(store.getAgent(agentId)?.pausedAt).toBeNull();
    expect(controlCalls).toEqual([`pause:${agentId}`, `resume:${agentId}`]);
  });

  it("reports what a stop did", async () => {
    controlCalls.length = 0;
    const app = appWith(stubControl);
    const res = await asAdmin(app, "POST", `/agents/${agentId}/stop`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, aborted: true, settled: 2 });
  });

  it("refuses non-admins, unknown agents, and servers with no runtime", async () => {
    const app = appWith(stubControl);
    const guest = await app.request("/sessions/guest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Ada" }),
    });
    const token = ((await guest.json()) as { token: string }).token;

    for (const route of ["pause", "resume", "stop"]) {
      expect((await app.request(`/agents/${agentId}/${route}`, { method: "POST" })).status).toBe(401);
      expect((await app.request(`/agents/${agentId}/${route}`, { method: "POST", headers: { cookie: `mc_session=${token}` } })).status).toBe(403);
    }
    expect((await asAdmin(app, "POST", "/agents/p_nobody/pause")).status).toBe(404);

    const noRuntime = appWith(undefined);
    expect((await asAdmin(noRuntime, "POST", `/agents/${agentId}/pause`)).status).toBe(503);
  });
});
