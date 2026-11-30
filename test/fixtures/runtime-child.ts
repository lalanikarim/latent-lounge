// Crash-resume fixture. Runs the real runtime in a separate process so the test can SIGKILL it
// mid-turn and start a fresh process against the same durable state.
//
//   node test/fixtures/runtime-child.ts <chatDb> <agentsDir> <mockBaseUrl> <seed|queue|resume> [roomId] [expectedReplies]
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../../src/store/index.ts";
import { MessageBus } from "../../src/http/bus.ts";
import { createAgentRuntime } from "../../src/agent/runtime.ts";

const [chatDb, agentsDir, mockBaseUrl, mode, roomId, expectedText] = process.argv.slice(2);
if (!chatDb || !agentsDir || !mockBaseUrl || !mode) {
  console.error("usage: runtime-child.ts <chatDb> <agentsDir> <mockBaseUrl> <seed|queue|resume> [roomId] [expectedReplies]");
  process.exit(2);
}
const expectedReplies = Number(expectedText ?? 1) || 1;

const db = new DatabaseSync(chatDb);
migrate(db);
const store = new ChatStore(db);
const bus = new MessageBus();

const runtime = await createAgentRuntime({
  store,
  bus,
  dataDir: agentsDir,
  autoTrigger: true,
  settings: { retry: { enabled: false } },
});

if (mode === "seed" || mode === "queue") {
  const agent = store.listAgents()[0];
  const human = store.listParticipants().find((p) => p.kind === "human");
  if (!agent || !human || !roomId) {
    console.error("fixture: missing seed data");
    process.exit(2);
  }

  if (mode === "seed") {
    // Start a turn and do not await it: the parent kills us while the model call is in flight.
    const trigger = store.postMessage({ conversationId: roomId, authorId: human.id, body: "crash me mid-turn" });
    void runtime.runTurn(agent.participantId, trigger);
  } else {
    // The accept path, exactly as POST /messages drives it: write, publish, and let autoTrigger decide
    // who answers. Only the first turn can be running when the parent kills us — the rest wait in the
    // runtime's memory queue, which is precisely what used to lose them.
    for (let i = 0; i < expectedReplies; i += 1) {
      const trigger = store.postMessage({ conversationId: roomId, authorId: human.id, body: `queued ${i + 1}` });
      bus.publish(trigger);
    }
  }

  // Only announce readiness once every owed reply is on disk, so the parent's kill lands with the
  // turns still queued. If claims were opened at turn start instead of at accept, this never settles.
  while (store.pendingAgentReplies().length < expectedReplies) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  console.log("TRIGGERED");
} else {
  // Startup recovery inside createAgentRuntime re-runs whatever the killed process left owing.
  // Report the outcome so the parent can wait on a single marker instead of racing the database.
  const deadline = Date.now() + 60_000;
  let recovered = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const answered = roomId ? store.listMessages(roomId).filter((m) => m.authorKind === "llm").length : 0;
    if (roomId && answered >= expectedReplies && store.pendingAgentReplies().length === 0) {
      recovered = true;
      break;
    }
  }
  console.log(recovered ? "RECOVERED" : "STUCK");
}

// Exit immediately on signal: the parent only needs the durable effects, not a clean close.
await new Promise<void>((resolve) => {
  process.on("SIGTERM", () => resolve());
  process.on("SIGINT", () => resolve());
});
process.exit(0);
