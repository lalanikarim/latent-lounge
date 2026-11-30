/** Server-pushed signals that are not chat messages (mirrors `Notice` in src/http/bus.ts). */
export type StreamNotice =
  | { type: "approval_requested"; approvalId: number; agentId: string; toolName: string }
  | { type: "approval_decided"; approvalId: number; decision: "approved" | "denied" };
