// @vitest-environment jsdom
// The export control is the only way a user gets a transcript out of this server, so it has to be
// reachable from both conversation kinds and hand off the server's own filename.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api/client.ts";
import type { Conversation, Participant } from "../src/api/types.ts";
import { ConversationView } from "../src/components/ConversationView.tsx";

const me: Participant = { id: "p_me", kind: "human", displayName: "Me", avatarUrl: null, isModerator: false, isAdmin: false };

function apiStub(overrides: Partial<Record<string, unknown>> = {}): ApiClient {
  return {
    exportMarkdown: vi.fn(async () => ({ markdown: "# lobby\n", filename: "lobby-2026-01-02.md" })),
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

function view(conversation: Conversation, api = apiStub()): React.ReactElement {
  return <ConversationView api={api} conversation={conversation} messages={[]} me={me} onSend={async () => {}} />;
}

describe("export control", () => {
  const room: Conversation = { id: "c_1", kind: "room", title: "lobby" };
  const dm: Conversation = {
    id: "dm_1",
    kind: "dm",
    title: "Quill",
    peer: { id: "p_q", kind: "llm", displayName: "Quill", avatarUrl: null, isModerator: false, isAdmin: false },
  };

  it("is offered in rooms and direct messages alike", async () => {
    for (const conversation of [room, dm]) {
      const container = await render(view(conversation));
      expect([...container.querySelectorAll("button")].some((b) => b.textContent === "export")).toBe(true);
    }
  });

  it("asks the server for this conversation's transcript", async () => {
    const exportMarkdown = vi.fn(async () => ({ markdown: "# lobby\n", filename: "lobby-2026-01-02.md" }));
    const container = await render(view(room, apiStub({ exportMarkdown })));
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "export");

    await act(async () => {
      button?.click();
    });

    expect(exportMarkdown).toHaveBeenCalledWith("c_1");
    // Back to its idle label once the fetch settles, and nothing was reported as failed.
    expect([...container.querySelectorAll("button")].some((b) => b.textContent === "export")).toBe(true);
    expect(container.textContent).not.toContain("failed");
  });

  it("surfaces a refusal instead of failing silently", async () => {
    const exportMarkdown = vi.fn(async () => {
      throw new Error("not a member");
    });
    const container = await render(view(room, apiStub({ exportMarkdown })));
    await act(async () => {
      [...container.querySelectorAll("button")].find((b) => b.textContent === "export")?.click();
    });
    expect(container.textContent).toContain("not a member");
  });
});
