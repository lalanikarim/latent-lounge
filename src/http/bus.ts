// In-process fan-out for newly appended messages. SSE handlers subscribe here after their
// catch-up read; correctness comes from the cursor filter, not from perfect timing.
import type { Message } from "../store/index.ts";

/**
 * Something worth telling a connected client about that is not a chat message — currently approval
 * requests. Notices carry no cursor: they are nudges, and a client that misses one catches up by
 * refetching the queue it points at.
 */
export type Notice =
  | { readonly type: "approval_requested"; readonly approvalId: number; readonly agentId: string; readonly toolName: string }
  | { readonly type: "approval_decided"; readonly approvalId: number; readonly decision: "approved" | "denied" };

/**
 * Changes to a conversation that are not new messages: a message removed or restored, someone muted, a
 * room renamed. Like notices these carry no cursor — they are nudges telling a client that what it is
 * looking at is stale, and the fix is a refetch. Delivered only to members of the conversation concerned,
 * so a removal does not announce itself to the whole server.
 */
export type ConversationEvent =
  | { readonly type: "message_removed"; readonly conversationId: string; readonly messageId: number; readonly removedByName: string; readonly reason: string }
  | { readonly type: "message_restored"; readonly conversationId: string; readonly messageId: number }
  | { readonly type: "participant_muted"; readonly conversationId: string; readonly participantId: string }
  | { readonly type: "participant_unmuted"; readonly conversationId: string; readonly participantId: string }
  | { readonly type: "room_renamed"; readonly conversationId: string; readonly name: string }
  /**
   * A room exists now that did not a moment ago. Unlike the others this one is not membership-scoped:
   * nobody has joined yet, and the room browser is open to every signed-in participant anyway. Without
   * it, a new room appears in other people's sidebars only when they happen to reload.
   */
  | { readonly type: "room_created"; readonly conversationId: string; readonly name: string };

/**
 * Shared read-through cache for the duration of a single publish.
 *
 * Fan-out is synchronous, so every subscriber to one message can share a single answer for questions
 * whose reply is the same for all of them — "who is in this room?" above all. Without this, each SSE
 * connection asked the store per message: at 200 connections that was 201 queries per published message
 * and roughly a third of the server's CPU (SPIKE-HA.md §1). The scope lives only for one publish, so it
 * never needs invalidating — membership changes are simply visible to the next message.
 */
export interface DeliveryContext {
  memo<T>(key: string, compute: () => T): T;
}

/** A fresh scope for one publish. Not exported for reuse outside the bus except for catch-up reads. */
export function createDeliveryScope(): DeliveryContext {
  const values = new Map<string, unknown>();
  return {
    memo<T>(key: string, compute: () => T): T {
      if (values.has(key)) return values.get(key) as T;
      const value = compute();
      values.set(key, value);
      return value;
    },
  };
}

/** Listeners may ignore `delivery`; it exists so fan-out can share work between them. */
export type BusListener = (message: Message, delivery: DeliveryContext) => void;
export type NoticeListener = (notice: Notice) => void;
export type ConversationEventListener = (event: ConversationEvent, delivery: DeliveryContext) => void;

export class MessageBus {
  #listeners = new Set<BusListener>();
  #noticeListeners = new Set<NoticeListener>();
  #conversationListeners = new Set<ConversationEventListener>();

  publish(message: Message): void {
    // One shared scope for the whole fan-out; see DeliveryContext.
    const delivery = createDeliveryScope();
    for (const listener of this.#listeners) {
      // A slow or broken subscriber must not break message posting, and must not block others.
      try {
        listener(message, delivery);
      } catch {
        this.#listeners.delete(listener);
      }
    }
  }

  publishNotice(notice: Notice): void {
    for (const listener of this.#noticeListeners) {
      try {
        listener(notice);
      } catch {
        this.#noticeListeners.delete(listener);
      }
    }
  }

  publishConversationEvent(event: ConversationEvent): void {
    const delivery = createDeliveryScope();
    for (const listener of this.#conversationListeners) {
      try {
        listener(event, delivery);
      } catch {
        this.#conversationListeners.delete(listener);
      }
    }
  }

  subscribeConversationEvents(listener: ConversationEventListener): () => void {
    this.#conversationListeners.add(listener);
    return () => this.#conversationListeners.delete(listener);
  }

  subscribeNotices(listener: NoticeListener): () => void {
    this.#noticeListeners.add(listener);
    return () => this.#noticeListeners.delete(listener);
  }

  subscribe(listener: BusListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get size(): number {
    return this.#listeners.size;
  }
}
