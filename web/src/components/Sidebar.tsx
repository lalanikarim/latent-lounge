import { useEffect, useState, type JSX, type ReactNode } from "react";
import type { ApiClient } from "../api/client.ts";
import type { Conversation, Participant, Room } from "../api/types.ts";
import { useSession } from "../state/session.tsx";
import { AuthorBadge } from "./AuthorBadge.tsx";

export type SidebarProps = {
  api: ApiClient;
  me: Participant;
  conversations: Conversation[];
  /** Conversations with activity the user has not looked at. */
  unread: Set<string>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  view: "chat" | "admin";
  onSwitchView: (view: "chat" | "admin") => void;
  status: "connecting" | "open" | "error";
  /** Bumped by the parent whenever conversations may have changed. */
  refreshToken: number;
  onChanged: () => void;
};

export function Sidebar({
  api,
  me,
  conversations,
  unread,
  selectedId,
  onSelect,
  view,
  onSwitchView,
  status,
  refreshToken,
  onChanged,
}: SidebarProps): JSX.Element {
  const { adminEnabled, setAdminToken, signOut } = useSession();
  const [rooms, setRooms] = useState<Room[]>([]);
  const [people, setPeople] = useState<Participant[]>([]);
  const [browsing, setBrowsing] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api.rooms(), api.participants()])
      .then(([nextRooms, participants]) => {
        if (cancelled) return;
        setRooms(nextRooms);
        setPeople(participants.filter((person) => person.id !== me.id));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, me.id, refreshToken]);

  const joinable = rooms.filter((room) => !room.isMember);
  const roomChats = conversations.filter((conversation) => conversation.kind === "room");
  const directMessages = conversations.filter((conversation) => conversation.kind === "dm");

  /**
   * People you could open a DM with right now, offered here rather than only inside the collapsed room
   * browser several scrolls down. An empty Direct messages section otherwise reads as "there is nobody to
   * talk to", when in fact there are agents sitting in the next room.
   */
  const existingPeers = new Set(directMessages.map((conversation) => conversation.peer?.id));
  const dmCandidates = people.filter((person) => {
    if (existingPeers.has(person.id)) return false;
    // The server refuses guest-to-guest DMs, so offering that row would only produce a failure.
    return !(me.kind === "guest" && person.kind === "guest");
  });

  const createRoom = async (): Promise<void> => {
    const name = newRoomName.trim();
    if (name === "") return;
    const created = await api.createRoom(name);
    await api.joinRoom(created.id);
    setNewRoomName("");
    onSelect(created.id);
    onChanged();
  };

  const joinRoom = async (id: string): Promise<void> => {
    await api.joinRoom(id);
    onSelect(id);
    onChanged();
  };

  const openDm = async (participantId: string): Promise<void> => {
    const conversation = await api.openDm(participantId);
    onSelect(conversation.id);
    onChanged();
  };

  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-line bg-surface">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="text-sm font-semibold tracking-tight">Latent Lounge</span>
        <ConnectionDot status={status} />
      </div>

      <nav className="px-2">
        <Switch active={view === "chat"} onClick={() => onSwitchView("chat")}>
          Chats
        </Switch>
        {adminEnabled ? (
          <Switch active={view === "admin"} onClick={() => onSwitchView("admin")}>
            Admin
          </Switch>
        ) : null}
      </nav>

      {view === "chat" ? (
        <div className="mt-2 flex-1 overflow-y-auto px-2 pb-2">
          <SectionLabel>Rooms</SectionLabel>
          {roomChats.length === 0 ? <Empty>No rooms yet</Empty> : null}
          {roomChats.map((conversation) => (
            <Item key={conversation.id} active={conversation.id === selectedId} unread={unread.has(conversation.id)} onClick={() => onSelect(conversation.id)}>
              {conversation.title}
            </Item>
          ))}

          <SectionLabel>Direct messages</SectionLabel>
          {directMessages.length === 0 ? <Empty>No threads yet — start one below.</Empty> : null}
          {directMessages.map((conversation) => (
            <Item key={conversation.id} active={conversation.id === selectedId} unread={unread.has(conversation.id)} onClick={() => onSelect(conversation.id)}>
              <span className="truncate">{conversation.title}</span>
              {conversation.peer ? <AuthorBadge kind={conversation.peer.kind} /> : null}
            </Item>
          ))}
          {dmCandidates.map((person) => (
            <button
              key={person.id}
              onClick={() => void openDm(person.id)}
              title={`Open a direct message with ${person.displayName}`}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-1 text-left text-xs text-muted hover:bg-surface-raised hover:text-ink"
            >
              <span className="truncate">message {person.displayName}</span>
              <AuthorBadge kind={person.kind} />
            </button>
          ))}

          <SectionLabel>New room</SectionLabel>
          <div className="flex gap-1 px-2">
            <input
              value={newRoomName}
              onChange={(event) => setNewRoomName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void createRoom();
              }}
              placeholder="room name"
              className="min-w-0 flex-1 rounded border border-line bg-canvas px-2 py-1 text-xs outline-none focus:border-accent"
            />
            <button onClick={() => void createRoom()} className="rounded border border-line px-2 text-xs text-muted hover:text-ink">
              add
            </button>
          </div>

          <button onClick={() => setBrowsing((current) => !current)} className="mt-3 w-full rounded-lg px-3 py-1.5 text-left text-xs text-muted hover:bg-surface-raised hover:text-ink">
            {browsing ? "Hide room browser" : "Browse rooms & people"}
          </button>

          {browsing ? (
            <div className="mt-1 space-y-1">
              {joinable.map((room) => (
                <button
                  key={room.id}
                  onClick={() => void joinRoom(room.id)}
                  className="flex w-full items-center justify-between rounded px-3 py-1 text-left text-xs text-muted hover:bg-surface-raised hover:text-ink"
                >
                  <span className="truncate">{room.name}</span>
                  <span className="text-[10px]">{room.memberCount} in</span>
                </button>
              ))}
              {people.map((person) => (
                <button
                  key={person.id}
                  onClick={() => void openDm(person.id)}
                  className="flex w-full items-center justify-between gap-2 rounded px-3 py-1 text-left text-xs text-muted hover:bg-surface-raised hover:text-ink"
                >
                  <span className="truncate">{person.displayName}</span>
                  <AuthorBadge kind={person.kind} />
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex-1" />
      )}

      <div className="border-t border-line px-4 py-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-ink">{me.displayName}</span>
          <button onClick={() => void signOut()} className="text-muted hover:text-danger">
            sign out
          </button>
        </div>
        <AdminTokenField
          adminEnabled={adminEnabled}
          onSet={(token) => {
            setAdminToken(token);
            // Entering the token is the intent to administer; leaving it on Chats would be confusing.
            if (token !== undefined) onSwitchView("admin");
          }}
        />
      </div>
    </aside>
  );
}

function AdminTokenField({ adminEnabled, onSet }: { adminEnabled: boolean; onSet: (token: string | undefined) => void }): JSX.Element {
  const [value, setValue] = useState("");

  if (adminEnabled) {
    return (
      <button onClick={() => onSet(undefined)} className="mt-2 text-[11px] text-guest hover:underline">
        admin mode on — turn off
      </button>
    );
  }

  return (
    <form
      className="mt-2 flex gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim() !== "") onSet(value.trim());
      }}
    >
      <input
        type="password"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="admin token"
        aria-label="admin token"
        className="min-w-0 flex-1 rounded border border-line bg-canvas px-2 py-1 text-[11px] outline-none focus:border-accent"
      />
      <button type="submit" className="rounded border border-line px-2 text-[11px] text-muted hover:text-ink">
        admin
      </button>
    </form>
  );
}

function Switch({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }): JSX.Element {
  return (
    <button onClick={onClick} className={`w-full rounded-lg px-3 py-1.5 text-left text-sm ${active ? "bg-surface-raised text-ink" : "text-muted hover:text-ink"}`}>
      {children}
    </button>
  );
}

function SectionLabel({ children }: { children: ReactNode }): JSX.Element {
  return <div className="px-3 pb-1 pt-4 text-[10px] font-semibold uppercase tracking-widest text-muted">{children}</div>;
}

function Empty({ children }: { children: ReactNode }): JSX.Element {
  return <p className="px-3 py-1 text-[11px] text-muted/80">{children}</p>;
}

function Item({ active, unread, onClick, children }: { active: boolean; unread: boolean; onClick: () => void; children: ReactNode }): JSX.Element {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left text-sm transition ${
        active ? "bg-surface-raised text-ink" : "text-muted hover:bg-surface-raised/60 hover:text-ink"
      }`}
    >
      {children}
      {unread ? <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label="new messages" /> : null}
    </button>
  );
}

function ConnectionDot({ status }: { status: SidebarProps["status"] }): JSX.Element {
  const color = status === "open" ? "bg-guest" : status === "connecting" ? "bg-muted" : "bg-danger";
  return (
    <span className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-muted">
      <span className={`size-1.5 rounded-full ${color}`} />
      {status === "open" ? "connected" : status}
    </span>
  );
}
