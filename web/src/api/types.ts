// Shapes returned by the ModelChat HTTP API. Hand-mirrored from src/store/entities.ts: the client
// stays a separate deployable and must not import server code.

export type ParticipantKind = "guest" | "human" | "llm";

export type Participant = {
  id: string;
  kind: ParticipantKind;
  displayName: string;
  avatarUrl: string | null;
};

export type Message = {
  id: number;
  conversationId: string;
  authorId: string | null;
  authorKind: ParticipantKind;
  authorName: string;
  body: string;
  replyTo: number | null;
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
};

export type AgentSummary = { participantId: string; displayName: string; enabled: boolean };

export type AgentConfig = {
  participantId: string;
  persona: string;
  baseUrl: string;
  modelId: string;
  apiKeyRef: string | null;
  temperature: number | null;
  maxOutputTokens: number | null;
  toolPolicy: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type Agent = AgentSummary & { config?: AgentConfig };

export type ScratchpadNotes = {
  summary: string;
  entries: { at: string; author: string; kind: ParticipantKind; body: string; reply: string | null }[];
};

export type MemoryView = {
  memory: { agentId: string; content: string; updatedAt: string } | null;
  scratchpads: {
    agentId: string;
    conversationId: string;
    roomName: string;
    notes: ScratchpadNotes | string;
    updatedAt: string;
  }[];
};
