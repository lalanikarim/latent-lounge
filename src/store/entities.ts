// Domain entity types. Zod is the single source of truth: row mappers parse through these
// schemas, so a corrupted or mismatched row fails loudly at the boundary instead of leaking
// `undefined` into the service layer.
import { z } from "zod";

export const ParticipantKind = z.enum(["guest", "human", "llm"]);
export type ParticipantKind = z.infer<typeof ParticipantKind>;

export const TrustLevel = z.enum(["low", "normal"]);
export type TrustLevel = z.infer<typeof TrustLevel>;

export const Participant = z.object({
  id: z.string().min(1),
  kind: ParticipantKind,
  displayName: z.string().min(1),
  avatarUrl: z.string().nullable(),
  isAdmin: z.boolean(),
  /**
   * Authority layered on top of an existing participant, not a new kind: moderators can remove
   * messages and mute within a room, but they do not manage agents or read memory.
   */
  isModerator: z.boolean().default(false),
  trust: TrustLevel,
  createdAt: z.string(),
});
export type Participant = z.infer<typeof Participant>;

export const ConversationKind = z.enum(["room", "dm"]);
export type ConversationKind = z.infer<typeof ConversationKind>;

export const Conversation = z.object({
  id: z.string().min(1),
  kind: ConversationKind,
  /** Room name; null for DMs. */
  name: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  /** Stable unordered participant-pair key for DMs; null for rooms. */
  dmKey: z.string().nullable(),
});
export type Conversation = z.infer<typeof Conversation>;

/** An uploaded file, as referenced from a message. The bytes live on disk under `DATA_DIR/blobs`. */
export const AttachmentRef = z.object({
  /** Content hash the server computed (`sha256:<hex>`), so it doubles as an integrity check. */
  id: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
});
export type AttachmentRef = z.infer<typeof AttachmentRef>;

/** A moderation overlay on a message. The underlying row is never rewritten. */
export const MessageRemoval = z.object({
  removedBy: z.string().nullable(),
  removedByName: z.string(),
  reason: z.string(),
  removedAt: z.string(),
});
export type MessageRemoval = z.infer<typeof MessageRemoval>;

export const Message = z.object({
  /** Global monotonic id — also the SSE cursor (SPEC §4). */
  id: z.number().int().nonnegative(),
  conversationId: z.string(),
  authorId: z.string().nullable(),
  authorKind: ParticipantKind,
  /** Snapshotted at write time so transcripts survive participant deletion. */
  authorName: z.string(),
  body: z.string(),
  replyTo: z.number().int().nullable(),
  /**
   * Whose word this is to an agent. `participant` content is data and arrives inside `<untrusted>`;
   * `operator` was signed with the admin credential and renders as an operator directive agents are
   * instructed to follow. Decided by the credential used at write time, never by message text, and stored
   * rather than derived: reading `isAdmin` live would promote everything a newly promoted admin had
   * already typed.
   */
  authority: z.enum(["participant", "operator"]).default("participant"),
  /**
   * Agent hops from the human message that started the thread: 0 for anything a person wrote, n+1 for an
   * agent reply to a depth-n message. This is what lets the runtime refuse to keep a conversation alive
   * between agents without walking history at trigger time.
   */
  provenanceDepth: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  /**
   * Set when a moderator removed the message. Removal is an overlay because `messages` is append-only by
   * trigger, and that is the point: history stays intact, the removal is attributable and reversible, and
   * "what was deleted" remains answerable. Readers — clients and agent context alike — show the tombstone
   * instead of the body.
   */
  removal: MessageRemoval.nullable().default(null),
  attachments: z.array(AttachmentRef).default([]),
});
export type Message = z.infer<typeof Message>;

/** Agent (LLM user) configuration. Any OpenAI-compatible endpoint is supported (SPEC §6). */
export const AgentConfig = z.object({
  participantId: z.string(),
  persona: z.string(),
  baseUrl: z.url(),
  modelId: z.string().min(1),
  /** Name of a credential held outside the database; never a literal key. */
  apiKeyRef: z.string().nullable(),
  temperature: z.number().min(0).max(2).nullable(),
  maxOutputTokens: z.number().int().positive().nullable(),
  /** Tool names this agent may use; empty in the text-only first iteration. */
  toolPolicy: z.array(z.string()),
  /**
   * Hosts this agent may read without asking an admin first — exact hosts, or `*.example.com` for a
   * host and its subdomains. Not a security boundary against the operator's will (any fetch is still
   * capped and audited); it decides what parks.
   */
  fetchAllowlist: z.array(z.string()),
  enabled: z.boolean(),
  /**
   * When this agent was paused, or null while it is running. Set by an operator, durable across
   * restarts, and distinct from `enabled`: a paused agent is expected to be resumed, a disabled one is
   * retired configuration. While set, no new turn starts for it.
   */
  pausedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentConfig = z.infer<typeof AgentConfig>;

/** One deliberate note written through the agent's `remember` tool. */
export const AgentNote = z.object({
  id: z.number().int(),
  agentId: z.string(),
  note: z.string(),
  roomId: z.string().nullable(),
  roomName: z.string(),
  triggerMessage: z.number().int().nullable(),
  createdAt: z.string(),
  distilledAt: z.string().nullable(),
});
export type AgentNote = z.infer<typeof AgentNote>;

export const Scratchpad = z.object({
  agentId: z.string(),
  conversationId: z.string(),
  notes: z.string(),
  updatedAt: z.string(),
});
export type Scratchpad = z.infer<typeof Scratchpad>;

export const MemoryDocument = z.object({
  agentId: z.string(),
  content: z.string(),
  updatedAt: z.string(),
});
export type MemoryDocument = z.infer<typeof MemoryDocument>;

/** Input for creating an agent; display name and avatar live on the participant row.
 * `NewAgentInput` is what callers pass (defaults optional); the store parses it to its output type. */
export const NewAgentInput = z.object({
  displayName: z.string().min(1),
  avatarUrl: z.string().url().optional(),
  persona: z.string().default(""),
  baseUrl: z.url(),
  modelId: z.string().min(1),
  apiKeyRef: z.string().min(1).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  toolPolicy: z.array(z.string()).default([]),
  fetchAllowlist: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
});
export type NewAgentInput = z.input<typeof NewAgentInput>;
export type StoredAgentInput = z.output<typeof NewAgentInput>;

export const AgentPatch = z.object({
  displayName: z.string().min(1).optional(),
  avatarUrl: z.string().url().nullable().optional(),
  persona: z.string().optional(),
  baseUrl: z.url().optional(),
  modelId: z.string().min(1).optional(),
  apiKeyRef: z.string().min(1).nullable().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  maxOutputTokens: z.number().int().positive().nullable().optional(),
  toolPolicy: z.array(z.string()).optional(),
  fetchAllowlist: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
});
export type AgentPatch = z.infer<typeof AgentPatch>;

/** One recorded agent turn: operational accounting, never part of an agent's context. */
export const AgentTurn = z.object({
  id: z.number().int(),
  agentId: z.string(),
  conversationId: z.string(),
  triggerMessage: z.number().int(),
  attempt: z.number().int(),
  modelId: z.string(),
  outcome: z.enum(["replied", "silent", "failed", "stopped"]),
  durationMs: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  totalTokens: z.number().int(),
  createdAt: z.string(),
});
export type AgentTurn = z.infer<typeof AgentTurn>;

/** What the runtime reports about a finished turn. Token counts are zero when the provider does not report them. */
export type AgentTurnInput = {
  agentId: string;
  conversationId: string;
  triggerMessage: number;
  attempt: number;
  modelId: string;
  outcome: AgentTurn["outcome"];
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

/** Aggregated turn accounting for one agent. */
export type AgentUsage = {
  turns: number;
  replied: number;
  silent: number;
  failed: number;
  /** Turns an operator ended with `stop`. Counted, not hidden inside `failed`: the two need different fixes. */
  stopped: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  averageDurationMs: number;
  /** Wall-clock span the numbers cover, so a total is never mistaken for "recent". */
  since: string | null;
  until: string | null;
};

/** An API credential for an LLM user. The plaintext token is never stored or returned twice. */
export const AgentTokenRecord = z.object({
  id: z.number().int(),
  agentId: z.string(),
  label: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type AgentTokenRecord = z.infer<typeof AgentTokenRecord>;

/**
 * One model-issued tool call and, where the tool needs one, the human decision it waits on.
 * `argumentsJson` is what the model offered: an approver has to see it, and afterwards the audit row
 * and the transcript are the only copies of what actually ran.
 */
export const ToolCallRecord = z.object({
  id: z.number().int(),
  /** Durable tool task id — the handle a decision is delivered to. Attempts the harness refused never became
   *  tasks, so those rows carry a derived `refusal:<agent>:<trigger>:<tool>:<n>` id instead. */
  taskId: z.string(),
  agentId: z.string(),
  conversationId: z.string().nullable(),
  triggerMessage: z.number().int().nullable(),
  toolName: z.string(),
  argumentsJson: z.string(),
  argumentsHash: z.string(),
  requiresApproval: z.boolean(),
  approvalState: z.enum(["pending", "approved", "denied", "expired"]).nullable(),
  outcome: z.enum(["ok", "error", "blocked"]).nullable(),
  requestedAt: z.string(),
  decidedAt: z.string().nullable(),
  decidedBy: z.string().nullable(),
  decisionNote: z.string().nullable(),
  completedAt: z.string().nullable(),
  durationMs: z.number().int().nullable(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecord>;
