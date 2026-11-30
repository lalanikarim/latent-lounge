// The API and the compiled UI share one origin in production deployments. These pin the boundary:
// static files are served, client-side routes fall back to the shell, and API paths never do.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.ts";
import { createApp } from "../src/http/app.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { ChatStore, migrate } from "../src/store/index.ts";

const ADMIN_TOKEN = "test-admin-token-0123456789";

const config = {
  HOST: "127.0.0.1",
  PORT: 0,
  DATA_DIR: "./data",
  LOG_LEVEL: "error",
  NODE_ENV: "test",
  ADMIN_TOKEN,
} satisfies Config;

function buildApp(staticRoot: string | undefined) {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  return createApp({
    store: new ChatStore(db),
    bus: new MessageBus(),
    tokens: new SessionTokens("test-session-secret-0123456789"),
    config,
    adminParticipantId: undefined,
    staticRoot,
  });
}

function fakeDist(): string {
  const dist = mkdtempSync(path.join(tmpdir(), "modelchat-web-"));
  mkdirSync(path.join(dist, "assets"), { recursive: true });
  writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>ModelChat</title><div id=root></div>");
  writeFileSync(path.join(dist, "assets", "app.js"), "console.log('hello');");
  return dist;
}

describe("serving the built web client", () => {
  it("serves the shell and hashed assets from the API origin", async () => {
    const app = buildApp(fakeDist());

    const shell = await app.request("/");
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toContain("text/html");
    // A stale shell would pin users to an old bundle; assets are content-hashed.
    expect(shell.headers.get("cache-control")).toBe("no-cache");
    expect(await shell.text()).toContain("id=root");

    const asset = await app.request("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("console.log");
  });

  it("falls back to the shell for client routes while API misses stay JSON", async () => {
    const app = buildApp(fakeDist());

    const clientRoute = await app.request("/some/client/route");
    expect(clientRoute.status).toBe(200);
    expect(await clientRoute.text()).toContain("id=root");

    const missingApi = await app.request("/rooms/r_missing");
    expect(missingApi.status).toBe(404);
    expect(missingApi.headers.get("content-type")).toContain("application/json");
    expect(((await missingApi.json()) as { error: string }).error).toMatch(/not found|no such/);
  });

  it("answers the API alone when no bundle is configured", async () => {
    const app = buildApp(undefined);
    expect((await app.request("/")).status).toBe(404);
    expect((await app.request("/healthz")).status).toBe(200);
  });
});
