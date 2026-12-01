// @vitest-environment jsdom
// "I don't see the agents under Direct Messages" was a real usability failure, not a permissions one: the
// only way to start a DM lived inside a collapsed "Browse rooms & people" panel, so a user with no existing
// threads saw an empty section and concluded there was nobody to talk to. These tests pin the affordance in
// place — including that it never offers a DM the server would refuse.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api/client.ts";
import type { Conversation, Participant } from "../src/api/types.ts";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { SessionProvider } from "../src/state/session.tsx";

function participant(id: string, displayName: string, kind: Participant["kind"]): Participant {
  return { id, kind, displayName, avatarUrl: null, isModerator: false, isAdmin: false };
}

const ME = participant("p_me", "Karim", "guest");
const VERA = participant("p_vera", "Vera", "llm");
const MILO = participant("p_milo", "Milo", "llm");
const ADMIN = participant("p_admin", "admin", "human");
const OTHER_GUEST = participant("p_other", "Someone Else", "guest");

function dmWith(peer: Participant): Conversation {
  return { id: `dm_${peer.id}`, kind: "dm", title: peer.displayName, peer };
}

function stubApi(overrides: Partial<Record<string, unknown>> = {}): ApiClient {
  return {
    rooms: async () => [],
    participants: async () => [ME, VERA, MILO, ADMIN, OTHER_GUEST],
    openDm: vi.fn(async (participantId: string) => ({ id: `dm_${participantId}`, kind: "dm", title: "x" }) as Conversation),
    ...overrides,
  } as unknown as ApiClient;
}

async function renderSidebar(props: Partial<Parameters<typeof Sidebar>[0]> = {}): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <SessionProvider>
        <Sidebar
          api={stubApi()}
          me={ME}
          conversations={[]}
          unread={new Set()}
          selectedId={null}
          onSelect={() => {}}
          view="chat"
          onSwitchView={() => {}}
          status="open"
          refreshToken={0}
          onChanged={() => {}}
          {...props}
        />
      </SessionProvider>,
    );
  });
  return container;
}

/** Button labels carry an inline badge ("message VeraAI"), so matching is by containment. */
function rows(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");
}

function offers(container: HTMLElement, label: string): boolean {
  return rows(container).some((text) => text.includes(label));
}

function row(container: HTMLElement, label: string): HTMLButtonElement | null {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label)) ?? null;
}

describe("Sidebar direct message starters", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ participant: { ...ME } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    localStorage.clear();
  });

  it("offers the agents directly under Direct messages when there are no threads", async () => {
    const container = await renderSidebar();
    expect(offers(container, "message Vera")).toBe(true);
    expect(offers(container, "message Milo")).toBe(true);
    expect(offers(container, "message admin")).toBe(true);
    // An agent starter carries the same AI badge the transcripts use.
    expect(row(container, "message Vera")?.querySelector('[title="llm"]')).not.toBeNull();
    // Guests may not DM other guests; a row that can only fail is worse than no row.
    expect(offers(container, "message Someone Else")).toBe(false);
    expect(container.textContent).toContain("No threads yet");
  });

  it("opens the DM through the API and selects it", async () => {
    const onSelect = vi.fn();
    const onChanged = vi.fn();
    const openDm = vi.fn(async (participantId: string) => ({ id: `dm_${participantId}`, kind: "dm", title: "Vera" }) as Conversation);
    const container = await renderSidebar({ api: stubApi({ openDm }), onSelect, onChanged });

    const button = row(container, "message Vera");

    expect(button).not.toBeNull();
    await act(async () => {
      button?.click();
    });
    expect(openDm).toHaveBeenCalledWith("p_vera");
    expect(onSelect).toHaveBeenCalledWith("dm_p_vera");
    expect(onChanged).toHaveBeenCalled();
  });

  it("stops offering a peer once a thread with them exists", async () => {
    const container = await renderSidebar({ conversations: [dmWith(VERA)] });
    // The open thread is listed by name; the starter row for that same person is gone.
    expect(row(container, "VeraAI")).not.toBeNull();
    expect(offers(container, "message Vera")).toBe(false);
    expect(offers(container, "message Milo")).toBe(true);
  });

  it("offers every person to a non-guest, including other guests", async () => {
    const container = await renderSidebar({ me: participant("p_human", "Karim", "human") });
    expect(offers(container, "message Someone Else")).toBe(true);
  });
});
