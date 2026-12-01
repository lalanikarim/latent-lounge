// Entrypoint: open storage, bootstrap identity, serve HTTP + SSE. Exported as a function so the
// smoke script (and tests) can start the exact production composition on an ephemeral port.
import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import type { ServerType } from "@hono/node-server";
import { approvalRequiredTools, loadConfig, type Config } from "./config.ts";
import { createApp } from "./http/app.ts";
import { MessageBus } from "./http/bus.ts";
import { BlobStore, DEFAULT_BLOB_LIMITS } from "./http/blobs.ts";
import { SessionTokens } from "./http/auth.ts";
import { ChatStore, migrate, openStoreDatabase } from "./store/index.ts";
import { createAgentRuntime, type AgentRuntime } from "./agent/runtime.ts";
import { installShutdownHandlers } from "./shutdown.ts";

export type RunningServer = {
  port: number;
  store: ChatStore;
  runtime: AgentRuntime;
  close(): Promise<void>;
};

/** The workspace's compiled UI, when this checkout has one. */
function defaultWebDist(): string | undefined {
  const candidate = path.resolve("web/dist");
  return existsSync(path.join(candidate, "index.html")) ? candidate : undefined;
}

export async function startServer(overrides: Partial<Config> = {}): Promise<RunningServer> {
  const config: Config = { ...loadConfig(), ...overrides };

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
    console.warn("[latent-lounge] SESSION_SECRET unset — guest sessions end when this process exits");
  }

  // Agents answer messages published on the same bus the SSE stream reads from, and recover turns
  // left in flight by a previous process.
  const runtime = await createAgentRuntime({
    store,
    bus,
    dataDir: path.join(config.DATA_DIR, "agents"),
    memory: config.MEMORY_MAX_ENTRIES === undefined ? {} : { maxEntries: config.MEMORY_MAX_ENTRIES },
    approvals: { requireFor: approvalRequiredTools(config), timeoutMs: config.APPROVAL_TIMEOUT_MINUTES * 60_000 },
    fetch: {
      timeoutMs: config.FETCH_TIMEOUT_MS,
      maxBytes: config.FETCH_MAX_BYTES,
      maxChars: config.FETCH_MAX_CHARS,
      maxRedirects: config.FETCH_MAX_REDIRECTS,
      allowPrivateNetwork: config.FETCH_ALLOW_PRIVATE_NETWORK,
    },
    maxAgentReplyChain: config.AGENTS_MAX_REPLY_CHAIN,
    agentOnlyMessagesPerHour: config.AGENTS_AGENT_ONLY_MESSAGES_PER_HOUR,
    initiatedMessagesPerHour: config.AGENTS_INITIATED_MESSAGES_PER_HOUR,
  });

  // Serve the compiled UI from the API origin when it has been built; otherwise run API-only and
  // let the Vite dev server (or a CDN) handle the client.
  const staticRoot = config.WEB_DIST ?? defaultWebDist();
  // Attachments live beside the database so one DATA_DIR is the whole backup unit.
  const blobs = new BlobStore(path.join(config.DATA_DIR, "blobs"), {
    maxBytes: config.ATTACHMENT_MAX_BYTES,
    allowedTypes: DEFAULT_BLOB_LIMITS.allowedTypes,
  });
  const app = createApp({
    store,
    bus,
    blobs,
    tokens: new SessionTokens(sessionSecret),
    config,
    adminParticipantId,
    staticRoot,
    // Deciding an approval is a durable signal into the agent harness; the HTTP layer gets this one
    // capability rather than the runtime itself.
    approvals: {
      deliver: (taskId, allow, note) => runtime.deliverApproval({ taskId, allow, note }),
    },
    // Same shape as approvals: the HTTP layer gets the three operations it needs, not the runtime.
    agentControl: {
      pause: (agentId) => runtime.pauseAgent(agentId),
      resume: (agentId) => runtime.resumeAgent(agentId),
      stop: (agentId) => runtime.stopAgent(agentId),
    },
  });

  const server: ServerType = serve({ fetch: app.fetch, hostname: config.HOST, port: config.PORT });
  // `serve` binds asynchronously; wait so an ephemeral port (0) is known before we report it.
  const httpServer = server as unknown as HttpServer;
  await new Promise<void>((resolve) => {
    if (httpServer.listening) resolve();
    else httpServer.once("listening", () => resolve());
  });
  const port = (httpServer.address() as AddressInfo).port;

  console.log(
    JSON.stringify({
      msg: "latent lounge listening",
      host: config.HOST,
      port,
      dataDir: config.DATA_DIR,
      adminEnabled: adminParticipantId !== undefined,
      servingWebClient: staticRoot !== undefined,
    }),
  );

  const close = async (): Promise<void> => {
    // Stop taking turns first, then close the socket; unfinished claims are recovered on next boot.
    await runtime.stop();
    await new Promise<void>((resolve) => {
      // `close` stops accepting connections and then waits for the ones already open to end — which, with
      // SSE, is never: a stream stays open until the browser goes away. Drain politely, then destroy what is
      // left so shutdown cannot be held hostage by a tab nobody closed. Clients reconnect from their cursor
      // and replay, so nothing is lost by hanging up on them here.
      const draining = server.close(() => resolve());
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      void draining;
    });
    db.close();
  };

  // Bounded on purpose. The previous unbounded version logged "closing" and then waited forever on a wedged
  // runtime or database handle: the listener was already closed, so the port looked free while this process
  // still held the data directory — which is how two servers end up against one SQLite file.
  installShutdownHandlers({ close });

  return {
    port,
    store,
    runtime,
    close,
  };
}

// Run when executed directly (`node src/main.ts`); importing this module must not start a server.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startServer();
}
