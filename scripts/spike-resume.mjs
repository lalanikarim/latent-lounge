// Phase 7.5 spike instrument: how complete is crash-resume for agent turns in ONE process?
//
// Latent Lounge promises exactly-once replies and durable resume (SPEC §4). This measures what actually
// survives a SIGKILL between "message accepted" and "agent replied": queue several slow turns, kill the
// process mid-flight, restart it, and count how many of the queued turns eventually run — and whether any
// runs twice.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockOpenAI } from "../test/support/mock-openai.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8861;
const ADMIN = "resume-spike-admin-token";
const dataDir = mkdtempSync(path.join(tmpdir(), "lounge-resume-"));
const TRIGGERS = Number(process.env.TRIGGERS ?? 4);

function start(sink) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "src/main.ts")], {
    cwd: ROOT,
    env: {
      ...process.env, SESSION_SECRET: "resume-spike-shared-secret", PORT: String(PORT), HOST: "127.0.0.1",
      DATA_DIR: dataDir, LOG_LEVEL: "info", ADMIN_TOKEN: ADMIN, RATE_LIMIT_MESSAGES_PER_MINUTE: "10000", RATE_LIMIT_WRITES_PER_MINUTE: "10000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => sink.push(String(chunk)));
  child.stderr.on("data", (chunk) => sink.push(String(chunk)));
  return child;
}

async function waitUp(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

const call = async (p, init = {}) => {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, init);
  const text = await res.text();
  return { status: res.status, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
};

const report = [];
const sink = [];
// Replies slower than the kill interval, so turns are genuinely in flight when the process dies.
const model = await startMockOpenAI("agent reply");

try {
  let server = start(sink);
  if (!(await waitUp())) throw new Error("server never came up: " + sink.join("").slice(0, 400));

  const adminHeaders = { "content-type": "application/json", authorization: `Bearer ${ADMIN}` };
  const organiser = (await call("/sessions/guest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName: "organiser" }) })).json;
  const room = (await call("/rooms", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ name: "resume" }) })).json;
  const agent = (await call("/agents", { method: "POST", headers: adminHeaders, body: JSON.stringify({ displayName: "Nova", persona: "Terse.", baseUrl: model.baseUrl, modelId: "mock-model" }) })).json;
  await call(`/rooms/${room.room.id}/members`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ participantId: agent.participant.id }) });

  const readReplies = async () => {
    const page = await call(`/conversations/${room.room.id}/messages?limit=500`, { headers: { cookie: `mc_session=${organiser.token}` } });
    return ((page.json.messages ?? []).filter((m) => m.authorKind === "llm")).map((m) => m.body);
  };

  for (let i = 0; i < TRIGGERS; i += 1) model.enqueue({ content: `answer ${i + 1}`, delayMs: 3000 });
  for (let i = 0; i < TRIGGERS; i += 1) {
    await call("/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ conversationId: room.room.id, body: `trigger ${i + 1}` }) });
  }

  // Let one turn finish, then kill while the rest are queued or in flight.
  await new Promise((resolve) => setTimeout(resolve, 3500));
  const beforeKill = await readReplies();
  const pendingBeforeKill = (await call("/healthz")).json.pendingTurns;
  report.push(["replies before the kill", `${beforeKill.length} of ${TRIGGERS}`]);
  report.push(["pending turns at the moment of the kill", pendingBeforeKill]);

  server.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 600));
  server = start(sink);
  if (!(await waitUp())) throw new Error("restart failed: " + sink.join("").slice(-400));

  // Watch for the queue to drain (or stop draining).
  let replies = [];
  let stableRounds = 0;
  for (let round = 0; round < 24 && stableRounds < 6; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const now = await readReplies();
    stableRounds = now.length === replies.length ? stableRounds + 1 : 0;
    replies = now;
  }

  report.push(["replies after restart and quiet period", `${replies.length} of ${TRIGGERS}`]);
  report.push(["reply bodies", JSON.stringify(replies)]);
  report.push(["pending turns after restart", (await call("/healthz")).json.pendingTurns]);
  // What the model was actually asked, in order. If a trigger never reached the endpoint it was dropped,
  // not folded into another turn — the two look identical from the transcript alone.
  const askedFor = model.requests.map((request) => {
    const messages = Array.isArray(request.body.messages) ? request.body.messages : [];
    const last = String(messages.at(-1)?.content ?? "").slice(0, 400);
    return (last.match(/trigger \d+/g) ?? ["<none>"]).join(",");
  });
  report.push(["model calls made", `${model.requests.length}`]);
  report.push(["triggers present in each model call", JSON.stringify(askedFor)]);

  const duplicates = replies.filter((body, index) => replies.indexOf(body) !== index);
  report.push(["exactly-once check", duplicates.length === 0 ? "no duplicate replies" : `DUPLICATES: ${JSON.stringify(duplicates)}`]);

  server.kill("SIGKILL");
} finally {
  await model.close().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 400));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [label, value] of report) console.log(`  ${label}\n      → ${value}`);
process.exit(0);
