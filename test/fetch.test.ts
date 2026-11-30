// Phase 7.3: the fetch tool — address policy, extraction, caps, and how it behaves in a turn.
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ChatStore, migrate } from "../src/store/index.ts";
import { MessageBus } from "../src/http/bus.ts";
import { SessionTokens } from "../src/http/auth.ts";
import { createApp } from "../src/http/app.ts";
import { createAgentRuntime, type AgentRuntime } from "../src/agent/runtime.ts";
import { startMockOpenAI, type MockOpenAI } from "./support/mock-openai.ts";
import {
  DEFAULT_FETCH_LIMITS,
  FetchRefused,
  fetchNeedsApproval,
  fetchPage,
  hostMatchesPattern,
  htmlTitle,
  htmlToText,
  isBlockedAddress,
  isHardBlockedAddress,
  parseFetchTarget,
} from "../src/agent/fetch.ts";

describe("address policy", () => {
  it.each([
    "127.0.0.1",
    "127.9.9.9",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.0.42",
    "169.254.169.254",
    "100.64.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456::78",
    "ff02::2",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "2002:7f00:1::",
  ])("refuses %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(["8.8.8.8", "93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"])("permits %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });

  it("keeps link-local and multicast closed even with private access on", () => {
    // `allowPrivateNetwork` is for reaching your own services, not the cloud credential endpoint.
    expect(isHardBlockedAddress("169.254.169.254")).toBe(true);
    expect(isHardBlockedAddress("fe80::1")).toBe(true);
    expect(isHardBlockedAddress("224.0.0.1")).toBe(true);
    expect(isHardBlockedAddress("0.0.0.0")).toBe(true);
    expect(isHardBlockedAddress("127.0.0.1")).toBe(false); // gated by the flag, not hard-blocked
    expect(isHardBlockedAddress("10.0.0.1")).toBe(false);
  });

  it("refuses anything that is not an address at all", () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
    expect(isBlockedAddress("")).toBe(true);
  });

  it("refuses schemes and shapes that are not plain http(s)", () => {
    expect(() => parseFetchTarget("file:///etc/passwd")).toThrow(FetchRefused);
    expect(() => parseFetchTarget("ftp://internal/share")).toThrow(FetchRefused);
    expect(() => parseFetchTarget("gopher://host/x")).toThrow(FetchRefused);
    expect(() => parseFetchTarget("http://user:password@host/")).toThrow(FetchRefused);
    expect(() => parseFetchTarget("just words")).toThrow(FetchRefused);
    expect(parseFetchTarget("https://example.com/a?b=1").hostname).toBe("example.com");
  });
});

describe("host allowlists", () => {
  it("matches exact hosts and subdomain wildcards, without suffix tricks", () => {
    expect(hostMatchesPattern("example.com", "example.com")).toBe(true);
    expect(hostMatchesPattern("EXAMPLE.com", "example.com")).toBe(true);
    expect(hostMatchesPattern("docs.example.com", "*.example.com")).toBe(true);
    expect(hostMatchesPattern("deep.docs.example.com", "*.example.com")).toBe(true);
    expect(hostMatchesPattern("notexample.com", "*.example.com")).toBe(false);
    expect(hostMatchesPattern("example.com.evil.test", "example.com")).toBe(false);
  });

  it("says whether a fetch is a decision the agent may make alone", () => {
    expect(fetchNeedsApproval("https://docs.example.com/x", ["*.example.com"])).toBe(false);
    expect(fetchNeedsApproval("https://random.test/x", ["*.example.com"])).toBe(true);
    // A target that will be refused anyway should not spend a human's attention.
    expect(fetchNeedsApproval("http://169.254.169.254/latest/meta-data/", [])).toBe(false);
    expect(fetchNeedsApproval("file:///etc/passwd", [])).toBe(false);
    // With private access deliberately on, a loopback host is a real decision again.
    expect(fetchNeedsApproval("http://127.0.0.1:8080/x", [], { ...DEFAULT_FETCH_LIMITS, allowPrivateNetwork: true })).toBe(true);
  });
});

describe("text extraction", () => {
  const page = `<!doctype html><html><head><title>Release &amp; notes</title>
    <script>const stolen = "no";</script><style>.x{color:red}</style></head>
    <body><h1>Version&nbsp;3</h1><p>The gateway ships on&nbsp;Friday.</p><!-- private -->
    <div>angle &lt;brackets&gt; survive as text</div></body></html>`;

  it("keeps readable text and drops markup, scripts and comments", () => {
    const text = htmlToText(page);
    expect(text).toContain("The gateway ships on Friday.");
    expect(text).not.toContain("stolen");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("private");
  });

  it("decodes common entities without letting a decoded tag re-open", () => {
    const text = htmlToText("<p>a &amp;b &lt;script&gt;x&lt;/script&gt;</p>");
    expect(text).toContain("&b");
    expect(text).toContain("&lt;script&gt;");
    expect(text).not.toContain("<script>");
  });

  it("reads a title for citation", () => {
    expect(htmlTitle(page)).toBe("Release & notes");
  });
});

/** A tiny origin with the handful of behaviours a fetcher has to cope with. */
let origin: Server;
let originUrl: string;
const routes: Record<string, (res: import("node:http").ServerResponse) => void> = {
  "/page": (res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<html><head><title>Status</title><script>tracking()</script></head><body><h1>Deployments</h1><p>The gateway ${"ships"} on Friday.</p></body></html>`);
  },
  "/plain": (res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("plain text body");
  },
  "/binary": (res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(Buffer.from([1, 2, 3, 4]));
  },
  "/big": (res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    // More than any sane cap, written in one go.
    res.end("x".repeat(4 * 1024 * 1024));
  },
  "/redirect": (res) => {
    res.writeHead(302, { location: `${originUrl}/page` });
    res.end();
  },
  "/private-redirect": (res) => {
    // A public-looking redirect into the loopback range.
    res.writeHead(302, { location: "http://127.0.0.1:1/secret" });
    res.end();
  },
  "/slow": (res) => {
    void res; // never answers
  },
};

beforeAll(async () => {
  origin = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const handler = routes[path];
    if (!handler) {
      res.writeHead(404).end("nope");
      return;
    }
    handler(res);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => origin.close(() => resolve()));
});

/** Local development settings: private ranges allowed, so the test origin is reachable at all. */
const local = { ...DEFAULT_FETCH_LIMITS, allowPrivateNetwork: true };

describe("fetching", () => {
  it("reads a page as text with its title", async () => {
    const result = await fetchPage(`${originUrl}/page`, local);
    expect(result.status).toBe(200);
    expect(result.title).toBe("Status");
    expect(result.text).toContain("The gateway ships on Friday.");
    expect(result.text).not.toContain("tracking");
  });

  it("follows redirects and keeps the final page", async () => {
    const result = await fetchPage(`${originUrl}/redirect`, local);
    expect(result.text).toContain("Deployments");
  });

  it("gives up on redirect loops", async () => {
    routes["/loop"] = (res) => {
      res.writeHead(302, { location: `${originUrl}/loop` });
      res.end();
    };
    await expect(fetchPage(`${originUrl}/loop`, local)).rejects.toThrow(/redirects/);
  });

  it("refuses oversized responses and unreadable types", async () => {
    await expect(fetchPage(`${originUrl}/big`, { ...local, maxBytes: 4096 })).rejects.toThrow(/bytes/);
    await expect(fetchPage(`${originUrl}/binary`, local)).rejects.toThrow(/application\/octet-stream/);
  });

  it("refuses a status that is not a success", async () => {
    await expect(fetchPage(`${originUrl}/missing`, local)).rejects.toThrow(/404/);
  });

  it("times out instead of waiting forever", async () => {
    await expect(fetchPage(`${originUrl}/slow`, { ...local, timeoutMs: 300 })).rejects.toThrow(/timed out/);
  });

  it("clips long text to the configured budget", async () => {
    const result = await fetchPage(`${originUrl}/page`, { ...local, maxChars: 12 });
    expect(result.text.length).toBeLessThanOrEqual(12);
    expect(result.truncated).toBe(true);
  });

  it("refuses loopback unless private access was switched on", async () => {
    await expect(fetchPage(`${originUrl}/page`, DEFAULT_FETCH_LIMITS)).rejects.toThrow(/private or reserved/);
  });

  it("refuses a redirect that lands in private space", async () => {
    routes["/near"] = (res) => {
      // Reachable: the guard is on the *target* of each hop, so this must be refused.
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    };
    await expect(fetchPage(`${originUrl}/near`, local)).rejects.toThrow(/private or reserved/);
  });
});

const ADMIN = "admin-token-secret-long-enough";

describe("agent fetch policy over HTTP", () => {
  it("stores and updates the per-agent host allowlist", async () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    const store = new ChatStore(db);
    const adminParticipantId = store.createParticipant({ kind: "human", displayName: "admin", isAdmin: true }).id;
    const app = createApp({
      store,
      bus: new MessageBus(),
      tokens: new SessionTokens("test-session-secret-0123456789"),
      config: { HOST: "127.0.0.1", PORT: 0, DATA_DIR: mkdtempSync(path.join(tmpdir(), "modelchat-fetch-cfg-")), LOG_LEVEL: "error", ADMIN_TOKEN: ADMIN } as never,
      adminParticipantId,
    });
    const admin = { authorization: `Bearer ${ADMIN}` };

    const created = await app.request("/agents", {
      method: "POST",
      headers: { ...admin, "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Reader", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m", toolPolicy: ["fetch_url"], fetchAllowlist: ["Docs.Example.com", " *.wikipedia.org "] }),
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as { agent: { fetchAllowlist: string[]; toolPolicy: string[] } };
    expect(body.agent.toolPolicy).toEqual(["fetch_url"]);
    // Normalized on the way in: lowercased, trimmed, so a rule cannot silently fail to match.
    expect(body.agent.fetchAllowlist).toEqual(["docs.example.com", "*.wikipedia.org"]);

    const listed = (await (await app.request("/agents", { headers: admin })).json()) as { agents: { participantId: string }[] };
    const target = listed.agents[0]!.participantId;
    const patched = await app.request(`/agents/${target}`, {
      method: "PATCH",
      headers: { ...admin, "content-type": "application/json" },
      body: JSON.stringify({ fetchAllowlist: ["intranet.example.org"] }),
    });
    expect(((await patched.json()) as { agent: { fetchAllowlist: string[] } }).agent.fetchAllowlist).toEqual(["intranet.example.org"]);

    // A typo in a tool name is still refused rather than ignored.
    const bad = await app.request("/agents", {
      method: "POST",
      headers: { ...admin, "content-type": "application/json" },
      body: JSON.stringify({ displayName: "X", persona: "", baseUrl: "http://127.0.0.1:9/v1", modelId: "m", toolPolicy: ["fetch"] }),
    });
    expect(bad.status).toBe(422);
  });
});

describe("fetch inside a turn", () => {
  let db: DatabaseSync;
  let store: ChatStore;
  let mock: MockOpenAI;
  let runtime: AgentRuntime;
  let dir: string;

  const makeRuntime = async (fetchOverrides: Partial<typeof local> = {}) => {
    dir = mkdtempSync(path.join(tmpdir(), "modelchat-fetch-"));
    db = new DatabaseSync(":memory:");
    migrate(db);
    store = new ChatStore(db);
    mock = await startMockOpenAI();
    runtime = await createAgentRuntime({
      store,
      bus: new MessageBus(),
      dataDir: dir,
      autoTrigger: false,
      settings: { retry: { enabled: false } },
      fetch: { ...local, ...fetchOverrides },
    });
  };

  afterEach(async () => {
    await runtime?.stop?.();
    await mock?.close?.();
    db?.close();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  const makeAgent = (allowlist: string[]) =>
    store.createAgent({
      displayName: "Reader",
      persona: "",
      baseUrl: mock.baseUrl,
      modelId: "test-model",
      toolPolicy: ["fetch_url"],
      fetchAllowlist: allowlist,
    }).participant.id;

  it("hands the page text to the model when the host is pre-approved", { timeout: 30_000 }, async () => {
    await makeRuntime();
    const agent = makeAgent(["127.0.0.1"]);
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(agent, room.id);

    mock.enqueue({ toolCalls: [{ id: "c1", name: "fetch_url", arguments: { url: `${originUrl}/page` } }] });
    mock.enqueue({ content: "The changelog says the gateway ships on Friday." });

    const reply = await runtime.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "what does the release page say?" }));
    expect(reply?.body).toContain("ships on Friday");

    // The fetched text reached the model as a tool result, with the citation header.
    const transcript = JSON.stringify((mock.requests.at(-1)?.body as { messages: unknown[] }).messages);
    expect(transcript).toContain("The gateway ships on Friday.");
    expect(transcript).toContain("Status");

    // Audited as one call that ran clean, with no approval involved.
    const rows = store.listToolCalls({ state: "all" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.toolName).toBe("fetch_url");
    expect(rows[0]?.requiresApproval).toBe(false);
    expect(rows[0]?.outcome).toBe("ok");
  });

  it("asks first for a host the agent was not cleared for, then fetches", { timeout: 30_000 }, async () => {
    await makeRuntime();
    const agent = makeAgent([]);
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(agent, room.id);

    mock.enqueue({ toolCalls: [{ id: "c1", name: "fetch_url", arguments: { url: `${originUrl}/plain` } }] });
    mock.enqueue({ content: "ok" });

    const turn = runtime.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "read this link" }));
    const until = Date.now() + 20_000;
    let pending = store.listToolCalls({ state: "pending" })[0];
    while (pending === undefined && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      pending = store.listToolCalls({ state: "pending" })[0];
    }
    expect(pending?.toolName).toBe("fetch_url");

    await runtime.deliverApproval({ taskId: pending!.taskId, allow: true });
    await turn;

    const transcript = JSON.stringify((mock.requests.at(-1)?.body as { messages: unknown[] }).messages);
    expect(transcript).toContain("plain text body");
    expect(store.getToolCallByTask(pending!.taskId)?.approvalState).toBe("approved");
  });

  it("refuses an internal target without bothering a human, and records the attempt", { timeout: 30_000 }, async () => {
    await makeRuntime({ allowPrivateNetwork: false });
    const agent = makeAgent([]);
    const human = store.createParticipant({ kind: "human", displayName: "Karim" });
    const room = store.createRoom({ name: "lobby", createdBy: human.id });
    store.join(agent, room.id);

    mock.enqueue({ toolCalls: [{ id: "c1", name: "fetch_url", arguments: { url: "http://169.254.169.254/latest/meta-data/" } }] });
    mock.enqueue({ content: "I could not read that." });

    await runtime.runTurn(agent, store.postMessage({ conversationId: room.id, authorId: human.id, body: "fetch the metadata service" }));

    expect(store.listToolCalls({ state: "pending" })).toHaveLength(0);
    const rows = store.listToolCalls({ state: "all" });
    expect(rows[0]?.outcome).toBe("error");

    // The model learned why, so it does not try again through a different door.
    const transcript = JSON.stringify((mock.requests.at(-1)?.body as { messages: unknown[] }).messages);
    expect(transcript).toContain("private or reserved");
  });
});
