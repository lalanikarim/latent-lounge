import { useCallback, useEffect, useMemo, useReducer, useState, type JSX } from "react";
import { AdminPanel } from "./components/AdminPanel.tsx";
import { ConversationView } from "./components/ConversationView.tsx";
import { LoginScreen } from "./components/LoginScreen.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { useChatStream } from "./hooks/useChatStream.ts";
import { chatReducer, initialChatState, visibleMessages, type PendingMessage } from "./state/chat.ts";
import { useSession } from "./state/session.tsx";

export function App(): JSX.Element {
  const { api, me, ready } = useSession();
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<"chat" | "admin">("chat");
  const [refreshToken, setRefreshToken] = useState(0);
  /** Bumped by server notices so the admin's approval queue reloads itself. */
  const [approvalsTick, setApprovalsTick] = useState(0);
  const noticeWasSeen = useCallback(() => setApprovalsTick((tick) => tick + 1), []);
  /** Newest message id the user has looked at, per conversation. */
  const [lastSeen, setLastSeen] = useState<Record<string, number>>({});

  // Conversation list and people, refreshed on demand (join/create/DM).
  useEffect(() => {
    if (me === null) return;
    let cancelled = false;
    void api
      .conversations()
      .then((conversations) => {
        if (cancelled) return;
        dispatch({ type: "conversations loaded", conversations });
        setSelectedId((current) => current ?? conversations[0]?.id ?? null);
      })
      .catch(() => undefined);
    void api
      .participants()
      .then((participants) => {
        if (!cancelled) dispatch({ type: "participants loaded", participants });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, me, refreshToken]);

  // Backfill the log for whichever conversation is open; SSE covers everything else.
  useEffect(() => {
    if (me === null || selectedId === null) return;
    let cancelled = false;
    void api
      .messages(selectedId)
      .then((messages) => {
        if (!cancelled) dispatch({ type: "history loaded", conversationId: selectedId, messages });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, me, selectedId]);

  useChatStream({
    after: 0,
    dispatch,
    enabled: me !== null,
    // Notices are cursorless nudges: the right reaction is "reload what you are showing". Stable,
    // because a new identity here would tear down and reconnect the event stream.
    onNotice: noticeWasSeen,
  });

  // Opening a conversation reads it; anything newer elsewhere stays badged.
  useEffect(() => {
    if (selectedId === null) return;
    const newest = state.messages[selectedId]?.at(-1)?.id ?? 0;
    setLastSeen((current) => (current[selectedId] === newest ? current : { ...current, [selectedId]: newest }));
  }, [selectedId, state.messages]);

  const unreadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, messages] of Object.entries(state.messages)) {
      const newest = messages.at(-1)?.id ?? 0;
      if (id !== selectedId && newest > (lastSeen[id] ?? 0)) ids.add(id);
    }
    return ids;
  }, [state.messages, selectedId, lastSeen]);

  const selectConversation = useCallback((id: string) => {
    setSelectedId(id);
    setView("chat");
  }, []);

  const send = useCallback(
    async (body: string): Promise<void> => {
      if (me === null || selectedId === null) return;
      const pending: PendingMessage = {
        tempId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        conversationId: selectedId,
        authorId: me.id,
        authorName: me.displayName,
        body,
        createdAt: new Date().toISOString(),
      };
      dispatch({ type: "pending added", pending });
      try {
        const { message } = await api.send(selectedId, body);
        dispatch({ type: "message received", message });
        dispatch({ type: "pending settled", tempId: pending.tempId });
      } catch (cause) {
        dispatch({ type: "pending settled", tempId: pending.tempId, error: cause instanceof Error ? cause.message : "send failed" });
      }
    },
    [api, me, selectedId],
  );

  const conversations = useMemo(() => state.conversations, [state.conversations]);
  const selected = conversations.find((conversation) => conversation.id === selectedId);
  const messages = useMemo(() => (selectedId === null ? [] : visibleMessages(state, selectedId)), [state, selectedId]);

  if (!ready) return <Splash label="Connecting…" />;
  if (me === null) return <LoginScreen />;

  return (
    <div className="flex h-full overflow-hidden">
      <Sidebar
        api={api}
        me={me}
        conversations={conversations}
        unread={unreadIds}
        selectedId={selectedId}
        onSelect={selectConversation}
        view={view}
        onSwitchView={setView}
        status={state.status}
        refreshToken={refreshToken}
        onChanged={() => setRefreshToken((token) => token + 1)}
      />

      {view === "admin" ? (
        <AdminPanel approvalsTick={approvalsTick} />
      ) : (
        <ConversationView api={api} conversation={selected} messages={messages} me={me} onSend={send} />
      )}
    </div>
  );
}

function Splash({ label }: { label: string }): JSX.Element {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted">
      <p>{label}</p>
    </div>
  );
}
