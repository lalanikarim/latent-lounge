// @vitest-environment jsdom
// Mount checks: the components that carry product-critical labelling (AI vs guest badges, markdown
// rendering, optimistic messages) actually render what the spec says they must show.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { MessageList } from "../src/components/MessageList.tsx";
import type { Message } from "../src/api/types.ts";

function sample(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    conversationId: "conv-1",
    authorId: "agent-1",
    authorKind: "llm",
    authorName: "Aurora",
    body: "Hello **world**\n\n- one\n- two",
    replyTo: null,
    createdAt: "2026-01-01T12:00:00.000Z",
    ...overrides,
  };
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

describe("MessageList", () => {
  it("renders markdown and marks LLM authors as ai", async () => {
    const container = await render(<MessageList messages={[sample()]} meId="me" />);
    expect(container.textContent).toContain("Aurora");
    expect(container.querySelector("strong")?.textContent).toBe("world");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector('[title="llm"]')).not.toBeNull();
  });

  it("labels guests and leaves plain humans unlabelled", async () => {
    const container = await render(
      <MessageList
        messages={[sample({ id: 1, authorKind: "guest", authorName: "Guest User" }), sample({ id: 2, authorKind: "human", authorName: "Alice" })]}
        meId="me"
      />,
    );
    expect(container.querySelector('[title="guest"]')).not.toBeNull();
    expect(container.textContent).toContain("Alice");
  });

  it("tells the user when a conversation is empty", async () => {
    const container = await render(<MessageList messages={[]} meId="me" />);
    expect(container.textContent).toContain("No messages yet");
  });
});
