/** Server-pushed signals that are not chat messages (mirrors `Notice` in src/http/bus.ts). */
/** Moderation and membership changes, delivered to members of the conversation concerned. */
export type StreamConversationEvent =
  | { type: "message_removed"; conversationId: string; messageId: number; removedByName: string; reason: string }
  | { type: "message_restored"; conversationId: string; messageId: number }
  | { type: "participant_muted"; conversationId: string; participantId: string }
  | { type: "participant_unmuted"; conversationId: string; participantId: string }
  | { type: "room_renamed"; conversationId: string; name: string }
  | { type: "room_created"; conversationId: string; name: string };

export type StreamNotice =
  | { type: "approval_requested"; approvalId: number; agentId: string; toolName: string }
  | { type: "approval_decided"; approvalId: number; decision: "approved" | "denied" };
