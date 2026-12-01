// Chat state as a pure reducer: SSE events, HTTP loads, and optimistic sends all funnel through
// here so the reconciliation rules live in one testable place.
import type { Conversation, Message, Participant } from "../api/types.ts";

/** A message we have sent but not yet seen echoed back on the stream. */
export type PendingMessage = {
  tempId: string;
  conversationId: string;
  authorId: string;
  authorName: string;
  body: string;
  /** Mirrors Message.authority so an operator directive is labelled while it is still in flight. */
  authority?: "participant" | "operator";
  createdAt: string;
  failed?: string | undefined;
};

export type ConnectionStatus = "connecting" | "open" | "error";

export type ChatState = {
  conversations: Conversation[];
  participants: Participant[];
  /** Per-conversation log in ascending id order, server messages only. */
  messages: Record<string, Message[]>;
  pending: PendingMessage[];
  /** Highest message id seen on the stream; the reconnect cursor (SPEC §4). */
  cursor: number;
  status: ConnectionStatus;
};

export const initialChatState: ChatState = {
  conversations: [],
  participants: [],
  messages: {},
  pending: [],
  cursor: 0,
  status: "connecting",
};

export type ChatAction =
  | { type: "conversations loaded"; conversations: Conversation[] }
  | { type: "participants loaded"; participants: Participant[] }
  | { type: "history loaded"; conversationId: string; messages: Message[] }
  | { type: "message received"; message: Message }
  | { type: "cursor"; cursor: number }
  | { type: "status"; status: ConnectionStatus }
  | { type: "pending added"; pending: PendingMessage }
  | { type: "pending settled"; tempId: string; error?: string };

/** Idempotent insert: replays and reconnect overlap must never duplicate a message. */
function mergeMessages(existing: readonly Message[], incoming: readonly Message[]): Message[] {
  // Later writes win per id. That matters beyond deduplication: when a moderator removes a message the
  // refetch carries the same id with a tombstone body, and keeping the locally-held original would show
  // content that has just been removed.
  const byId = new Map<number, Message>();
  for (const message of existing) byId.set(message.id, message);
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** An echoed message retires the optimistic copy it stands for. */
function isSameTurn(pending: PendingMessage, message: Message): boolean {
  return pending.conversationId === message.conversationId && pending.body === message.body && pending.authorId === message.authorId;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "conversations loaded":
      return { ...state, conversations: [...action.conversations].sort((a, b) => a.title.localeCompare(b.title)) };

    case "participants loaded":
      return { ...state, participants: action.participants };

    case "history loaded":
      return {
        ...state,
        messages: { ...state.messages, [action.conversationId]: mergeMessages(state.messages[action.conversationId] ?? [], action.messages) },
      };

    case "message received": {
      const { message } = action;
      const current = state.messages[message.conversationId] ?? [];
      if (current.some((existing) => existing.id === message.id)) return state; // duplicate delivery
      return {
        ...state,
        cursor: Math.max(state.cursor, message.id),
        messages: { ...state.messages, [message.conversationId]: mergeMessages(current, [message]) },
        pending: state.pending.filter((item) => !isSameTurn(item, message)),
      };
    }

    case "cursor":
      return { ...state, cursor: Math.max(state.cursor, action.cursor) };

    case "status":
      return { ...state, status: action.status };

    case "pending added":
      return { ...state, pending: [...state.pending, action.pending] };

    case "pending settled":
      return {
        ...state,
        pending: action.error
          ? state.pending.map((item) => (item.tempId === action.tempId ? { ...item, failed: action.error } : item))
          : state.pending.filter((item) => item.tempId !== action.tempId),
      };
  }
}

/** Server log plus anything still in flight, for rendering one conversation. */
export function visibleMessages(state: ChatState, conversationId: string): Message[] {
  const pending = state.pending
    .filter((item) => item.conversationId === conversationId)
    .map((item): Message => ({
      id: Number.MAX_SAFE_INTEGER - hash(item.tempId), // sorts after every real message, stably
      conversationId: item.conversationId,
      authorId: item.authorId,
      authorKind: "human",
      authorName: item.authorName,
      body: item.body,
      replyTo: null,
      removal: null,
      attachments: [],
      createdAt: item.createdAt,
    }));
  return [...(state.messages[conversationId] ?? []), ...pending];
}

function hash(value: string): number {
  let total = 1;
  for (let i = 0; i < value.length; i += 1) total = (total * 31 + value.charCodeAt(i)) % 100_000;
  return total;
}
