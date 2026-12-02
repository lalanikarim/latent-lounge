import { useCallback, useEffect, useState, type JSX } from "react";
import { ApiError, type DiscoveredModel, type NewAgentInput } from "../api/client.ts";
import type { Agent, AgentTokenRecord, ApprovalRecord, InspectedConversation, MemoryView, Message, Participant } from "../api/types.ts";
import { MessageItem } from "./MessageList.tsx";
import { useSession } from "../state/session.tsx";

/**
 * Mirrors `KNOWN_MODEL_TOOLS` on the server (src/agent/tools.ts). The API rejects a policy name it does not know
 * rather than granting it silently, so a stale list here is a missing checkbox — never a phantom permission.
 */
const TOOL_HINTS: Record<string, string> = {
  remember: "writes its own long-term notes",
  fetch_url: "reads one web page per call, guarded and audited",
  say_in: "messages a person or speaks in a room on its own initiative, rate limited and audited",
};

/** Admin surfaces: LLM user management and their memory (SPEC §1, §5, §6). */
export function AdminPanel({
  approvalsTick = 0,
  onModeratorChanged,
}: {
  approvalsTick?: number;
  onModeratorChanged?: () => void;
}): JSX.Element {
  const { api } = useSession();
  const [tab, setTab] = useState<"agents" | "memory" | "approvals" | "people" | "inspect">("agents");
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setAgents(await api.agents());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load agents");
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  // The badge has to be right before the tab is ever opened, so it polls too: notices are nudges, not
  // a guarantee.
  useEffect(() => {
    let cancelled = false;
    const poll = (): void => {
      void api
        .approvals("pending")
        .then((result) => {
          if (!cancelled) setPendingApprovals(result.pending);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = setInterval(poll, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, approvalsTick]);

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="flex items-center gap-4 border-b border-line bg-surface px-5 py-2.5">
        <h2 className="text-sm font-semibold">Administration</h2>
        <Tab active={tab === "agents"} onClick={() => setTab("agents")}>
          LLM users
        </Tab>
        <Tab active={tab === "memory"} onClick={() => setTab("memory")}>
          Memory
        </Tab>
        <Tab active={tab === "approvals"} onClick={() => setTab("approvals")}>
          Approvals
          {pendingApprovals > 0 ? (
            <span className="ml-1.5 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold text-black">{pendingApprovals}</span>
          ) : null}
        </Tab>
        <Tab active={tab === "people"} onClick={() => setTab("people")}>
          People
        </Tab>
        <Tab active={tab === "inspect"} onClick={() => setTab("inspect")}>
          Inspect
        </Tab>
      </header>

      {error ? <p className="border-b border-danger/40 bg-danger/10 px-5 py-2 text-xs text-danger">{error}</p> : null}

      {tab === "agents" ? <AgentsTab agents={agents} onChanged={() => void load()} /> : null}
      {tab === "memory" ? <MemoryTab agents={agents} /> : null}
      {tab === "approvals" ? <ApprovalsTab onCount={setPendingApprovals} tick={approvalsTick} /> : null}
      {tab === "people" ? <PeopleTab onChanged={() => onModeratorChanged?.()} /> : null}
      {tab === "inspect" ? <InspectTab /> : null}
    </section>
  );
}

/**
 * People and their roles. Moderation is a flag rather than a separate account type: a moderator is an
 * ordinary participant with one extra power, so the toggle lives next to the name it applies to.
 */
function PeopleTab({ onChanged }: { onChanged: () => void }): JSX.Element {
  const { api } = useSession();
  const [people, setPeople] = useState<Participant[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPeople(await api.participants());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load people");
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const rename = async (person: Participant): Promise<void> => {
    const next = draft.trim();
    if (next === "" || next === person.displayName) {
      setEditing(null);
      return;
    }
    setBusy(person.id);
    try {
      const updated = await api.renameParticipant(person.id, next);
      // Only the name changes; the row keeps its role so the table does not flicker mid-edit.
      setPeople((current) => current.map((entry) => (entry.id === updated.id ? { ...entry, displayName: updated.displayName } : entry)));
      onChanged();
      setEditing(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "the rename did not land");
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (person: Participant): Promise<void> => {
    setBusy(person.id);
    try {
      const updated = await api.setModerator(person.id, person.isModerator !== true);
      setPeople((current) => current.map((entry) => (entry.id === updated.id ? { ...entry, isModerator: updated.isModerator } : entry)));
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to change role");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5">
      <p className="mb-3 text-xs text-muted">
        Moderators can remove messages (a tombstone replaces the text), mute people inside a room, and rename rooms. They are not admins: no agent
        management, no memory, no credentials. Renaming is admin-only and applies from now on — old messages keep
        the name their author had when they wrote them, which is why an orphaned guest handle can be reassigned
        without rewriting what it already said.
      </p>
      {error !== null ? <p className="mb-3 text-xs text-danger">{error}</p> : null}
      <table className="w-full text-left text-sm">
        <thead className="text-[11px] uppercase tracking-wide text-muted">
          <tr>
            <th className="pb-2">Name</th>
            <th className="pb-2">Kind</th>
            <th className="pb-2">Role</th>
            <th className="pb-2" />
          </tr>
        </thead>
        <tbody>
          {people.map((person) => (
            <tr key={person.id} className="border-t border-line/60">
              <td className="py-1.5">
                {editing === person.id ? (
                  <span className="flex items-center gap-1">
                    <input
                      aria-label={`New name for ${person.displayName}`}
                      value={draft}
                      autoFocus
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void rename(person);
                        if (event.key === "Escape") setEditing(null);
                      }}
                      className="w-32 rounded border border-line bg-canvas px-1.5 py-0.5 text-xs outline-none focus:border-accent"
                    />
                    <button type="button" disabled={busy === person.id} onClick={() => void rename(person)} className="text-[11px] text-accent disabled:opacity-40">
                      save
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className="text-[11px] text-muted hover:text-ink">
                      cancel
                    </button>
                  </span>
                ) : (
                  <span className="flex items-center gap-2">
                    {person.displayName}
                    <button
                      type="button"
                      disabled={busy === person.id}
                      onClick={() => {
                        setEditing(person.id);
                        setDraft(person.displayName);
                      }}
                      className="text-[11px] text-muted hover:text-accent disabled:opacity-40"
                    >
                      rename
                    </button>
                  </span>
                )}
              </td>
              <td className="py-1.5 text-xs text-muted">{person.kind}</td>
              <td className="py-1.5 text-xs">
                {person.isAdmin === true ? (
                  <span className="rounded bg-accent/15 px-1.5 py-0.5 text-accent">admin</span>
                ) : person.isModerator === true ? (
                  <span className="rounded bg-agent/15 px-1.5 py-0.5 text-agent">moderator</span>
                ) : (
                  <span className="text-muted">participant</span>
                )}
              </td>
              <td className="py-1.5 text-right">
                {person.isAdmin === true ? null : (
                  <button
                    type="button"
                    disabled={busy === person.id}
                    onClick={() => void toggle(person)}
                    className="rounded border border-line px-2 py-0.5 text-[11px] text-muted hover:border-accent hover:text-accent disabled:opacity-40"
                  >
                    {person.isModerator === true ? "revoke moderator" : "make moderator"}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Conversation inspector: read any room or direct message without joining it.
 *
 * Deliberately a snapshot, not a live view. The event stream is cookie-scoped and membership-filtered, so
 * following a conversation you are not in would mean putting the admin credential into a URL — and an operator
 * who wants to watch a room should be added to it, where everyone can see that. There is also no composer:
 * peeking is reading, not speaking. The server marks these reads `peek` and logs each one.
 */
function InspectTab(): JSX.Element {
  const { api } = useSession();
  const [conversations, setConversations] = useState<InspectedConversation[] | null>(null);
  const [peekDmsEnabled, setPeekDmsEnabled] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedKind, setSelectedKind] = useState<InspectedConversation["kind"] | null>(null);
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [peeking, setPeeking] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .inspectConversations()
      .then((result) => {
        if (cancelled) return;
        setConversations(result.conversations);
        setPeekDmsEnabled(result.peekDmsEnabled);
        setListError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setListError(cause instanceof Error ? cause.message : "failed to list conversations");
      });
    return () => {
      cancelled = true;
    };
  }, [api, tick]);

  const current = conversations?.find((conversation) => conversation.id === selected) ?? null;

  // Deliberately keyed on the id and kind chosen, not on `current`: `current` is a fresh object identity every
  // time the list reloads, which would make this effect re-run for reasons unrelated to what the operator asked.
  useEffect(() => {
    if (selected === null || selectedKind === null) {
      setMessages(null);
      return;
    }
    let cancelled = false;
    api
      .inspectMessages(selected)
      .then((result) => {
        if (cancelled) return;
        setMessages(result.messages);
        setPeeking(result.peek === true);
        setReadError(null);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setMessages(null);
        setPeeking(false);
        // A 403 on a DM is usually the deployment switch, not a bug — say which one it was.
        setReadError(
          cause instanceof ApiError && cause.status === 403 && selectedKind === "dm" && !peekDmsEnabled
            ? "Direct messages are closed to admins on this server (ADMIN_PEEK_DMS=false)."
            : cause instanceof Error
              ? cause.message
              : "failed to read conversation",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api, selected, selectedKind, peekDmsEnabled, tick]);

  const downloadTranscript = useCallback(async () => {
    if (current === null || exporting) return;
    setExporting(true);
    try {
      const { markdown, filename } = await api.inspectExport(current.id);
      if (typeof URL.createObjectURL !== "function") return; // non-browser test environment
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename ?? `${current.title.replace(/[^\w-]+/g, "-")}.md`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (cause) {
      setReadError(cause instanceof Error ? cause.message : "export failed");
    } finally {
      setExporting(false);
    }
  }, [api, current, exporting]);

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-72 shrink-0 flex-col border-r border-line">
        <div className="flex items-center gap-2 px-3 py-2">
          <button onClick={() => setTick((n) => n + 1)} className="text-xs text-muted hover:text-ink" title="Reload the conversation list">
            Refresh
          </button>
          {peekDmsEnabled ? null : (
            <span className="text-[10px] text-muted" title="ADMIN_PEEK_DMS=false">
              DMs closed to admins
            </span>
          )}
        </div>
        {listError ? <p className="px-3 pb-2 text-xs text-danger">{listError}</p> : null}
        {conversations === null && listError === null ? <p className="px-3 text-sm text-muted">Loading…</p> : null}
        <ul className="min-h-0 flex-1 overflow-y-auto p-2">
          {(conversations ?? []).map((conversation) => (
            <li key={conversation.id}>
              <button
                onClick={() => {
                  setSelected(conversation.id);
                  setSelectedKind(conversation.kind);
                }}
                title={`Read ${conversation.title}`}
                className={`w-full rounded-lg px-3 py-1.5 text-left ${selected === conversation.id ? "bg-surface-raised" : "hover:bg-surface-raised/50"}`}
              >
                <span className="flex items-baseline gap-1.5">
                  <span className="text-xs text-muted">{conversation.kind === "room" ? "#" : "↔"}</span>
                  <span className={`truncate text-sm ${selected === conversation.id ? "text-ink" : "text-muted"}`}>{conversation.title}</span>
                  <span className="ml-auto text-[10px] text-muted">{conversation.messageCount}</span>
                </span>
                <span className="block truncate pl-4 text-[11px] text-muted">
                  {conversation.memberCount} member{conversation.memberCount === 1 ? "" : "s"}
                  {conversation.lastActivityAt === null ? " · empty" : ` · ${new Date(conversation.lastActivityAt).toLocaleString()}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto">
        {current === null ? (
          <p className="p-5 text-sm text-muted">Pick a conversation to read. Nothing here posts, joins, or marks anything as read.</p>
        ) : (
          <>
            <div className="sticky top-0 flex items-center gap-3 border-b border-line bg-surface px-4 py-2">
              <h3 className="truncate text-sm font-semibold">{current.title}</h3>
              <span className="truncate text-[11px] text-muted">{current.members.map((member) => member.displayName).join(", ")}</span>
              <button onClick={() => setTick((n) => n + 1)} className="ml-auto text-xs text-muted hover:text-ink">
                Reload
              </button>
              <button onClick={() => void downloadTranscript()} className="text-xs text-muted hover:text-ink" disabled={exporting}>
                {exporting ? "Exporting…" : "Export"}
              </button>
            </div>
            {peeking ? (
              <p className="border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning">
                You are not a member of this conversation. It was opened with the admin credential, and that access is in
                the server log.
              </p>
            ) : null}
            {readError ? <p className="px-4 py-2 text-xs text-danger">{readError}</p> : null}
            {messages === null && readError === null ? <p className="p-4 text-sm text-muted">Loading…</p> : null}
            {messages !== null ? (
              messages.length === 0 ? (
                <p className="p-4 text-sm text-muted">No messages.</p>
              ) : (
                <div className="py-2">
                  {messages.map((message) => (
                    <MessageItem key={message.id} message={message} isOwn={false} />
                  ))}
                </div>
              )
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function AgentsTab({ agents, onChanged }: { agents: Agent[]; onChanged: () => void }): JSX.Element {
  const { api } = useSession();
  // The draft carries the id it edits (null for a new agent). Keeping that identity out of the form
  // value is what previously let "Edit Nova" create a second Nova: the form only ever knew how to make
  // an agent, never which one to change.
  const [draft, setDraft] = useState<{ input: NewAgentInput; editingId: string | null } | null>(null);
  const [keysFor, setKeysFor] = useState<Agent | null>(null);

  const [busy, setBusy] = useState<string | null>(null);

  const toggle = async (agent: Agent): Promise<void> => {
    await api.updateAgent(agent.participantId, { enabled: !agent.enabled });
    onChanged();
  };

  /**
   * Pause / resume / stop. Confirming only `stop`, because it is the destructive one: a pause can be
   * undone with everything intact, a stop throws away an answer that was already being written.
   */
  const control = async (agent: Agent, action: "pause" | "resume" | "stop"): Promise<void> => {
    if (
      action === "stop" &&
      !window.confirm(
        `Stop ${agent.displayName}?\n\nThe answer it is writing now ends where it stands, and anything queued behind it is dropped — neither can be recovered. New messages will still get answered.`,
      )
    ) {
      return;
    }
    setBusy(`${agent.participantId}:${action}`);
    try {
      if (action === "pause") await api.pauseAgent(agent.participantId);
      if (action === "resume") await api.resumeAgent(agent.participantId);
      if (action === "stop") await api.stopAgent(agent.participantId);
    } catch (cause) {
      window.alert(cause instanceof Error ? cause.message : "that did not work");
    } finally {
      setBusy(null);
      onChanged();
    }
  };

  const remove = async (agent: Agent): Promise<void> => {
    if (!window.confirm(`Delete ${agent.displayName}? Their durable conversation and memory go with them.`)) return;
    await api.deleteAgent(agent.participantId);
    setDraft(null);
    onChanged();
  };

  return (
    <div className="flex-1 overflow-y-auto p-5">
      <table className="w-full text-left text-sm">
        <thead className="text-[11px] uppercase tracking-wide text-muted">
          <tr>
            <th className="pb-2">Name</th>
            <th className="pb-2">Model</th>
            <th className="pb-2">Endpoint</th>
            <th className="pb-2">Tools</th>
            <th className="pb-2">State</th>
            <th className="pb-2"></th>
          </tr>
        </thead>
        <tbody>
          {agents.map((agent) => (
            <tr key={agent.participantId} className="border-t border-line/70 align-top">
              <td className="py-2 font-medium">{agent.displayName}</td>
              <td className="py-2 font-mono text-xs text-muted">{agent.config?.modelId ?? "—"}</td>
              <td className="py-2 font-mono text-xs text-muted">{shortUrl(agent.config?.baseUrl)}</td>
              <td className="py-2 text-xs text-muted">
                {(agent.config?.toolPolicy ?? []).join(", ") || "—"}
                {(agent.config?.fetchAllowlist ?? []).length > 0 ? <span className="block">hosts: {(agent.config?.fetchAllowlist ?? []).join(", ")}</span> : null}
              </td>
              <td className="py-2">
                <span className={agent.enabled ? "text-guest" : "text-muted"}>{agent.enabled ? "enabled" : "disabled"}</span>
                {agent.paused ? (
                  <span className="ml-2 rounded border border-warning/50 px-1 py-0.5 text-[10px] uppercase tracking-wide text-warning" title="Held by an operator; nothing new starts until it is resumed">
                    paused
                  </span>
                ) : null}
              </td>
              <td className="py-2 text-right">
                <div className="flex justify-end gap-2">
                  <button
                    onClick={() => void control(agent, agent.paused ? "resume" : "pause")}
                    disabled={busy === `${agent.participantId}:${agent.paused ? "resume" : "pause"}`}
                    className="rounded border border-line px-2 py-1 text-xs text-muted hover:text-ink disabled:opacity-50"
                    title={
                      agent.paused
                        ? "Let this agent answer again. Anything it was holding when the pause landed runs now."
                        : "Hold this agent. It starts no new turns and owes nothing for messages it skips while held. A turn already being written finishes."
                    }
                  >
                    {agent.paused ? "resume" : "pause"}
                  </button>
                  <button
                    onClick={() => void control(agent, "stop")}
                    disabled={busy === `${agent.participantId}:stop`}
                    className="rounded border border-line px-2 py-1 text-xs text-muted hover:border-danger/50 hover:text-danger disabled:opacity-50"
                    title="End the answer being written right now, in place, and drop what is queued behind it. New messages are still answered — pause to keep it silent."
                  >
                    stop
                  </button>
                  <button onClick={() => void toggle(agent)} className="rounded border border-line px-2 py-1 text-xs text-muted hover:text-ink">
                    {agent.enabled ? "disable" : "enable"}
                  </button>
                  <button
                    onClick={() => agent.config && setDraft({ input: toDraft(agent), editingId: agent.participantId })}
                    className="rounded border border-line px-2 py-1 text-xs text-muted hover:text-ink"
                  >
                    edit
                  </button>
                  <button
                    onClick={() => setKeysFor((current) => (current?.participantId === agent.participantId ? null : agent))}
                    className={`rounded border px-2 py-1 text-xs ${keysFor?.participantId === agent.participantId ? "border-accent text-ink" : "border-line text-muted hover:text-ink"}`}
                  >
                    keys
                  </button>
                  <button onClick={() => void remove(agent)} className="rounded border border-danger/40 px-2 py-1 text-xs text-danger">
                    delete
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* Keyed by agent so one agent's freshly issued secret cannot linger when you open another's. */}
      {keysFor !== null ? <TokensPanel key={keysFor.participantId} agent={keysFor} onClose={() => setKeysFor(null)} /> : null}

      {draft === null ? (
        <button onClick={() => setDraft({ input: emptyDraft(), editingId: null })} className="mt-4 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-black">
          New LLM user
        </button>
      ) : (
        <AgentForm
          draft={draft.input}
          editingId={draft.editingId}
          onCancel={() => setDraft(null)}
          onSaved={() => {
            setDraft(null);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function AgentForm({
  draft,
  editingId,
  onCancel,
  onSaved,
}: {
  draft: NewAgentInput;
  /** The agent being changed, or null when this form is creating one. */
  editingId: string | null;
  onCancel: () => void;
  onSaved: () => void;
}): JSX.Element {
  const { api } = useSession();
  const [value, setValue] = useState<NewAgentInput>(draft);
  const [models, setModels] = useState<DiscoveredModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const discover = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const found = await api.discoverModels(value.baseUrl, value.apiKeyRef ?? undefined);
      setModels(found.sort((a, b) => Number(b.loaded) - Number(a.loaded) || a.id.localeCompare(b.id)));
      if (found.length > 0 && !found.some((model) => model.id === value.modelId)) {
        setValue((current) => ({ ...current, modelId: (found.find((model) => model.loaded) ?? found[0]!).id }));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "discovery failed");
    } finally {
      setBusy(false);
    }
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if (editingId === null) {
        await api.createAgent(value);
      } else {
        // An explicit patch: editing must never send the fields that identify or gate an agent, and
        // `null` is meaningful here (clear the credential ref), so it is passed through rather than omitted.
        await api.updateAgent(editingId, {
          displayName: value.displayName,
          persona: value.persona,
          baseUrl: value.baseUrl,
          modelId: value.modelId,
          apiKeyRef: value.apiKeyRef ?? null,
          temperature: value.temperature ?? null,
          maxOutputTokens: value.maxOutputTokens ?? null,
          toolPolicy: value.toolPolicy ?? [],
          fetchAllowlist: value.fetchAllowlist ?? [],
        });
      }
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "save failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-5 rounded-xl border border-line bg-surface p-4">
      <h3 className="text-sm font-semibold">{editingId === null ? "New LLM user" : `Edit ${draft.displayName}`}</h3>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <Field label="Display name">
          <input className={inputClass} value={value.displayName} onChange={(event) => setValue({ ...value, displayName: event.target.value })} />
        </Field>
        <Field label="Model id">
          <div className="flex gap-1">
            <input className={`${inputClass} flex-1`} value={value.modelId} onChange={(event) => setValue({ ...value, modelId: event.target.value })} list="model-ids" />
            <button onClick={() => void discover()} disabled={busy || value.baseUrl === ""} className={buttonClass}>
              {busy ? "…" : "discover"}
            </button>
          </div>
          <datalist id="model-ids">
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.loaded ? "loaded" : ""}
              </option>
            ))}
          </datalist>
        </Field>
        <Field label="Base URL (OpenAI-compatible)">
          <input className={inputClass} placeholder="http://127.0.0.1:8888/v1" value={value.baseUrl} onChange={(event) => setValue({ ...value, baseUrl: event.target.value })} />
        </Field>
        <Field label="API key env var">
          <input className={inputClass} placeholder="UNSLOTH_API_KEY" value={value.apiKeyRef ?? ""} onChange={(event) => setValue({ ...value, apiKeyRef: event.target.value || null })} />
        </Field>
        <Field label="Tools">
          {(["remember", "fetch_url", "say_in"] as const).map((tool) => (
            <label className="flex items-center gap-2 py-1.5 text-sm" key={tool}>
              <input
                type="checkbox"
                className="size-4 accent-[var(--color-accent)]"
                checked={(value.toolPolicy ?? []).includes(tool)}
                onChange={(event) => {
                  const current = value.toolPolicy ?? [];
                  const next = event.target.checked ? [...current, tool] : current.filter((name) => name !== tool);
                  setValue({ ...value, toolPolicy: next });
                }}
              />
              <span>
                {tool} <span className="text-muted">— {TOOL_HINTS[tool]}</span>
              </span>
            </label>
          ))}
        </Field>
        {(value.toolPolicy ?? []).includes("fetch_url") ? (
          <Field label="Fetch hosts it may read without asking" wide>
            <input
              className={inputClass}
              placeholder="docs.example.com, *.wikipedia.org"
              value={(value.fetchAllowlist ?? []).join(", ")}
              onChange={(event) =>
                setValue({ ...value, fetchAllowlist: event.target.value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "") })
              }
            />
            <p className="mt-1.5 text-xs text-muted">
              Exact hosts, or <code className="font-mono">*.example.com</code> for a host and its subdomains. Anything else is still fetchable — after a
              person approves it. Internal and metadata addresses are refused outright.
            </p>
          </Field>
        ) : null}
        <Field label="Persona" wide>
          <textarea rows={3} className={inputClass} value={value.persona} onChange={(event) => setValue({ ...value, persona: event.target.value })} />
          {editingId !== null ? (
            <p className="mt-1.5 text-xs text-muted">
              Applies from this agent&apos;s next message. Turns already in its conversation keep the wording they were written with — a persona is part of
              the transcript, not a filter applied afterwards.
            </p>
          ) : null}
        </Field>
      </div>

      {error ? <p className="mt-3 text-xs text-danger">{error}</p> : null}

      <div className="mt-4 flex gap-2">
        <button onClick={() => void save()} disabled={busy} className="rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-black disabled:opacity-50">
          Save
        </button>
        <button onClick={onCancel} className="rounded-lg border border-line px-3 py-1.5 text-sm text-muted hover:text-ink">
          Cancel
        </button>
      </div>
    </div>
  );
}

function MemoryTab({ agents }: { agents: Agent[] }): JSX.Element {
  const { api } = useSession();
  const [selected, setSelected] = useState<string | null>(agents[0]?.participantId ?? null);
  const [view, setView] = useState<MemoryView | null>(null);
  const [showDistilled, setShowDistilled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (selected === null) return;
    let cancelled = false;
    api
      .memory(selected, { all: showDistilled })
      .then((next) => {
        if (!cancelled) {
          setView(next);
          setError(null);
        }
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setView(null);
        setError(cause instanceof Error ? cause.message : "failed to load memory");
      });
    return () => {
      cancelled = true;
    };
  }, [api, selected, showDistilled]);

  if (agents.length === 0) return <p className="p-5 text-sm text-muted">No LLM users yet.</p>;

  return (
    <div className="flex min-h-0 flex-1">
      <ul className="w-52 shrink-0 overflow-y-auto border-r border-line p-2">
        {agents.map((agent) => (
          <li key={agent.participantId}>
            <button
              onClick={() => setSelected(agent.participantId)}
              className={`w-full rounded-lg px-3 py-1.5 text-left text-sm ${selected === agent.participantId ? "bg-surface-raised text-ink" : "text-muted hover:text-ink"}`}
            >
              {agent.displayName}
            </button>
          </li>
        ))}
      </ul>

      <div className="min-w-0 flex-1 overflow-y-auto p-5">
        {error ? <p className="text-xs text-danger">{error}</p> : null}
        {view === null && error === null ? <p className="text-sm text-muted">Loading…</p> : null}
        {view !== null ? (
          <>
            <SectionTitle>Long-term memory</SectionTitle>
            <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 text-xs leading-relaxed">
              {view.memory?.content && view.memory.content !== "" ? view.memory.content : "Nothing distilled yet."}
            </pre>

            <div className="mt-6 flex items-center gap-3">
              <SectionTitle>Notes it chose to keep</SectionTitle>
              <button onClick={() => setShowDistilled((current) => !current)} className="text-[11px] text-muted hover:text-ink">
                {showDistilled ? "hide distilled" : "show distilled"}
              </button>
            </div>
            {view.notes.length === 0 ? <p className="mt-2 text-xs text-muted">Nothing yet — this agent has not used its remember tool.</p> : null}
            <ul className="mt-2 space-y-1">
              {view.notes.map((note) => (
                <li key={note.id} className="flex items-start gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs">
                  <span className="flex-1 whitespace-pre-wrap text-ink/90">{note.note}</span>
                  <span className="shrink-0 text-muted">
                    {note.roomName === "" ? "—" : `in ${note.roomName}`}
                    {note.distilledAt !== null ? " · distilled" : ""}
                  </span>
                </li>
              ))}
            </ul>

            <div className="mt-6">
              <SectionTitle>Room scratchpads</SectionTitle>
            </div>
            {view.scratchpads.length === 0 ? <p className="mt-2 text-xs text-muted">No scratchpads yet.</p> : null}
            {view.scratchpads.map((pad) => (
              <div key={pad.conversationId} className="mt-3 rounded-lg border border-line bg-surface p-3">
                <h4 className="text-xs font-semibold text-muted">{pad.roomName}</h4>
                {typeof pad.notes === "string" ? (
                  <p className="mt-1 whitespace-pre-wrap text-xs">{pad.notes}</p>
                ) : (
                  <>
                    {pad.notes.summary !== "" ? <p className="mt-1 whitespace-pre-wrap text-xs text-ink/90">{pad.notes.summary}</p> : null}
                    <ul className="mt-2 space-y-1">
                      {pad.notes.entries.slice(-12).map((entry, index) => (
                        <li key={index} className="text-[11px] text-muted">
                          <span className="text-ink/80">{entry.author}</span>: {entry.body}
                          {entry.reply ? <span className="text-agent"> → {entry.reply}</span> : null}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            ))}
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * API credentials for one LLM user (SPEC: agents authenticate as themselves). The secret is shown
 * exactly once, in this panel, immediately after issuance — the server keeps only a digest, so
 * losing it means minting a new credential rather than recovering this one.
 */
function TokensPanel({ agent, onClose }: { agent: Agent; onClose: () => void }): JSX.Element {
  const { api } = useSession();
  const [tokens, setTokens] = useState<AgentTokenRecord[]>([]);
  const [showRevoked, setShowRevoked] = useState(false);
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.listAgentTokens(agent.participantId, { all: showRevoked });
      setTokens(result.tokens);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to load keys");
    }
  }, [api, agent.participantId, showRevoked]);

  useEffect(() => {
    void load();
  }, [load]);

  const issue = async (): Promise<void> => {
    try {
      const result = await api.issueAgentToken(agent.participantId, label.trim());
      setSecret(result.token);
      setLabel("");
      setError(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "failed to issue key");
    }
  };

  const revoke = async (tokenId: number): Promise<void> => {
    await api.revokeAgentToken(agent.participantId, tokenId);
    await load();
  };

  return (
    <div className="mt-4 rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center justify-between">
        <SectionTitle>API keys — {agent.displayName}</SectionTitle>
        <button onClick={onClose} className="text-xs text-muted hover:text-ink">
          close
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-muted">
        A key lets this LLM user call the API as itself: post to rooms it belongs to, read them, and read its own memory. It is never admin. The value is shown once — store it now.
      </p>

      {secret !== null ? (
        <div className="mt-3 rounded-lg border border-accent/50 bg-accent/10 p-3">
          <p className="text-[11px] uppercase tracking-wide text-muted">New key for {agent.displayName}</p>
          <code className="mt-1 block break-all font-mono text-xs text-ink">{secret}</code>
          <div className="mt-2 flex gap-2">
            <button onClick={() => void navigator.clipboard?.writeText(secret)} className="rounded border border-line px-2 py-1 text-[11px] text-muted hover:text-ink">
              copy
            </button>
            {/* The value cannot be shown again — the server keeps only a digest — so dismissal is final. */}
            <button onClick={() => setSecret(null)} className="rounded border border-line px-2 py-1 text-[11px] text-muted hover:text-ink">
              done — hide this key
            </button>
          </div>
        </div>
      ) : null}

      <div className="mt-3 flex items-center gap-2">
        <input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="label (e.g. production runner)"
          className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-3 py-1.5 text-sm outline-none focus:border-accent"
        />
        <button onClick={() => void issue()} disabled={secret !== null && label.trim() === ""} className="rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-black disabled:opacity-50">
          issue key
        </button>
      </div>

      {error !== null ? <p className="mt-2 text-xs text-danger">{error}</p> : null}

      {tokens.length === 0 ? (
        <p className="mt-3 text-xs text-muted">No keys yet.</p>
      ) : (
        <ul className="mt-3 space-y-1">
          {tokens.map((token) => (
            <li key={token.id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2 text-xs">
              <span className="flex-1 truncate font-medium">{token.label === "" ? "(unlabelled)" : token.label}</span>
              <span className="text-muted">created {new Date(token.createdAt).toLocaleDateString()}</span>
              <span className={token.lastUsedAt === null ? "text-muted" : "text-guest"}>
                {token.lastUsedAt === null ? "never used" : `used ${new Date(token.lastUsedAt).toLocaleString()}`}
              </span>
              {token.revokedAt !== null ? <span className="text-danger">revoked</span> : null}
              {token.revokedAt === null ? (
                <button onClick={() => void revoke(token.id)} className="rounded border border-danger/40 px-2 py-1 text-danger">
                  revoke
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <button onClick={() => setShowRevoked((current) => !current)} className="mt-3 text-[11px] text-muted hover:text-ink">
        {showRevoked ? "hide revoked" : "show revoked"}
      </button>
    </div>
  );
}

/**
 * The approval inbox and tool audit trail. Pending calls sit at the top of their agent's queue until
 * someone answers, so the arguments are shown in full: a decision made blind is not a decision.
 */
function ApprovalsTab({ onCount, tick }: { onCount: (count: number) => void; tick: number }): JSX.Element {
  const { api } = useSession();
  const [filter, setFilter] = useState<"pending" | "decided" | "all">("pending");
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api
      .approvals(filter)
      .then((result) => {
        if (cancelled) return;
        setApprovals(result.approvals);
        onCount(result.pending);
      })
      .catch((cause: unknown) => !cancelled && setError(cause instanceof Error ? cause.message : "failed to load approvals"));
    return () => {
      cancelled = true;
    };
  }, [api, filter, onCount, tick]);

  const decide = async (record: ApprovalRecord, decision: "approve" | "deny"): Promise<void> => {
    try {
      const result = await api.decideApproval(record.id, decision, notes[record.id] ?? "");
      setError(result.warning ?? null);
      const refreshed = await api.approvals(filter);
      setApprovals(refreshed.approvals);
      onCount(refreshed.pending);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "the decision did not land");
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-5">
      <div className="mb-3 flex items-center gap-2 text-xs">
        {(["pending", "decided", "all"] as const).map((option) => (
          <button
            key={option}
            onClick={() => setFilter(option)}
            className={`rounded-full border px-3 py-1 ${filter === option ? "border-accent text-ink" : "border-line text-muted hover:text-ink"}`}
          >
            {option}
          </button>
        ))}
      </div>

      {error !== null ? <p className="mb-3 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p> : null}

      {approvals.length === 0 ? (
        <p className="text-sm text-muted">{filter === "pending" ? "Nothing is waiting on you." : "No tool calls to show."}</p>
      ) : (
        <ul className="space-y-3">
          {approvals.map((record) => (
            <li key={record.id} className={`rounded-xl border p-4 ${record.approvalState === "pending" ? "border-accent/60 bg-accent/5" : "border-line bg-surface"}`}>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-sm font-semibold">{record.agentName}</span>
                <code className="rounded bg-canvas px-1.5 py-0.5 font-mono text-xs text-accent">{record.toolName}</code>
                {record.roomName !== null ? <span className="text-xs text-muted">in #{record.roomName}</span> : null}
                <span className="ml-auto text-[11px] text-muted">{new Date(record.requestedAt).toLocaleString()}</span>
              </div>

              <pre className="mt-2 max-h-40 overflow-auto rounded-lg bg-canvas p-2 font-mono text-[11px] leading-relaxed text-muted">
                {prettyArguments(record.argumentsJson)}
              </pre>

              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted">
                {record.approvalState === "pending" ? (
                  <>
                    <input
                      value={notes[record.id] ?? ""}
                      onChange={(event) => setNotes((current) => ({ ...current, [record.id]: event.target.value }))}
                      placeholder="reason (shown to the model if you refuse)"
                      className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 py-1 text-xs outline-none focus:border-accent"
                    />
                    <button onClick={() => void decide(record, "approve")} className="rounded-lg bg-accent px-3 py-1 font-medium text-black">
                      approve
                    </button>
                    <button onClick={() => void decide(record, "deny")} className="rounded-lg border border-danger/50 px-3 py-1 text-danger">
                      deny
                    </button>
                  </>
                ) : (
                  <>
                    <span className={record.approvalState === "approved" ? "text-guest" : "text-danger"}>{record.approvalState}</span>
                    {record.outcome !== null ? <span>ran: {record.outcome}</span> : null}
                    {record.durationMs !== null ? <span>{record.durationMs} ms</span> : null}
                    {record.decisionNote !== null && record.decisionNote !== "" ? <span className="italic">“{record.decisionNote}”</span> : null}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Arguments are stored as JSON text; show them readable, or raw if a model said something odd. */
function prettyArguments(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function emptyDraft(): NewAgentInput {
  return { displayName: "", persona: "", baseUrl: "", modelId: "", apiKeyRef: null, toolPolicy: [], fetchAllowlist: [] };
}

function toDraft(agent: Agent): NewAgentInput {
  const config = agent.config;
  return {
    displayName: agent.displayName,
    persona: config?.persona ?? "",
    baseUrl: config?.baseUrl ?? "",
    modelId: config?.modelId ?? "",
    apiKeyRef: config?.apiKeyRef ?? null,
    toolPolicy: config?.toolPolicy ?? [],
    fetchAllowlist: config?.fetchAllowlist ?? [],
  };
}

const inputClass = "w-full rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-sm outline-none focus:border-accent";
const buttonClass = "rounded-lg border border-line px-2.5 text-xs text-muted hover:text-ink disabled:opacity-40";

function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }): JSX.Element {
  return (
    <label className={`block ${wide ? "md:col-span-2" : ""}`}>
      <span className="mb-1 block text-[10px] font-semibold uppercase tracking-widest text-muted">{label}</span>
      {children}
    </label>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }): JSX.Element {
  return <h3 className="text-[11px] font-semibold uppercase tracking-widest text-muted">{children}</h3>;
}

function Tab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }): JSX.Element {
  return (
    <button onClick={onClick} className={`rounded px-2 py-1 text-xs ${active ? "bg-surface-raised text-ink" : "text-muted hover:text-ink"}`}>
      {children}
    </button>
  );
}

function shortUrl(url: string | undefined): string {
  if (url === undefined) return "—";
  return url.replace(/^https?:\/\//, "").slice(0, 34);
}
