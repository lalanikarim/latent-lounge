// Entrypoint: open storage, bootstrap identity, serve HTTP + SSE.
import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { createApp } from "./http/app.ts";
import { MessageBus } from "./http/bus.ts";
import { SessionTokens } from "./http/auth.ts";
import { ChatStore, migrate, openStoreDatabase } from "./store/index.ts";
import { createAgentRuntime } from "./agent/runtime.ts";

/** The workspace's compiled UI, when this checkout has one. */
function defaultWebDist(): string | undefined {
  const candidate = path.resolve("web/dist");
  return existsSync(path.join(candidate, "index.html")) ? candidate : undefined;
}

const config = loadConfig();

const db = openStoreDatabase({ file: path.join(config.DATA_DIR, "chat.sqlite") });
migrate(db);
const store = new ChatStore(db);
const bus = new MessageBus();

// The admin bearer token acts as this participant; created once and reused across restarts.
const adminParticipantId =
  config.ADMIN_TOKEN === undefined
    ? undefined
    : (store.listParticipants().find((p) => p.isAdmin)?.id ??
      store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id);

// Without an explicit secret, guest sessions are only valid for this process lifetime.
const sessionSecret = config.SESSION_SECRET ?? SessionTokens.generateSecret();
if (config.SESSION_SECRET === undefined) {
  console.warn("[modelchat] SESSION_SECRET unset — guest sessions end when this process exits");
}

// Agents answer messages published on the same bus the SSE stream reads from, and recover turns
// left in flight by a previous process.
const runtime = await createAgentRuntime({
  store,
  bus,
  dataDir: path.join(config.DATA_DIR, "agents"),
  memory: config.MEMORY_MAX_ENTRIES === undefined ? {} : { maxEntries: config.MEMORY_MAX_ENTRIES },
});

// Serve the compiled UI from the API origin when it has been built; otherwise run API-only and let
// the Vite dev server (or a CDN) handle the client.
const staticRoot = config.WEB_DIST ?? defaultWebDist();
const app = createApp({ store, bus, tokens: new SessionTokens(sessionSecret), config, adminParticipantId, staticRoot });

const server = serve({ fetch: app.fetch, hostname: config.HOST, port: config.PORT });
const address = server.address();
console.log(
  JSON.stringify({
    msg: "modelchat listening",
    host: config.HOST,
    port: typeof address === "object" && address ? address.port : config.PORT,
    dataDir: config.DATA_DIR,
    adminEnabled: adminParticipantId !== undefined,
    servingWebClient: staticRoot !== undefined,
  }),
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[modelchat] ${signal}: closing`);
    // Stop taking turns first, then close the socket; unfinished claims are recovered on boot.
    void runtime.stop().finally(() => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
    });
  });
}
