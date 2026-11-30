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

/** The decision on one parked call. `note` is shown to the model when the call is refused. */
export const APPROVAL_SIGNAL = defineSignal({
  name: "modelchat.approval",
  version: 1,
  schema: obj({ allow: bool(), note: str() }),
});

/** Arguments are stored for the approver's eyes; a pathological payload must not grow the audit log. */
const MAX_ARGUMENTS_STORED = 4_000;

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
  /** Which tools may not run without a person saying yes first. */
  requiresApproval(toolName: string): boolean;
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
 * Build the gate extension. It must be selected by every conversation that may call a gated tool —
 * hooks only run for selected extensions — so the runtime installs it unconditionally.
 */
export function createApprovalGate(deps: ApprovalGateDeps): ApprovalGate {
  const extension = defineExtension({
    name: "modelchat-approvals",
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          const taskId = String(api.taskId);
          const conversationId = String(api.conversationId);
          const agentId = deps.agentForConversation(conversationId);
          const requiresApproval = deps.requiresApproval(call.name);

          // Attribute first: an unattributable call cannot be audited, and an unauditable side effect
          // is worse than a failed one. Ungated tools keep running when identity is missing.
          if (agentId === undefined) {
            if (!requiresApproval) return undefined;
            return { block: "this call could not be attributed to an agent, so it cannot be approved" };
          }

          const turn = deps.turnContext(conversationId);
          const argsJson = JSON.stringify(call.arguments ?? {});
          const waiting = deps.store.getToolCallByTask(taskId) === null;
          const record = deps.store.recordToolCall({
            taskId,
            agentId,
            conversationId: turn?.roomId ?? null,
            triggerMessage: turn?.triggerMessage ?? null,
            toolName: call.name,
            argumentsJson: argsJson.length > MAX_ARGUMENTS_STORED ? `${argsJson.slice(0, MAX_ARGUMENTS_STORED)}…` : argsJson,
            argumentsHash: hashToolArguments(call.arguments),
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
          const until = await api.memo(`modelchat.approval.until.${taskId}`, api.now() + deps.timeoutMs, context);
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
