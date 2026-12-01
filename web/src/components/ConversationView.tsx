import { useCallback, useEffect, useState, type JSX } from "react";
import type { ApiClient } from "../api/client.ts";
import type { Conversation, Message, Participant } from "../api/types.ts";
import { AgentInvite } from "./AgentInvite.tsx";
import { Composer } from "./Composer.tsx";
import { MessageList } from "./MessageList.tsx";

export type ConversationViewProps = {
  api: ApiClient;
  conversation: Conversation | undefined;
  messages: Message[];
  me: Participant;
  onSend: (body: string, attachments: string[], asOperator?: boolean) => Promise<void>;
  /** May remove messages and mute here (moderator or admin). */
  canModerate?: boolean;
  /** May change who is in this room. Admin-only server-side, so the control is gated the same way. */
  canManageAgents?: boolean;
  /** Holds admin credentials, so may send operator directives here. Gated on the credential, not a role claim. */
  canDirect?: boolean;
  onRemoveMessage?: ((message: Message) => void) | undefined;
  onRestoreMessage?: ((message: Message) => void) | undefined;
  onRename?: ((name: string) => void) | undefined;
  onMute?: ((participantId: string) => void | Promise<void>) | undefined;
  onUnmute?: ((participantId: string) => void | Promise<void>) | undefined;
};

/** One conversation: header with members, transcript, composer. */
export function ConversationView({
  api,
  conversation,
  messages,
  me,
  onSend,
  canModerate = false,
  canManageAgents = false,
  canDirect = false,
  onRemoveMessage,
  onRestoreMessage,
  onRename,
  onMute,
  onUnmute,
}: ConversationViewProps): JSX.Element {
  const [members, setMembers] = useState<Participant[]>([]);
  const [mutedIds, setMutedIds] = useState<Set<string>>(new Set());
  const [showModeration, setShowModeration] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  /** Bumped whenever the roster may have moved (panel opened, mute, invite), so neither view is stale. */
  const [rosterTick, setRosterTick] = useState(0);

  useEffect(() => {
    if (conversation === undefined) {
      setMembers([]);
      return;
    }
    if (conversation.kind === "dm") {
      setMembers(conversation.peer ? [conversation.peer] : []);
      setMutedIds(new Set());
      return;
    }
    let cancelled = false;
    api
      .roomMembers(conversation.id)
      .then((next) => {
        if (!cancelled) setMembers(next);
      })
      .catch(() => {
        if (!cancelled) setMembers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [api, conversation, rosterTick]);

  // The mute list is only fetched where it can be acted on; ordinary members learn their own state
  // from the conversation list instead.
  useEffect(() => {
    if (conversation === undefined || !canModerate || conversation.kind !== "room") {
      setMutedIds(new Set());
      return;
    }
    let cancelled = false;
    api
      .roomModeration(conversation.id)
      .then((muted) => {
        if (!cancelled) setMutedIds(new Set(muted.map((entry) => entry.participantId)));
      })
      .catch(() => {
        if (!cancelled) setMutedIds(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [api, conversation, canModerate, rosterTick]);

  /**
   * Fetch the transcript and hand it to the browser as a file. Rendering happens server-side (one
   * renderer for downloads, curl, and any future CLI), so this only moves bytes and names the file.
   */
  const downloadTranscript = useCallback(async () => {
    if (conversation === undefined || exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const { markdown, filename } = await api.exportMarkdown(conversation.id);
      if (typeof URL.createObjectURL !== "function") return; // non-browser test environment
      const name = filename ?? `${conversation.title.replace(/[^\w-]+/g, "-")}.md`;
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setExportError(cause instanceof Error ? cause.message : "export failed");
    } finally {
      setExporting(false);
    }
  }, [api, conversation, exporting]);

  const rename = useCallback(() => {
    if (conversation === undefined || onRename === undefined) return;
    const name = window.prompt("Room name", conversation.title);
    if (name !== null && name.trim() !== "" && name.trim() !== conversation.title) onRename(name.trim());
  }, [conversation, onRename]);

  if (conversation === undefined) {
    return (
      <section className="flex flex-1 items-center justify-center p-8 text-sm text-muted">
        <p>Pick a room or open a direct message to start chatting.</p>
      </section>
    );
  }

  const title = conversation.kind === "room" ? `# ${conversation.title}` : conversation.title;
  const isMutedHere = conversation.muted === true;

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="flex items-center justify-between gap-4 border-b border-line bg-surface px-4 py-2.5">
        <h2 className="truncate text-sm font-semibold">{title}</h2>
        <div className="flex items-center gap-2">
          {members.length > 0 ? (
            <ul className="hidden items-center gap-1.5 md:flex" aria-label="members">
              {members.slice(0, 8).map((member) => (
                <li
                  key={member.id}
                  title={`${member.displayName} (${member.kind})${mutedIds.has(member.id) ? " — muted" : ""}`}
                  className={`rounded px-1.5 py-0.5 text-[10px] ${
                    mutedIds.has(member.id)
                      ? "bg-danger/15 text-danger line-through"
                      : member.kind === "llm"
                        ? "bg-agent/15 text-agent"
                        : member.kind === "guest"
                          ? "bg-guest/15 text-guest"
                          : "bg-accent/15 text-accent"
                  }`}
                >
                  {member.displayName.split(" ")[0]}
                </li>
              ))}
              {members.length > 8 ? <li className="text-[10px] text-muted">+{members.length - 8}</li> : null}
            </ul>
          ) : (
            <span className="text-[11px] text-muted">{conversation.kind === "room" ? "no members yet" : ""}</span>
          )}

          <button
            type="button"
            onClick={() => void downloadTranscript()}
            disabled={exporting}
            className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:border-accent hover:text-accent disabled:opacity-50"
            title="Download this conversation as Markdown"
          >
            {exporting ? "exporting…" : "export"}
          </button>
          {exportError ? <span className="text-[10px] text-danger">{exportError}</span> : null}

          {canManageAgents && conversation.kind === "room" ? (
            <button
              type="button"
              onClick={() => {
                setShowInvite((open) => {
                  // Opening refetches the roster: someone else may have invited or removed an agent.
                  if (!open) setRosterTick((tick) => tick + 1);
                  return !open;
                });
              }}
              className={`mr-1 rounded border px-1.5 py-0.5 text-[10px] ${showInvite ? "border-accent text-accent" : "border-line text-muted hover:border-accent hover:text-accent"}`}
              title="Invite an agent to this room"
            >
              invite AI
            </button>
          ) : null}

          {canModerate && conversation.kind === "room" ? (
            <>
              <button type="button" onClick={rename} className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:border-accent hover:text-accent" title="Rename this room">
                rename
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowModeration((open) => {
                    // Opening the panel refetches: someone may have joined since this view was rendered.
                    if (!open) setRosterTick((tick) => tick + 1);
                    return !open;
                  });
                }}
                className={`rounded border px-1.5 py-0.5 text-[10px] ${showModeration ? "border-accent text-accent" : "border-line text-muted hover:border-accent hover:text-accent"}`}
                title="Room moderation"
              >
                moderation{mutedIds.size > 0 ? ` (${mutedIds.size})` : ""}
              </button>
            </>
          ) : null}
        </div>
      </header>

      {showInvite && canManageAgents && conversation.kind === "room" ? (
        <AgentInvite
          api={api}
          roomId={conversation.id}
          members={members}
          onChanged={() => setRosterTick((tick) => tick + 1)}
        />
      ) : null}

      {showModeration && canModerate && conversation.kind === "room" ? (
        <div className="border-b border-line bg-surface-raised/40 px-4 py-2">
          <p className="mb-1.5 text-[11px] text-muted">Muting stops someone posting in this room. They keep reading, and they are told.</p>
          <ul className="flex flex-wrap gap-1.5">
            {/* Yourself is not on the list: muting the moderator who is holding the mute button is
                never what this control means, and the server refuses it anyway. */}
            {members
              .filter((member) => member.id !== me.id)
              .map((member) => {
              const muted = mutedIds.has(member.id);
              return (
                <li key={member.id}>
                  <button
                    type="button"
                    // Reload the list only after the call settles: refetching mid-flight reads the
                    // state from before the mute and would flip the button back.
                    onClick={() => {
                      void Promise.resolve(muted ? onUnmute?.(member.id) : onMute?.(member.id)).finally(() =>
                        setRosterTick((tick) => tick + 1),
                      );
                    }}
                    className={`rounded-lg border px-2 py-1 text-[11px] ${muted ? "border-danger/50 text-danger" : "border-line text-muted hover:border-danger hover:text-danger"}`}
                  >
                    {muted ? `unmute ${member.displayName}` : `mute ${member.displayName}`}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <MessageList
        messages={messages}
        meId={me.id}
        actions={
          canModerate && onRemoveMessage !== undefined && onRestoreMessage !== undefined
            ? { remove: onRemoveMessage, restore: onRestoreMessage }
            : undefined
        }
      />
      <Composer
        key={conversation.id}
        onSend={onSend}
        canDirect={canDirect}
        placeholder={conversation.kind === "room" ? `Message ${conversation.title}` : `Message ${conversation.title}`}
        muted={isMutedHere}
        canAttach={conversation.kind === "room"}
        onUpload={async (file) => api.uploadAttachment(file)}
      />
    </section>
  );
}
