import { useEffect, useState, type JSX } from "react";
import type { ApiClient } from "../api/client.ts";
import type { AgentSummary, Participant } from "../api/types.ts";

export type AgentInviteProps = {
  api: ApiClient;
  roomId: string;
  /** Current roster, so the picker only offers agents who are not already in here. */
  members: Participant[];
  /** Bump the parent's roster refetch after membership changes. */
  onChanged: () => void;
};

/**
 * Put an agent into this room, or take it out again.
 *
 * Membership is what decides which messages an agent is offered, so this panel is effectively the
 * agent's hearing range — invite it and it starts listening (it may still choose silence); remove it
 * and its turns stop. The server restricts both calls to admins, so this component is only ever
 * rendered for admins; it does not re-check a role of its own.
 */
export function AgentInvite({ api, roomId, members, onChanged }: AgentInviteProps): JSX.Element {
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .agents()
      .then((next) => {
        if (!cancelled) setAgents(next);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setAgents([]);
        setFailure(cause instanceof Error ? cause.message : "could not load agents");
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const memberIds = new Set(members.map((member) => member.id));
  const known = agents ?? [];
  const invitable = known.filter((agent) => !memberIds.has(agent.participantId));
  const inside = known.filter((agent) => memberIds.has(agent.participantId));

  /** Run one membership change, then report it. Both actions are reversible, so no confirmation step. */
  const change = async (action: "add" | "remove", participantId: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setStatus(null);
    try {
      if (action === "add") await api.addMember(roomId, participantId);
      else await api.removeMember(roomId, participantId);
      const name = known.find((agent) => agent.participantId === participantId)?.displayName ?? "Agent";
      setStatus(action === "add" ? `${name} is now a member of this room.` : `${name} was removed from this room.`);
      setSelected("");
      onChanged();
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : "membership change failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-b border-line bg-surface-raised/40 px-4 py-2">
      <p className="mb-1.5 text-[11px] text-muted">
        An agent is offered every message in a room it belongs to — inviting is what gives it ears, and it may still
        choose not to speak.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="agent to invite"
          value={selected}
          disabled={busy || invitable.length === 0}
          onChange={(event) => {
            setSelected(event.target.value);
            setStatus(null);
          }}
          className="rounded-lg border border-line bg-canvas px-2 py-1 text-xs outline-none focus:border-accent"
        >
          <option value="">{invitable.length === 0 ? "No agents left to invite" : "Choose an agent…"}</option>
          {invitable.map((agent) => (
            <option key={agent.participantId} value={agent.participantId}>
              {agent.displayName}
              {agent.enabled ? "" : " (disabled)"}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={busy || selected === ""}
          onClick={() => void change("add", selected)}
          className="rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-black transition disabled:opacity-40"
        >
          {busy ? "Working…" : "Add to room"}
        </button>
        {agents === null ? <span className="text-[11px] text-muted">loading agents…</span> : null}
      </div>

      {inside.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="agents in this room">
          {inside.map((agent) => (
            <li key={agent.participantId}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void change("remove", agent.participantId)}
                title={`Remove ${agent.displayName} from this room — it stops being offered messages here`}
                className="rounded-lg border border-line px-2 py-1 text-[11px] text-muted hover:border-danger hover:text-danger disabled:opacity-40"
              >
                remove {agent.displayName}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {status ? <p className="mt-2 text-[11px] text-accent">{status}</p> : null}
      {failure ? <p className="mt-2 text-[11px] text-danger">{failure}</p> : null}
    </div>
  );
}
