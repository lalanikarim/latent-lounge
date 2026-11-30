// Phase 7.5 spike instrument: does durable agent work survive the death of the process that queued it?
//
// This is the failover question an HA decision turns on. Two processes share one DATA_DIR; a message
// triggers an agent turn; the process that saw the message is SIGKILLed before the turn completes; then
// we wait to see whether the surviving process finishes the work, and count replies to check nothing ran
// twice.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "../test/support/mock-openai.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT_A = 8851;
const PORT_B = 8852;
const ADMIN = "failover-spike-admin-token";
const dataDir = mkdtempSync(path.join(tmpdir(), "modelchat-failover-"));

function start(port, sink) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "src/main.ts")], {
    cwd: ROOT,
    env: {
      ...process.env, SESSION_SECRET: "failover-spike-shared-secret", PORT: String(port), HOST: "127.0.0.1",
      DATA_DIR: dataDir, LOG_LEVEL: "info", ADMIN_TOKEN: ADMIN, RATE_LIMIT_MESSAGES_PER_MINUTE: "10000", RATE_LIMIT_WRITES_PER_MINUTE: "10000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => sink.push(String(chunk)));
  child.stderr.on("data", (chunk) => sink.push(String(chunk)));
  return child;
}

async function waitUp(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

const call = async (port, p, init = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, init);
  const text = await res.text();
  return { status: res.status, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
};

const report = [];
const logA = [];
const logB = [];
// Slow model replies, so the kill lands while a turn is genuinely in flight.
const model = await startMockOpenAI("agent reply");

try {
  const a = start(PORT_A, logA);
  if (!(await waitUp(PORT_A))) throw new Error("A never came up: " + logA.join("").slice(0, 300));

  const adminHeaders = { "content-type": "application/json", authorization: `Bearer ${ADMIN}` };
  const organiser = (await call(PORT_A, "/sessions/guest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName: "organiser" }) })).json;
  const room = (await call(PORT_A, "/rooms", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ name: "failover" }) })).json;
  const agent = (await call(PORT_A, "/agents", { method: "POST", headers: adminHeaders, body: JSON.stringify({ displayName: "Nova", persona: "Terse.", baseUrl: model.baseUrl, modelId: "mock-model" }) })).json;
  await call(PORT_A, `/rooms/${room.room.id}/members`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ participantId: agent.participant.id }) });

  const readReplies = async () => {
    const page = await call(PORT_B, `/conversations/${room.room.id}/messages?limit=500`, { headers: { cookie: `mc_session=${organiser.token}` } });
    return ((page.json.messages ?? []).filter((m) => m.authorKind === "llm")).map((m) => m.body);
  };

  // A second process, sharing the same DATA_DIR and therefore the same durable agent state.
  const b = start(PORT_B, logB);
  if (!(await waitUp(PORT_B))) throw new Error("B never came up: " + logB.join("").slice(0, 300));

  // Queue work on A with replies slow enough that A dies mid-turn.
  model.enqueue({ content: "answered by someone", delayMs: 4000 });
  model.enqueue({ content: "second queued turn", delayMs: 4000 });
  await call(PORT_A, "/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ conversationId: room.room.id, body: "trigger one" }) });
  await call(PORT_A, "/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ conversationId: room.room.id, body: "trigger two" }) });

  await new Promise((resolve) => setTimeout(resolve, 700));
  report.push(["pending turns on A at the moment of the kill", (await call(PORT_A, "/healthz")).json.pendingTurns]);
  a.kill("SIGKILL");
  report.push(["process A", "SIGKILLed with work in flight"]);

  // Does B finish what A left behind? Give it time; no restart of anything.
  await new Promise((resolve) => setTimeout(resolve, 25000));
  const afterFailover = await readReplies();
  report.push(["agent replies seen by surviving process B", `${afterFailover.length} of 2 queued turns`]);
  report.push(["reply bodies", JSON.stringify(afterFailover)]);
  report.push(["pending turns on B after waiting", (await call(PORT_B, "/healthz")).json.pendingTurns]);

  // And does a *restarted* A pick up what is still stranded? That is the operational recovery path.
  const a2 = start(PORT_A, logA);
  await waitUp(PORT_A);
  await new Promise((resolve) => setTimeout(resolve, 15000));
  const afterRestart = await readReplies();
  report.push(["replies after A is restarted", `${afterRestart.length} total`]);
  const duplicates = afterRestart.filter((body, index) => afterRestart.indexOf(body) !== index);
  report.push(["duplicate replies (exactly-once check)", duplicates.length === 0 ? "none" : JSON.stringify(duplicates)]);

  a2.kill("SIGKILL");
  b.kill("SIGKILL");
} finally {
  await model.close().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 400));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [label, value] of report) console.log(`  ${label}\n      → ${value}`);
process.exit(0);
