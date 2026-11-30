// SSE subscription with cursor reconnect. The server replays from `after` on every connect, so the
// only job here is to keep the cursor current and reconnect with backoff (SPEC §4: no loss, no
// duplicates — the reducer dedupes by message id).
import { useEffect } from "react";
import type { Dispatch } from "react";
import type { Message } from "../api/types.ts";
import type { StreamConversationEvent, StreamNotice } from "../api/notices.ts";
import type { ChatAction } from "../state/chat.ts";

export type StreamOptions = {
  /** Start strictly after this id. Reconnects use the live cursor, not this value. */
  after: number;
  dispatch: Dispatch<ChatAction>;
  enabled: boolean;
  /**
   * Something happened outside the message log (an approval request arrived). Notices carry no
   * cursor, so treating them as "reload what you are showing" is the correct reaction — and missing
   * one costs a refetch, not a gap.
   */
  onNotice?: ((notice: StreamNotice) => void) | undefined;
  /**
   * A moderation change in a conversation this client can see. Like notices, these are nudges: the
   * reaction is to refetch what is on screen, and missing one costs freshness rather than correctness.
   */
  onConversationEvent?: ((event: StreamConversationEvent) => void) | undefined;
};

const MAX_BACKOFF_MS = 15_000;

export function useChatStream({ after, dispatch, enabled, onNotice, onConversationEvent }: StreamOptions): void {
  // `onNotice` participates in the effect's identity, so callers must pass a stable callback: an
  // inline arrow would tear down and reconnect the event stream on every render.
  useEffect(() => {
    if (!enabled) return;

    let source: EventSource | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let closed = false;
    let cursor = after;

    const connect = (): void => {
      if (closed) return;
      dispatch({ type: "status", status: "connecting" });
      source = new EventSource(`/stream?after=${cursor}`, { withCredentials: true });

      source.addEventListener("open", () => {
        attempt = 0;
        dispatch({ type: "status", status: "open" });
      });

      source.addEventListener("hello", (event) => {
        const data = JSON.parse((event as MessageEvent<string>).data) as { cursor: number };
        cursor = Math.max(cursor, data.cursor);
        dispatch({ type: "cursor", cursor });
      });

      source.addEventListener("message", (event) => {
        const message = JSON.parse((event as MessageEvent<string>).data) as Message;
        cursor = Math.max(cursor, message.id);
        dispatch({ type: "message received", message });
      });

      source.addEventListener("notice", (event) => {
        onNotice?.(JSON.parse((event as MessageEvent<string>).data) as StreamNotice);
      });

      source.addEventListener("conversation", (event) => {
        onConversationEvent?.(JSON.parse((event as MessageEvent<string>).data) as StreamConversationEvent);
      });

      source.addEventListener("error", () => {
        source?.close();
        if (closed) return;
        dispatch({ type: "status", status: "error" });
        const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** attempt);
        attempt += 1;
        retryTimer = setTimeout(connect, delay);
      });
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      source?.close();
    };
  }, [after, dispatch, enabled, onNotice, onConversationEvent]);
}
