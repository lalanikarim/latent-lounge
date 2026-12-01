// Model-facing tools (SPEC §6: text-only v1, tools configured per agent). One extension is built
// per runtime and installed in the harness registry; conversations opt into it through
// `configure()`, gated by the agent's stored tool policy, so an agent without the policy never sees
// the tool. The tool closes over the runtime's dependencies — no module-level state.
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { FETCH_TOOL } from "./fetch.ts";
import { SPEAK_TOOL, type SpeakTools } from "./speak.ts";

// Extension names below are recorded in each agent's durable snapshot (`"extensions":{"add":[…],"remove":[…]}`),
// so an existing deployment selects them by string. Renaming here without rewriting those rows leaves an agent
// asking for an extension that never registers — silently, since a missing extension is not an error.
// `scripts/migrate-legacy-names.mjs` is what keeps the two in step.
export const MEMORY_EXTENSION = "latentlounge-memory";
export const REMEMBER_TOOL = "remember";
export { FETCH_TOOL };

/** Every tool an agent policy can name. Unknown names are rejected at the API rather than ignored,
 * so a typo cannot look like a granted permission. */
export const KNOWN_MODEL_TOOLS = [REMEMBER_TOOL, FETCH_TOOL, SPEAK_TOOL] as const;

/** What a turn is about, so a note records where it came from. */
export type TurnContext = {
  roomId: string;
  roomName: string;
  triggerMessage: number;
};

export type NoteOutcome = { saved: boolean; id: number | null; reason?: "duplicate" };

export type RememberDeps = {
  /** One durable conversation per agent, so the harness conversation identifies the agent. */
  agentForConversation(conversationId: string): string | undefined;
  /** Room of the turn currently running for that conversation, if any. */
  turnContext(conversationId: string): TurnContext | undefined;
  remember(agentId: string, input: { note: string; roomId: string | null; roomName: string; triggerMessage: number | null }): NoteOutcome;
};

const RememberParams = obj({
  text: str({
    minLength: 3,
    maxLength: 400,
    description:
      "One self-contained fact worth keeping, in your own words. Name the people and things involved instead of 'he' or 'that', because a note is read out of context later.",
  }),
});

/** `replay: "safe"` is honest only because writes are deduplicated: a call the harness reruns after
 * an interrupted process lands the same single memory rather than a second copy. */
export function createMemoryExtension(deps: RememberDeps) {
  const rememberTool = defineTool({
    name: REMEMBER_TOOL,
    description:
      "Write one durable note to your own long-term memory. Use it for something you want to still know after this room's recent messages roll out of context: who someone is, a preference or correction they gave you, a commitment you made, a topic to follow up on. One fact per call. Most messages need no note, and nothing here is shown to the people you chat with — they only ever see your replies.",
    parameters: RememberParams,
    replay: "safe",
    // Synchronous by nature: one deduplicated SQLite write. The tool contract wants a promise.
    execute(args, api) {
      const conversationId = String(api.conversationId);
      const agentId = deps.agentForConversation(conversationId);
      if (agentId === undefined) {
        return Promise.resolve({ output: [{ type: "text", text: "memory is not available right now" }], isError: true });
      }

      const turn = deps.turnContext(conversationId);
      const outcome = deps.remember(agentId, {
        note: args.text,
        roomId: turn?.roomId ?? null,
        roomName: turn?.roomName ?? "",
        triggerMessage: turn?.triggerMessage ?? null,
      });
      return Promise.resolve({
        output: [{ type: "text", text: outcome.saved ? "noted" : "already noted" }],
        details: { saved: outcome.saved, reason: outcome.reason ?? null },
      });
    },
  });

  return { extension: defineExtension({ name: MEMORY_EXTENSION, tools: [rememberTool] }), rememberTool };
}

/**
 * The fetch tool in its own extension, so granting `remember` never quietly grants a browser. Like the
 * memory extension it is built per runtime and selected by each agent's policy.
 */
export const FETCH_EXTENSION = "latentlounge-fetch";

export function createFetchExtension(fetchTool: ReturnType<typeof defineTool>) {
  return { extension: defineExtension({ name: FETCH_EXTENSION, tools: [fetchTool] }), fetchTool };
}

export type MemoryTools = ReturnType<typeof createMemoryExtension>;
export type FetchTools = ReturnType<typeof createFetchExtension>;
export type { SpeakTools } from "./speak.ts";

/**
 * What `configure()` should apply for one agent's stored tool policy. Without the policy the memory
 * extension is removed outright, so the tool never reaches that model's tool list.
 *
 * `alwaysOn` extensions are selected for every agent regardless of policy — the approval gate lives
 * there, because hooks only run for selected extensions and a gate an agent could opt out of is not a
 * gate.
 */
export function toolPolicyFor(
  policy: readonly string[],
  tools: MemoryTools,
  alwaysOn: readonly Parameters<typeof defineExtension>[0][] = [],
  fetch?: FetchTools,
  speak?: SpeakTools,
) {
  const add = [...alwaysOn];
  const remove: Parameters<typeof defineExtension>[0][] = [];
  const modelTools: { name: string }[] = [];

  if (policy.includes(REMEMBER_TOOL)) {
    add.push(tools.extension);
    modelTools.push(tools.rememberTool);
  } else {
    remove.push(tools.extension);
  }

  if (fetch !== undefined) {
    if (policy.includes(FETCH_TOOL)) {
      add.push(fetch.extension);
      modelTools.push(fetch.fetchTool);
    } else {
      remove.push(fetch.extension);
    }
  }

  // Same shape as fetch: granting `remember` must never grant the ability to speak unprompted, so this is a
  // separate extension selected by its own policy name.
  if (speak !== undefined) {
    if (policy.includes(SPEAK_TOOL)) {
      add.push(speak.extension);
      modelTools.push(speak.speakTool);
    } else {
      remove.push(speak.extension);
    }
  }

  return {
    extensions: { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) },
    ...(modelTools.length > 0 ? { modelTools: modelTools as never } : {}),
  };
}
