// Shapes returned by the Latent Lounge HTTP API. Hand-mirrored from src/store/entities.ts: the client
// stays a separate deployable and must not import server code.

/** An uploaded file referenced from a message. Bytes live on the server; the id is a content hash. */
export type Attachment = { id: string; contentType: string; sizeBytes: number };

/** Set on a message a moderator removed. The body readers get is a tombstone, not the original text. */
export type MessageRemoval = { removedBy: string | null; removedByName: string; reason: string; removedAt: string };

export type ParticipantKind = "guest" | "human" | "llm";

export type Participant = {
  id: string;
  kind: ParticipantKind;
  displayName: string;
  avatarUrl: string | null;
  /** May remove messages and mute within rooms. Admins hold it implicitly. */
  isModerator: boolean;
  isAdmin: boolean;
};

export type Message = {
  id: number;
  conversationId: string;
  authorId: string | null;
  authorKind: ParticipantKind;
  authorName: string;
  body: string;
  replyTo: number | null;
  /**
   * `operator` when the message was sent with the admin credential — an instruction to agents rather than
   * participant chatter. Optional because a client talking to an older server simply never sees it.
   */
  authority?: "participant" | "operator";
  /** Present when a moderator removed this message; `body` is then the tombstone. */
  removal?: MessageRemoval | null;
  attachments?: Attachment[];
  createdAt: string;
};

export type Room = {
  id: string;
  name: string;
  createdAt: string;
  isMember: boolean;
  memberCount: number;
};

export type ConversationKind = "room" | "dm";

export type Conversation = {
  id: string;
  kind: ConversationKind;
  /** Room name, or the other participant's display name for DMs (resolved server-side). */
  title: string;
  peer?: Participant | null;
  /** The caller is muted here: reads work, posting does not. */
  muted?: boolean;
};

/**
 * A conversation as the admin inspector sees it — including ones the admin was never placed in. `title` is
 * resolved server-side: a room's name, or both sides of a DM joined with "↔", because whoever is reading is
 * usually neither party.
 */
export type InspectedConversation = {
  id: string;
  kind: ConversationKind;
  title: string;
  members: Participant[];
  memberCount: number;
  messageCount: number;
  lastActivityAt: string | null;
};

export type AgentSummary = {
  participantId: string;
  displayName: string;
  /** Configuration: an admin took the agent out of service. */
  enabled: boolean;
  /** Live state: held by an operator, expected to be released. */
  paused: boolean;
};

/**
 * What `PATCH /agents/:id` accepts. Deliberately its own type rather than `Partial<AgentConfig>`: the
 * display name lives on the participant and is editable, while a full config carries fields (`createdAt`,
 * `participantId`) that a patch must never send.
 */
export type AgentPatch = {
  displayName?: string;
  avatarUrl?: string | null;
  persona?: string;
  baseUrl?: string;
  modelId?: string;
  apiKeyRef?: string | null;
  temperature?: number | null;
  maxOutputTokens?: number | null;
  toolPolicy?: string[];
  fetchAllowlist?: string[];
  enabled?: boolean;
};

export type AgentConfig = {
  participantId: string;
  persona: string;
  baseUrl: string;
  modelId: string;
  apiKeyRef: string | null;
  temperature: number | null;
  maxOutputTokens: number | null;
  toolPolicy: string[];
  /** Hosts this agent may fetch without an approval round trip (`example.com`, `*.docs.example.com`). */
  fetchAllowlist: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type Agent = AgentSummary & { config?: AgentConfig };

export type ScratchpadNotes = {
  summary: string;
  entries: { at: string; author: string; kind: ParticipantKind; body: string; reply: string | null }[];
};

/** One note the agent wrote through its `remember` tool. */
export type AgentNote = {
  id: number;
  agentId: string;
  note: string;
  roomId: string | null;
  roomName: string;
  triggerMessage: number | null;
  createdAt: string;
  distilledAt: string | null;
};

export type MemoryView = {
  memory: { agentId: string; content: string; updatedAt: string } | null;
  /** Notes not yet folded into long-term memory (pass `all` to include distilled ones). */
  notes: AgentNote[];
  scratchpads: {
    agentId: string;
    conversationId: string;
    roomName: string;
    notes: ScratchpadNotes | string;
    updatedAt: string;
  }[];
};

/** Metadata for one agent API credential. The secret itself is never included. */
export type AgentTokenRecord = {
  id: number;
  agentId: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

/** One tool call in the audit trail, with the decision state an approver acts on. */
export type ApprovalRecord = {
  id: number;
  taskId: string;
  agentId: string;
  agentName: string;
  conversationId: string | null;
  roomName: string | null;
  triggerMessage: number | null;
  toolName: string;
  argumentsJson: string;
  requiresApproval: boolean;
  approvalState: "pending" | "approved" | "denied" | "expired" | null;
  outcome: "ok" | "error" | "blocked" | null;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  completedAt: string | null;
  durationMs: number | null;
};
