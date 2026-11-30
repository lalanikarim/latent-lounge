// Agent memory model (SPEC §5).
//
// Short term: one scratchpad per (agent, room) — a summary plus a rolling window of what just
// happened. Written on every turn the agent takes in that room, including turns where it stayed
// silent, so passive internalizing still accumulates.
// Long term: one document per agent. Short-term overflow distills into it, which is the only way
// facts reach long-term memory — and since scratchpads only exist for rooms the agent belongs to,
// rooms it is not party to can never reach the write path.
//
// The chat log itself is never compacted; this is a lossy view of it, bounded on purpose.
import { z } from "zod";
import { ParticipantKind, type ChatStore, type Message } from "../store/index.ts";

/** One exchange as the agent perceived it: what arrived and what it said back. */
export const ScratchpadEntry = z.object({
  at: z.string(),
  author: z.string(),
  kind: ParticipantKind,
  body: z.string(),
  reply: z.string().nullable(),
});
export type ScratchpadEntry = z.infer<typeof ScratchpadEntry>;

/** Contents of `scratchpads.notes`. */
export const ScratchpadNotes = z.object({
  summary: z.string().default(""),
  entries: z.array(ScratchpadEntry).default([]),
});
export type ScratchpadNotes = z.infer<typeof ScratchpadNotes>;

export type DistillRequest = {
  kind: "compact" | "distill";
  agentId: string;
  roomName: string;
  /** What is already stored (current summary, or current long-term memory). */
  current: string;
  /** New material to fold in. */
  incoming: string;
  maxChars: number;
};

/**
 * Condenses memory text, returning null when unavailable (model down, empty answer). Callers must
 * treat null as "change nothing" so a failed pass can never destroy recollection.
 */
export type Distiller = (request: DistillRequest) => Promise<string | null>;

/** What an agent asked to keep, before provenance is attached. */
export type NoteInput = {
  note: string;
  roomId: string | null;
  roomName: string;
  triggerMessage: number | null;
};

export type NoteOutcome = { saved: boolean; id: number | null; reason?: "duplicate" };

export type MemoryOptions = {
  /** Newest exchanges kept verbatim before older ones roll into the summary. */
  maxEntries?: number;
  /** Budget for a room summary. */
  maxSummaryChars?: number;
  /** Undistilled notes an agent carries before they are folded into long-term memory. */
  maxNotesBeforeFold?: number;
  /** Most deliberate notes rendered into context. */
  maxNotesInContext?: number;
  /** Budget for the unified long-term document. */
  maxMemoryChars?: number;
  /** Budget for the memory block injected into a prompt. */
  maxContextChars?: number;
};

const DEFAULTS = {
  maxEntries: 24,
  maxSummaryChars: 1_200,
  maxMemoryChars: 4_000,
  maxContextChars: 6_000,
  maxNotesBeforeFold: 8,
  maxNotesInContext: 20,
} as const;

/** Parse a stored scratchpad, treating pre-existing plain text as the summary. */
function readNotes(notes: string): ScratchpadNotes {
  if (notes.trim() === "") return { summary: "", entries: [] };
  try {
    return ScratchpadNotes.parse(JSON.parse(notes));
  } catch {
    return { summary: notes, entries: [] };
  }
}

function renderEntry(entry: ScratchpadEntry): string {
  const line = `- ${entry.author} (${entry.kind}): ${entry.body}`;
  return entry.reply ? `${line}\n  you replied: ${entry.reply}` : line;
}

export type MemoryManager = {
  /** Fold one message the agent just handled into its short term, distilling on overflow. */
  record(agentId: string, message: Message, reply: string | null): Promise<void>;
  /** The memory block injected ahead of a new message, or "" when there is nothing to remember. */
  contextFor(agentId: string, conversationId: string): string;
  /** Fold accumulated deliberate notes into long-term memory (no-op below the threshold). */
  foldNotes(agentId: string): Promise<void>;
  /**
   * Persist a note the agent chose to keep (its `remember` tool). Repeating a recent note is not an
   * error: a tool call replayed after a crash must land the same memory exactly once.
   */
  remember(agentId: string, input: NoteInput): NoteOutcome;
};

export function createMemoryManager(store: ChatStore, options: MemoryOptions & { distiller?: Distiller } = {}): MemoryManager {
  const limits = { ...DEFAULTS, ...options };
  const distiller = options.distiller;

  /** Ask the model to fold `incoming` into `current`; null on any failure. */
  const fold = async (request: DistillRequest): Promise<string | null> => {
    if (!distiller) return null;
    const result = await distiller(request);
    const text = result?.trim() ?? "";
    if (text === "") return null;
    return text.length > request.maxChars ? `${text.slice(0, request.maxChars - 1)}…` : text;
  };

  /** Long-term first: facts must be safe before they leave short term. */
  const compact = async (agentId: string, roomName: string, conversationId: string, notes: ScratchpadNotes): Promise<boolean> => {
    const keep = limits.maxEntries >> 1;
    const overflow = notes.entries.slice(0, Math.max(1, notes.entries.length - keep));
    const incoming = overflow.map(renderEntry).join("\n");

    const mergedMemory = await fold({
      kind: "distill",
      agentId,
      roomName,
      current: store.getMemory(agentId)?.content ?? "",
      incoming: [notes.summary, incoming].filter((part) => part !== "").join("\n"),
      maxChars: limits.maxMemoryChars,
    });
    if (mergedMemory === null) return false; // keep short term intact and retry on the next overflow

    store.putMemory(agentId, mergedMemory);

    const condensed = await fold({
      kind: "compact",
      agentId,
      roomName,
      current: notes.summary,
      incoming,
      maxChars: limits.maxSummaryChars,
    });
    // Long term already holds the facts; if the room summary could not be rewritten, keep the
    // exchanges rather than dropping them.
    if (condensed === null) return false;

    store.putScratchpad(agentId, conversationId, JSON.stringify({ summary: condensed, entries: notes.entries.slice(overflow.length) }));
    return true;
  };

  const record = async (agentId: string, message: Message, reply: string | null): Promise<void> => {
    if (agentId === "") return;

    const existing = store.getScratchpad(agentId, message.conversationId);
    const notes = readNotes(existing?.notes ?? "");
    notes.entries.push({
      at: message.createdAt,
      author: message.authorName,
      kind: message.authorKind,
      body: message.body,
      reply,
    });

    if (notes.entries.length > limits.maxEntries && (await compact(agentId, roomNameOf(store, message.conversationId), message.conversationId, notes))) {
      await foldNotes(agentId);
      return;
    }
    store.putScratchpad(agentId, message.conversationId, JSON.stringify(notes));
    await foldNotes(agentId);
  };

  /** Fold deliberate notes into long-term memory once enough have piled up. */
  const foldNotes = async (agentId: string): Promise<void> => {
    const notes = store.listAgentNotes(agentId);
    if (notes.length < limits.maxNotesBeforeFold) return;

    const incoming = notes.map((note) => `- ${note.roomName === "" ? note.note : `${note.note} (in ${note.roomName})`}`).join("\n");
    const merged = await fold({
      kind: "distill",
      agentId,
      roomName: notes.at(-1)?.roomName ?? "",
      current: store.getMemory(agentId)?.content ?? "",
      incoming,
      maxChars: limits.maxMemoryChars,
    });
    // Long term first again: nothing is marked distilled unless the merged document was written.
    if (merged === null) return;
    store.putMemory(agentId, merged);
    store.markAgentNotesDistilled(notes.map((note) => note.id));
  };

  const contextFor = (agentId: string, conversationId: string): string => {
    // Isolation by construction: an agent never receives memory for a room it is not party to.
    if (!store.isMember(agentId, conversationId)) return "";

    const memory = store.getMemory(agentId)?.content?.trim() ?? "";
    const scratchpad = store.getScratchpad(agentId, conversationId);
    const notes = readNotes(scratchpad?.notes ?? "");

    const sections: string[] = [];
    if (memory !== "") sections.push(`Long-term memory:\n${memory}`);
    const deliberate = store.listAgentNotes(agentId, { limit: limits.maxNotesInContext });
    if (deliberate.length > 0) {
      const lines = deliberate.map((note) => `- ${note.note}${note.roomName === "" ? "" : ` (in ${note.roomName})`}`).join("\n");
      sections.push(`What you decided to remember:\n${lines}`);
    }
    if (notes.summary !== "" || notes.entries.length > 0) {
      const recent = notes.entries.map(renderEntry).join("\n");
      sections.push(
        `Notes on this room${notes.summary === "" ? "" : `:\n${notes.summary}`}${recent === "" ? "" : `\n\nMore recent:\n${recent}`}`,
      );
    }
    if (sections.length === 0) return "";

    const block = sections.join("\n\n");
    return `<your_memory>\n${block.length > limits.maxContextChars ? `${block.slice(0, limits.maxContextChars - 1)}…` : block}\n</your_memory>`;
  };

  const remember = (agentId: string, input: NoteInput): NoteOutcome => {
    const body = input.note.trim();
    if (body === "" || agentId === "") return { saved: false, id: null, reason: "duplicate" };

    // Replay guard: the harness may re-run a tool call it could not settle; land it once.
    const existing = store.findRecentAgentNote(agentId, body);
    if (existing) return { saved: false, id: existing.id, reason: "duplicate" };

    const saved = store.addAgentNote({
      agentId,
      note: body,
      roomId: input.roomId,
      roomName: input.roomName,
      triggerMessage: input.triggerMessage,
    });
    return { saved: true, id: saved.id };
  };

  return { record, contextFor, remember, foldNotes };
}

function roomNameOf(store: ChatStore, conversationId: string): string {
  return store.getConversation(conversationId)?.name ?? conversationId;
}

/** Prompts for the two distillation passes. Kept here so memory text lives in one place. */
export function distillPrompt(request: DistillRequest): string {
  const header =
    request.kind === "compact"
      ? `Condense your notes about the chat room "${request.roomName}" into at most ${request.maxChars} characters. Keep names, ongoing topics, decisions and open questions. Drop small talk.`
      : `Merge the new notes into your long-term memory (at most ${request.maxChars} characters). Keep durable facts about people, relationships, projects, preferences and commitments. Merge duplicates, drop trivia.`;

  return `${header}\n\nCurrent:\n${request.current === "" ? "(empty)" : request.current}\n\nNew material:\n${request.incoming}\n\nOutput only the ${request.kind === "compact" ? "summary" : "memory document"}.`;
}
