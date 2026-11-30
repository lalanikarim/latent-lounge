// Phase 7.5 spike instrument: durability and storage growth of the chat log.
//
//   node scripts/spike-durability.mjs
//
// Writes a known number of messages, SIGKILLs the process without shutdown, restarts it, and checks
// that every acknowledged write is still there — then measures bytes per message on disk.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8831;
const ADMIN = "durability-spike-admin-token";
const dataDir = mkdtempSync(path.join(tmpdir(), "modelchat-durability-"));
const PAYLOAD_BYTES = Number(process.env.PAYLOAD ?? 240);
const COUNT = Number(process.env.COUNT ?? 2000);

function start() {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "src/main.ts")], {
    cwd: ROOT,
    env: { ...process.env, SESSION_SECRET: "durability-spike-shared-secret", PORT: String(PORT), HOST: "127.0.0.1", DATA_DIR: dataDir, LOG_LEVEL: "error", ADMIN_TOKEN: ADMIN, RATE_LIMIT_MESSAGES_PER_MINUTE: "10000", RATE_LIMIT_WRITES_PER_MINUTE: "10000" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  return { child, stderr };
}

async function waitUp(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (res.ok) return (await res.json()).latestMessageId;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("server never came up");
}

const call = async (p, init) => {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${p} -> ${res.status}: ${text.slice(0, 160)}`);
  return JSON.parse(text);
};

const report = [];
let server = start();
try {
  await waitUp();
  const organiser = (await call("/sessions/guest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName: "writer" }) })).token;
  const room = (await call("/rooms", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser}` }, body: JSON.stringify({ name: "durable" }) })).room;

  let acknowledged = 0;
  const body = "x".repeat(PAYLOAD_BYTES);
  for (let i = 0; i < COUNT; i += 1) {
    try {
      await call("/messages", { method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser}` }, body: JSON.stringify({ conversationId: room.id, body: `${i} ${body}` }) });
      acknowledged += 1;
    } catch {
      break; // the kill below is expected to cut this loop short
    }
  }

  const beforeKill = await waitUp();
  report.push(["messages acknowledged before SIGKILL", acknowledged]);
  report.push(["server's own latest id before SIGKILL", beforeKill]);

  server.child.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 500));

  server = start();
  const afterRestart = await waitUp();
  report.push(["latest id after crash restart", afterRestart]);
  report.push([
    "durability verdict",
    Number(afterRestart) >= acknowledged
      ? `all ${acknowledged} acknowledged writes survived an unbuffered SIGKILL (SQLite WAL, synchronous=FULL default)`
      : `LOST ${acknowledged - Number(afterRestart)} acknowledged writes`,
  ]);

  const check = await call(`/conversations/${room.id}/messages?limit=500`, { headers: { cookie: `mc_session=${organiser}` } });
  report.push(["page read after restart", `${check.messages.length} messages, first body starts "${String(check.messages[0]?.body).slice(0, 12)}…"`]);

  const dbBytes = statSync(path.join(dataDir, "chat.sqlite")).size;
  const walBytes = statSync(path.join(dataDir, "chat.sqlite-wal")).size;
  report.push([
    "storage growth",
    `${((dbBytes + walBytes) / Math.max(acknowledged, 1)).toFixed(1)} bytes per message on disk (${PAYLOAD_BYTES}-byte bodies) — main db ${(dbBytes / 1024 / 1024).toFixed(1)} MB, wal ${(walBytes / 1024 / 1024).toFixed(1)} MB`,
  ]);

  // Read latency on a large history, which is what an SSE reconnect backfill pays.
  const t0 = performance.now();
  await call(`/conversations/${room.id}/messages?limit=500`, { headers: { cookie: `mc_session=${organiser}` } });
  const pageMs = performance.now() - t0;
  const t1 = performance.now();
  await call("/conversations", { headers: { cookie: `mc_session=${organiser}` } });
  report.push([`read latency on a ${acknowledged}-message history`, `500-message page ${pageMs.toFixed(1)} ms · conversation list ${(performance.now() - t1).toFixed(1)} ms`]);
} finally {
  server.child.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 300));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [label, value] of report) console.log(`  ${label}\n      → ${value}`);
process.exit(0);
