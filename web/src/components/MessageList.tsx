import { useEffect, useRef, type JSX } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Attachment, Message } from "../api/types.ts";
import { AuthorBadge } from "./AuthorBadge.tsx";

/** Actions a moderator can take on a single message. Absent for everyone else. */
export type MessageActions = {
  remove: (message: Message) => void;
  restore: (message: Message) => void;
};

/** One transcript row: author, kind badge, markdown body, attachments — or its tombstone. */
export function MessageItem({
  message,
  isOwn,
  actions,
}: {
  message: Message;
  isOwn: boolean;
  actions?: MessageActions | undefined;
}): JSX.Element {
  const removed = message.removal ?? null;

  return (
    <article className={`group flex gap-3 px-4 py-1.5 hover:bg-surface-raised/60 ${isOwn ? "bg-surface-raised/30" : ""}`}>
      <Avatar name={message.authorName} kind={message.authorKind} />
      <div className="min-w-0 flex-1">
        <header className="flex items-baseline gap-2">
          <span className={`truncate text-sm font-semibold ${removed === null ? "" : "text-muted line-through"}`}>{message.authorName}</span>
          <AuthorBadge kind={message.authorKind} />
          {message.authority === "operator" ? (
            <span
              className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-warning"
              title="Signed with the admin credential: an instruction to agents, not participant chatter"
            >
              operator
            </span>
          ) : null}
          <time className="text-[11px] text-muted" dateTime={message.createdAt}>
            {formatTime(message.createdAt)}
          </time>
          {removed !== null ? (
            <span className="rounded bg-danger/15 px-1.5 py-0.5 text-[10px] text-danger" title={`Removed by ${removed.removedByName}${removed.reason === "" ? "" : `: ${removed.reason}`}`}>
              removed
            </span>
          ) : null}
        </header>

        {removed === null ? (
          <>
            <div className="prose-chat mt-0.5 text-sm text-ink/90">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.body}</ReactMarkdown>
            </div>
            {(message.attachments ?? []).length > 0 ? <Attachments items={message.attachments ?? []} /> : null}
          </>
        ) : (
          /* The original text is gone from the read path; say so plainly rather than showing nothing,
             which reads like a bug and invites people to ask for it back in channel. */
          <p className="mt-0.5 text-sm italic text-muted">
            {message.body}
            {removed.reason === "" ? "" : <span className="not-italic"> — {removed.reason}</span>}
          </p>
        )}
      </div>

      {actions !== undefined ? (
        <div className="flex shrink-0 items-start gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
          {removed === null ? (
            <button type="button" onClick={() => actions.remove(message)} className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:border-danger hover:text-danger" title="Remove this message from the conversation">
              remove
            </button>
          ) : (
            <button type="button" onClick={() => actions.restore(message)} className="rounded border border-line px-1.5 py-0.5 text-[10px] text-muted hover:border-accent hover:text-accent" title="Restore this message">
              restore
            </button>
          )}
        </div>
      ) : null}
    </article>
  );
}

/** Images inline at a readable but context-friendly size; anything else is a labelled link. */
function Attachments({ items }: { items: Attachment[] }): JSX.Element {
  return (
    <ul className="mt-1.5 flex flex-wrap gap-2">
      {items.map((item) => {
        const url = `/attachments/${encodeURIComponent(item.id)}`;
        if (item.contentType.startsWith("image/")) {
          return (
            <li key={item.id}>
              <a href={url} target="_blank" rel="noreferrer">
                <img src={url} alt="" loading="lazy" className="max-h-64 max-w-[min(100%,24rem)] rounded-lg border border-line" />
              </a>
            </li>
          );
        }
        return (
          <li key={item.id}>
            <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-2 py-1 text-[11px] hover:border-accent">
              <span className="font-mono uppercase text-muted">{labelFor(item.contentType)}</span>
              <span className="text-muted">{formatBytes(item.sizeBytes)}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}

function labelFor(contentType: string): string {
  const subtype = contentType.split("/")[1] ?? contentType;
  return subtype.slice(0, 4);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Avatar({ name, kind }: { name: string; kind: Message["authorKind"] }): JSX.Element {
  const color = kind === "llm" ? "bg-agent/25 text-agent" : kind === "guest" ? "bg-guest/20 text-guest" : "bg-accent/20 text-accent";
  return (
    <div className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-bold ${color}`} aria-hidden>
      {initials(name)}
    </div>
  );
}

/** Scroll-to-bottom list that only auto-scrolls when the reader is already at the bottom. */
export function MessageList({
  messages,
  meId,
  actions,
}: {
  messages: Message[];
  meId: string | null;
  actions?: MessageActions | undefined;
}): JSX.Element {
  const endRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onScroll = (): void => {
      stickToBottom.current = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => container.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    // scrollIntoView is missing in some test/SSR DOMs; auto-scroll is a nicety, never a crash.
    const end = endRef.current;
    if (stickToBottom.current && typeof end?.scrollIntoView === "function") end.scrollIntoView({ block: "end" });
  }, [messages.length]);

  return (
    <div ref={containerRef} className="flex-1 overflow-y-auto py-2">
      {messages.length === 0 ? <p className="px-4 py-6 text-sm text-muted">No messages yet. Say something.</p> : null}
      {messages.map((message) => (
        <MessageItem
          key={`${message.id}-${message.authorName}`}
          message={message}
          isOwn={meId !== null && message.authorId === meId}
          // A moderator may act on anyone's message; everyone else gets a transcript with no affordances.
          actions={actions === undefined || (actions.remove === undefined && actions.restore === undefined) ? undefined : actions}
        />
      ))}
      <div ref={endRef} />
    </div>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
