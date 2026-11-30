// Live smoke test against a real OpenAI-compatible endpoint (no mocks). Run:
//   MC_SMOKE_BASE_URL=http://host:port/v1 MC_SMOKE_MODEL=some-model \
//     [MC_SMOKE_KEY=secret] [MC_SMOKE_TOOL_CALLS=1] npm run smoke:live
// With MC_SMOKE_TOOL_CALLS=1 it also gives the agent its `remember` tool and checks that a fact
// the model is asked to keep actually lands in the agent's durable notes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const baseUrl = process.env.MC_SMOKE_BASE_URL;
const modelId = process.env.MC_SMOKE_MODEL;
const apiKeyRef = process.env.MC_SMOKE_KEY ? "MC_SMOKE_KEY" : undefined;
const withTool = process.env.MC_SMOKE_TOOL_CALLS === "1";
if (!baseUrl || !modelId) throw new Error("set MC_SMOKE_BASE_URL and MC_SMOKE_MODEL");

const dir = mkdtempSync(path.join(tmpdir(), "modelchat-smoke-"));
if (apiKeyRef) process.env[apiKeyRef] = process.env.MC_SMOKE_KEY;

// Same composition as production, on an ephemeral port in a throwaway data directory.
const { startServer } = await import("../src/main.ts");
const server = await startServer({
  HOST: "127.0.0.1",
  PORT: 0, // ephemeral; read back from server.port
  DATA_DIR: dir,
  LOG_LEVEL: "error",
  NODE_ENV: "development",
  ADMIN_TOKEN: "smoke-admin-token-please-ignore-1234567890",
  SESSION_SECRET: "smoke-session-secret-please-ignore-0987654321",
});
const origin = `http://127.0.0.1:${server.port}`;
const admin = { authorization: "Bearer smoke-admin-token-please-ignore-1234567890", "content-type": "application/json" };

const post = async (url, body, headers = admin) => {
  const res = await fetch(`${origin}${url}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${url} -> ${res.status}: ${text}`);
  return JSON.parse(text);
};

// 1. discover models from the real endpoint (through the server's own credential resolution)
const discoveryUrl = new URL("/models", origin);
discoveryUrl.searchParams.set("baseUrl", baseUrl);
if (apiKeyRef) discoveryUrl.searchParams.set("apiKeyRef", apiKeyRef);
const discovered = await (await fetch(discoveryUrl, { headers: admin })).json();
console.log("discovered:", JSON.stringify(discovered).slice(0, 200));

// 2. create an agent against it (with the memory tool when asked)
const agent = await post("/agents", {
  displayName: "Smoke",
  persona: "You are a terse test assistant.",
  baseUrl,
  modelId,
  ...(apiKeyRef ? { apiKeyRef } : {}),
  ...(withTool ? { toolPolicy: ["remember"] } : {}),
});
console.log("agent:", agent.participant.id, "tools:", JSON.stringify(agent.agent?.toolPolicy ?? null));

// 3. put it in a room and send a message that should provoke a tool call
const guest = await post("/sessions/guest", { displayName: "Smoke Operator" }, { "content-type": "application/json" });
const asGuest = { authorization: `Bearer ${guest.token}`, "content-type": "application/json" };
const room = await post("/rooms", { name: "smoke-room" }, asGuest);
await post(`/rooms/${room.room.id}/members`, { participantId: agent.participant.id });

// 3b. the agent authenticates as itself: issue a key, post with it, read it back as the guest
const issued = await post(`/agents/${agent.participant.id}/tokens`, { label: "smoke" });
if (!issued.token?.startsWith("mc_agent_")) throw new Error(`no agent token issued: ${JSON.stringify(issued)}`);
const asAgent = { authorization: `Bearer ${issued.token}`, "content-type": "application/json" };
const selfPost = await fetch(`${origin}/messages`, {
  method: "POST",
  headers: asAgent,
  body: JSON.stringify({ conversationId: room.room.id, body: "Speaking for myself: online and taking turns." }),
}).then(async (res) => ({ status: res.status, body: await res.json() }));
if (selfPost.status !== 201 || selfPost.body.message?.authorKind !== "llm") {
  throw new Error(`agent could not post as itself: ${selfPost.status} ${JSON.stringify(selfPost.body)}`);
}
const listed = await (await fetch(`${origin}/agents/${agent.participant.id}/tokens`, { headers: admin })).json();
if ((listed.tokens ?? []).length !== 1 || JSON.stringify(listed).includes(issued.token)) {
  throw new Error("token listing leaked the secret or lost the record");
}
const revoked = await fetch(`${origin}/agents/${agent.participant.id}/tokens/${listed.tokens[0].id}`, { method: "DELETE", headers: admin });
if (revoked.status !== 204 && revoked.status !== 200) throw new Error(`revoke failed: ${revoked.status}`);
const afterRevoke = await fetch(`${origin}/session`, { headers: asAgent });
if (afterRevoke.status !== 401) throw new Error(`revoked token still authenticates (${afterRevoke.status})`);
// Remember where the agent's own message sits: the reply poll below must find a model-generated
// message after it, not the agent's self-post (both are authorKind "llm").
const selfPostId = selfPost.body.message.id;
console.log("agent credentials: issued, posted as itself, revoked -> 401");

const fact = "My cat is named Miso and she hates baths.";
await post("/messages", { conversationId: room.room.id, body: `Please remember this for later: ${fact}` }, asGuest);

// 4. wait for the agent's reply
const deadline = Date.now() + 120_000;
let seen = [];
while (Date.now() < deadline) {
  const messages = await (await fetch(`${origin}/conversations/${room.room.id}/messages`, { headers: asGuest })).json();
  seen = messages.messages ?? [];
  if (seen.some((m) => m.authorKind === "llm" && m.id > selfPostId)) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
const reply = seen.find((m) => m.authorKind === "llm" && m.id > selfPostId);
console.log("reply:", reply ? JSON.stringify(reply.body).slice(0, 200) : "(none — agent stayed silent)");

// 5. check the durable notes the agent wrote
const memory = await (await fetch(`${origin}/agents/${agent.participant.id}/memory`, { headers: admin })).json();
console.log("notes:", JSON.stringify(memory.notes ?? null, null, 1).slice(0, 600));

// 6. recall in a different room: the note is long-term, not room-scoped
let recalled = null;
if (withTool) {
  const room2 = await post("/rooms", { name: "smoke-room-two" }, asGuest);
  await post(`/rooms/${room2.room.id}/members`, { participantId: agent.participant.id });
  await post("/messages", { conversationId: room2.room.id, body: "Quick check — what do you know about my pet?" }, asGuest);

  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    const messages = await (await fetch(`${origin}/conversations/${room2.room.id}/messages`, { headers: asGuest })).json();
    const answer = (messages.messages ?? []).find((m) => m.authorKind === "llm");
    if (answer) {
      recalled = answer.body;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log("recall in another room:", JSON.stringify(recalled ?? "(none)"));
}

server.close();
rmSync(dir, { recursive: true, force: true });
if (!reply) throw new Error("no agent reply within the timeout");
if (withTool) {
  if ((memory.notes ?? []).length === 0) throw new Error("remember tool produced no note");
  if (recalled === null || !/miso/i.test(recalled)) throw new Error("agent did not recall its own note in another room");
}
console.log(withTool ? "SMOKE OK (with memory tool)" : "SMOKE OK");
