// Approval gates (SPEC §approval gates): a tool call that touches something beyond the chat waits for
// a person, and every tool call leaves an audit row either way.
//
// The gate is a `beforeTool` hook, which is what makes waiting cheap and crash-proof: parking the call
// holds no process and no open model request, the decision arrives as a durable signal, and a restart
// keeps the call parked with its deadline intact. Denial is returned as a block, so the model sees it
// as a tool error and can react — that is the whole point of asking rather than silently refusing.
import { createHash } from "node:crypto";
import { defineExtension, defineSignal, hook, ToolTask } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";
import type { ChatStore, ToolCallRecord } from "../store/index.ts";

/**
 * The decision on one parked call. `note` is shown to the model when the call is refused.
 *
 * Signal and memo names here key durable records, which makes them the one renamed identifier that can be
 * actively in use at the moment of a migration: a call parked under the old signal name would wait on a key
 * this build no longer delivers to. So migrate with nothing parked — the migration script checks for open
 * tool calls and refuses otherwise, and `APPROVAL_TIMEOUT_MINUTES` bounds how long waiting is ever an option.
 */
export const APPROVAL_SIGNAL = defineSignal({
  name: "latentlounge.approval",
  version: 1,
  schema: obj({ allow: bool(), note: str() }),
});

/** Arguments are stored for the approver's eyes; a pathological payload must not grow the audit log. */
export const MAX_ARGUMENTS_STORED = 4_000;

/** Stable digest of what was offered: same call, same hash, even if key order differs. */
export function hashToolArguments(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** What the gate needs to attribute a call and remember it. */
export type ApprovalGateDeps = {
  store: ChatStore;
  /**
   * Whether this particular call may not run without a person saying yes. Per call rather than per
   * tool name because the answer can depend on what is being asked: reading an approved documentation
   * host is not the same decision as reading an unknown one.
   */
  requiresApproval(request: { toolName: string; agentId: string; arguments: Record<string, unknown> }): boolean;
  /** The agent whose conversation is running, from the harness conversation id. */
  agentForConversation(conversationId: string): string | undefined;
  /** Room and trigger of the turn in flight, for provenance on the audit row. */
  turnContext(conversationId: string): { roomId: string; roomName: string; triggerMessage: number | null } | undefined;
  /** How long a request stays answerable. Default deny: silence is not consent. */
  timeoutMs: number;
  /** Called once per new request (never on a re-run of the same call), for inbox notifications. */
  onRequest?(record: ToolCallRecord): void;
};

export type ApprovalGate = {
  extension: ReturnType<typeof defineExtension>;
};

/**
 * Tool arguments as they arrive from the runtime: an object, or JSON text not yet parsed. The decision has
 * to read them either way — treating a string as "no arguments" would make every gated call look like it
 * was asking for nothing, which is exactly backwards.
 */
export function normalizeToolArguments(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

/**
 * Build the gate extension. It must be selected by every conversation that may call a gated tool —
 * hooks only run for selected extensions — so the runtime installs it unconditionally.
 */
export function createApprovalGate(deps: ApprovalGateDeps): ApprovalGate {
  const extension = defineExtension({
    name: "latentlounge-approvals",
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          const taskId = String(api.taskId);
          const conversationId = String(api.conversationId);
          const agentId = deps.agentForConversation(conversationId);
          const args = normalizeToolArguments(call.arguments);

          // Attribute first: an unattributable call cannot be audited, and an unauditable side effect is
          // worse than a failed one. Tools that need no decision keep running; anything else stops here.
          if (agentId === undefined) {
            const asksBlind = deps.requiresApproval({ toolName: call.name, agentId: "", arguments: args });
            if (!asksBlind) return undefined;
            return { block: "this call could not be attributed to an agent, so it cannot be approved" };
          }

          const requiresApproval = deps.requiresApproval({ toolName: call.name, agentId, arguments: args });

          const turn = deps.turnContext(conversationId);
          const argsJson = JSON.stringify(args);
          const waiting = deps.store.getToolCallByTask(taskId) === null;
          const record = deps.store.recordToolCall({
            taskId,
            agentId,
            conversationId: turn?.roomId ?? null,
            triggerMessage: turn?.triggerMessage ?? null,
            toolName: call.name,
            argumentsJson: argsJson.length > MAX_ARGUMENTS_STORED ? `${argsJson.slice(0, MAX_ARGUMENTS_STORED)}…` : argsJson,
            argumentsHash: hashToolArguments(args),
            requiresApproval,
          });
          if (waiting && record.requiresApproval) deps.onRequest?.(record);

          if (!requiresApproval) return undefined;

          const decision = await api.readSignal(APPROVAL_SIGNAL, taskId, context);
          if (decision?.kind === "value") {
            if (decision.value.allow) {
              markDecided(deps.store, record, true, decision.value.note);
              return undefined;
            }
            markDecided(deps.store, record, false, decision.value.note);
            return { block: refusalMessage(decision.value.note) };
          }
          if (decision?.kind === "expired") {
            deps.store.expireToolCall(taskId);
            return { block: refusalMessage("nobody answered before the deadline") };
          }

          // Still waiting. One deadline per question, memoized so a wake does not extend it.
          const until = await api.memo(`latentlounge.approval.until.${taskId}`, api.now() + deps.timeoutMs, context);
          return { sleep: { signals: [APPROVAL_SIGNAL.key(taskId)], until } };
        },

        afterTool(call, result, api) {
          const blocked = (result.diagnostics ?? []).some((item) => item.code === "blocked");
          deps.store.finishToolCall(String(api.taskId), blocked ? "blocked" : result.isError ? "error" : "ok");
          // The result is not the gate's to change; it only observes what happened.
          return result;
        },
      }),
    ],
  });

  return { extension };
}

/**
 * Reflect a delivered decision onto the audit row. The signal is the source of truth for the tool;
 * the row is what an admin reads, so it gets the same answer — unless it already holds one, which
 * means a person decided through this server and that record stands.
 */
function markDecided(store: ChatStore, record: ToolCallRecord, approved: boolean, note: string): void {
  if (record.approvalState !== "pending") return;
  // No participant to credit: this reflects a decision that arrived as a signal rather than through
  // the admin endpoint, so the row says who *not* — never the agent itself.
  const decided = store.decideToolCall(record.id, { approved, decidedBy: null, note });
  if (!decided) store.expireToolCall(record.taskId);
}

/** Wording the model sees when a call does not run. Deliberately final: retrying must not wear anyone down. */
function refusalMessage(note: string): string {
  return `A person was asked to approve this call and did not approve it (${note || "no reason given"}). Do not retry it or rephrase it into another tool call; if the goal still matters, say so in your reply and let the humans decide.`;
}
