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

/** Starters are identified by their hover title, since their label is now a bare name like an open thread. */
function starter(container: HTMLElement, name: string): HTMLButtonElement | null {
  return container.querySelector(`button[title="Open a direct message with ${name}"]`);
}

function starters(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button[title^='Open a direct message']")].map((b) => b.textContent?.trim() ?? "");
}

function anyButton(container: HTMLElement, text: string): HTMLButtonElement | null {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) ?? null;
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

  it("lists the people to message under Direct messages, named plainly", async () => {
    const container = await renderSidebar();
    // Badge text rides along ("VeraAI"); what matters is there is no verb in front of the name.
    expect(starters(container)).toEqual(["VeraAI", "MiloAI", "admin"]);
    expect(starter(container, "Vera")?.querySelector('[title="llm"]')).not.toBeNull();
    // Guests may not DM other guests; a row that can only fail is worse than no row.
    expect(starter(container, "Someone Else")).toBeNull();
    expect(container.textContent).toContain("No threads yet");
  });

  it("opens the DM through the API and selects it", async () => {
    const onSelect = vi.fn();
    const onChanged = vi.fn();
    const openDm = vi.fn(async (participantId: string) => ({ id: `dm_${participantId}`, kind: "dm", title: "Vera" }) as Conversation);
    const container = await renderSidebar({ api: stubApi({ openDm }), onSelect, onChanged });

    const button = starter(container, "Vera");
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
    // The open thread is listed; the starter for that same person is gone.
    expect(anyButton(container, "VeraAI")).not.toBeNull();
    expect(starter(container, "Vera")).toBeNull();
    expect(starter(container, "Milo")).not.toBeNull();
  });

  it("offers every person to a non-guest, including other guests", async () => {
    const container = await renderSidebar({ me: participant("p_human", "Karim", "human") });
    expect(starter(container, "Someone Else")).not.toBeNull();
  });
});
