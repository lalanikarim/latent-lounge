// Phase 7.5 spike instrument: can two Latent Lounge processes share the *durable agent* half?
//
// The chat log is one thing; pi-durable owns the agent half, and that is where concurrent ownership
// would actually matter. This starts a real agent (backed by a scripted OpenAI-compatible endpoint),
// lets process A answer a message, then brings up process B against the same DATA_DIR and posts more
// work — recording who answered, whether anything double-answered, and what either process complained
// about on stderr.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "../test/support/mock-openai.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT_A = 8841;
const PORT_B = 8842;
const ADMIN = "agent-ha-spike-admin-token";
const dataDir = mkdtempSync(path.join(tmpdir(), "lounge-agent-ha-"));

function start(port, stderr) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "src/main.ts")], {
    cwd: ROOT,
    env: {
      ...process.env, SESSION_SECRET: "agent-ha-spike-shared-secret", PORT: String(port), HOST: "127.0.0.1",
      DATA_DIR: dataDir, LOG_LEVEL: "debug", ADMIN_TOKEN: ADMIN, RATE_LIMIT_MESSAGES_PER_MINUTE: "10000", RATE_LIMIT_WRITES_PER_MINUTE: "10000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => stderr.push(String(chunk)));
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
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
const model = await startMockOpenAI("reply from the agent");

try {
  const a = start(PORT_A, logA);
  if (!(await waitUp(PORT_A))) throw new Error("process A never came up: " + logA.join("").slice(0, 400));

  const headers = { "content-type": "application/json", authorization: `Bearer ${ADMIN}` };
  const organiser = (await call(PORT_A, "/sessions/guest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName: "organiser" }) })).json;
  const room = (await call(PORT_A, "/rooms", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ name: "agents" }) })).json;
  const agent = (await call(PORT_A, "/agents", { method: "POST", headers, body: JSON.stringify({ displayName: "Nova", persona: "You are terse.", baseUrl: model.baseUrl, modelId: "mock-model" }) })).json;
  await call(PORT_A, `/rooms/${room.room.id}/members`, { method: "POST", headers, body: JSON.stringify({ participantId: agent.participant.id }) });

  // Baseline: A runs a durable turn and answers.
  model.enqueue({ content: "first answer" });
  await call(PORT_A, "/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ conversationId: room.room.id, body: "hello agent" }) });

  const waitForReplies = async (port, count, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const page = await call(port, `/conversations/${room.room.id}/messages?limit=500`, { headers: { cookie: `mc_session=${organiser.token}` } });
      const replies = ((page.json.messages ?? []).filter((m) => m.authorKind === "llm"));
      if (replies.length >= count) return replies;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return [];
  };

  const first = await waitForReplies(PORT_A, 1);
  report.push(["baseline: process A runs one durable agent turn", first.length === 1 ? `answered "${first[0]?.body}"` : "no reply within 20s"]);

  // Now bring up B against the same DATA_DIR while A is alive and has an agent.
  const b = start(PORT_B, logB);
  const bUp = await waitUp(PORT_B, 15000);
  report.push(["process B starts while A owns the harness", bUp ? "started (both processes opened pi-durable storage)" : "did NOT come up"]);

  if (bUp) {
    // Does B see the agent as its own to run? Post through B and watch who answers.
    model.enqueue({ content: "second answer via B" });
    await call(PORT_B, "/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ conversationId: room.room.id, body: "hello from B" }) });
    const after = await waitForReplies(PORT_A, 2, 25000);
    report.push(["agent replies after both processes are up", `${after.length} total (2 expected)`]);

    // Hammer both with agent-triggering messages and look for durable-layer conflicts.
    const burstStatuses = [];
    for (let i = 0; i < 12; i += 1) {
      model.enqueue({ content: `burst ${i}` });
      const port = i % 2 === 0 ? PORT_A : PORT_B;
      const posted = await call(port, "/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ conversationId: room.room.id, body: `burst ${i}` }) });
      burstStatuses.push(`${port}:${posted.status}${posted.status >= 400 ? "(" + String(posted.json).slice(0, 60) + ")" : ""}`);
    }
    report.push(["burst post statuses", burstStatuses.join(" ")]);
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const all = (await call(PORT_A, `/conversations/${room.room.id}/messages?limit=500`, { headers: { cookie: `mc_session=${organiser.token}` } })).json.messages ?? [];
    const llmMessages = all.filter((m) => m.authorKind === "llm");
    const duplicateBodies = llmMessages.map((m) => m.body).filter((body, index, list) => list.indexOf(body) !== index);
    report.push(["burst of 12 agent triggers split across processes", `${llmMessages.length} agent replies; duplicates: ${duplicateBodies.length}`]);
    report.push(["health after burst (A)", JSON.stringify((await call(PORT_A, "/healthz")).json)]);
    report.push(["health after burst (B)", JSON.stringify((await call(PORT_B, "/healthz")).json)]);

    b.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 500));
  } else {
    report.push(["process B failure output", logB.join("").slice(-500)]);
  }

  const complaints = [...logA, ...logB].filter((line) => /SQLITE_BUSY|database is locked|"level":"error"|panic|corrupt/i.test(line));
  report.push(["storage-level complaints", complaints.length === 0 ? "none" : `${complaints.length} lines`]);
  for (const line of complaints.slice(0, 6)) report.push(["  complaint", line.trim().slice(0, 220)]);

  a.kill("SIGKILL");
} finally {
  await model.close().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 400));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [label, value] of report) console.log(`  ${label}\n      → ${value}`);
process.exit(0);
