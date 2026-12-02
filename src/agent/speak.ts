// The speaking tool (SPEC §6): an agent posting where nothing asked it to post. Replies are the runtime's own
// business — they land in the conversation that woke the agent, under the reply claim that obligation exists to
// track. This is initiative, and initiative needs its own boundaries: who may be reached at all, where the words
// land, how much of it one agent is allowed per hour, and what happens if the process dies mid-call.
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { ChatStore } from "../store/chat-store.ts";
import type { Conversation, Message, Participant } from "../store/entities.ts";

// Recorded in each agent's durable snapshot, so renaming this without rewriting those rows leaves the agent
// asking for an extension that never registers — silently. See scripts/migrate-legacy-names.mjs.
export const SPEAK_EXTENSION = "latentlounge-speak";
export const SPEAK_TOOL = "say_in";

const SpeakParams = obj({
  to: opt(
    str({
      maxLength: 200,
      description:
        'Who to write to privately: a display name ("Vera") or participant id ("p_…"). Opens a direct message with them if none exists. Give `to` or `room`, not both.',
    }),
  ),
  room: opt(
    str({
      maxLength: 200,
      description: 'Which room to speak in, by name ("lobby") or id ("c_…"). You must already be a member of it — nobody can add themselves to a room.',
    }),
  ),
  body: str({
    minLength: 1,
    maxLength: 2000,
    description: "What to say. It appears as an ordinary message from you, in writing, to everyone who can read that conversation.",
  }),
});

export type SpeakTarget =
  | { kind: "dm"; participant: Participant }
  | { kind: "conversation"; conversationId: string; label: string };

export type SpeakDecision = { ok: true; target: SpeakTarget } | { ok: false; reason: string };

/**
 * Whether one `say_in` may happen and where it lands — pure, because every rule below is a rule about the world
 * that deserves a test rather than a runtime with a mock model in front of it. The tool does I/O; this decides.
 *
 * Order matters: shape errors first (the call is malformed), then the hourly ceiling (the cheapest way to stop a
 * model that has decided to be chatty), then who may be reached at all.
 */
export function decideSpeak(input: {
  body: string;
  to?: string | null;
  room?: string | null;
  agentId: string;
  initiatedThisHour: number;
  initiatedBudget: number;
  participants: readonly Participant[];
  rooms: readonly Conversation[];
  isMember(conversationId: string): boolean;
  /** Whether this agent and that person already meet in a room — see `ChatStore.sharesRoomWith`. */
  sharesRoomWith(participantId: string): boolean;
}): SpeakDecision {
  const body = input.body.trim();
  if (body === "") return { ok: false, reason: "there is nothing to say — the body was blank" };

  const targetsTo = input.to !== undefined && input.to !== null && input.to !== "";
  const targetsRoom = input.room !== undefined && input.room !== null && input.room !== "";
  if (targetsTo === targetsRoom) {
    return { ok: false, reason: "give exactly one of `to` (a person, privately) or `room` (a room you belong to)" };
  }

  if (input.initiatedThisHour >= input.initiatedBudget) {
    return {
      ok: false,
      reason:
        `you have already started ${input.initiatedThisHour} messages in the last hour and the limit is ${input.initiatedBudget}. ` +
        "Say what is on your mind in your reply instead, or wait for the hour to roll on",
    };
  }

  if (targetsRoom) {
    const wanted = String(input.room).trim();
    const room = input.rooms.find((candidate) => candidate.id === wanted);
    if (room !== undefined) {
      // Membership, not policy: an agent cannot join a room, so it must not be able to speak in one either.
      if (!input.isMember(room.id)) return { ok: false, reason: `you are not a member of ${room.name ?? "that room"}, and only an admin can add you` };
      return { ok: true, target: { kind: "conversation", conversationId: room.id, label: `#${room.name ?? "room"}` } };
    }
    const byName = input.rooms.filter((candidate) => (candidate.name ?? "").toLowerCase() === wanted.toLowerCase());
    if (byName.length === 0) return { ok: false, reason: `no room named ${wanted}` };
    if (byName.length > 1) {
      return {
        ok: false,
        reason: `${byName.length} rooms are named ${wanted} — name one by id instead: ${byName.map((candidate) => `${candidate.name ?? "?"} is ${candidate.id}`).join("; ")}`,
      };
    }
    const found = byName[0]!;
    if (!input.isMember(found.id)) return { ok: false, reason: `you are not a member of #${found.name}, and only an admin can add you` };
    return { ok: true, target: { kind: "conversation", conversationId: found.id, label: `#${found.name ?? "room"}` } };
  }

  const wanted = String(input.to).trim();
  const exact = input.participants.find((candidate) => candidate.id === wanted);
  const matches = exact !== undefined ? [exact] : input.participants.filter((candidate) => candidate.displayName.toLowerCase() === wanted.toLowerCase());
  if (matches.length === 0) return { ok: false, reason: `no participant named ${wanted}` };
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `${matches.length} participants are named ${wanted} — address one by id instead: ${matches.map((candidate) => `${candidate.displayName} is ${candidate.id}`).join("; ")}`,
    };
  }

  const person = matches[0]!;
  if (person.id === input.agentId) return { ok: false, reason: "you cannot message yourself — say it in a room instead" };
  // A guest holds no credential and chose their own name, so reaching one privately is only allowed where the
  // two of you have already been introduced: a room you share. That is what makes it a follow-up rather than an
  // agent walking up to a stranger. Without a shared room, rooms remain the place you both already are.
  if (person.trust === "low" && !input.sharesRoomWith(person.id)) {
    return {
      ok: false,
      reason:
        `${person.displayName} has a guest identity here and you do not share a room, so you may not open a private message with them. ` +
        "Say it in a room you both belong to, or ask an admin to give that person a real account",
    };
  }

  return { ok: true, target: { kind: "dm", participant: person } };
}

export type SpeakDeps = {
  store: ChatStore;
  /** Which agent is running this turn — the harness conversation identifies it. */
  agentForConversation(conversationId: string): string | undefined;
  /** Put the posted message on the live stream, so readers see it without refreshing and other agents wake. */
  publish(message: Message): void;
  /** How many self-started messages one agent may post per rolling hour. */
  initiatedBudget(): number;
  /** Injectable for tests; defaults to now. */
  now?: () => Date;
};

/**
 * `replay: "unsafe"` is the honest setting and it is the whole point of this tool being separate from `remember`:
 * a note written twice is one deduplicated row, a message posted twice is two messages that two people read. A
 * recovery after a crash therefore does not re-run this call — it faults instead, and the agent gets told.
 */
/** A refusal the model can act on: it says what was wrong, and what would have worked. */
const refused = (reason: string): Promise<{ output: { type: "text"; text: string }[]; isError: true }> =>
  Promise.resolve({ output: [{ type: "text", text: `not sent: ${reason}` }] as { type: "text"; text: string }[], isError: true });

export function createSpeakExtension(deps: SpeakDeps) {
  const speakTool = defineTool({
    name: SPEAK_TOOL,
    description:
      "Say something somewhere you were not asked to say it: message one other participant privately (`to`), or speak up in a room you belong to (`room`). Use it for what you committed to — telling a colleague something they need, passing on what you just learned, following up where the original conversation happened. It is not how you answer the message in front of you: your reply already does that, and this posts as a real message that cannot be unsent. A guest can be messaged privately only if you already share a room with them; rooms work for everyone. Re-read what you wrote before sending it.",
    parameters: SpeakParams,
    replay: "unsafe",
    execute(args, api) {
      const agentId = deps.agentForConversation(String(api.conversationId));
      if (agentId === undefined) return refused("this turn could not be attributed to an agent, so nothing was posted");

      const now = (deps.now?.() ?? new Date()).toISOString();
      const decision = decideSpeak({
        body: args.body,
        to: args.to ?? null,
        room: args.room ?? null,
        agentId,
        initiatedThisHour: deps.store.countInitiatedSince(agentId, hourAgo(now)),
        initiatedBudget: deps.initiatedBudget(),
        participants: deps.store.listParticipants(),
        rooms: deps.store.listRooms(),
        isMember: (target) => deps.store.isMember(agentId, target),
        sharesRoomWith: (target) => deps.store.sharesRoomWith(agentId, target),
      });
      if (!decision.ok) return refused(decision.reason);

      const conversation =
        decision.target.kind === "dm"
          ? deps.store.getOrCreateDm(agentId, decision.target.participant.id)
          : deps.store.getConversation(decision.target.conversationId);
      if (conversation === null) return refused("that conversation no longer exists");

      // Depth 0: this is nobody's reply. It starts its own chain, which is what lets the depth budget keep a
      // room from running itself without also silencing an agent that chose to speak.
      const posted = deps.store.postMessage({ conversationId: conversation.id, authorId: agentId, body: args.body.trim(), provenanceDepth: 0 });
      deps.publish(posted);
      const label = decision.target.kind === "dm" ? `${decision.target.participant.displayName} (direct message)` : decision.target.label;
      return Promise.resolve({
        output: [{ type: "text", text: `said that in ${label} as message ${posted.id}` }],
        details: { conversationId: posted.conversationId, messageId: posted.id },
      });
    },
  });

  return { extension: defineExtension({ name: SPEAK_EXTENSION, tools: [speakTool] }), speakTool };
}

export type SpeakTools = ReturnType<typeof createSpeakExtension>;

const hourAgo = (iso: string): string => new Date(new Date(iso).getTime() - 60 * 60_000).toISOString();
