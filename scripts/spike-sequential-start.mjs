// Phase 7.5 spike instrument: is two-process-on-one-DATA_DIR a startup race or a structural wall?
//
// The first probe started both processes simultaneously and the second died on
// `PRAGMA journal_mode = WAL` → SQLITE_BUSY. This one starts them one at a time, with the first idle,
// to find out whether the collision is only about *when* the pragma runs.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN = "sequential-spike-admin-token";
const dataDir = mkdtempSync(path.join(tmpdir(), "modelchat-seq-"));

function start(port) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "src/main.ts")], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir, LOG_LEVEL: "error", ADMIN_TOKEN: ADMIN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, output, exited };
}

async function waitUp(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return true;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

const report = [];
const spawned = [];
function track(handle) {
  spawned.push(handle);
  return handle;
}
try {
  const first = track(start(8811));
  const firstUp = await waitUp(8811);
  report.push(["process A on a fresh DATA_DIR", firstUp ? "started" : `did not start: ${first.output.join("").slice(0, 200)}`]);

  // Give A time to settle so it is not mid-migration, then try B against the same directory.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const second = track(start(8812));
  const secondUp = await waitUp(8812, 6000);
  if (secondUp) {
    report.push(["process B while A is idle", "started — WAL mode is persistent, so the pragma was a no-op"]);
  } else {
    const text = second.output.join("");
    report.push([
      "process B while A is idle",
      /database is locked/.test(text)
        ? "crashed: `PRAGMA journal_mode = WAL` hits SQLITE_BUSY while another connection holds the database"
        : `did not start: ${text.slice(0, 240)}`,
    ]);
  }

  // And under write load, which is when a second process would actually be wanted.
  if (secondUp) second.child.kill("SIGKILL");
  const organiser = await (await fetch("http://127.0.0.1:8811/sessions/guest", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ displayName: "organiser" }),
  })).json();
  const room = await (await fetch("http://127.0.0.1:8811/rooms", {
    method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` }, body: JSON.stringify({ name: "busy" }),
  })).json();
  const load = (async () => {
    for (let i = 0; i < 400; i += 1) {
      await fetch("http://127.0.0.1:8811/messages", {
        method: "POST", headers: { "content-type": "application/json", cookie: `mc_session=${organiser.token}` },
        body: JSON.stringify({ conversationId: room.room.id, body: `load ${i} ${"x".repeat(400)}` }),
      }).catch(() => undefined);
    }
  })();

  const third = track(start(8813));
  const thirdUp = await waitUp(8813, 6000);
  report.push(["process C while A is under write load", thirdUp ? "started" : "crashed or never healthy (expected: SQLITE_BUSY on the pragma)"]);
  third.child.kill("SIGKILL");
  await load;

  // Does a *reader* process need WAL mode at all? Open the same file read-only from a second connection.
  const { DatabaseSync } = await import("node:sqlite");
  try {
    const other = new DatabaseSync(path.join(dataDir, "chat.sqlite"));
    const count = other.prepare("SELECT count(*) AS n FROM messages").get();
    report.push(["separate connection reading the live file", `works — ${Number(count.n)} messages visible (WAL allows concurrent readers)`]);
    other.close();
  } catch (error) {
    report.push(["separate connection reading the live file", `failed: ${String(error).slice(0, 160)}`]);
  }

  report.push(["wal file present next to the database", existsSync(path.join(dataDir, "chat.sqlite-wal")) ? "yes" : "no"]);
} finally {
  for (const handle of spawned) handle.child.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 400));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [label, value] of report) console.log(`  ${label}\n      → ${value}`);
process.exit(0);
