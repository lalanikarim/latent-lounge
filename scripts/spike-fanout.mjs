// Phase 7.5 spike instrument: what does one SSE subscriber cost, per published message?
//
// Runs the app in-process with K open streams and M posted messages, counting the store queries and
// serialised bytes attributable to fan-out. Also probes the stalled-consumer case: a client that stops
// reading must not be able to starve the others or grow memory without bound.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatStore, migrate } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { loadConfig } from "../src/config.ts";

const SUBSCRIBERS = Number(process.env.SUBS ?? 50);
const MESSAGES = Number(process.env.MESSAGES ?? 200);
const STALL_ONE = process.env.STALL === "true";

const dir = mkdtempSync(path.join(tmpdir(), "modelchat-fanout-"));
const db = new DatabaseSync(path.join(dir, "chat.sqlite"));
migrate(db);
const store = new ChatStore(db);
const bus = new MessageBus();
const config = loadConfig({
  HOST: "127.0.0.1", PORT: "0", DATA_DIR: dir, LOG_LEVEL: "error", NODE_ENV: "test",
  ADMIN_TOKEN: "fanout-spike-admin-token-1", RATE_LIMIT_MESSAGES_PER_MINUTE: "10000", RATE_LIMIT_WRITES_PER_MINUTE: "10000",
});
const app = createApp({ store, bus, tokens: new SessionTokens("fanout-spike-secret-0123456789"), config, adminParticipantId: store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id });

// Instrumentation: count the membership checks fan-out performs.
let isMemberCalls = 0;
const originalIsMember = store.isMember.bind(store);
store.isMember = (participantId, conversationId) => {
  isMemberCalls += 1;
  return originalIsMember(participantId, conversationId);
};

async function post(path_, init = {}) {
  const withCookie = init.cookie === undefined ? init : { ...init, headers: { ...(init.headers ?? {}), cookie: init.cookie }, cookie: undefined };
  const res = await app.request(path_, withCookie);
  if (!res.ok) throw new Error(`${path_} -> ${res.status}: ${await res.text()}`);
  return res.json();
}
const json = { "content-type": "application/json" };

const organiser = (await post("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: "organiser" }) })).token;
const room = (await post("/rooms", { method: "POST", headers: { ...json, cookie: `mc_session=${organiser}` }, body: JSON.stringify({ name: "fanout" }) })).room;

const cookies = [];
for (let i = 0; i < SUBSCRIBERS; i += 1) {
  const token = (await post("/sessions/guest", { method: "POST", headers: json, body: JSON.stringify({ displayName: `sub-${i}` }) })).token;
  await post(`/rooms/${room.id}/join`, { method: "POST", cookie: `mc_session=${token}` });
  cookies.push(`mc_session=${token}`);
}

// Open the streams. The stalled one never reads from its body.
const readers = [];
let stalledIndex = -1;
for (const [index, cookie] of cookies.entries()) {
  const res = await app.request("/stream?after=0", { headers: { cookie } });
  const reader = res.body.getReader();
  if (STALL_ONE && index === 0) {
    stalledIndex = 0;
    continue; // hold the connection, read nothing
  }
  readers.push(reader);
}

// Drain readers concurrently so enqueue cost is measured, not flow-control stalls.
let drainedEvents = 0;
for (const reader of readers) {
  void (async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
      drainedEvents += 1;
    }
  })();
}

const bodyOf = (text) => ({ conversationId: room.id, body: text });
await post("/messages", { method: "POST", headers: { ...json, cookie: `mc_session=${organiser}` }, body: JSON.stringify(bodyOf("warmup")) });

const beforeIsMember = isMemberCalls;
const heapBefore = process.memoryUsage().heapUsed;
const t0 = performance.now();
for (let i = 0; i < MESSAGES; i += 1) {
  await post("/messages", { method: "POST", headers: { ...json, cookie: `mc_session=${organiser}` }, body: JSON.stringify(bodyOf(`message ${i} payload`)) });
}
const writeMs = performance.now() - t0;

// Let the drain loop consume what was enqueued, then cut every stream and exit explicitly: an open SSE
// connection keeps its heartbeat timer alive, which would hold the process open forever.
await new Promise((resolve) => setTimeout(resolve, 300));
for (const reader of readers) void reader.cancel().catch(() => undefined);

const fanOutIsMember = isMemberCalls - beforeIsMember;
console.log(`${SUBSCRIBERS} subscribers × ${MESSAGES} messages`);
console.log(`  writes            : ${writeMs.toFixed(0)} ms (${Math.round(MESSAGES / (writeMs / 1000))} msg/s)`);
console.log(`  isMember() calls  : ${fanOutIsMember} total, ${(fanOutIsMember / MESSAGES).toFixed(1)} per published message`);
console.log(`  heap delta        : ${((process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024).toFixed(1)} MB`);
if (stalledIndex >= 0) {
  console.log(`  stalled consumer  : 1 of ${SUBSCRIBERS} never read; events drained by readers that did: ${drainedEvents}`);
}

process.exit(0);
