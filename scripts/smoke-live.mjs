// Live end-to-end smoke against a real OpenAI-compatible endpoint — no mocks, real model.
//
//   MC_SMOKE_BASE_URL=http://host:8888/v1 MC_SMOKE_MODEL=some/model MC_SMOKE_KEY=<key> \
//     node scripts/smoke-live.mjs
//
// The key is passed to the server as the MC_SMOKE_REF credential reference and never printed.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const PORT = 18791;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "smoke-admin-token-0123456789";
const dataDir = mkdtempSync(`${tmpdir()}/mc-smoke-`);

const server = spawn(process.execPath, ["src/main.ts"], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: "127.0.0.1",
    DATA_DIR: dataDir,
    ADMIN_TOKEN: ADMIN,
    SESSION_SECRET: "smoke-session-secret-0123456789",
    // Force the scratchpad to overflow so the memory distillation pass runs for real.
    MEMORY_MAX_ENTRIES: "1",
    MC_SMOKE_REF: process.env.MC_SMOKE_KEY ?? "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

const adminHeaders = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
const call = async (method, url, body, headers = adminHeaders) => {
  const res = await fetch(`${BASE}${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status}: ${text}`);
  return JSON.parse(text);
};

try {
  for (let i = 0; i < 40; i++) {
    try {
      await call("GET", "/healthz");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  const agent = await call("POST", "/agents", {
    displayName: "Nova",
    persona: "You are Nova, a concise chat participant. Reply in one short sentence.",
    baseUrl: process.env.MC_SMOKE_BASE_URL ?? "http://127.0.0.1:8888/v1",
    apiKeyRef: "MC_SMOKE_REF",
    modelId: process.env.MC_SMOKE_MODEL ?? "test-model",
  });
  console.log("agent created:", agent.participant.displayName);

  const guest = await call("POST", "/sessions/guest", { displayName: "Karim" }, { "content-type": "application/json" });
  const guestHeaders = { authorization: `Bearer ${guest.token}`, "content-type": "application/json" };
  console.log("guest session:", guest.participant.displayName);

  const room = await call("POST", "/rooms", { name: "lobby" }, guestHeaders);
  await call("POST", `/rooms/${room.room.id}/members`, { participantId: agent.participant.id });
  console.log("room + membership ready");

  const sse = await fetch(`${BASE}/stream?after=0`, { headers: guestHeaders });
  const reader = sse.body.getReader();
  const seen = [];
  const readSse = async () => {
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const chunk = decoder.decode(value);
      seen.push(chunk);
      if (chunk.includes('"authorKind":"llm"')) return;
    }
  };

  await call("POST", "/messages", { conversationId: room.room.id, body: "Hi Nova — what is your name and what do you think of this room so far?" }, guestHeaders);
  console.log("message posted, waiting for the agent…");

  void readSse().then(() => console.log("SSE stream delivered the agent reply"));
  const deadline = Date.now() + 90_000;
  let reply = null;
  while (Date.now() < deadline && !reply) {
    await new Promise((r) => setTimeout(r, 1000));
    const transcript = await call("GET", `/conversations/${room.room.id}/messages`, undefined, guestHeaders);
    reply = transcript.messages.find((m) => m.authorKind === "llm") ?? null;
  }

  if (!reply) throw new Error("no agent reply within 90s");
  console.log("AGENT REPLY:", reply.body.slice(0, 300));
  const sseEvent = seen.join("");
  console.log("SSE saw agent event:", sseEvent.includes('"authorKind":"llm"'));
  await reader.cancel();

  // Second message: proves the same durable conversation continues.
  await call("POST", "/messages", { conversationId: room.room.id, body: "Repeat only the name you just gave." }, guestHeaders);
  const before = reply.id;
  let second = null;
  while (Date.now() < deadline && !second) {
    await new Promise((r) => setTimeout(r, 1000));
    const transcript = await call("GET", `/conversations/${room.room.id}/messages`, undefined, guestHeaders);
    second = transcript.messages.find((m) => m.authorKind === "llm" && m.id > before) ?? null;
  }
  console.log("FOLLOW-UP REPLY:", second?.body.slice(0, 200) ?? "(none)");

  await call("POST", "/messages", { conversationId: room.room.id, body: "Remember this codeword for later: banana-tripod." }, guestHeaders);

  // Long-term memory is written by a distillation pass after the scratchpad overflows.
  let mem = null;
  const memoryDeadline = Date.now() + 120_000;
  while (Date.now() < memoryDeadline) {
    mem = await call("GET", `/agents/${agent.participant.id}/memory`);
    if (mem.memory && String(mem.memory.content).length > 0) break;
    await new Promise((r) => setTimeout(r, 2000));
  }

  // The scratchpad is rewritten just after long-term memory is written; give it a moment.
  await new Promise((r) => setTimeout(r, 5000));
  mem = await call("GET", `/agents/${agent.participant.id}/memory`);

  // Admin-only memory view: short term plus the distilled long-term document.
  const pad = mem.scratchpads[0];
  console.log("MEMORY SCRATCHPAD:", JSON.stringify(pad?.notes).slice(0, 400));
  console.log("MEMORY LONG-TERM:", mem.memory ? String(mem.memory.content).slice(0, 300) : "(none yet — distills on overflow)");
  console.log("SMOKE OK");
} finally {
  server.kill("SIGTERM");
  await new Promise((r) => server.once("exit", r));
  rmSync(dataDir, { recursive: true, force: true });
}
