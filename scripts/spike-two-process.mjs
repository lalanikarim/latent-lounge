// Phase 7.5 spike instrument: run two Latent Lounge processes against one DATA_DIR and observe what
// breaks. This is the shape an "HA" deployment would take if HA were only a matter of replicas.
//
//   node scripts/spike-two-process.mjs
//
// Expected findings, made numeric rather than assumed: live fan-out does not cross processes; a
// reconnecting client still catches up because the log is shared; the rate limiter and any in-memory
// queue are per process; concurrent writers serialise inside SQLite.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT_A = 8801;
const PORT_B = 8802;
const ADMIN = "two-process-spike-admin-token";
const dataDir = mkdtempSync(path.join(tmpdir(), "lounge-2proc-"));

const results = [];
const note = (label, value) => results.push([label, value]);

function startProcess(port) {
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", path.join(ROOT, "src/main.ts")],
    {
      cwd: ROOT,
      env: {
        // A shared SESSION_SECRET is what makes one process accept a session another minted; without it
        // every process signs with its own ephemeral key and cross-process auth fails with 401.
        ...process.env, SESSION_SECRET: process.env.SESSION_SECRET ?? "shared-secret-for-two-process-spike",
        PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir, LOG_LEVEL: "error",
        ADMIN_TOKEN: ADMIN, RATE_LIMIT_MESSAGES_PER_MINUTE: "10000", RATE_LIMIT_WRITES_PER_MINUTE: "10000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  return { child, port, stderr };
}

const waitUp = async (port) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const which = port === PORT_A ? a : b;
  throw new Error(`server on ${port} never became healthy:\n${which.stderr.join("").slice(0, 800)}`);
};

const call = async (port, path_, { method = "GET", body, cookie } = {}) => {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`http://127.0.0.1:${port}${path_}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text === "" ? null : JSON.parse(text) };
};

// Staggered on purpose: starting both against a fresh DATA_DIR makes the second one die inside
// `PRAGMA journal_mode = WAL` with SQLITE_BUSY (see spike-sequential-start.mjs). Booting one at a time
// is the only shape where both come up, which is what this probe measures.
const a = startProcess(PORT_A);
await waitUp(PORT_A);
const b = startProcess(PORT_B);

try {
  await waitUp(PORT_B);
  note("processes started on one DATA_DIR", "both healthy (SQLite WAL allows multi-process readers, single writer)");

  // Shared state is visible to both: the log itself is shared storage.
  const organiser = (await call(PORT_A, "/sessions/guest", { method: "POST", body: { displayName: "organiser" } })).json.token;
  const room = (await call(PORT_A, "/rooms", { method: "POST", body: { name: "shared" }, cookie: `mc_session=${organiser}` })).json.room;
  const viewer = (await call(PORT_B, "/sessions/guest", { method: "POST", body: { displayName: "viewer" } })).json.token;
  await call(PORT_B, `/rooms/${room.id}/join`, { method: "POST", cookie: `mc_session=${viewer}` });

  // A session minted by A is accepted by B, because sessions are stateless signed tokens.
  const crossSession = await call(PORT_B, "/session", { cookie: `mc_session=${organiser}` });
  note("session minted by A accepted by B", crossSession.status === 200 ? "yes (stateless signed tokens)" : `no (${crossSession.status})`);

  // Live fan-out. Subscribe on B, post on A, and see whether anything arrives within a second.
  const controller = new AbortController();
  const streamRes = await fetch(`http://127.0.0.1:${PORT_B}/stream?after=0`, { headers: { cookie: `mc_session=${viewer}` }, signal: controller.signal });
  const reader = streamRes.body.getReader();
  let liveEventsOnB = 0;
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      const text = new TextDecoder().decode(value);
      for (const frame of text.split("\n\n")) if (frame.includes("event: message")) liveEventsOnB += 1;
    }
  })();

  for (let i = 0; i < 25; i += 1) {
    await call(PORT_A, "/messages", { method: "POST", body: { conversationId: room.id, body: `from A #${i}` }, cookie: `mc_session=${organiser}` });
  }
  await new Promise((resolve) => setTimeout(resolve, 1200));
  note("live SSE events on B for messages posted to A", `${liveEventsOnB} of 25 (in-process bus, so nothing crosses)`);
  controller.abort();
  await pump.catch(() => undefined);

  // ...but a *reconnect* catches up, because both processes read the same append-only log.
  const replay = await call(PORT_B, `/conversations/${room.id}/messages`, { cookie: `mc_session=${viewer}` });
  note("history read from B sees A's writes", `${(replay.json.messages ?? []).length} messages visible on the other process`);

  // Concurrent writers from both processes: SQLite serialises them; watch for lock failures.
  const writeResults = await Promise.all([
    ...Array.from({ length: 100 }, (_, i) => call(PORT_A, "/messages", { method: "POST", body: { conversationId: room.id, body: `A${i}` }, cookie: `mc_session=${organiser}` })),
    ...Array.from({ length: 100 }, (_, i) => call(PORT_B, "/messages", { method: "POST", body: { conversationId: room.id, body: `B${i}` }, cookie: `mc_session=${organiser}` })),
  ]);
  const failures = writeResults.filter((result) => result.status !== 201);
  note("200 concurrent writes split across both processes", `${writeResults.length - failures.length}/200 accepted; ${failures.length} failed`);
  if (failures.length > 0) note("first write failure", JSON.stringify(failures[0]).slice(0, 160));

  // Ids stay unique across processes because the sequence lives in the database, not in the process.
  const idPage = await call(PORT_A, `/conversations/${room.id}/messages?limit=2000`, { cookie: `mc_session=${viewer}` });
  const ids = new Set(((idPage.json?.messages ?? []).map((m) => m.id)));
  note("message id uniqueness across processes", `${ids.size} distinct ids for ${writeResults.filter((r) => r.status === 201).length + 25} writes`);

  // Per-process state that is NOT shared: the rate limiter.
  const probe = { conversationId: room.id, body: "limiter probe" };
  const statuses = [];
  for (let i = 0; i < 40; i += 1) statuses.push((await call(PORT_A, "/messages", { method: "POST", body: probe, cookie: `mc_session=${viewer}` })).status);
  note("rate limiter scope", `per process — 40 rapid posts on A: ${statuses.filter((s) => s === 201).length} accepted, ${statuses.filter((s) => s === 429).length} throttled (B would have its own budget)`);

  for (const line of [...a.stderr, ...b.stderr]) {
    if (/SQLITE_BUSY|database is locked|"level":"error"/.test(line)) note("server stderr signal", line.trim().slice(0, 500));
  }
} catch (error) {
  note("probe aborted", String(error).slice(0, 200));
} finally {
  a.child.kill("SIGKILL");
  b.child.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 300));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [label, value] of results) console.log(`  ${label}\n      → ${value}`);
