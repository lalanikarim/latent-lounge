// @vitest-environment jsdom
// Renaming exists because an identity can outlive the browser that chose its name — a guest session on a machine
// that is gone leaves a handle nobody owns, and two participants called "Karim" make every private message
// ambiguous. The only useful fix is one the operator can do from the admin credential, so this checks the rename
// travels as an admin call and lands in the row it belongs to.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "../src/state/session.tsx";
import { AdminPanel } from "../src/components/AdminPanel.tsx";

type Call = { path: string; method: string; authorization: string | null; body: string };

const person = (id: string, displayName: string) => ({
  id,
  kind: "guest" as const,
  displayName,
  avatarUrl: null,
  isModerator: false,
  isAdmin: false,
});

let calls: Call[];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function stubFetch(): void {
  const json = (payload: unknown): Response =>
    new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      calls.push({ path, method, authorization: new Headers(init?.headers).get("authorization"), body: typeof init?.body === "string" ? init.body : "" });

      if (path === "/session") return json({ participant: { ...person("p_me", "Me"), isAdmin: true } });
      if (path === "/agents") return json({ agents: [] });
      if (path.startsWith("/approvals")) return json({ approvals: [], pending: 0 });
      if (path === "/participants") {
        return json({ participants: [person("p_live", "Karim"), person("p_orphan", "Karim")] });
      }
      const renamed = /^\/participants\/([^/]+)\/display-name$/.exec(path);
      if (renamed !== null) {
        const body = JSON.parse(String(init?.body)) as { displayName: string };
        return json({ participant: person(renamed[1]!, body.displayName) });
      }
      return json({});
    }),
  );
}

const buttons = (): HTMLButtonElement[] => [...host.querySelectorAll("button")];
const buttonNamed = (label: string): HTMLButtonElement | undefined => buttons().find((b) => (b.textContent ?? "").trim() === label);
const click = async (element: Element | undefined): Promise<void> => {
  await act(async () => element?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
};

// React owns controlled inputs: writing .value directly is ignored, so the change goes through the DOM setter.
const typeInto = async (input: HTMLInputElement, value: string): Promise<void> => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  await act(async () => input.dispatchEvent(new Event("input", { bubbles: true })));
};

beforeEach(async () => {
  calls = [];
  sessionStorage.setItem("latentlounge.adminToken", "admin-token");
  stubFetch();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <SessionProvider>
        <AdminPanel />
      </SessionProvider>,
    );
  });
  await click(buttonNamed("People"));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("renaming a participant", () => {
  it("sends the rename as an admin call and shows the new name in place", async () => {
    const rows = [...host.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(2);
    // Two people, one name: exactly the state that makes "message Karim" unanswerable.
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("Karim"), expect.stringContaining("Karim")]);

    await click(buttons().filter((b) => (b.textContent ?? "").trim() === "rename")[0]);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="New name for Karim"]');
    expect(input).not.toBeNull();
    await typeInto(input!, "Karim (old machine)");
    await click(buttonNamed("save"));

    const patch = calls.find((call) => call.path === "/participants/p_live/display-name");
    expect(patch?.method).toBe("PATCH");
    expect(patch?.authorization).toBe("Bearer admin-token");
    expect(patch?.body).toContain("Karim (old machine)");

    const after = [...host.querySelectorAll("tbody tr")].map((row) => row.textContent ?? "");
    expect(after[0]).toContain("Karim (old machine)");
    expect(after[1]).toContain("Karim");
  });

  it("sends nothing when the edit is cancelled", async () => {
    await click(buttons().filter((b) => (b.textContent ?? "").trim() === "rename")[0]);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="New name for Karim"]');
    await typeInto(input!, "Whoever this is now");
    await click(buttonNamed("cancel"));

    expect(calls.some((call) => call.path.includes("/display-name"))).toBe(false);
    expect(host.textContent).toContain("Karim");
  });
});
