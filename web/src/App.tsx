import { useCallback, useEffect, useMemo, useReducer, useState, type JSX } from "react";
import { AdminPanel } from "./components/AdminPanel.tsx";
import { ApprovalInbox } from "./components/ApprovalInbox.tsx";
import { ConversationView } from "./components/ConversationView.tsx";
import { LoginScreen } from "./components/LoginScreen.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { useChatStream } from "./hooks/useChatStream.ts";
import type { Message } from "./api/types.ts";
import type { StreamConversationEvent, StreamNotice } from "./api/notices.ts";
import { chatReducer, initialChatState, visibleMessages, type PendingMessage } from "./state/chat.ts";
import { useSession } from "./state/session.tsx";

export function App(): JSX.Element {
  // `adminEnabled` is whether admin credentials are held, not who `/session` reports: the browser's
  // identity stays the guest session and the bearer rides only on admin calls. So role checks that gate
  // admin-only actions have to consult it — `me.isAdmin` never turns true in this client by design.
  const { api, me, ready, adminEnabled } = useSession();
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<"chat" | "admin">("chat");
  const [refreshToken, setRefreshToken] = useState(0);
  /** Bumped by server notices so the admin's approval queue reloads itself. */
  const [approvalsTick, setApprovalsTick] = useState(0);
  // Only approval traffic moves the inbox. Bumping on every notice would refetch the queue each time somebody
  // posted a message, which is noise at best and a self-inflicted flood in a busy room.
  const noticeWasSeen = useCallback((notice: StreamNotice) => {
    if (notice.type === "approval_requested" || notice.type === "approval_decided") setApprovalsTick((tick) => tick + 1);
  }, []);
  /** Transient message about a moderation action, shown as a toast. */
  const [flash, setFlash] = useState<string | null>(null);
  const say = useCallback((message: string) => {
    setFlash(message);
    window.setTimeout(() => setFlash((current) => (current === message ? null : current)), 4000);
  }, []);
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

  // Backfill the log for whichever conversation is open; SSE covers everything else. Bumped by
  // moderation events so a tombstone replaces the text it redacts without a page refresh.
  const [historyTick, setHistoryTick] = useState(0);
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
  }, [api, me, selectedId, historyTick]);

  useChatStream({
    after: 0,
    dispatch,
    enabled: me !== null,
    // Notices are cursorless nudges: the right reaction is "reload what you are showing". Stable,
    // because a new identity here would tear down and reconnect the event stream.
    onNotice: noticeWasSeen,
    // Moderation changes are nudges too: reload the conversation they touched, and reload the list of
    // conversations when a room was renamed (the title lives there, not in the log).
    onConversationEvent: useCallback((event: StreamConversationEvent) => {
      // Removals and restores change the transcript on screen; renames, new rooms, and mute changes all
      // change the conversation list itself (titles and the `muted` flag live there, not in the log).
      setHistoryTick((tick) => tick + 1);
      if (event.type === "room_renamed" || event.type === "room_created" || event.type === "participant_muted" || event.type === "participant_unmuted") {
        setRefreshToken((token) => token + 1);
      }
    }, []),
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
    async (body: string, attachments: string[] = [], asOperator = false): Promise<void> => {
      if (me === null || selectedId === null) return;
      const pending: PendingMessage = {
        tempId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        conversationId: selectedId,
        authorId: me.id,
        authorName: me.displayName,
        body,
        // Marked locally so the operator chip appears immediately rather than after the round trip. The
        // author shown while sending is still this session's; the server answers with the admin participant,
        // who is the real author of a directive, and that replaces it.
        ...(asOperator ? { authority: "operator" as const } : {}),
        createdAt: new Date().toISOString(),
      };
      dispatch({ type: "pending added", pending });
      try {
        const { message } = await api.send(
          selectedId,
          body,
          undefined,
          attachments.length > 0 ? attachments : undefined,
          asOperator,
        );
        dispatch({ type: "message received", message });
        dispatch({ type: "pending settled", tempId: pending.tempId });
      } catch (cause) {
        dispatch({ type: "pending settled", tempId: pending.tempId, error: cause instanceof Error ? cause.message : "send failed" });
      }
    },
    [api, me, selectedId],
  );

  const removeMessage = useCallback(
    async (message: Message): Promise<void> => {
      const reason = window.prompt("Remove this message? Optionally tell people why:", "") ?? "";
      try {
        await api.removeMessage(message.id, reason.trim());
        setHistoryTick((tick) => tick + 1);
        say("Message removed.");
      } catch (cause) {
        say(cause instanceof Error ? cause.message : "could not remove message");
      }
    },
    [api, say],
  );

  const restoreMessage = useCallback(
    async (message: Message): Promise<void> => {
      try {
        await api.restoreMessage(message.id);
        setHistoryTick((tick) => tick + 1);
        say("Message restored.");
      } catch (cause) {
        say(cause instanceof Error ? cause.message : "could not restore message");
      }
    },
    [api, say],
  );

  const renameRoom = useCallback(
    async (name: string): Promise<void> => {
      if (selectedId === null) return;
      try {
        await api.renameRoom(selectedId, name);
        setRefreshToken((token) => token + 1);
      } catch (cause) {
        say(cause instanceof Error ? cause.message : "could not rename room");
      }
    },
    [api, selectedId, say],
  );

  const muteInRoom = useCallback(
    async (participantId: string): Promise<void> => {
      if (selectedId === null) return;
      try {
        await api.muteMember(selectedId, participantId);
        setHistoryTick((tick) => tick + 1);
        setRefreshToken((token) => token + 1);
      } catch (cause) {
        say(cause instanceof Error ? cause.message : "could not mute");
      }
    },
    [api, selectedId, say],
  );

  const unmuteInRoom = useCallback(
    async (participantId: string): Promise<void> => {
      if (selectedId === null) return;
      try {
        await api.unmuteMember(selectedId, participantId);
        setHistoryTick((tick) => tick + 1);
        setRefreshToken((token) => token + 1);
      } catch (cause) {
        say(cause instanceof Error ? cause.message : "could not unmute");
      }
    },
    [api, selectedId, say],
  );

  const canModerate = me !== null && (me.isModerator === true || me.isAdmin === true);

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

      {flash !== null ? (
        <div role="status" className="pointer-events-none fixed bottom-4 right-4 z-50 rounded-lg border border-line bg-surface-raised px-3 py-2 text-xs shadow-lg">
          {flash}
        </div>
      ) : null}

      {view === "admin" ? (
        <AdminPanel approvalsTick={approvalsTick} onModeratorChanged={() => setRefreshToken((token) => token + 1)} />
      ) : (
        <>
          {/* The operator's inbox lives where they are already looking, not one tab away. */}
          <ApprovalInbox tick={approvalsTick} onOpenQueue={() => setView("admin")} />
          <ConversationView
          api={api}
          conversation={selected}
          messages={messages}
          me={me}
          onSend={send}
          canModerate={canModerate}
          canManageAgents={adminEnabled || me.isAdmin === true}
          canDirect={adminEnabled}
          onRemoveMessage={(message) => void removeMessage(message)}
          onRestoreMessage={(message) => void restoreMessage(message)}
          onRename={(name) => void renameRoom(name)}
          onMute={(participantId) => void muteInRoom(participantId)}
          onUnmute={(participantId) => void unmuteInRoom(participantId)}
          />
        </>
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
