// @vitest-environment jsdom
// Membership is what decides which messages an agent is offered, so the invite control is product-
// critical rather than cosmetic: it must offer the right candidates, call the right endpoint, and only
// appear to the role the server will actually accept.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api/client.ts";
import type { AgentSummary, Conversation, Participant } from "../src/api/types.ts";
import { AgentInvite } from "../src/components/AgentInvite.tsx";
import { ConversationView } from "../src/components/ConversationView.tsx";

function participant(id: string, displayName: string, kind: "human" | "llm" | "guest" = "human"): Participant {
  return { id, kind, displayName, avatarUrl: null, isModerator: false, isAdmin: false };
}

const NOVA: AgentSummary = { participantId: "p_nova", displayName: "Nova", enabled: true };
const QUILL: AgentSummary = { participantId: "p_quill", displayName: "Quill", enabled: true };
const DORMANT: AgentSummary = { participantId: "p_dormant", displayName: "Dormant", enabled: false };

function stubApi(overrides: Partial<Record<string, unknown>> = {}): ApiClient {
  return {
    agents: async () => [NOVA, QUILL, DORMANT],
    addMember: vi.fn(async () => ({ ok: true })),
    removeMember: vi.fn(async () => ({ ok: true })),
    roomMembers: async () => [],
    roomModeration: async () => [],
    ...overrides,
  } as unknown as ApiClient;
}

async function render(jsx: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(jsx);
  });
  return container;
}

/** React keeps its own value tracker, so a select must be driven through the prototype setter. */
async function choose(select: HTMLSelectElement, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function button(container: HTMLElement, label: string): HTMLButtonElement | null {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) ?? null;
}

describe("AgentInvite", () => {
  it("offers only agents that are not already in the room", async () => {
    const container = await render(
      <AgentInvite api={stubApi()} roomId="room-1" members={[participant("p_admin", "Admin"), participant("p_nova", "Nova", "llm")]} onChanged={() => {}} />,
    );
    const options = [...container.querySelectorAll("option")].map((o) => o.textContent);
    expect(options).toContain("Quill");
    expect(options.some((o) => o?.startsWith("Dormant"))).toBe(true); // visible, but marked out
    expect(options.some((o) => o === "Nova")).toBe(false);
    expect(container.textContent).toContain("remove Nova");
  });

  it("adds the selected agent and confirms it", async () => {
    const addMember = vi.fn(async () => ({ ok: true }));
    const onChanged = vi.fn();
    const container = await render(
      <AgentInvite api={stubApi({ addMember })} roomId="room-1" members={[participant("p_admin", "Admin")]} onChanged={onChanged} />,
    );
    const select = container.querySelector("select") as HTMLSelectElement;
    expect(button(container, "Add to room")?.disabled).toBe(true); // no selection yet

    await choose(select, "p_quill");
    await act(async () => {
      button(container, "Add to room")?.click();
    });

    expect(addMember).toHaveBeenCalledWith("room-1", "p_quill");
    expect(onChanged).toHaveBeenCalled();
    expect(container.textContent).toContain("Quill is now a member of this room.");
  });

  it("removes an agent from the room", async () => {
    const removeMember = vi.fn(async () => ({ ok: true }));
    const container = await render(
      <AgentInvite api={stubApi({ removeMember })} roomId="room-1" members={[participant("p_quill", "Quill", "llm")]} onChanged={() => {}} />,
    );
    await act(async () => {
      button(container, "remove Quill")?.click();
    });
    expect(removeMember).toHaveBeenCalledWith("room-1", "p_quill");
    expect(container.textContent).toContain("Quill was removed from this room.");
  });

  it("reports a refusal instead of failing silently", async () => {
    const addMember = vi.fn(async () => {
      throw new Error("authentication required");
    });
    const onChanged = vi.fn();
    const container = await render(
      <AgentInvite api={stubApi({ addMember })} roomId="room-1" members={[]} onChanged={onChanged} />,
    );
    await choose(container.querySelector("select") as HTMLSelectElement, "p_nova");
    await act(async () => {
      button(container, "Add to room")?.click();
    });
    expect(container.textContent).toContain("authentication required");
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe("ConversationView invite control", () => {
  const conversation: Conversation = { id: "room-1", kind: "room", title: "lobby" };
  const me = participant("p_admin", "Admin");

  function view(props: { canManageAgents?: boolean; canModerate?: boolean }): React.ReactElement {
    return (
      <ConversationView
        api={stubApi()}
        conversation={conversation}
        messages={[]}
        me={me}
        onSend={async () => {}}
        canModerate={props.canModerate ?? false}
        canManageAgents={props.canManageAgents ?? false}
      />
    );
  }

  it("stays hidden unless the session may manage membership", async () => {
    const closed = await render(view({}));
    expect(closed.textContent).not.toContain("invite AI");

    const open = await render(view({ canManageAgents: true }));
    expect(open.textContent).toContain("invite AI");
  });

  it("opens the picker when invited", async () => {
    const container = await render(view({ canManageAgents: true }));
    await act(async () => {
      button(container, "invite AI")?.click();
    });
    expect(container.querySelector("select")).not.toBeNull();
    expect(container.textContent).toContain("Add to room");
  });

  it("never offers an invite control in a direct message", async () => {
    const dm: Conversation = { id: "dm-1", kind: "dm", title: "Nova", peer: participant("p_nova", "Nova", "llm") };
    const container = await render(
      <ConversationView api={stubApi()} conversation={dm} messages={[]} me={me} onSend={async () => {}} canManageAgents />,
    );
    expect(container.textContent).not.toContain("invite AI");
  });
});
