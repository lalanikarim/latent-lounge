// Typed access to the chat domain. Every row leaves through a Zod schema, every write goes
// through here — no ad-hoc SQL elsewhere in the codebase.
import type { StoreDatabase } from "./db.ts";
import {
  AgentConfig,
  AgentNote,
  AgentTurn,
  AgentTokenRecord,
  ToolCallRecord,
  type AttachmentRef,
  type AgentTurnInput,
  type AgentUsage,
  MemoryDocument,
  Message,
  Participant,
  Scratchpad,
  type AgentPatch,
  Conversation,
  NewAgentInput,
  type ParticipantKind,
  type StoredAgentInput,
  type TrustLevel,
} from "./entities.ts";
// Schemas are values; the `type` specifiers above are their inferred types.
import { dmKeyFor, newId } from "./ids.ts";

type Row = Record<string, unknown>;

/** Thrown for any rejected store operation (unknown id, duplicate DM pair, non-member post). */
export class StoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "StoreError";
  }
}

/**
 * Column readers that fail loudly. `String(value)` on an object would silently write "[object
 * Object]" into a domain field, so anything non-scalar is treated as a schema bug.
 */
const scalar = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return String(value);
  throw new StoreError(`expected a scalar column value, got ${typeof value}`, "UNEXPECTED_COLUMN_TYPE");
};

const text = (value: unknown): string => (value === null || value === undefined ? "" : scalar(value));
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : scalar(value));
const bool = (value: unknown): boolean => Number(value) === 1;
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const nowIso = (): string => new Date().toISOString();

/** Host patterns are compared case-insensitively and stored without duplicates or blanks. */
function normalizeAllowlist(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map((host) => host.trim().toLowerCase()).filter((host) => host !== ""))];
}

function participantFrom(row: Row): Participant {
  return Participant.parse({
    id: text(row.id),
    kind: text(row.kind),
    displayName: text(row.display_name),
    avatarUrl: strOrNull(row.avatar_url),
    isAdmin: bool(row.is_admin),
    isModerator: bool(row.is_moderator),
    trust: text(row.trust),
    createdAt: text(row.created_at),
  });
}

function conversationFrom(row: Row): Conversation {
  return Conversation.parse({
    id: text(row.id),
    kind: text(row.kind),
    name: strOrNull(row.name),
    createdBy: strOrNull(row.created_by),
    createdAt: text(row.created_at),
    dmKey: strOrNull(row.dm_key),
  });
}

/**
 * Rows straight from the append-only log carry no moderation or attachment state — those live in their
 * own tables — so `hydrate` bolts them on. `removedBody` is what readers should show: a tombstone rather
 * than the original text, since removal means "this content is out of the conversation", for clients and
 * for agent context alike.
 */
export const REMOVED_BODY = "[removed by moderator]";

/**
 * Page sizes are bounded here as well as at the HTTP edge, for one reason SQLite makes unforgiving: a
 * negative `LIMIT` means *no limit*, so an unchecked value turns "give me a page" into "give me the whole
 * table". Anything unusable falls back to the caller's default rather than being honoured.
 */
function clampLimit(value: number | undefined, fallback: number, max = 500): number {
  if (value === undefined || !Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

function messageFrom(row: Row): Message {
  return Message.parse({
    id: Number(row.id),
    conversationId: text(row.conversation_id),
    authorId: strOrNull(row.author_id),
    authorKind: text(row.author_kind),
    authorName: text(row.author_name),
    body: text(row.body),
    replyTo: numOrNull(row.reply_to),
    // Guarded rather than assumed present: a row read from a database that has not run migration v12 yet
    // must still parse, and 'participant' is the only safe reading of an unmarked message.
    authority: row.authority === null || row.authority === undefined ? "participant" : text(row.authority),
    provenanceDepth: numOrNull(row.provenance_depth) ?? 0,
    removal: null,
    attachments: [],
    createdAt: text(row.created_at),
  });
}

function agentFrom(row: Row): AgentConfig {
  return AgentConfig.parse({
    participantId: text(row.participant_id),
    persona: text(row.persona),
    baseUrl: text(row.base_url),
    modelId: text(row.model_id),
    apiKeyRef: strOrNull(row.api_key_ref),
    temperature: numOrNull(row.temperature),
    maxOutputTokens: numOrNull(row.max_output_tokens),
    toolPolicy: JSON.parse(strOrNull(row.tool_policy) ?? "[]") as string[],
    fetchAllowlist: JSON.parse(strOrNull(row.fetch_allowlist) ?? "[]") as string[],
    enabled: bool(row.enabled),
    pausedAt: strOrNull(row.paused_at),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
  });
}

export class ChatStore {
  /**
   * Prepared statements, keyed by SQL text. Every store method used to call `db.prepare()` inline, which
   * recompiles the query on each invocation; under SSE fan-out that compile cost dominated the process
   * (profiled at ~32% of CPU for `isMember` alone). Statements are reusable once compiled, so they are
   * built once per store and kept.
   */
  #statements = new Map<string, ReturnType<StoreDatabase["prepare"]>>();

  private stmt(sql: string): ReturnType<StoreDatabase["prepare"]> {
    const cached = this.#statements.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    this.#statements.set(sql, statement);
    return statement;
  }

  private readonly db: StoreDatabase;

  constructor(db: StoreDatabase) {
    this.db = db;
  }

  // ---- participants ----------------------------------------------------------

  createParticipant(input: {
    kind: ParticipantKind;
    displayName: string;
    avatarUrl?: string;
    isAdmin?: boolean;
    trust?: TrustLevel;
  }): Participant {
    const participant = Participant.parse({
      id: newId("p"),
      kind: input.kind,
      displayName: input.displayName,
      avatarUrl: input.avatarUrl ?? null,
      isAdmin: input.isAdmin ?? false,
      trust: input.trust ?? (input.kind === "guest" ? "low" : "normal"),
      createdAt: nowIso(),
    });
    this.stmt(
        `INSERT INTO participants (id, kind, display_name, avatar_url, is_admin, trust, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        participant.id,
        participant.kind,
        participant.displayName,
        participant.avatarUrl,
        participant.isAdmin ? 1 : 0,
        participant.trust,
        participant.createdAt,
      );
    return participant;
  }

  getParticipant(id: string): Participant | null {
    const row = this.stmt("SELECT * FROM participants WHERE id = ?").get(id) as Row | undefined;
    return row ? participantFrom(row) : null;
  }

  listParticipants(): Participant[] {
    return (this.stmt("SELECT * FROM participants ORDER BY created_at, id").all() as Row[]).map(
      participantFrom,
    );
  }

  setParticipantAdmin(id: string, isAdmin: boolean): void {
    const result = this.stmt("UPDATE participants SET is_admin = ? WHERE id = ?")
      .run(isAdmin ? 1 : 0, id);
    if (result.changes === 0) throw new StoreError("not_found", `no participant ${id}`);
  }

  /** Moderation authority. Admins already have it implicitly; this grants it without full admin. */
  setParticipantModerator(id: string, isModerator: boolean): void {
    const result = this.stmt("UPDATE participants SET is_moderator = ? WHERE id = ?")
      .run(isModerator ? 1 : 0, id);
    if (result.changes === 0) throw new StoreError("not_found", `no participant ${id}`);
  }

  /**
   * Change what a participant is called from now on. Uniqueness is not enforced — names are chosen freely at
   * sign-up, and a rename that silently failed because somebody else already picked "Karim" would be worse than
   * an ambiguous one an agent can refuse with the ids listed.
   */
  renameParticipant(id: string, displayName: string): void {
    const result = this.stmt("UPDATE participants SET display_name = ? WHERE id = ?").run(displayName, id);
    if (result.changes === 0) throw new StoreError("not_found", `no participant ${id}`);
  }

  deleteParticipant(id: string): void {
    const result = this.stmt("DELETE FROM participants WHERE id = ?").run(id);
    if (result.changes === 0) throw new StoreError("not_found", `no participant ${id}`);
  }

  // ---- conversations ---------------------------------------------------------

  createRoom(input: { name: string; createdBy?: string }): Conversation {
    const conversation: Conversation = {
      id: newId("c"),
      kind: "room",
      name: input.name,
      createdBy: input.createdBy ?? null,
      createdAt: nowIso(),
      dmKey: null,
    };
    this.stmt(
        `INSERT INTO conversations (id, kind, name, created_by, created_at, dm_key)
         VALUES (?, 'room', ?, ?, ?, NULL)`,
      )
      .run(conversation.id, conversation.name, conversation.createdBy, conversation.createdAt);
    if (input.createdBy) this.join(input.createdBy, conversation.id);
    return conversation;
  }

  /** Idempotent: the same participant pair always resolves to the same DM. */
  getOrCreateDm(a: string, b: string): Conversation {
    if (a === b) throw new StoreError("invalid", "a DM needs two distinct participants");
    const key = dmKeyFor(a, b);
    const existing = this.stmt("SELECT * FROM conversations WHERE dm_key = ?")
      .get(key) as Row | undefined;
    if (existing) return conversationFrom(existing);

    const conversation: Conversation = {
      id: newId("c"),
      kind: "dm",
      name: null,
      createdBy: null,
      createdAt: nowIso(),
      dmKey: key,
    };
    this.stmt(
        `INSERT INTO conversations (id, kind, name, created_by, created_at, dm_key)
         VALUES (?, 'dm', NULL, NULL, ?, ?)`,
      )
      .run(conversation.id, conversation.createdAt, key);
    this.join(a, conversation.id);
    this.join(b, conversation.id);
    return conversation;
  }

  getConversation(id: string): Conversation | null {
    const row = this.stmt("SELECT * FROM conversations WHERE id = ?").get(id) as Row | undefined;
    return row ? conversationFrom(row) : null;
  }

  listRooms(): Conversation[] {
    return (
      this.stmt("SELECT * FROM conversations WHERE kind = 'room' ORDER BY created_at, id").all() as Row[]
    ).map(conversationFrom);
  }

  listConversationsFor(participantId: string): Conversation[] {
    return (
      this.stmt(
          `SELECT c.* FROM conversations c
           JOIN membership m ON m.conversation_id = c.id
           WHERE m.participant_id = ?
           ORDER BY c.kind, c.created_at, c.id`,
        )
        .all(participantId) as Row[]
    ).map(conversationFrom);
  }

  /**
   * Every conversation with membership and traffic counts, most recently active first. Ignores who is asking,
   * which is exactly why it belongs behind the admin gate and not in any participant-facing route.
   */
  listAllConversationsWithStats(): {
    conversation: Conversation;
    memberCount: number;
    messageCount: number;
    lastActivityAt: string | null;
  }[] {
    const rows = this.stmt(
        `SELECT c.*,
                (SELECT COUNT(*) FROM membership m WHERE m.conversation_id = c.id) AS member_count,
                (SELECT COUNT(*) FROM messages x WHERE x.conversation_id = c.id) AS message_count,
                (SELECT MAX(created_at) FROM messages y WHERE y.conversation_id = c.id) AS last_activity_at
         FROM conversations c
         ORDER BY COALESCE(last_activity_at, c.created_at) DESC, c.id`,
      )
      .all() as (Row & { member_count: number; message_count: number; last_activity_at: string | null })[];
    return rows.map((row) => ({
      conversation: conversationFrom(row),
      memberCount: row.member_count,
      messageCount: row.message_count,
      lastActivityAt: row.last_activity_at,
    }));
  }

  /**
   * Agent-authored messages in one conversation since `sinceIso`. A ceiling check, not a history walk: it is
   * consulted for every incoming message, so it stays one indexed count.
   */
  countAgentAuthoredSince(conversationId: string, sinceIso: string): number {
    const row = this.stmt(
        `SELECT COUNT(*) AS n FROM messages
         WHERE conversation_id = ? AND author_kind = 'llm' AND created_at >= ?`,
      )
      .get(conversationId, sinceIso) as { n: number };
    return row.n;
  }

  /**
   * Whether a person (guest or account) can see this conversation. False means only agents are members, and the
   * reply-chain budget stops meaning anything there — there is no last human word to be far from.
   */
  hasPersonMember(conversationId: string): boolean {
    const row = this.stmt(
        `SELECT 1 AS hit FROM membership m JOIN participants p ON p.id = m.participant_id
         WHERE m.conversation_id = ? AND p.kind <> 'llm' LIMIT 1`,
      )
      .get(conversationId);
    return row !== undefined;
  }

  /**
   * Messages this agent started since `sinceIso`, across every conversation. A self-started message is exactly an
   * agent-authored message at provenance depth 0 — answering a person lands at depth 1 and above — so the budget
   * needs no new column and no state that could drift from the log.
   */
  countInitiatedSince(agentId: string, sinceIso: string): number {
    const row = this.stmt(
        `SELECT COUNT(*) AS n FROM messages
         WHERE author_id = ? AND author_kind = 'llm' AND provenance_depth = 0 AND created_at >= ?`,
      )
      .get(agentId, sinceIso) as { n: number };
    return row.n;
  }

  join(participantId: string, conversationId: string): void {
    this.stmt("INSERT OR IGNORE INTO membership (conversation_id, participant_id, joined_at) VALUES (?, ?, ?)")
      .run(conversationId, participantId, nowIso());
  }

  leave(participantId: string, conversationId: string): void {
    this.stmt("DELETE FROM membership WHERE conversation_id = ? AND participant_id = ?")
      .run(conversationId, participantId);
  }

  isMember(participantId: string, conversationId: string): boolean {
    const row = this.stmt("SELECT 1 AS hit FROM membership WHERE conversation_id = ? AND participant_id = ?")
      .get(conversationId, participantId) as Row | undefined;
    return row !== undefined;
  }

  /**
   * Whether two participants already meet in some room. Rooms are the only place an identity is vouched for on
   * this server — a guest picked their own name and holds no credential — so "we share a room" is what separates
   * following up on something said in front of both of you from cold outreach to a stranger.
   */
  sharesRoomWith(participantId: string, otherId: string): boolean {
    const row = this.stmt(
        `SELECT 1 AS hit FROM membership a
         JOIN membership b ON b.conversation_id = a.conversation_id
         JOIN conversations c ON c.id = a.conversation_id AND c.kind = 'room'
         WHERE a.participant_id = ? AND b.participant_id = ?
         LIMIT 1`,
      )
      .get(participantId, otherId) as Row | undefined;
    return row !== undefined;
  }

  membersOf(conversationId: string): Participant[] {
    return (
      this.stmt(
          `SELECT p.* FROM participants p
           JOIN membership m ON m.participant_id = p.id
           WHERE m.conversation_id = ?
           ORDER BY m.joined_at, p.id`,
        )
        .all(conversationId) as Row[]
    ).map(participantFrom);
  }

  /**
   * Membership as bare ids in a set. This is what SSE fan-out wants — resolved once per published message
   * and shared by every connection, rather than one `isMember` query per subscriber per message (which was
   * ~⅓ of server CPU at 200 connections; see SPIKE-HA.md §1). Hydrating participant rows per connection
   * would defeat the point.
   */
  memberIds(conversationId: string): Set<string> {
    const rows = this.stmt("SELECT participant_id FROM membership WHERE conversation_id = ?").all(conversationId) as Row[];
    return new Set(rows.map((row) => text(row.participant_id)));
  }

  // ---- messages --------------------------------------------------------------

  /** Append a message. The author is snapshotted; posting requires membership. */
  postMessage(input: {
    conversationId: string;
    authorId: string;
    body: string;
    replyTo?: number | null;
    /**
     * `operator` only when the write was authorized by the admin credential. The caller decides nothing
     * about its own authority — routes derive it from the principal, so a participant cannot ask for it.
     */
    authority?: Message["authority"];
    /** Agent hops from the human message behind this one; 0 unless an agent is answering an agent. */
    provenanceDepth?: number;
    /** Attachment ids previously uploaded by this participant; each may serve exactly one message. */
    attachments?: readonly string[];
  }): Message {
    const author = this.getParticipant(input.authorId);
    if (!author) throw new StoreError("not_found", `no participant ${input.authorId}`);
    if (!this.isMember(input.authorId, input.conversationId)) {
      throw new StoreError("forbidden", `${input.authorId} is not a member of ${input.conversationId}`);
    }
    // Enforced here rather than only at the HTTP edge: an agent posting through the runtime must hit the
    // same wall as a browser, and there is exactly one place where messages are appended.
    if (this.isMuted(input.authorId, input.conversationId)) {
      throw new StoreError("forbidden", `${input.authorId} is muted in ${input.conversationId}`);
    }
    const created = this.stmt(
        `INSERT INTO messages (conversation_id, author_id, author_kind, author_name, body, reply_to, authority, provenance_depth, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.conversationId,
        author.id,
        author.kind,
        author.displayName,
        input.body,
        input.replyTo ?? null,
        input.authority ?? "participant",
        input.provenanceDepth ?? 0,
        nowIso(),
      );
    const messageId = Number(created.lastInsertRowid);
    for (const attachmentId of input.attachments ?? []) {
      this.linkAttachment(messageId, attachmentId, input.authorId);
    }
    const row = this.stmt("SELECT * FROM messages WHERE id = ?").get(messageId) as Row;
    return this.hydrate([messageFrom(row)])[0]!;
  }

  /** One message by id, if it still exists. */
  getMessage(id: number): Message | null {
    const row = this.stmt("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? null : this.hydrate([messageFrom(row)])[0]!;
  }

  /** Messages in one conversation with `id > after`, oldest first. */
  listMessages(conversationId: string, options: { after?: number; limit?: number } = {}): Message[] {
    const limit = clampLimit(options.limit, 100);
    const page = (
      this.stmt(
          `SELECT * FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
        )
        .all(conversationId, options.after ?? 0, limit) as Row[]
    ).map(messageFrom);
    return this.hydrate(page);
  }

  /** Global log with `id > after`; the SSE catch-up read (SPEC §4). */
  listMessagesSince(after: number, limit = 200): Message[] {
    limit = clampLimit(limit, 200);
    const page = (
      this.stmt("SELECT * FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?")
        .all(after, Math.min(limit, 1000)) as Row[]
    ).map(messageFrom);
    return this.hydrate(page);
  }

  latestMessageId(): number {
    const row = this.stmt("SELECT MAX(id) AS id FROM messages").get() as Row | undefined;
    return numOrNull(row?.id) ?? 0;
  }

  // ---- moderation -------------------------------------------------------------

  /**
   * Remove a message by overlay. The transcript row is untouched: the removal is attributable, can be
   * undone, and "what was deleted" stays answerable — which is exactly why this is not an UPDATE.
   */
  removeMessage(input: { messageId: number; moderatorId: string; reason?: string }): Message {
    if (!this.getMessage(input.messageId)) throw new StoreError("not_found", `no message ${input.messageId}`);
    this.stmt(
        `INSERT INTO message_removals (message_id, removed_by, reason, removed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (message_id) DO UPDATE SET removed_by = excluded.removed_by, reason = excluded.reason, removed_at = excluded.removed_at`,
      )
      .run(input.messageId, input.moderatorId, (input.reason ?? "").slice(0, 500), nowIso());
    return this.getMessage(input.messageId)!;
  }

  /** Put a removed message back. Removal is a state, not a destruction. */
  restoreMessage(messageId: number): Message {
    if (!this.getMessage(messageId)) throw new StoreError("not_found", `no message ${messageId}`);
    this.stmt("DELETE FROM message_removals WHERE message_id = ?").run(messageId);
    return this.getMessage(messageId)!;
  }

  /** Mute: the participant stays in the room and keeps reading, but cannot post here. */
  mute(conversationId: string, participantId: string): void {
    if (!this.isMember(participantId, conversationId)) {
      throw new StoreError("forbidden", `${participantId} is not a member of ${conversationId}`);
    }
    this.stmt("UPDATE membership SET muted_at = ? WHERE conversation_id = ? AND participant_id = ?")
      .run(nowIso(), conversationId, participantId);
  }

  unmute(conversationId: string, participantId: string): void {
    this.stmt("UPDATE membership SET muted_at = NULL WHERE conversation_id = ? AND participant_id = ?")
      .run(conversationId, participantId);
  }

  isMuted(participantId: string, conversationId: string): boolean {
    const row = this.stmt("SELECT muted_at FROM membership WHERE conversation_id = ? AND participant_id = ?")
      .get(conversationId, participantId) as Row | undefined;
    return row?.muted_at !== null && row?.muted_at !== undefined;
  }

  /** Who is muted here, for the room's moderation surface. */
  listMuted(conversationId: string): { participant: Participant; mutedAt: string }[] {
    return (
      this.stmt(
          `SELECT p.*, m.muted_at FROM membership m JOIN participants p ON p.id = m.participant_id
           WHERE m.conversation_id = ? AND m.muted_at IS NOT NULL ORDER BY m.muted_at`,
        )
        .all(conversationId) as Row[]
    ).map((row) => ({ participant: participantFrom(row), mutedAt: text(row.muted_at) }));
  }

  renameConversation(conversationId: string, name: string): Conversation {
    const trimmed = name.trim();
    if (trimmed === "") throw new StoreError("invalid", "a room needs a name");
    const result = this.stmt("UPDATE conversations SET name = ? WHERE id = ? AND kind = 'room'")
      .run(trimmed, conversationId);
    if (result.changes === 0) throw new StoreError("not_found", `no room ${conversationId}`);
    return this.getConversation(conversationId)!;
  }

  // ---- attachments ------------------------------------------------------------

  /** Metadata for an uploaded blob. The bytes are written by the blob store before this is called. */
  recordAttachment(input: { id: string; contentType: string; sizeBytes: number; uploadedBy: string }): void {
    this.stmt(
        `INSERT INTO attachments (id, content_type, size_bytes, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(input.id, input.contentType, input.sizeBytes, input.uploadedBy, nowIso());
  }

  getAttachment(id: string): (AttachmentRef & { uploadedBy: string | null }) | null {
    const row = this.stmt("SELECT id, content_type, size_bytes, uploaded_by FROM attachments WHERE id = ?")
      .get(id) as Row | undefined;
    if (!row) return null;
    return { id: text(row.id), contentType: text(row.content_type), sizeBytes: Number(row.size_bytes), uploadedBy: strOrNull(row.uploaded_by) };
  }

  /**
   * Bind an upload to a message. Two rules, both there so uploads cannot turn into a public file host:
   * you may only attach files you uploaded yourself, and one attachment serves exactly one message.
   */
  linkAttachment(messageId: number, attachmentId: string, uploaderId: string): void {
    const attachment = this.getAttachment(attachmentId);
    if (!attachment) throw new StoreError("not_found", `no attachment ${attachmentId}`);
    if (attachment.uploadedBy !== uploaderId) {
      throw new StoreError("forbidden", "attachments may only be used by the participant who uploaded them");
    }
    const existing = this.stmt("SELECT message_id FROM message_attachments WHERE attachment_id = ?")
      .get(attachmentId) as Row | undefined;
    if (existing !== undefined) throw new StoreError("conflict", `attachment ${attachmentId} is already attached to a message`);
    this.stmt("INSERT INTO message_attachments (message_id, attachment_id) VALUES (?, ?)").run(messageId, attachmentId);
  }

  /**
   * Whether a participant may read a blob: whoever uploaded it, or a member of a conversation that
   * references it. An upload nobody posted stays private to its uploader — that is what keeps the blob
   * directory from becoming a file share behind a private chat.
   */
  canReadAttachment(attachmentId: string, participantId: string): boolean {
    const attachment = this.getAttachment(attachmentId);
    if (!attachment) return false;
    if (attachment.uploadedBy === participantId) return true;
    const row = this.stmt(
        `SELECT m.conversation_id FROM message_attachments ma
         JOIN messages m ON m.id = ma.message_id
         WHERE ma.attachment_id = ? LIMIT 1`,
      )
      .get(attachmentId) as Row | undefined;
    return row !== undefined && this.isMember(participantId, text(row.conversation_id));
  }

  /** Attachments and removals for a page of messages, in two batched reads rather than one per row. */
  private hydrate(messages: Message[]): Message[] {
    if (messages.length === 0) return messages;
    const ids = messages.map((message) => message.id);
    const placeholders = ids.map(() => "?").join(",");

    const removals = new Map<number, Message["removal"]>();
    for (const row of this.stmt(
        `SELECT r.message_id, r.removed_by, r.reason, r.removed_at, COALESCE(p.display_name, '(former moderator)') AS moderator_name
         FROM message_removals r LEFT JOIN participants p ON p.id = r.removed_by
         WHERE r.message_id IN (${placeholders})`,
      )
      .all(...ids) as Row[]) {
      removals.set(Number(row.message_id), {
        removedBy: strOrNull(row.removed_by),
        removedByName: text(row.moderator_name),
        reason: text(row.reason),
        removedAt: text(row.removed_at),
      });
    }

    const attachments = new Map<number, AttachmentRef[]>();
    for (const row of this.stmt(
        `SELECT ma.message_id, a.id, a.content_type, a.size_bytes
         FROM message_attachments ma JOIN attachments a ON a.id = ma.attachment_id
         WHERE ma.message_id IN (${placeholders}) ORDER BY a.id`,
      )
      .all(...ids) as Row[]) {
      const list = attachments.get(Number(row.message_id)) ?? [];
      list.push({ id: text(row.id), contentType: text(row.content_type), sizeBytes: Number(row.size_bytes) });
      attachments.set(Number(row.message_id), list);
    }

    return messages.map((message) => {
      const removal = removals.get(message.id) ?? null;
      // A removed message reads as its tombstone. The original stays in the log — nothing is destroyed, and
      // restoring brings it back — but a read path that still served the text would make removal cosmetic,
      // which is exactly the guarantee people rely on when they ask for it.
      return {
        ...message,
        body: removal === null ? message.body : REMOVED_BODY,
        removal,
        attachments: attachments.get(message.id) ?? [],
      };
    });
  }

  // ---- exactly-once intake ---------------------------------------------------

  /** Record an external request id. Returns `duplicate: true` when it was already seen. */
  recordSubmission(requestId: string, conversationId: string, messageId: number | null): { duplicate: boolean } {
    const result = this.stmt("INSERT OR IGNORE INTO submissions (request_id, conversation_id, message_id, created_at) VALUES (?, ?, ?, ?)")
      .run(requestId, conversationId, messageId, nowIso());
    return { duplicate: result.changes === 0 };
  }

  // ---- agents ----------------------------------------------------------------

  /** Creates the LLM participant and its agent configuration in one transaction. */
  createAgent(input: NewAgentInput): { participant: Participant; agent: AgentConfig } {
    // Validate at the store boundary so defaults (persona, toolPolicy, enabled) are always present.
    const data = NewAgentInput.parse(input) satisfies StoredAgentInput;
    const timestamp = nowIso();
    const participantId = newId("p");
    this.db.exec("BEGIN");
    try {
      this.stmt(
          `INSERT INTO participants (id, kind, display_name, avatar_url, is_admin, trust, created_at)
           VALUES (?, 'llm', ?, ?, 0, 'normal', ?)`,
        )
        .run(participantId, data.displayName, data.avatarUrl ?? null, timestamp);
      this.stmt(
          `INSERT INTO agents (participant_id, persona, base_url, model_id, api_key_ref, temperature,
                               max_output_tokens, tool_policy, fetch_allowlist, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          participantId,
          data.persona,
          data.baseUrl,
          data.modelId,
          data.apiKeyRef ?? null,
          data.temperature ?? null,
          data.maxOutputTokens ?? null,
          JSON.stringify(data.toolPolicy),
          JSON.stringify(normalizeAllowlist(data.fetchAllowlist)),
          data.enabled ? 1 : 0,
          timestamp,
          timestamp,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const participant = this.getParticipant(participantId);
    const agent = this.getAgent(participantId);
    if (!participant || !agent) throw new StoreError("internal", "agent creation did not persist");
    return { participant, agent };
  }

  getAgent(participantId: string): AgentConfig | null {
    const row = this.stmt("SELECT * FROM agents WHERE participant_id = ?").get(participantId) as
      | Row
      | undefined;
    return row ? agentFrom(row) : null;
  }

  listAgents(): AgentConfig[] {
    return (this.stmt("SELECT * FROM agents ORDER BY created_at, participant_id").all() as Row[]).map(
      agentFrom,
    );
  }

  updateAgent(participantId: string, patch: AgentPatch): AgentConfig {
    const existing = this.getAgent(participantId);
    if (!existing) throw new StoreError("not_found", `no agent ${participantId}`);
    const timestamp = nowIso();

    this.db.exec("BEGIN");
    try {
      if (patch.displayName !== undefined || patch.avatarUrl !== undefined) {
        const current = this.getParticipant(participantId);
        if (!current) throw new StoreError("not_found", `no participant ${participantId}`);
        this.stmt("UPDATE participants SET display_name = ?, avatar_url = ? WHERE id = ?")
          .run(
            patch.displayName ?? current.displayName,
            patch.avatarUrl === undefined ? current.avatarUrl : patch.avatarUrl,
            participantId,
          );
      }
      this.stmt(
          `UPDATE agents SET persona = ?, base_url = ?, model_id = ?, api_key_ref = ?, temperature = ?,
                             max_output_tokens = ?, tool_policy = ?, fetch_allowlist = ?, enabled = ?, updated_at = ?
           WHERE participant_id = ?`,
        )
        .run(
          patch.persona ?? existing.persona,
          patch.baseUrl ?? existing.baseUrl,
          patch.modelId ?? existing.modelId,
          patch.apiKeyRef === undefined ? existing.apiKeyRef : patch.apiKeyRef,
          patch.temperature === undefined ? existing.temperature : patch.temperature,
          patch.maxOutputTokens === undefined ? existing.maxOutputTokens : patch.maxOutputTokens,
          JSON.stringify(patch.toolPolicy ?? existing.toolPolicy),
          patch.fetchAllowlist === undefined
            ? JSON.stringify(existing.fetchAllowlist)
            : JSON.stringify(normalizeAllowlist(patch.fetchAllowlist)),
          patch.enabled === undefined ? (existing.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
          timestamp,
          participantId,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const updated = this.getAgent(participantId);
    if (!updated) throw new StoreError("internal", "agent update did not persist");
    return updated;
  }

  deleteAgent(participantId: string): void {
    // Deleting the participant cascades to agents, membership, scratchpads and memory.
    this.deleteParticipant(participantId);
  }

  // ---- agent API credentials --------------------------------------------------

  /**
   * Create a credential for an agent. `tokenHash` is a digest of the token: the plaintext exists
   * only in the issuance response, so nothing here can hand it back later.
   */
  createAgentToken(agentId: string, tokenHash: string, label = ""): AgentTokenRecord {
    const timestamp = nowIso();
    const result = this.stmt("INSERT INTO agent_tokens (agent_id, label, token_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(agentId, label, tokenHash, timestamp);
    return { id: Number(result.lastInsertRowid), agentId, label, createdAt: timestamp, lastUsedAt: null, revokedAt: null };
  }

  listAgentTokens(agentId: string, options: { includeRevoked?: boolean } = {}): AgentTokenRecord[] {
    const where = options.includeRevoked ? "" : "AND revoked_at IS NULL";
    const rows = this.stmt(`SELECT * FROM agent_tokens WHERE agent_id = ? ${where} ORDER BY id DESC`)
      .all(agentId) as Row[];
    return rows.map(toToken);
  }

  /**
   * The subject of a presented credential, or null. Revoked tokens and tokens belonging to a
   * disabled agent resolve to nothing — disabling an agent cuts its access without deleting
   * credentials it may legitimately use again later.
   */
  resolveAgentToken(tokenHash: string): { participantId: string; tokenId: number } | null {
    const row = this.stmt(
        `SELECT t.id, t.agent_id FROM agent_tokens t
         JOIN agents a ON a.participant_id = t.agent_id
         WHERE t.token_hash = ? AND t.revoked_at IS NULL AND a.enabled = 1`,
      )
      .get(tokenHash) as Row | undefined;
    if (!row) return null;
    const participant = this.getParticipant(text(row.agent_id));
    if (!participant || participant.kind !== "llm") return null;
    return { participantId: participant.id, tokenId: Number(row.id) };
  }

  /** Stamp last use at most once a minute per token: auth must not become a write loop. */
  touchAgentToken(tokenId: number, minIntervalMs = 60_000): void {
    const row = this.stmt("SELECT last_used_at FROM agent_tokens WHERE id = ?").get(tokenId) as Row | undefined;
    if (!row) return;
    // Stored as an ISO string by nowIso(); typed explicitly because the driver's row type is loose.
    const stored = row.last_used_at as string | null;
    const previous = stored === null ? 0 : Date.parse(stored);
    if (Date.now() - previous < minIntervalMs) return;
    this.stmt("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?").run(nowIso(), tokenId);
  }

  /** Revoke by id, scoped to the agent so one agent's token cannot be revoked with another's id. */
  revokeAgentToken(agentId: string, tokenId: number): boolean {
    const result = this.stmt("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND agent_id = ? AND revoked_at IS NULL")
      .run(nowIso(), tokenId, agentId);
    return Number(result.changes) > 0;
  }

  // ---- durable agent wiring ---------------------------------------------------

  /** The durable conversation id mapped to an agent, if one exists. */
  getAgentConversation(agentId: string): number | null {
    const row = this.stmt("SELECT durable_id FROM agent_conversations WHERE agent_id = ?").get(agentId) as
      | Row
      | undefined;
    return row ? Number(row.durable_id) : null;
  }

  /** Which agent owns a durable conversation, when one is registered. */
  agentIdForDurableConversation(durableId: number): string | null {
    const row = this.stmt("SELECT agent_id FROM agent_conversations WHERE durable_id = ?").get(durableId) as Row | undefined;
    return row ? text(row.agent_id) : null;
  }

  /** Record the durable conversation created for an agent. */
  setAgentConversation(agentId: string, durableId: number): void {
    this.stmt("INSERT INTO agent_conversations (agent_id, durable_id, created_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET durable_id = excluded.durable_id")
      .run(agentId, durableId, nowIso());
  }

  /** All enabled agents that are members of a conversation, excluding one participant. */
  respondersFor(conversationId: string, excludeParticipantId: string): AgentConfig[] {
    return (
      this.stmt(
          // A paused agent is not a responder: filtering here means no reply claim is opened for a message
          // it will never see, so pausing leaves no debt that resumes as a flood of stale replies.
          `SELECT a.* FROM agents a
           JOIN membership m ON m.participant_id = a.participant_id
           WHERE m.conversation_id = ? AND a.participant_id <> ? AND a.enabled = 1 AND a.paused_at IS NULL
           ORDER BY a.created_at, a.participant_id`,
        )
        .all(conversationId, excludeParticipantId) as Row[]
    ).map(agentFrom);
  }

  /**
   * Claim the right to answer `triggerMessage` as `agentId`. Returns the attempt-scoped request
   * id, or null when this pair already produced its outcome. Concurrent claims resolve through
   * the primary key: only one caller inserts the row.
   */
  claimAgentReply(agentId: string, triggerMessage: number): { requestId: string; attempt: number } | null {
    const timestamp = nowIso();
    this.stmt(
        `INSERT OR IGNORE INTO agent_replies (agent_id, trigger_message, request_id, attempt, reply_message, created_at, updated_at)
         VALUES (?, ?, ?, 1, 0, ?, ?)`,
      )
      .run(agentId, triggerMessage, `${triggerMessage}:${agentId}:1`, timestamp, timestamp);

    const row = this.stmt("SELECT request_id, attempt, reply_message FROM agent_replies WHERE agent_id = ? AND trigger_message = ?")
      .get(agentId, triggerMessage) as Row | undefined;
    if (!row) return null;
    if (Number(row.reply_message) !== 0) return null; // already answered or deliberately silent
    return { requestId: text(row.request_id), attempt: Number(row.attempt) };
  }

  /** Mark an attempt failed and open the next one, so a later run retries under a new request id. */
  failAgentReply(agentId: string, triggerMessage: number): void {
    // One statement: the new request id is derived from the incremented attempt, so every retry
    // gets an id pi-durable has not seen.
    this.stmt(
        `UPDATE agent_replies
         SET attempt = attempt + 1, request_id = ? || ':' || ? || ':' || (attempt + 1), updated_at = ?
         WHERE agent_id = ? AND trigger_message = ? AND reply_message = 0`,
      )
      .run(String(triggerMessage), agentId, nowIso(), agentId, triggerMessage);
  }

  /** Record which chat message a claimed reply produced (-1 for deliberate silence). */
  completeAgentReply(agentId: string, triggerMessage: number, replyMessage: number): void {
    this.stmt("UPDATE agent_replies SET reply_message = ?, updated_at = ? WHERE agent_id = ? AND trigger_message = ?")
      .run(replyMessage, nowIso(), agentId, triggerMessage);
  }

  /**
   * Pause or resume. Durable on purpose: an in-memory pause would be undone by a restart, which is
   * exactly when an operator's "hold off" would get quietly reversed.
   */
  setAgentPaused(agentId: string, paused: boolean): AgentConfig | null {
    const result = this.stmt("UPDATE agents SET paused_at = ?, updated_at = ? WHERE participant_id = ?")
      .run(paused ? nowIso() : null, nowIso(), agentId);
    return Number(result.changes) === 0 ? null : this.getAgent(agentId);
  }

  /**
   * The claim still owed for a trigger, if any. A queued turn re-reads this before spending anything, so a
   * stop reaches work that was already enqueued but had not started.
   */
  openAgentReply(agentId: string, triggerMessage: number): { requestId: string; attempt: number } | null {
    const row = this.stmt(
      "SELECT request_id, attempt FROM agent_replies WHERE agent_id = ? AND trigger_message = ? AND reply_message = 0",
    ).get(agentId, triggerMessage) as Row | undefined;
    return row ? { requestId: text(row.request_id), attempt: Number(row.attempt) } : null;
  }

  /**
   * Close every reply this agent owes without answering any of it. This is what makes a stop survive a
   * restart: recovery re-runs open claims, so aborting only the running task would be reversed on the next
   * boot. Returns how many were settled.
   */
  settleOpenAgentReplies(agentId: string): number {
    const result = this.stmt(
      "UPDATE agent_replies SET reply_message = -1, updated_at = ? WHERE agent_id = ? AND reply_message = 0",
    ).run(nowIso(), agentId);
    return Number(result.changes);
  }

  /** Replies this agent owes, oldest first — what a resume hands back to the queue. */
  pendingAgentRepliesFor(agentId: string): { agentId: string; triggerMessage: number; attempt: number; requestId: string }[] {
    return (
      this.stmt(
        "SELECT agent_id, trigger_message, attempt, request_id FROM agent_replies WHERE agent_id = ? AND reply_message = 0 ORDER BY trigger_message",
      ).all(agentId) as Row[]
    ).map((row) => ({
      agentId: text(row.agent_id),
      triggerMessage: Number(row.trigger_message),
      attempt: Number(row.attempt),
      requestId: text(row.request_id),
    }));
  }

  /**
   * Claims taken but never completed — the work a restarted process must finish. Claims are opened
   * when a trigger is accepted (not when its turn starts), so this is the authoritative list of replies
   * the server still owes, including triggers that had not begun when the process died.
   */
  pendingAgentReplies(): { agentId: string; triggerMessage: number; attempt: number; requestId: string }[] {
    return (
      this.stmt("SELECT agent_id, trigger_message, attempt, request_id FROM agent_replies WHERE reply_message = 0")
        .all() as Row[]
    ).map((row) => ({
      agentId: text(row.agent_id),
      triggerMessage: Number(row.trigger_message),
      attempt: Number(row.attempt),
      requestId: text(row.request_id),
    }));
  }

  // ---- memory (admin-only visibility is enforced at the API layer) -----------

  getScratchpad(agentId: string, conversationId: string): Scratchpad | null {
    const row = this.stmt("SELECT * FROM scratchpads WHERE agent_id = ? AND conversation_id = ?")
      .get(agentId, conversationId) as Row | undefined;
    return row
      ? Scratchpad.parse({
          agentId: text(row.agent_id),
          conversationId: text(row.conversation_id),
          notes: text(row.notes),
          updatedAt: text(row.updated_at),
        })
      : null;
  }

  listScratchpads(agentId: string): Scratchpad[] {
    return (
      this.stmt("SELECT * FROM scratchpads WHERE agent_id = ? ORDER BY conversation_id").all(agentId) as Row[]
    ).map((row) =>
      Scratchpad.parse({
        agentId: text(row.agent_id),
        conversationId: text(row.conversation_id),
        notes: text(row.notes),
        updatedAt: text(row.updated_at),
      }),
    );
  }

  putScratchpad(agentId: string, conversationId: string, notes: string): Scratchpad {
    const timestamp = nowIso();
    this.stmt(
        `INSERT INTO scratchpads (agent_id, conversation_id, notes, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id, conversation_id) DO UPDATE SET notes = excluded.notes, updated_at = excluded.updated_at`,
      )
      .run(agentId, conversationId, notes, timestamp);
    const saved = this.getScratchpad(agentId, conversationId);
    if (!saved) throw new StoreError("internal", "scratchpad write did not persist");
    return saved;
  }

  getMemory(agentId: string): MemoryDocument | null {
    const row = this.stmt("SELECT * FROM memories WHERE agent_id = ?").get(agentId) as Row | undefined;
    return row
      ? MemoryDocument.parse({
          agentId: text(row.agent_id),
          content: text(row.content),
          updatedAt: text(row.updated_at),
        })
      : null;
  }

  putMemory(agentId: string, content: string): MemoryDocument {
    const timestamp = nowIso();
    this.stmt(
        `INSERT INTO memories (agent_id, content, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
      )
      .run(agentId, content, timestamp);
    const saved = this.getMemory(agentId);
    if (!saved) throw new StoreError("internal", "memory write did not persist");
    return saved;
  }

  // ---- deliberate notes (the agent's `remember` tool) ----------------------------------------

  /** Persist one note the agent chose to keep, with the room it was written in. */
  addAgentNote(input: {
    agentId: string;
    note: string;
    roomId?: string | null;
    roomName?: string;
    triggerMessage?: number | null;
  }): AgentNote {
    const body = input.note.trim();
    if (body === "") throw new StoreError("note text is required", "invalid");
    const timestamp = nowIso();
    const result = this.stmt(
        `INSERT INTO agent_notes (agent_id, note, room_id, room_name, trigger_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.agentId, body, input.roomId ?? null, input.roomName ?? "", input.triggerMessage ?? null, timestamp);
    const row = this.stmt("SELECT * FROM agent_notes WHERE id = ?").get(result.lastInsertRowid) as Row;
    return toNote(row);
  }

  /**
   * Notes for an agent, oldest first so they read as a timeline. Defaults to the undistilled ones —
   * what is still waiting to be folded into long-term memory — and to the most recent `limit`.
   */
  listAgentNotes(agentId: string, options: { limit?: number; state?: "undistilled" | "all" } = {}): AgentNote[] {
    const where = options.state === "all" ? "" : "AND distilled_at IS NULL";
    const limit = clampLimit(options.limit, 50);
    const rows = this.stmt(`SELECT * FROM agent_notes WHERE agent_id = ? ${where} ORDER BY id DESC LIMIT ?`)
      .all(agentId, limit) as Row[];
    return rows.reverse().map(toNote);
  }

  /**
   * The same note is never stored twice: a tool call replayed after a crash must not duplicate a
   * memory. Compares trimmed text against the agent's most recent notes, distilled or not.
   */
  /** Record one finished agent turn for operational accounting. */
  recordAgentTurn(input: AgentTurnInput): void {
    this.stmt(
        `INSERT INTO agent_turns (agent_id, conversation_id, trigger_message, attempt, model_id, outcome, duration_ms, input_tokens, output_tokens, total_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.agentId,
        input.conversationId,
        input.triggerMessage,
        input.attempt,
        input.modelId,
        input.outcome,
        Math.max(0, Math.round(input.durationMs)),
        Math.max(0, Math.round(input.inputTokens ?? 0)),
        Math.max(0, Math.round(input.outputTokens ?? 0)),
        Math.max(0, Math.round(input.totalTokens ?? 0)),
        nowIso(),
      );
  }

  /** Recent turns, newest first. */
  listAgentTurns(agentId: string, limit = 25): AgentTurn[] {
    const rows = this.stmt("SELECT * FROM agent_turns WHERE agent_id = ? ORDER BY id DESC LIMIT ?").all(agentId, limit) as Row[];
    return rows.map(toTurn);
  }

  /** Totals over one agent's turns, optionally limited to a time window. */
  agentUsage(agentId: string, options: { since?: Date } = {}): AgentUsage {
    const where = options.since ? "AND created_at >= ?" : "";
    const args = options.since ? [agentId, options.since.toISOString()] : [agentId];
    const row = this.stmt(
        `SELECT COUNT(*) AS turns,
                SUM(CASE WHEN outcome = 'replied' THEN 1 ELSE 0 END) AS replied,
                SUM(CASE WHEN outcome = 'silent' THEN 1 ELSE 0 END) AS silent,
                SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN outcome = 'stopped' THEN 1 ELSE 0 END) AS stopped,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(AVG(duration_ms), 0) AS average_duration_ms,
                MIN(created_at) AS since,
                MAX(created_at) AS until
         FROM agent_turns WHERE agent_id = ? ${where}`,
      )
      .get(...args) as Row;

    return {
      turns: Number(row.turns ?? 0),
      replied: Number(row.replied ?? 0),
      silent: Number(row.silent ?? 0),
      failed: Number(row.failed ?? 0),
      stopped: Number(row.stopped ?? 0),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      totalTokens: Number(row.total_tokens ?? 0),
      averageDurationMs: Math.round(Number(row.average_duration_ms ?? 0)),
      since: (row.since as string | null) ?? null,
      until: (row.until as string | null) ?? null,
    };
  }

  /** Turn counts per room, so an operator can see where an agent's spend actually goes. */
  agentUsageByRoom(agentId: string, limit = 20): { conversationId: string; roomName: string; turns: number; totalTokens: number; failed: number }[] {
    const rows = this.stmt(
        `SELECT conversation_id, COUNT(*) AS turns, SUM(total_tokens) AS total_tokens,
                SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM agent_turns WHERE agent_id = ? GROUP BY conversation_id ORDER BY turns DESC LIMIT ?`,
      )
      .all(agentId, limit) as Row[];
    return rows.map((row) => ({
      conversationId: String(row.conversation_id),
      roomName: this.getConversation(String(row.conversation_id))?.name ?? String(row.conversation_id),
      turns: Number(row.turns),
      totalTokens: Number(row.total_tokens ?? 0),
      failed: Number(row.failed ?? 0),
    }));
  }

  findRecentAgentNote(agentId: string, note: string, within = 50): AgentNote | null {
    const wanted = note.trim().toLowerCase();
    if (wanted === "") return null;
    const rows = this.stmt("SELECT * FROM agent_notes WHERE agent_id = ? ORDER BY id DESC LIMIT ?")
      .all(agentId, within) as Row[];
    const match = rows.map(toNote).find((candidate) => candidate.note.toLowerCase() === wanted);
    return match ?? null;
  }

  /** Stamp notes as absorbed into long-term memory. Returns how many were stamped. */
  markAgentNotesDistilled(ids: readonly number[], at: string = nowIso()): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(", ");
    const result = this.stmt(`UPDATE agent_notes SET distilled_at = ? WHERE distilled_at IS NULL AND id IN (${placeholders})`)
      .run(at, ...ids);
    return Number(result.changes);
  }
  // ---- tool calls and approval decisions (SPEC §approval gates) ----------------------------

  /**
   * Record that a tool call started, or return the existing row for it. Keyed on the durable tool
   * task id so a gate that runs again on every wake — and a call replayed after a crash — lands one
   * audit record rather than several. An existing row is never rewritten here: its approval state is
   * somebody's decision, not this function's business.
   */
  recordToolCall(input: {
    taskId: string;
    agentId: string;
    conversationId: string | null;
    triggerMessage: number | null;
    toolName: string;
    argumentsJson: string;
    argumentsHash: string;
    requiresApproval: boolean;
  }): ToolCallRecord {
    this.stmt(
        `INSERT INTO tool_calls (task_id, agent_id, conversation_id, trigger_message, tool_name, arguments_json, arguments_hash, requires_approval, approval_state, requested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO NOTHING`,
      )
      .run(
        input.taskId,
        input.agentId,
        input.conversationId,
        input.triggerMessage,
        input.toolName,
        input.argumentsJson,
        input.argumentsHash,
        input.requiresApproval ? 1 : 0,
        input.requiresApproval ? "pending" : null,
        nowIso(),
      );
    const record = this.getToolCallByTask(input.taskId);
    if (!record) throw new Error(`tool call row for task ${input.taskId} disappeared`);
    return record;
  }

  getToolCall(id: number): ToolCallRecord | null {
    const row = this.stmt("SELECT * FROM tool_calls WHERE id = ?").get(id) as Row | undefined;
    return row ? toToolCall(row) : null;
  }

  getToolCallByTask(taskId: string): ToolCallRecord | null {
    const row = this.stmt("SELECT * FROM tool_calls WHERE task_id = ?").get(taskId) as Row | undefined;
    return row ? toToolCall(row) : null;
  }

  /**
   * Record a human decision on a pending call. Only a still-pending row can be decided, so two
   * admins answering the same request cannot both take effect: the loser gets null and reports it.
   */
  decideToolCall(id: number, input: { approved: boolean; decidedBy: string | null; note?: string }): ToolCallRecord | null {
    const result = this.stmt(
        `UPDATE tool_calls SET approval_state = ?, decided_at = ?, decided_by = ?, decision_note = ?
         WHERE id = ? AND approval_state = 'pending'`,
      )
      .run(input.approved ? "approved" : "denied", nowIso(), input.decidedBy, input.note ?? "", id);
    if (result.changes === 0) return null;
    return this.getToolCall(id);
  }

  /** Mark a still-pending call expired (its deadline passed before anyone answered). */
  expireToolCall(taskId: string): ToolCallRecord | null {
    const result = this.stmt(`UPDATE tool_calls SET approval_state = 'expired', decided_at = ?, decision_note = ? WHERE task_id = ? AND approval_state = 'pending'`)
      .run(nowIso(), "no decision before the deadline", taskId);
    if (result.changes === 0) return null;
    const row = this.stmt("SELECT * FROM tool_calls WHERE task_id = ?").get(taskId) as Row | undefined;
    return row ? toToolCall(row) : null;
  }

  /** Settle what happened when the call ran, and how long the whole thing took. */
  finishToolCall(taskId: string, outcome: "ok" | "error" | "blocked"): ToolCallRecord | null {
    const row = this.stmt("SELECT requested_at FROM tool_calls WHERE task_id = ?").get(taskId) as Row | undefined;
    if (!row) return null;
    const completedAt = new Date();
    const durationMs = Math.max(0, completedAt.getTime() - Date.parse(text(row.requested_at)));
    this.stmt("UPDATE tool_calls SET outcome = ?, completed_at = ?, duration_ms = ? WHERE task_id = ?")
      .run(outcome, completedAt.toISOString(), Math.round(durationMs), taskId);
    return this.getToolCallByTask(taskId);
  }

  /**
   * A model asked for a tool this agent does not have, and the platform refused before anything ran. There is no
   * task behind these rows — hence the derived id: the same attempt seen again (a turn replayed after a crash)
   * lands one record rather than two. `blocked` because the platform stopped it, with the approval columns left
   * empty because no human was consulted; that distinction is what makes "denied by you" and "never had it"
   * separable in an audit.
   */
  recordToolRefusal(input: {
    agentId: string;
    /** What makes this attempt unique — see the caller; it embeds the entry and position the call was read from. */
    attemptKey: string;
    conversationId: string | null;
    triggerMessage: number | null;
    toolName: string;
    argumentsJson: string;
    argumentsHash: string;
  }): void {
    const taskId = `refusal:${input.attemptKey}:${input.toolName}`;
    const now = nowIso();
    this.stmt(
        `INSERT INTO tool_calls (task_id, agent_id, conversation_id, trigger_message, tool_name, arguments_json, arguments_hash,
                                 requires_approval, approval_state, outcome, requested_at, completed_at, decision_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, 'blocked', ?, ?, ?)
         ON CONFLICT(task_id) DO NOTHING`,
      )
      .run(
        taskId,
        input.agentId,
        input.conversationId,
        input.triggerMessage,
        input.toolName,
        input.argumentsJson,
        input.argumentsHash,
        now,
        now,
        "not in this agent's tool policy",
      );
  }

  /** Tool calls, newest first. `state` filters the approval queue; `agentId` narrows to one agent. */
  listToolCalls(options: { state?: "pending" | "decided" | "all"; agentId?: string; limit?: number } = {}): ToolCallRecord[] {
    const conditions: string[] = [];
    const args: (string | number)[] = [];
    if (options.state === "pending") conditions.push("approval_state = 'pending'");
    else if (options.state === "decided") conditions.push("approval_state IS NOT NULL AND approval_state <> 'pending'");
    if (options.agentId !== undefined) {
      conditions.push("agent_id = ?");
      args.push(options.agentId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.stmt(`SELECT * FROM tool_calls ${where} ORDER BY id DESC LIMIT ?`)
      .all(...args, clampLimit(options.limit, 50)) as Row[];
    return rows.map(toToolCall);
  }

  /** How many calls are waiting on someone. Cheap enough for a badge and the health endpoint. */
  countPendingApprovals(): number {
    const row = this.stmt("SELECT COUNT(*) AS n FROM tool_calls WHERE approval_state = 'pending'").get() as Row | undefined;
    return row ? Number(row.n) : 0;
  }
}

function toNote(row: Row): AgentNote {
  return AgentNote.parse({
    id: Number(row.id),
    agentId: text(row.agent_id),
    note: text(row.note),
    roomId: strOrNull(row.room_id),
    roomName: text(row.room_name),
    triggerMessage: numOrNull(row.trigger_message),
    createdAt: text(row.created_at),
    distilledAt: strOrNull(row.distilled_at),
  });
}

function toTurn(row: Row): AgentTurn {
  return AgentTurn.parse({
    id: Number(row.id),
    agentId: text(row.agent_id),
    conversationId: text(row.conversation_id),
    triggerMessage: Number(row.trigger_message),
    attempt: Number(row.attempt),
    modelId: text(row.model_id),
    outcome: text(row.outcome),
    durationMs: Number(row.duration_ms),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    totalTokens: Number(row.total_tokens),
    createdAt: text(row.created_at),
  });
}

function toToken(row: Row): AgentTokenRecord {
  return AgentTokenRecord.parse({
    id: Number(row.id),
    agentId: text(row.agent_id),
    label: text(row.label),
    createdAt: text(row.created_at),
    lastUsedAt: strOrNull(row.last_used_at),
    revokedAt: strOrNull(row.revoked_at),
  });
}

function toToolCall(row: Row): ToolCallRecord {
  return ToolCallRecord.parse({
    id: Number(row.id),
    taskId: text(row.task_id),
    agentId: text(row.agent_id),
    conversationId: strOrNull(row.conversation_id),
    triggerMessage: row.trigger_message === null ? null : Number(row.trigger_message),
    toolName: text(row.tool_name),
    argumentsJson: text(row.arguments_json),
    argumentsHash: text(row.arguments_hash),
    requiresApproval: Number(row.requires_approval) === 1,
    approvalState: strOrNull(row.approval_state),
    outcome: strOrNull(row.outcome),
    requestedAt: text(row.requested_at),
    decidedAt: strOrNull(row.decided_at),
    decidedBy: strOrNull(row.decided_by),
    decisionNote: strOrNull(row.decision_note),
    completedAt: strOrNull(row.completed_at),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
  });
}
