import { useEffect, useState, type JSX } from "react";
import type { ApiClient } from "../api/client.ts";
import type { Conversation, Message, Participant } from "../api/types.ts";
import { Composer } from "./Composer.tsx";
import { MessageList } from "./MessageList.tsx";

export type ConversationViewProps = {
  api: ApiClient;
  conversation: Conversation | undefined;
  messages: Message[];
  me: Participant;
  onSend: (body: string) => Promise<void>;
};

/** One conversation: header with members, transcript, composer. */
export function ConversationView({ api, conversation, messages, me, onSend }: ConversationViewProps): JSX.Element {
  const [members, setMembers] = useState<Participant[]>([]);

  useEffect(() => {
    if (conversation === undefined) {
      setMembers([]);
      return;
    }
    if (conversation.kind === "dm") {
      setMembers(conversation.peer ? [conversation.peer] : []);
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
  }, [api, conversation]);

  if (conversation === undefined) {
    return (
      <section className="flex flex-1 items-center justify-center p-8 text-sm text-muted">
        <p>Pick a room or open a direct message to start chatting.</p>
      </section>
    );
  }

  const title = conversation.kind === "room" ? `# ${conversation.title}` : conversation.title;

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="flex items-center justify-between gap-4 border-b border-line bg-surface px-4 py-2.5">
        <h2 className="truncate text-sm font-semibold">{title}</h2>
        {members.length > 0 ? (
          <ul className="hidden items-center gap-1.5 md:flex" aria-label="members">
            {members.slice(0, 8).map((member) => (
              <li
                key={member.id}
                title={`${member.displayName} (${member.kind})`}
                className={`rounded px-1.5 py-0.5 text-[10px] ${
                  member.kind === "llm" ? "bg-agent/15 text-agent" : member.kind === "guest" ? "bg-guest/15 text-guest" : "bg-accent/15 text-accent"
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
      </header>

      <MessageList messages={messages} meId={me.id} />
      <Composer onSend={onSend} placeholder={conversation.kind === "room" ? `Message ${conversation.title}` : `Message ${conversation.title}`} />
    </section>
  );
}
