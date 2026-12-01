// @vitest-environment jsdom
// This bug shipped because nothing crossed the boundary between "Edit Nova" and the wire: the form knew
// how to create an agent and always did, so every edit minted a second one — with its own durable
// conversation, memory and credentials. So this test asserts on HTTP methods, not on components.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "../src/state/session.tsx";
import { AdminPanel } from "../src/components/AdminPanel.tsx";

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };

const nova = {
  participantId: "p_nova",
  displayName: "Nova",
  enabled: true,
  paused: false,
  config: {
    participantId: "p_nova",
    persona: "You are Nova.",
    baseUrl: "http://spark:8888/v1",
    modelId: "Qwen3.8-Flash",
    apiKeyRef: null,
    temperature: null,
    maxOutputTokens: null,
    toolPolicy: ["remember"],
    fetchAllowlist: [],
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
};

/** Install a fetch stub that records requests and answers the endpoints the admin panel touches. */
function stubFetch(): Call[] {
  const calls: Call[] = [];
  const json = (payload: unknown): Response =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ method, path, body });

      if (path === "/session") return json({ participant: { id: "p_me", kind: "human", displayName: "Me", avatarUrl: null, isModerator: false, isAdmin: true } });
      if (path.startsWith("/agents?") || path === "/agents") return json(method === "POST" ? { participant: { id: "p_new" }, agent: {} } : { agents: [nova] });
      if (path.startsWith("/approvals")) return json({ approvals: [], pending: 0 });
      return json({ ok: true });
    }),
  );
  return calls;
}

async function renderPanel(): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SessionProvider>
        <AdminPanel />
      </SessionProvider>,
    );
  });
  // Let the panel's mount-time loads settle.
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

/** Set a controlled input the way a user types, so React's own value tracker sees it. */
async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto = element instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
  await act(async () => {
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let i = 0; i < 40 && !predicate(); i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

beforeEach(() => {
  document.body.innerHTML = "";
  sessionStorage.clear();
  sessionStorage.setItem("latentlounge.adminToken", "test-admin-token");
});

describe("editing an existing agent", () => {
  it("patches that agent and never creates a new one", async () => {
    const calls = stubFetch();
    const container = await renderPanel();
    await waitFor(() => container.textContent?.includes("Nova") === true);

    const row = [...container.querySelectorAll("tr")].find((tr) => tr.textContent?.includes("Nova"));
    const edit = [...(row?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "edit");
    expect(edit).toBeDefined();

    await act(async () => {
      edit?.click();
    });

    const persona = container.querySelector("textarea");
    expect(persona).not.toBeNull();
    await typeInto(persona!, "You are Nova, revised.");

    const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save");
    await act(async () => {
      save?.click();
    });
    await waitFor(() => calls.some((c) => c.method === "PATCH"));

    const patch = calls.find((c) => c.method === "PATCH" && c.path === "/agents/p_nova");
    expect(patch).toBeDefined();
    expect(patch?.body).toMatchObject({ displayName: "Nova", persona: "You are Nova, revised." });

    // The regression: an edit that POSTed created a duplicate participant, conversation and memory.
    expect(calls.filter((c) => c.method === "POST" && c.path === "/agents")).toEqual([]);
  });

  it("still creates when the form was opened as new", async () => {
    const calls = stubFetch();
    const container = await renderPanel();
    await waitFor(() => container.textContent?.includes("Nova") === true);

    const create = [...container.querySelectorAll("button")].find((b) => b.textContent === "New LLM user");
    await act(async () => {
      create?.click();
    });
    await waitFor(() => container.textContent?.includes("Persona") === true);

    // What the body says is beside the point here; only that a new agent goes out as a POST.
    const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save");
    await act(async () => {
      save?.click();
    });
    await waitFor(() => calls.some((c) => c.method === "POST"));

    expect(calls.some((c) => c.method === "POST" && c.path === "/agents")).toBe(true);
    expect(calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });
});
