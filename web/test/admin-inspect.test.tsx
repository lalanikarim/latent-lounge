// @vitest-environment jsdom
// The inspector reads conversations the operator is not part of, so two things have to hold on the wire and on
// screen: the call carries the admin credential (that is what the server logs), and the transcript arrives
// read-only with the peek disclosed. A version of this that posted silently, or read over an ordinary guest
// cookie, would pass a "does it show messages" test and still be wrong.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "../src/state/session.tsx";
import { AdminPanel } from "../src/components/AdminPanel.tsx";

type Call = { path: string; authorization: string | null };

const participant = (id: string, displayName: string) => ({
  id,
  kind: "guest" as const,
  displayName,
  avatarUrl: null,
  isModerator: false,
  isAdmin: false,
});

function stubFetch(): Call[] {
  const calls: Call[] = [];
  const json = (payload: unknown): Response =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      calls.push({ path, authorization: new Headers(init?.headers).get("authorization") });

      if (path === "/session") {
        return json({ participant: { ...participant("p_me", "Me"), isAdmin: true } });
      }
      if (path.startsWith("/approvals")) return json({ approvals: [], pending: 0 });
      if (path === "/agents") return json({ agents: [] });
      if (path === "/admin/conversations") {
        return json({
          peekDmsEnabled: true,
          conversations: [
            {
              id: "c_dm",
              kind: "dm",
              title: "Alice ↔ Bob",
              members: [participant("p_alice", "Alice"), participant("p_bob", "Bob")],
              memberCount: 2,
              messageCount: 1,
              lastActivityAt: "2026-02-02T10:00:00.000Z",
            },
            {
              id: "c_room",
              kind: "room",
              title: "planning",
              members: [participant("p_alice", "Alice")],
              memberCount: 1,
              messageCount: 1,
              lastActivityAt: "2026-02-01T09:00:00.000Z",
            },
          ],
        });
      }
      if (path.startsWith("/conversations/c_dm/messages")) {
        return json({
          peek: true,
          messages: [
            {
              id: 12,
              conversationId: "c_dm",
              authorId: "p_bob",
              authorKind: "guest",
              authorName: "Bob",
              body: "the thing we did not say in the room",
              replyTo: null,
              createdAt: "2026-02-02T10:00:00.000Z",
            },
          ],
        });
      }
      return json({ ok: true });
    }),
  );
  return calls;
}

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let i = 0; i < 40 && !predicate(); i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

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
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

async function click(element: Element | null): Promise<void> {
  expect(element).not.toBeNull();
  await act(async () => {
    (element as HTMLElement).click();
  });
  await waitFor(() => true);
}

const buttonLabeled = (container: HTMLElement, label: string): Element | null =>
  [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === label) ?? null;

beforeEach(() => {
  document.body.innerHTML = "";
  sessionStorage.clear();
  sessionStorage.setItem("latentlounge.adminToken", "test-admin-token");
});

describe("admin conversation inspector", () => {
  it("lists conversations the admin is not in and reads one, disclosing the peek", async () => {
    const calls = stubFetch();
    const container = await renderPanel();

    await click(buttonLabeled(container, "Inspect"));
    await waitFor(() => container.textContent?.includes("Alice ↔ Bob") === true);

    // Both a room and a DM are offered, with the DM titled by both parties.
    expect(container.textContent).toContain("planning");

    await click([...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Alice ↔ Bob")));
    await waitFor(() => container.textContent?.includes("the thing we did not say in the room") === true);

    expect(container.textContent).toContain("You are not a member of this conversation");
    // Reading, not speaking: no composer anywhere in the inspector.
    expect(container.querySelector("textarea")).toBeNull();

    const inspected = calls.filter((call) => call.path === "/admin/conversations" || call.path.startsWith("/conversations/c_dm/messages"));
    expect(inspected).toHaveLength(2);
    // The credential is what makes the server's audit line meaningful, so it has to be on the request.
    for (const call of inspected) expect(call.authorization).toBe("Bearer test-admin-token");
  });
});
