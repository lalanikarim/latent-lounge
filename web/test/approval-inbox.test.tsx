// @vitest-environment jsdom
// The point of putting approvals in the chat is that an operator who never opens the Admin section still sees
// them. Two things must survive that move: the decision still travels with the admin credential (placement changed,
// authority did not), and a browser without that credential sees nothing at all.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "../src/state/session.tsx";
import { ApprovalInbox } from "../src/components/ApprovalInbox.tsx";

type Call = { path: string; method: string; authorization: string | null; body: string };

const pendingRow = {
  id: 7,
  taskId: "task-7",
  agentId: "p_vera",
  agentName: "Vera",
  conversationId: "c_lobby",
  roomName: "lobby",
  triggerMessage: 12,
  toolName: "fetch_url",
  argumentsJson: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/" }),
  argumentsHash: "abc",
  requiresApproval: true,
  approvalState: "pending" as const,
  outcome: null,
  requestedAt: new Date(Date.now() - 90_000).toISOString(),
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  completedAt: null,
  durationMs: null,
};

let host: HTMLDivElement;
let root: Root;
let calls: Call[];
let queue: { approvals: unknown[]; pending: number };

function stubFetch(): void {
  const json = (payload: unknown): Response =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ path, method: init?.method ?? "GET", authorization: headers.get("authorization"), body: typeof init?.body === "string" ? init.body : "" });

      if (path === "/session") return json({ participant: { id: "p_karim", kind: "guest", displayName: "Karim", avatarUrl: null, isModerator: false, isAdmin: false } });
      if (path.startsWith("/approvals?state=pending")) return json(queue);
      if (path.includes("/decision")) {
        queue = { approvals: [], pending: 0 };
        return json({ approval: { ...pendingRow, approvalState: "approved" }, delivered: true });
      }
      return json({});
    }),
  );
}

beforeEach(() => {
  calls = [];
  queue = { approvals: [pendingRow], pending: 1 };
  sessionStorage.clear();
  stubFetch();
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = async (): Promise<void> => {
  root = createRoot(host);
  await act(async () => {
    root.render(
      <SessionProvider>
        <ApprovalInbox tick={0} onOpenQueue={() => undefined} />
      </SessionProvider>,
    );
  });
  await act(async () => undefined);
};

describe("approval inbox in the chat", () => {
  it("shows what is waiting and answers it with the admin credential", async () => {
    sessionStorage.setItem("latentlounge.adminToken", "admin-token");
    await render();

    const text = host.textContent ?? "";
    expect(text).toContain("1 waiting");
    expect(text).toContain("Vera");
    expect(text).toContain("fetch_url");
    expect(text).toContain("#lobby");
    // The arguments are the decision: a target an operator would refuse has to be readable here.
    expect(text).toContain("169.254.169.254");

    const approve = [...host.querySelectorAll("button")].find((button) => button.textContent === "approve");
    await act(async () => approve?.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    const decision = calls.find((call) => call.path.includes("/decision"));
    expect(decision?.method).toBe("POST");
    expect(decision?.authorization).toBe("Bearer admin-token");
    expect(decision?.body).toContain("approve");

    // Empty queue, empty panel: nothing lingers once it has been answered.
    expect(host.textContent ?? "").not.toContain("1 waiting");
  });

  it("is invisible to a browser that holds no admin credential", async () => {
    await render();
    expect(host.textContent ?? "").toBe("");
    expect(calls.some((call) => call.path.startsWith("/approvals"))).toBe(false);
  });
});
