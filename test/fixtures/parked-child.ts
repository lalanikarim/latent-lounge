// Crash fixture for approval gates. Runs the real runtime, starts a turn whose tool call parks
// waiting for a decision, and announces PARKED so the parent can SIGKILL at that exact moment.
//
//   node test/fixtures/parked-child.ts <chatDb> <agentsDir> <mockBaseUrl> <roomId>
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../../src/store/index.ts";
import { MessageBus } from "../../src/http/bus.ts";
import { createAgentRuntime } from "../../src/agent/runtime.ts";

const [chatDb, agentsDir, mockBaseUrl, roomId] = process.argv.slice(2);
if (!chatDb || !agentsDir || !mockBaseUrl || !roomId) {
  console.error("usage: parked-child.ts <chatDb> <agentsDir> <mockBaseUrl> <roomId>");
  process.exit(2);
}

const db = new DatabaseSync(chatDb);
migrate(db);
const store = new ChatStore(db);

const runtime = await createAgentRuntime({
  store,
  bus: new MessageBus(),
  dataDir: agentsDir,
  autoTrigger: false,
  settings: { retry: { enabled: false } },
  approvals: { requireFor: ["remember"], timeoutMs: 10 * 60_000 },
});

const agent = store.listAgents()[0];
const human = store.listParticipants().find((p) => p.kind === "human");
const room = store.getConversation(roomId);
if (!agent || !human || !room) {
  console.error("fixture: missing seed data");
  process.exit(2);
}

// Deliberately not awaited: the turn stays in flight while the tool call parks.
void runtime.runTurn(agent.participantId, store.postMessage({ conversationId: room.id, authorId: human.id, body: "remember the ship day" }));

const deadline = Date.now() + 30_000;
let parked = false;
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (store.listToolCalls({ state: "pending" }).length > 0) {
    parked = true;
    break;
  }
}
console.log(parked ? "PARKED" : "NEVER_PARKED");

// Stay alive until killed; the parent only needs the durable effects.
await new Promise<void>((resolve) => {
  process.on("SIGTERM", () => resolve());
  process.on("SIGINT", () => resolve());
});
process.exit(0);
