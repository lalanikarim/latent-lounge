// @vitest-environment jsdom
// An operator directive is privileged, so the two things worth testing are that the control only appears to
// someone who can actually use it, and that the credential really rides along — a message typed while
// believing it was a directive, delivered as ordinary chatter because the token quietly went missing, would
// be the worst possible failure of this feature.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../src/api/client.ts";
import type { ApiClient } from "../src/api/client.ts";
import type { Conversation, Participant } from "../src/api/types.ts";
import { Composer } from "../src/components/Composer.tsx";
import { ConversationView } from "../src/components/ConversationView.tsx";

const me: Participant = { id: "p_me", kind: "guest", displayName: "Karim", avatarUrl: null, isModerator: false, isAdmin: false };
const conversation: Conversation = { id: "room-1", kind: "room", title: "lobby" };

/** The reads ConversationView makes on mount; nothing here exercises them. */
function stubApi(): ApiClient {
  return {
    roomMembers: async () => [],
    roomModeration: async () => [],
    uploadAttachment: async () => ({ id: "a1", contentType: "image/png", sizeBytes: 1 }),
    exportMarkdown: async () => ({ body: "", filename: "lobby.md" }),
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

/** React tracks input values itself, so typing has to go through the native setter. */
async function type(el: HTMLTextAreaElement, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(el: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

async function toggle(container: HTMLElement): Promise<void> {
  // A real click: React derives onChange from the click event for checkboxes, so poking `checked` and
  // dispatching change updates the DOM without ever touching component state.
  const box = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
  await act(async () => {
    box.click();
  });
}

describe("composer operator control", () => {
  it("offers the control only to a session holding admin credentials", async () => {
    const without = await render(<Composer onSend={async () => {}} placeholder="msg" />);
    expect(without.textContent).not.toContain("operator directive");

    const withAdmin = await render(<Composer onSend={async () => {}} placeholder="msg" canDirect />);
    expect(withAdmin.textContent).toContain("send as operator directive");
  });

  it("sends the flag only when the box is checked, and unlatches it afterwards", async () => {
    const onSend = vi.fn(async () => {});
    const container = await render(<Composer onSend={onSend} placeholder="msg" canDirect />);
    const box = () => container.querySelector('input[type="checkbox"]') as HTMLInputElement;

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await type(textarea, "an ordinary reply");
    await pressEnter(textarea);
    expect(onSend).toHaveBeenLastCalledWith("an ordinary reply", [], false);

    await toggle(container);
    expect(box().checked).toBe(true);
    expect(container.textContent).toContain("operator directive — posts as the admin participant");

    await type(textarea, "redeploy staging now");
    await pressEnter(textarea);
    expect(onSend).toHaveBeenLastCalledWith("redeploy staging now", [], true);
    // Privilege never persists across sends: the next message is ordinary unless someone says otherwise.
    expect(box().checked).toBe(false);
  });

  it("threads the flag through ConversationView", async () => {
    const onSend = vi.fn(async () => {});
    const container = await render(
      <ConversationView api={stubApi()} conversation={conversation} messages={[]} me={me} onSend={onSend} canDirect />,
    );
    await toggle(container);
    await type(container.querySelector("textarea") as HTMLTextAreaElement, "quiet in there");
    await pressEnter(container.querySelector("textarea") as HTMLTextAreaElement);
    expect(onSend).toHaveBeenCalledWith("quiet in there", [], true);
  });

  it("shows an operator message as one in the transcript", async () => {
    const container = await render(
      <ConversationView
        api={stubApi()}
        conversation={conversation}
        messages={[
          {
            id: 1,
            conversationId: "room-1",
            authorId: "p_admin",
            authorKind: "human",
            authorName: "admin",
            body: "redeploy staging now",
            replyTo: null,
            authority: "operator",
            createdAt: new Date().toISOString(),
          },
        ]}
        me={me}
        onSend={async () => {}}
      />,
    );
    expect(container.textContent).toContain("operator");
  });
});

describe("client operator send", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function stubFetch(): { current: Headers } {
    const captured: { current: Headers } = { current: new Headers() };
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      captured.current = new Headers(init?.headers);
      return new Response(JSON.stringify({ message: {} }), { status: 201, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return captured;
  }

  it("signs the request when sending as operator", async () => {
    const captured = stubFetch();
    const api = createApiClient({ adminToken: () => "admin-token-value" });
    await api.send("room-1", "directive", undefined, undefined, true);
    expect(captured.current.get("authorization")).toBe("Bearer admin-token-value");
  });

  it("keeps an ordinary send unauthenticated, as a session request", async () => {
    const captured = stubFetch();
    const api = createApiClient({ adminToken: () => "admin-token-value" });
    await api.send("room-1", "hello", undefined, undefined, false);
    expect(captured.current.get("authorization")).toBeNull();
  });

  it("refuses rather than downgrading when the credential is gone", async () => {
    const fetchStub = vi.fn();
    globalThis.fetch = fetchStub as unknown as typeof fetch;
    const api = createApiClient({ adminToken: () => undefined });
    await expect(api.send("room-1", "directive", undefined, undefined, true)).rejects.toThrow(/admin credentials/i);
    // Nothing left the browser: a silently unprivileged message is worse than an error.
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
