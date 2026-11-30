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

export type BusListener = (message: Message) => void;
export type NoticeListener = (notice: Notice) => void;

export class MessageBus {
  #listeners = new Set<BusListener>();
  #noticeListeners = new Set<NoticeListener>();

  publish(message: Message): void {
    for (const listener of this.#listeners) {
      // A slow or broken subscriber must not break message posting, and must not block others.
      try {
        listener(message);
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
