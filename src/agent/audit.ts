// Refusal audit (SPEC §6): an agent reaching for a capability it does not have is the single most interesting
// thing in the log, and without this file it is invisible. The approval gate cannot see these calls — hooks run
// only for an agent's *selected* tools, which is exactly what a refusal lacks — so nothing downstream records
// them: no task is created, no row appears, and the attempt survives only inside the durable transcript where no
// operator thinks to query.
//
// So this reads the transcript itself from a hook on the generation task, one round at a time.
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { ChatStore } from "../store/index.ts";
import { hashToolArguments, MAX_ARGUMENTS_STORED, normalizeToolArguments } from "./approvals.ts";

export type RefusalAuditorDeps = {
  store: ChatStore;
  /** Same attribution the approval gate uses: which agent owns this conversation's turns. */
  agentForConversation: (conversationId: string) => string | undefined;
  /** The turn in flight, for the trigger message id. Null when the run has no chat trigger behind it. */
  turnContext: (conversationId: string) => { roomId: string; triggerMessage: number } | undefined;
};

/**
 * An always-on extension — an agent must not be able to opt out of being watched reaching for things. It records
 * calls at tools outside the agent's stored policy; calls inside it are already audited by the gate under their
 * real task ids, so the two never double-count.
 */
export function createRefusalAuditor(deps: RefusalAuditorDeps) {
  return defineExtension({
    name: "latentlounge-audit",
    hooks: [
      hook(GenerationTask, {
        // One round of tool calls has finished. This runs while the run is still live — `afterRun` fires once the
        // session that could read history has closed, which makes it useless for reading anything.
        async afterTools(assistant, results, api, context) {
          const conversationId = String(api.conversationId);
          try {
            const agentId = deps.agentForConversation(conversationId);
            if (agentId === undefined) return undefined; // a background or distiller run: nobody's capability
            const agent = deps.store.getAgent(agentId);
            if (!agent) return undefined;

            const entry = await api.entry(assistant, context);
            for (const message of entry?.model ?? []) {
              if (message.role !== "assistant") continue;
              for (const [position, block] of message.content.entries()) {
                if (block.type !== "toolCall") continue;
                if (agent.toolPolicy.includes(block.name)) continue; // the gate audits granted calls
                const args = normalizeToolArguments(block.arguments);
                const argsJson = JSON.stringify(args);
                deps.store.recordToolRefusal({
                  agentId,
                  // Entry ids never change, so an entry plus a position identifies this exact attempt: a round
                  // replayed after a crash re-reads the same call and lands one row.
                  attemptKey: `${agentId}:${conversationId}:${String(assistant)}:${position}`,
                  conversationId,
                  triggerMessage: deps.turnContext(conversationId)?.triggerMessage ?? null,
                  toolName: block.name,
                  argumentsJson: argsJson.length > MAX_ARGUMENTS_STORED ? `${argsJson.slice(0, MAX_ARGUMENTS_STORED)}…` : argsJson,
                  argumentsHash: hashToolArguments(args),
                });
                console.warn(JSON.stringify({ msg: "tool_refused", agentId, toolName: block.name, conversationId }));
              }
            }
          } catch (error) {
            // Never let an audit read disturb a turn that is mid-flight, and never let it fail the round: the
            // model already has its tool results. The failure is logged so the gap is at least visible.
            console.warn(
              JSON.stringify({
                msg: "tool_refusal_audit_failed",
                conversationId,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
          return undefined;
        },
      }),
    ],
  });
}
