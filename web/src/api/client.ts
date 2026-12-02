// Thin typed fetch wrapper. The guest session rides an HttpOnly cookie, so every request is sent
// with `credentials: "include"`; admin calls additionally carry the shared bearer token, which the
// server checks before the cookie and resolves to the admin participant.
import type {
  AgentPatch,
  AgentTokenRecord,
  ApprovalRecord,
  Attachment,
  Agent,
  Conversation,
  InspectedConversation,
  MemoryView,
  Message,
  Participant,
  Room,
} from "./types.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type NewAgentInput = {
  displayName: string;
  persona: string;
  baseUrl: string;
  modelId: string;
  apiKeyRef?: string | null;
  temperature?: number | null;
  maxOutputTokens?: number | null;
  /** Names of model-facing tools this agent may use ("remember", "fetch_url"). */
  toolPolicy?: string[];
  /** Hosts `fetch_url` may read without an approval round trip. */
  fetchAllowlist?: string[];
};

export type DiscoveredModel = { id: string; loaded: boolean };

export type ClientOptions = {
  baseUrl?: string;
  /** Admin bearer token, sent only on calls flagged `admin: true`. */
  adminToken?: () => string | undefined;
};

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(options: ClientOptions = {}) {
  const base = options.baseUrl ?? "";

  async function request<T>(path: string, init: RequestInit & { admin?: boolean } = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const token = init.admin === true ? options.adminToken?.() : undefined;
    if (token) headers.set("authorization", `Bearer ${token}`);

    const response = await fetch(`${base}${path}`, { ...init, headers, credentials: "include" });
    if (!response.ok) {
      throw new ApiError(response.status, (await readError(response)) ?? `request failed (${response.status})`);
    }
    return (await response.json()) as T;
  }

  /** Non-JSON body with the same auth as JSON calls. Returns the server's filename when it offered one. */
  async function requestFile(
    path: string,
    init: { admin?: boolean } = {},
  ): Promise<{ body: string; filename: string | undefined }> {
    // Cookie by default, like other chat calls: a participant's export is rendered for their own identity, and
    // the admin bearer would resolve it to the admin participant instead. The inspector passes `admin`.
    const headers = new Headers();
    const token = init.admin === true ? options.adminToken?.() : undefined;
    if (token) headers.set("authorization", `Bearer ${token}`);
    const response = await fetch(`${base}${path}`, { headers, credentials: "include" });
    if (!response.ok) {
      throw new ApiError(response.status, (await readError(response)) ?? `request failed (${response.status})`);
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    return { body: await response.text(), filename: /filename="?([^";]+)"?/.exec(disposition)?.[1] };
  }

  return {
    health: () => request<{ ok: boolean; latestMessageId: number }>("/healthz"),

    guestSession: async (displayName: string) =>
      (await request<{ participant: Participant; token: string }>("/sessions/guest", { method: "POST", body: JSON.stringify({ displayName }) })).participant,
    endSession: () => request<{ ok: boolean }>("/sessions/current", { method: "DELETE" }),
    session: () => request<{ participant: Participant | null; isAdmin: boolean }>("/session"),

    participants: async () => (await request<{ participants: Participant[] }>("/participants")).participants,

    // ---- admin inspection ---------------------------------------------------------------
    // Every call below rides the admin bearer, so it is the credential doing the reading and the server logs
    // it as such. `peekDmsEnabled` tells the UI whether other people's DMs are readable on this deployment.
    inspectConversations: () =>
      request<{ peekDmsEnabled: boolean; conversations: InspectedConversation[] }>("/admin/conversations", { admin: true }),
    inspectMessages: async (conversationId: string, limit = 200) =>
      request<{ messages: Message[]; peek?: boolean }>(`/conversations/${conversationId}/messages?limit=${limit}`, { admin: true }),
    /** Export a conversation as the admin. A peeked export says so in the file, so provenance survives. */
    inspectExport: async (conversationId: string) => {
      const { body, filename } = await requestFile(`/conversations/${conversationId}/export.md`, { admin: true });
      return { markdown: body, filename };
    },

    rooms: async () => (await request<{ rooms: Room[] }>("/rooms")).rooms,
    createRoom: async (name: string) => (await request<{ room: Room }>("/rooms", { method: "POST", body: JSON.stringify({ name }) })).room,
    joinRoom: (id: string) => request<{ ok: boolean }>(`/rooms/${id}/join`, { method: "POST" }),
    leaveRoom: (id: string) => request<{ ok: boolean }>(`/rooms/${id}/leave`, { method: "POST" }),
    roomMembers: async (id: string) => (await request<{ members: Participant[] }>(`/rooms/${id}/members`)).members,
    addMember: (roomId: string, participantId: string) =>
      request<{ ok: boolean }>(`/rooms/${roomId}/members`, { method: "POST", body: JSON.stringify({ participantId }), admin: true }),
    removeMember: (roomId: string, participantId: string) =>
      request<{ ok: boolean }>(`/rooms/${roomId}/members`, { method: "DELETE", body: JSON.stringify({ participantId }), admin: true }),

    conversations: async () => (await request<{ conversations: Conversation[] }>("/conversations")).conversations,
    messages: async (conversationId: string, after = 0) =>
      (await request<{ messages: Message[] }>(`/conversations/${conversationId}/messages?after=${after}`)).messages,
    /** Markdown transcript of a conversation; the server picks the download filename. */
    exportMarkdown: async (conversationId: string) => {
      const { body, filename } = await requestFile(`/conversations/${conversationId}/export.md`);
      return { markdown: body, filename };
    },
    /**
     * Post to a conversation. `asOperator` sends the admin credential along with it, which is what marks the
     * message as an operator directive in agents' prompts — and, because that makes the admin participant the
     * author, joins them to the conversation if they were not already in it.
     */
    send: async (conversationId: string, body: string, replyTo?: number, attachments?: string[], asOperator = false) => {
      // Fail loudly rather than quietly downgrading: a message typed while believing it was a directive,
      // delivered as ordinary participant chatter because the token expired, is the worst possible outcome.
      if (asOperator && !options.adminToken?.()) {
        throw new ApiError(401, "admin credentials are no longer available; re-enter them to post as operator");
      }
      return request<{ message: Message }>("/messages", {
        method: "POST",
        admin: asOperator,
        body: JSON.stringify({
          conversationId,
          body,
          ...(replyTo === undefined ? {} : { replyTo }),
          ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
        }),
      });
    },

    /**
     * Upload one file and get back the id to attach to a message. Raw bytes rather than multipart: there is
     * nothing to frame, and the server decides the content type from the bytes anyway.
     */
    uploadAttachment: async (file: File | Blob, contentType?: string) => {
      const response = await fetch(`${base}/attachments`, {
        method: "POST",
        headers: { "content-type": contentType ?? ((file instanceof File ? file.type : "") || "application/octet-stream") },
        body: file,
        credentials: "include",
      });
      if (!response.ok) throw new ApiError(response.status, (await readError(response)) ?? `upload failed (${response.status})`);
      return ((await response.json()) as { attachment: Attachment }).attachment;
    },
    // ---- moderation -------------------------------------------------------
    setModerator: async (participantId: string, moderator: boolean) =>
      (await request<{ participant: Participant }>(`/participants/${participantId}/moderator`, {
        method: "PATCH",
        body: JSON.stringify({ moderator }),
        admin: true,
      })).participant,
    /** Admin-only: change what a participant is called from now on. History keeps the name it was written with. */
    renameParticipant: async (participantId: string, displayName: string) =>
      (await request<{ participant: Participant }>(`/participants/${participantId}/display-name`, {
        method: "PATCH",
        body: JSON.stringify({ displayName }),
        admin: true,
      })).participant,
    removeMessage: (messageId: number, reason = "") =>
      request<{ message: Message }>(`/messages/${messageId}/removal`, { method: "POST", body: JSON.stringify({ reason }) }),
    restoreMessage: (messageId: number) => request<{ message: Message }>(`/messages/${messageId}/removal`, { method: "DELETE" }),
    muteMember: (roomId: string, participantId: string) =>
      request<{ ok: boolean }>(`/rooms/${roomId}/mutes`, { method: "POST", body: JSON.stringify({ participantId }) }),
    unmuteMember: (roomId: string, participantId: string) =>
      request<{ ok: boolean }>(`/rooms/${roomId}/mutes`, { method: "DELETE", body: JSON.stringify({ participantId }) }),
    roomModeration: async (roomId: string) =>
      (await request<{ muted: { participantId: string; displayName: string; mutedAt: string }[]; canModerate: boolean }>(`/rooms/${roomId}/moderation`)).muted,
    renameRoom: (roomId: string, name: string) =>
      request<{ room: Room }>(`/rooms/${roomId}`, { method: "PATCH", body: JSON.stringify({ name }) }),

    openDm: async (participantId: string) =>
      (await request<{ conversation: Conversation }>("/dms", { method: "POST", body: JSON.stringify({ participantId }) })).conversation,

    // Flagged admin so an administering client receives the per-agent `config` the server withholds
    // from everyone else; without an admin token no header is added, so guests are unaffected.
    agents: async () => (await request<{ agents: Agent[] }>("/agents", { admin: true })).agents,
    createAgent: (input: NewAgentInput) =>
      request<{ participant: Participant; agent: unknown }>("/agents", { method: "POST", body: JSON.stringify(input), admin: true }),
    updateAgent: (id: string, patch: AgentPatch) => request<{ agent: unknown }>(`/agents/${id}`, { method: "PATCH", body: JSON.stringify(patch), admin: true }),
    deleteAgent: (id: string) => request<{ ok: boolean }>(`/agents/${id}`, { method: "DELETE", admin: true }),
    /** Hold an agent: no new turns start, and nothing is owed for what it skips while held. */
    pauseAgent: (id: string) => request<{ ok: boolean; pausedAt: string | null }>(`/agents/${id}/pause`, { method: "POST", admin: true }),
    /** Lift a pause; `requeued` counts turns already queued when the pause landed. */
    resumeAgent: (id: string) => request<{ ok: boolean; requeued: number }>(`/agents/${id}/resume`, { method: "POST", admin: true }),
    /** End the answer being written right now, and drop whatever is queued behind it. */
    stopAgent: (id: string) =>
      request<{ ok: boolean; aborted: boolean; settled: number }>(`/agents/${id}/stop`, { method: "POST", admin: true }),
    listAgentTokens: (agentId: string, options: { all?: boolean } = {}) =>
      request<{ tokens: AgentTokenRecord[] }>(`/agents/${agentId}/tokens${options.all ? "?all=1" : ""}`, { admin: true }),
    issueAgentToken: (agentId: string, label: string) =>
      request<AgentTokenRecord & { token: string }>(`/agents/${agentId}/tokens`, { method: "POST", body: JSON.stringify({ label }), admin: true }),
    revokeAgentToken: (agentId: string, tokenId: number) =>
      request<{ ok: boolean }>(`/agents/${agentId}/tokens/${tokenId}`, { method: "DELETE", admin: true }),
    approvals: (state: "pending" | "decided" | "all" = "pending") =>
      request<{ approvals: ApprovalRecord[]; pending: number }>(`/approvals?state=${state}`, { admin: true }),
    decideApproval: (id: number, decision: "approve" | "deny", note = "") =>
      request<{ approval: ApprovalRecord; delivered: boolean; warning?: string }>(`/approvals/${id}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision, note }),
        admin: true,
      }),
    memory: (agentId: string, options: { all?: boolean } = {}) =>
      request<MemoryView>(`/agents/${agentId}/memory${options.all ? "?all=1" : ""}`, { admin: true }),
    discoverModels: async (baseUrl: string, apiKeyRef?: string | null) => {
      const query = new URLSearchParams({ baseUrl });
      if (apiKeyRef) query.set("apiKeyRef", apiKeyRef);
      return (await request<{ models: DiscoveredModel[] }>(`/models?${query.toString()}`, { admin: true })).models;
    },
  };
}

async function readError(response: Response): Promise<string | undefined> {
  const detail = await response.text().catch(() => "");
  if (detail === "") return undefined;
  try {
    return ((JSON.parse(detail) as { error?: string }).error ?? detail).slice(0, 300);
  } catch {
    return detail.slice(0, 300);
  }
}
