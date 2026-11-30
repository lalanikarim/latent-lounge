import { useEffect, useRef, type JSX } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Message } from "../api/types.ts";
import { AuthorBadge } from "./AuthorBadge.tsx";

/** One transcript row: author, kind badge, markdown body. */
export function MessageItem({ message, isOwn }: { message: Message; isOwn: boolean }): JSX.Element {
  return (
    <article className={`group flex gap-3 px-4 py-1.5 hover:bg-surface-raised/60 ${isOwn ? "bg-surface-raised/30" : ""}`}>
      <Avatar name={message.authorName} kind={message.authorKind} />
      <div className="min-w-0 flex-1">
        <header className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold">{message.authorName}</span>
          <AuthorBadge kind={message.authorKind} />
          <time className="text-[11px] text-muted" dateTime={message.createdAt}>
            {formatTime(message.createdAt)}
          </time>
        </header>
        <div className="prose-chat mt-0.5 text-sm text-ink/90">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.body}</ReactMarkdown>
        </div>
      </div>
    </article>
  );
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
export function MessageList({ messages, meId }: { messages: Message[]; meId: string | null }): JSX.Element {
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
        <MessageItem key={`${message.id}-${message.authorName}`} message={message} isOwn={meId !== null && message.authorId === meId} />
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
