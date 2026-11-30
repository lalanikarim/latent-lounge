// The reducer is where SSE replays, optimistic sends, and reconnect overlap meet; these are the
// invariants that keep the transcript from duplicating or losing messages.
import { describe, expect, it } from "vitest";
import {
  chatReducer,
  initialChatState,
  visibleMessages,
  type ChatState,
  type PendingMessage,
} from "../src/state/chat.ts";
import type { Message } from "../src/api/types.ts";

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    conversationId: "conv-1",
    authorId: "p-2",
    authorKind: "human",
    authorName: "Other",
    body: "hello",
    replyTo: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function pending(overrides: Partial<PendingMessage> = {}): PendingMessage {
  return {
    tempId: "tmp-1",
    conversationId: "conv-1",
    authorId: "me",
    authorName: "Me",
    body: "typing",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const seeded = (messages: Message[]): ChatState =>
  messages.reduce((state, m) => chatReducer(state, { type: "message received", message: m }), initialChatState);

describe("chat reducer", () => {
  it("keeps the log ordered and deduplicated across duplicate deliveries", () => {
    const state = seeded([message({ id: 5 }), message({ id: 3 }), message({ id: 5 })]);
    expect(state.messages["conv-1"]?.map((m) => m.id)).toEqual([3, 5]);
  });

  it("advances the cursor monotonically, ignoring older messages", () => {
    let state = seeded([message({ id: 42 })]);
    state = chatReducer(state, { type: "message received", message: message({ id: 7 }) });
    expect(state.cursor).toBe(42);
    state = chatReducer(state, { type: "cursor", cursor: 10 });
    expect(state.cursor).toBe(42);
    state = chatReducer(state, { type: "cursor", cursor: 99 });
    expect(state.cursor).toBe(99);
  });

  it("merges backfilled history with streamed messages without duplicates", () => {
    let state = seeded([message({ id: 4 }), message({ id: 6 })]);
    state = chatReducer(state, {
      type: "history loaded",
      conversationId: "conv-1",
      messages: [message({ id: 3 }), message({ id: 4 }), message({ id: 5 })],
    });
    expect(state.messages["conv-1"]?.map((m) => m.id)).toEqual([3, 4, 5, 6]);
  });

  it("keeps messages from different conversations apart", () => {
    const state = seeded([message({ id: 1, conversationId: "a" }), message({ id: 2, conversationId: "b" })]);
    expect(state.messages["a"]?.map((m) => m.id)).toEqual([1]);
    expect(state.messages["b"]?.map((m) => m.id)).toEqual([2]);
  });

  it("shows an optimistic message until the server echo retires it", () => {
    let state = chatReducer(initialChatState, { type: "pending added", pending: pending({ body: "hi there" }) });
    expect(visibleMessages(state, "conv-1").map((m) => m.body)).toEqual(["hi there"]);

    state = chatReducer(state, { type: "message received", message: message({ id: 9, authorId: "me", body: "hi there" }) });
    const visible = visibleMessages(state, "conv-1");
    expect(visible).toHaveLength(1);
    expect(visible[0]?.id).toBe(9);
    expect(state.pending).toHaveLength(0);
  });

  it("does not retire an optimistic copy of a different body", () => {
    let state = chatReducer(initialChatState, { type: "pending added", pending: pending({ body: "one" }) });
    state = chatReducer(state, { type: "message received", message: message({ authorId: "me", body: "two" }) });
    expect(visibleMessages(state, "conv-1")).toHaveLength(2);
  });

  it("marks a failed send instead of dropping it silently", () => {
    let state = chatReducer(initialChatState, { type: "pending added", pending: pending() });
    state = chatReducer(state, { type: "pending settled", tempId: "tmp-1", error: "boom" });
    expect(state.pending[0]?.failed).toBe("boom");
  });

  it("lets a refetched tombstone replace the text it redacts", () => {
    // Same id, different body: the server is authoritative, so keeping the locally-held original after a
    // moderator removed it would keep showing removed content.
    let state = chatReducer(initialChatState, { type: "history loaded", conversationId: "conv-1", messages: [message({ id: 4, body: "the secret" })] });
    state = chatReducer(state, {
      type: "history loaded",
      conversationId: "conv-1",
      messages: [message({ id: 4, body: "[removed by moderator]", removal: { removedBy: "p-mod", removedByName: "Mod", reason: "leaked a key", removedAt: "" } })],
    });
    const [only] = state.messages["conv-1"] ?? [];
    expect(only?.body).toBe("[removed by moderator]");
    expect(only?.removal?.removedByName).toBe("Mod");
  });

  it("keeps a restored message's original text after a refetch", () => {
    let state = chatReducer(initialChatState, {
      type: "history loaded",
      conversationId: "conv-1",
      messages: [message({ id: 4, body: "[removed by moderator]", removal: { removedBy: null, removedByName: "Mod", reason: "", removedAt: "" } })],
    });
    state = chatReducer(state, { type: "history loaded", conversationId: "conv-1", messages: [message({ id: 4, body: "back again", removal: null })] });
    expect(state.messages["conv-1"]?.[0]?.body).toBe("back again");
  });

  it("sorts conversations by title for a stable sidebar", () => {
    const state = chatReducer(initialChatState, {
      type: "conversations loaded",
      conversations: [
        { id: "2", kind: "room", title: "Zeta", peer: null, createdAt: "" },
        { id: "1", kind: "room", title: "Alpha", peer: null, createdAt: "" },
      ],
    });
    expect(state.conversations.map((c) => c.title)).toEqual(["Alpha", "Zeta"]);
  });
});
