import { useCallback, useEffect, useState, type JSX } from "react";
import type { ApprovalRecord } from "../api/types.ts";
import { useSession } from "../state/session.tsx";

/** How long a collapsed pill waits before asking the server again. Notices cover the live case; this covers a
 *  browser that was asleep, and an approval is time-sensitive in a real way — the agent is parked. */
const REFRESH_MS = 45_000;
const COLLAPSED_KEY = "latentlounge.approvalsInboxCollapsed";

/**
 * Pending tool calls, surfaced where the operator actually is: the chat. Approving has always required the admin
 * credential — these rows carry arguments a model offered, which can quote anything an agent has been told — so this
 * panel exists only when that credential is held. It changes placement, never authority: the same two endpoints, the
 * same bearer, the same audit row.
 */
export function ApprovalInbox({ tick, onOpenQueue }: { tick: number; onOpenQueue: () => void }): JSX.Element | null {
  const { api, adminEnabled } = useSession();
  const [pending, setPending] = useState<ApprovalRecord[]>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState(() => sessionStorage.getItem(COLLAPSED_KEY) === "1");

  const load = useCallback(async (): Promise<void> => {
    if (!adminEnabled) return;
    try {
      const result = await api.approvals("pending");
      setPending(result.approvals);
      setError(null);
    } catch (cause) {
      // A 401 here just means the stored credential stopped working; say so once rather than every 45 seconds.
      setError(cause instanceof Error ? cause.message : "could not reach the approval queue");
    }
  }, [api, adminEnabled]);

  useEffect(() => {
    if (!adminEnabled) return;
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [adminEnabled, load]);

  // A notice arrived — something was requested or answered elsewhere. Re-read rather than guess at the delta.
  useEffect(() => {
    if (tick > 0) void load();
  }, [tick, load]);

  const toggle = (): void => {
    setCollapsed((current) => {
      sessionStorage.setItem(COLLAPSED_KEY, current ? "0" : "1");
      return !current;
    });
  };

  const decide = async (record: ApprovalRecord, decision: "approve" | "deny"): Promise<void> => {
    setBusy(record.id);
    try {
      const result = await api.decideApproval(record.id, decision, notes[record.id] ?? "");
      setError(result.warning ?? null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "the decision did not land");
      await load(); // somebody else may have answered it; show the truth rather than a stale row
    } finally {
      setBusy(null);
    }
  };

  if (!adminEnabled || (pending.length === 0 && error === null)) return null;

  const count = pending.length;

  // Anchored below the conversation header (`top-16`): an inbox that hides the room's own controls is
  // worse than no inbox at all.
  return (
    <section
      aria-label="Approval requests"
      className="fixed right-4 top-16 z-40 flex max-h-[68vh] w-[23rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-accent/50 bg-surface-raised shadow-xl"
    >
      <header className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-accent">{count === 0 ? "Approvals" : `${count} waiting`}</span>
        <button onClick={toggle} className="ml-auto text-[11px] text-muted hover:text-ink" type="button">
          {collapsed ? "expand" : "collapse"}
        </button>
        <button onClick={onOpenQueue} className="text-[11px] text-muted hover:text-ink" type="button">
          full queue
        </button>
      </header>

      {collapsed ? null : (
        <div className="flex-1 overflow-y-auto p-3">
          {error !== null ? <p className="mb-2 rounded-lg border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger">{error}</p> : null}
          {pending.length === 0 ? <p className="text-xs text-muted">Nothing is waiting on you.</p> : null}
          <ul className="space-y-3">
            {pending.map((record) => (
              <li key={record.id} className="rounded-lg border border-line bg-surface p-3">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="text-sm font-semibold">{record.agentName}</span>
                  <code className="rounded bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-accent">{record.toolName}</code>
                  {record.roomName !== null ? <span className="text-[11px] text-muted">#{record.roomName}</span> : null}
                  <span className="ml-auto text-[11px] text-muted">{ago(record.requestedAt)}</span>
                </div>

                {/* The arguments are the decision. Truncating them turns an approval into a rubber stamp. */}
                <pre className="mt-2 max-h-32 overflow-auto rounded-md bg-canvas p-2 font-mono text-[11px] leading-relaxed text-ink">
                  {pretty(record.argumentsJson)}
                </pre>

                <div className="mt-2 flex items-center gap-2">
                  <input
                    aria-label={`Note for ${record.agentName}'s ${record.toolName} call`}
                    value={notes[record.id] ?? ""}
                    onChange={(event) => setNotes((current) => ({ ...current, [record.id]: event.target.value }))}
                    title="Optional. Shown to the model when this is what you refused with."
                    placeholder="note (optional)"
                    className="min-w-0 flex-1 rounded-md border border-line bg-canvas px-2 py-1 text-xs outline-none focus:border-accent"
                  />
                  <button
                    type="button"
                    disabled={busy === record.id}
                    onClick={() => void decide(record, "approve")}
                    className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-black disabled:opacity-50"
                  >
                    approve
                  </button>
                  <button
                    type="button"
                    disabled={busy === record.id}
                    onClick={() => void decide(record, "deny")}
                    className="rounded-md border border-danger/50 px-2.5 py-1 text-xs text-danger disabled:opacity-50"
                  >
                    deny
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** "3m ago", because an approval nobody answers in time is a parked agent. */
function ago(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function pretty(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}
