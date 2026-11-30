// SSE subscription with cursor reconnect. The server replays from `after` on every connect, so the
// only job here is to keep the cursor current and reconnect with backoff (SPEC §4: no loss, no
// duplicates — the reducer dedupes by message id).
import { useEffect } from "react";
import type { Dispatch } from "react";
import type { Message } from "../api/types.ts";
import type { ChatAction } from "../state/chat.ts";

export type StreamOptions = {
  /** Start strictly after this id. Reconnects use the live cursor, not this value. */
  after: number;
  dispatch: Dispatch<ChatAction>;
  enabled: boolean;
};

const MAX_BACKOFF_MS = 15_000;

export function useChatStream({ after, dispatch, enabled }: StreamOptions): void {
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
  }, [after, dispatch, enabled]);
}
