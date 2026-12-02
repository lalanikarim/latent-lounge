// HTTP application: routing, request validation, SSE delivery. The store is the only source of
// truth; this layer never mutates state outside a store call.
import { serveStatic } from "@hono/node-server/serve-static";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Conversation } from "../store/entities.ts";
import { type ChatStore, type Message, NewAgentInput, AgentPatch, StoreError } from "../store/index.ts";
import { conversationMarkdown, exportFileName, EXPORT_MESSAGE_CEILING } from "./export.ts";
import { discoverModels, envCredentialResolver } from "../agent/models.ts";
import { KNOWN_MODEL_TOOLS } from "../agent/tools.ts";
import { generateAgentToken } from "./agent-tokens.ts";
import { createDeliveryScope, type DeliveryContext, type MessageBus } from "./bus.ts";
import { createRateLimiter, clientKey, type RateLimiter } from "./rate-limit.ts";
import {
  HttpError,
  type AuthDeps,
  type Principal,
  type SessionTokens,
  clearedSessionCookie,
  hasCredentials,
  requirePrincipal,
  sessionCookie,
} from "./auth.ts";
import { BlobRefused, type BlobStore } from "./blobs.ts";

export type AppDeps = {
  store: ChatStore;
  bus: MessageBus;
  tokens: SessionTokens;
  config: Config;
  /** Participant that the admin bearer token acts as, when one is bootstrapped. */
  adminParticipantId: string | undefined;
  /** SSE keepalive interval; tests shorten it to avoid waiting. */
  heartbeatMs?: number | undefined;
  /** How far one stream's unread queue may grow before the connection is dropped instead. */
  maxQueuedStreamEvents?: number | undefined;
  /**
   * Directory holding the built web client. When set, the API and the UI are served from one origin
   * (so session cookies stay first-party) and unknown non-API GETs fall back to the app shell.
   */
  staticRoot?: string | undefined;
  /**
   * Attachment storage. When absent, uploads are refused outright rather than written somewhere nobody
   * configured — a chat server should not acquire a file host by accident.
   */
  blobs?: BlobStore | undefined;
  /**
   * Delivery of an approval decision into the agent runtime. Absent when the server runs without
   * durable agents, in which case the queue is readable but answering it would be meaningless.
   */
  approvals?:
    | {
        deliver(taskId: string, allow: boolean, note?: string): Promise<"delivered" | "duplicate" | "invalid" | "closed" | "not_found">;
      }
    | undefined;
  /**
   * Operator control over a running agent. Like `approvals`, absent when the server runs without durable
   * agents — then pausing would be bookkeeping with nothing behind it, so the routes answer 503.
   */
  agentControl?:
    | {
        pause(agentId: string): boolean;
        resume(agentId: string): Promise<number>;
        stop(agentId: string): Promise<{ settled: number; aborted: boolean }>;
      }
    | undefined;
};

/**
 * Server-owned URL space. Anything here answers with JSON even when a static bundle is mounted, so
 * a typo in an endpoint never silently returns HTML. Mirrors `API_PREFIXES` in web/vite.config.ts.
 */
export const API_PATHS = [
  "/healthz",
  "/session",
  "/sessions",
  "/participants",
  "/rooms",
  "/conversations",
  "/messages",
  "/dms",
  "/attachments",
  "/approvals",
  "/agents",
  "/stream",
  "/models",
] as const;

/** Response headers for every reply: no sniffing, no framing, and no referrer leakage to third parties. */
const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
};

/**
 * The built bundle is same-origin scripts and styles only. `unsafe-inline` for styles is required
 * because React writes inline `style` attributes; markdown may embed remote images, hence img-src.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function isApiPath(path: string): boolean {
  return API_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

const GuestBody = z.object({ displayName: z.string().trim().min(1).max(40) });
const RoomBody = z.object({ name: z.string().trim().min(1).max(80) });
const DmBody = z.object({ participantId: z.string().min(1) });
const MembershipBody = z.object({ participantId: z.string().min(1) });
const TokenLabelBody = z.object({ label: z.string().trim().max(60).default("") });
const ApprovalDecisionBody = z.object({
  decision: z.enum(["approve", "deny"]),
  /** Shown to the model when the call is refused; also part of the audit record. */
  note: z.string().trim().max(500).default(""),
});
const MessageBody = z.object({
  conversationId: z.string().min(1),
  body: z.string().trim().min(1).max(4000),
  replyTo: z.coerce.number().int().positive().optional(),
  /** Ids from POST /attachments. The per-message cap is the configured one, enforced in the route. */
  attachments: z.array(z.string().min(1).max(128)).max(20).default([]),
});

const ModeratorBody = z.object({ moderator: z.boolean() });
// Same shape the guest sign-up accepts, so a renamed handle is no longer allowed than a freshly chosen one.
const DisplayNameBody = z.object({ displayName: z.string().trim().min(1).max(40) });
const RemovalBody = z.object({ reason: z.string().trim().max(500).default("") });
const RenameBody = z.object({ name: z.string().trim().min(1).max(80) });


/** Wire the store's typed errors onto HTTP statuses. */
function toHttp(error: unknown): HttpError {
  // An upload that is not an allowed type is the client's mistake, not the server's.
  if (error instanceof BlobRefused) return new HttpError(415, error.reason);
  if (error instanceof HttpError) return error;
  if (error instanceof StoreError) {
    if (error.code === "forbidden") return new HttpError(403, error.message);
    if (error.code === "not_found") return new HttpError(404, error.message);
    if (error.code === "invalid") return new HttpError(422, error.message);
    if (error.code === "conflict") return new HttpError(409, error.message);
    return new HttpError(500, error.message);
  }
  return new HttpError(500, error instanceof Error ? error.message : "internal error");
}

export function createApp(deps: AppDeps): Hono {
  const { store, bus, tokens, config } = deps;
  const app = new Hono();

  const auth = (): AuthDeps => ({ store, tokens, adminToken: config.ADMIN_TOKEN, adminParticipantId: deps.adminParticipantId });
  const principal = (c: Context): Principal => requirePrincipal(c, auth());

  /**
   * Read authorization for one conversation, shared by the message log and the export so the two can never
   * drift into different privacy rules.
   *
   * Members always read. The admin credential may also read a conversation nobody placed it in — an operator
   * who cannot see their own server cannot debug or moderate one — but never invisibly: the caller gets `true`
   * back to mark on the response, and every such read is logged as its own JSON line. Other people's DMs
   * additionally obey `ADMIN_PEEK_DMS`, because "admins can read private messages" should be a decision someone
   * made rather than a property nobody thought about. Moderators are excluded on purpose: delegating room
   * hygiene is not delegating the right to read conversations they were never in.
   */
  const authorizeRead = (c: Context, conversation: Conversation): boolean => {
    const who = principal(c);
    if (store.isMember(who.participantId, conversation.id)) return false;
    const admin = requireAdmin(c, auth());
    if (conversation.kind === "dm" && !config.ADMIN_PEEK_DMS) throw new HttpError(403, "not a member");
    console.warn(
      JSON.stringify({
        msg: "admin_peek",
        adminParticipantId: admin.participantId,
        conversationId: conversation.id,
        conversationKind: conversation.kind,
      }),
    );
    return true;
  };

  const startedAt = Date.now();
  let activeStreams = 0;

  // Two budgets: chat posting gets its own so a chatty participant cannot exhaust the shared one
  // used for sign-ups and room churn (or vice versa).
  const messageLimit = createRateLimiter({ perMinute: config.RATE_LIMIT_MESSAGES_PER_MINUTE });
  const writeLimit = createRateLimiter({ perMinute: config.RATE_LIMIT_WRITES_PER_MINUTE });

  /** Reject over budget with a standard 429; the caller's key is either a participant or an address. */
  const enforce = (limiter: RateLimiter, key: string): void => {
    const decision = limiter.check(key);
    if (decision.allowed) return;
    throw new HttpError(429, `rate limit reached; try again in ${decision.retryAfterSeconds}s`, {
      "retry-after": String(decision.retryAfterSeconds),
    });
  };

  app.onError((error, c) => {
    const http = toHttp(error);
    if (http.status >= 500) console.error("[http]", http.message);
    const response = c.json({ error: http.message }, http.status as 400);
    for (const [name, value] of Object.entries(http.headers)) response.headers.set(name, value);
    return response;
  });

  // One place for everything derived from a finished response: baseline security headers, a request
  // id for correlating client and server logs, and the structured access log. It runs in `finally` so
  // error replies get them too — a 404 rendered inside someone else's frame is still clickjacking.
  app.use("*", async (c, next) => {
    const requestId = randomBytes(5).toString("hex");
    const started = performance.now();
    const credential = c.req.header("authorization")?.toLowerCase().startsWith("bearer ")
      ? "bearer"
      : c.req.header("cookie")
        ? "cookie"
        : "anon";

    try {
      await next();
    } finally {
      const path = c.req.path;
      const status = c.res.status;

      c.res.headers.set("x-request-id", requestId);
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
      if (c.res.headers.get("content-type")?.includes("text/html")) c.res.headers.set("content-security-policy", CONTENT_SECURITY_POLICY);
      // Chat content is private and cursor-driven: never let a shared cache hold it. The SSE stream
      // sets its own no-transform policy, so it keeps that.
      if (isApiPath(path) && !path.startsWith("/stream")) c.res.headers.set("cache-control", "no-store");

      // One JSON line per request at debug level, and for failures at any level above `error`'s
      // silence. Credentials are never logged — only that a request carried one. Long-lived SSE
      // connections and bundle assets are skipped so the interesting traffic stays readable.
      const report = config.LOG_LEVEL === "debug" || (status >= 400 && config.LOG_LEVEL !== "error") || status >= 500;
      if (report && !path.startsWith("/stream") && !path.startsWith("/assets/")) {
        const line = JSON.stringify({
          msg: "request",
          level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
          requestId,
          method: c.req.method,
          path,
          status,
          durationMs: Math.round(performance.now() - started),
          auth: credential,
        });
        if (status >= 500) console.error(line);
        else if (status >= 400) console.warn(line);
        else console.log(line);
      }
    }
  });

  // ---- health -----------------------------------------------------------------

  // Liveness plus the handful of operational counters an operator actually looks at. Nothing here
  // identifies participants or secrets.
  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      latestMessageId: store.latestMessageId(),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      agents: store.listAgents().filter((agent) => agent.enabled).length,
      pendingTurns: store.pendingAgentReplies().length,
      streams: activeStreams,
    }),
  );

  // ---- sessions ---------------------------------------------------------------

  app.post("/sessions/guest", async (c) => {
    enforce(writeLimit, clientKey(c.req.header("x-forwarded-for"), config.TRUST_PROXY));
    const body = await parseBody(c, GuestBody, config.MAX_BODY_BYTES);
    const participant = store.createParticipant({ kind: "guest", displayName: body.displayName });
    const expiresAt = new Date(Date.now() + config.SESSION_TTL_DAYS * 86_400_000);
    const token = tokens.sign(participant.id, expiresAt);
    c.header("Set-Cookie", sessionCookie(token, { secure: config.COOKIE_SECURE === true }));
    // The expiry is returned so a client can re-auth before its token goes stale mid-session.
    return c.json({ participant, token, expiresAt: expiresAt.toISOString() }, 201);
  });

  app.delete("/sessions/current", (c) => {
    c.header("Set-Cookie", clearedSessionCookie({ secure: config.COOKIE_SECURE === true }));
    return c.json({ ok: true });
  });

  app.get("/session", (c) => {
    // A visitor with no credential is anonymous, which is a normal state for the login screen — not
    // a 401. A bad or expired token still fails authentication loudly.
    if (!hasCredentials(c, auth())) return c.json({ participant: null, isAdmin: false });
    const who = principal(c);
    const participant = store.getParticipant(who.participantId);
    if (!participant) throw new HttpError(403, "session subject no longer exists");
    return c.json({ participant, isAdmin: who.isAdmin, isAgent: who.isAgent });
  });

  // ---- participants -----------------------------------------------------------

  app.get("/participants", (c) => {
    principal(c);
    return c.json({
      // Roles are included deliberately. Who moderates is as public as who speaks in a room, and the
      // admin's People view cannot offer a toggle for a flag it cannot read.
      participants: store.listParticipants().map((p) => ({
        id: p.id,
        kind: p.kind,
        displayName: p.displayName,
        avatarUrl: p.avatarUrl,
        isModerator: p.isModerator,
        isAdmin: p.isAdmin,
      })),
    });
  });

  // ---- rooms ------------------------------------------------------------------

  app.get("/rooms", (c) => {
    const who = principal(c);
    return c.json({
      rooms: store.listRooms().map((room) => ({
        id: room.id,
        name: room.name,
        createdAt: room.createdAt,
        isMember: store.isMember(who.participantId, room.id),
        memberCount: store.membersOf(room.id).length,
      })),
    });
  });

  app.post("/rooms", async (c) => {
    const who = principal(c);
    enforce(writeLimit, `room:${who.participantId}`);
    const body = await parseBody(c, RoomBody, config.MAX_BODY_BYTES);
    const room = store.createRoom({ name: body.name, createdBy: who.participantId });
    // `body.name` rather than `room.name`: the conversation record types its name as nullable because a
    // DM has none, and a room always does.
    bus.publishConversationEvent({ type: "room_created", conversationId: room.id, name: body.name });
    return c.json({ room }, 201);
  });

  app.post("/rooms/:id/join", (c) => {
    const who = principal(c);
    // An agent's reach is an operator decision. Reading is membership-gated, so a credential that could join
    // any room was a credential that could read any room — including ones nobody introduced it to, which is
    // the boundary /dms already holds against cold-messageing guests. People join freely; agents are placed.
    if (who.isAgent) throw new HttpError(403, "agents do not choose their own rooms; an admin adds or removes them");
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    store.join(who.participantId, roomId);
    return c.json({ ok: true });
  });

  /** Admin-only membership management: put an existing participant into a room. */
  app.post("/rooms/:id/members", async (c) => {
    requireAdmin(c, auth());
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    const body = await parseBody(c, MembershipBody, config.MAX_BODY_BYTES);
    if (!store.getParticipant(body.participantId)) throw new HttpError(404, "no such participant");
    store.join(body.participantId, roomId);
    return c.json({ ok: true }, 201);
  });

  app.delete("/rooms/:id/members", async (c) => {
    requireAdmin(c, auth());
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    const body = await parseBody(c, MembershipBody, config.MAX_BODY_BYTES);
    store.leave(body.participantId, roomId);
    return c.json({ ok: true });
  });

  /** Who is in a room: members see the roster, admins see it for management, nobody else. */
  app.get("/rooms/:id/members", (c) => {
    const who = principal(c);
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    if (!store.isMember(who.participantId, roomId) && !who.isAdmin) throw new HttpError(403, "not a member");
    return c.json({
      members: store.membersOf(roomId).map((member) => ({
        id: member.id,
        kind: member.kind,
        displayName: member.displayName,
        avatarUrl: member.avatarUrl,
      })),
    });
  });

  app.post("/rooms/:id/leave", (c) => {
    const who = principal(c);
    // Refused on both directions for the same reason: an agent that can walk out of a room can also be
    // maneuvered out of one by whoever is talking to it, and then nobody sees its replies.
    if (who.isAgent) throw new HttpError(403, "agents do not choose their own rooms; an admin adds or removes them");
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    store.leave(who.participantId, roomId);
    return c.json({ ok: true });
  });

  // ---- moderation -------------------------------------------------------------

  /**
   * Moderation authority, granted by an admin. A moderator may remove messages and mute people in rooms;
   * they do not manage agents, read memory, or issue credentials — the point of the role is that a busy
   * room needs hygiene delegated without the whole server being delegated.
   */
  app.patch("/participants/:id/moderator", async (c) => {
    requireAdmin(c, auth());
    const body = await parseBody(c, ModeratorBody, config.MAX_BODY_BYTES);
    const target = c.req.param("id");
    if (!store.getParticipant(target)) throw new HttpError(404, "no such participant");
    store.setParticipantModerator(target, body.moderator);
    return c.json({ participant: store.getParticipant(target) });
  });

  /**
   * Rename a participant. This exists because a display name is how everybody else addresses someone, and an
   * identity can outlive the browser that chose it — a guest session on a machine that is gone leaves a handle no
   * longer belongs to anybody, and two people named `Karim` make every private message ambiguous. Admin-only:
   * nobody renames the person they are talking to.
   *
   * History is not rewritten. Messages carry the name their author held when they were written, so "who called
   * themselves what in December" stays answerable; what changes immediately is resolution — the member list, the
   * sidebar, and which participant a `say_in` reaches.
   */
  app.patch("/participants/:id/display-name", async (c) => {
    const admin = requireAdmin(c, auth());
    const body = await parseBody(c, DisplayNameBody, config.MAX_BODY_BYTES);
    const target = c.req.param("id");
    const person = store.getParticipant(target);
    if (!person) throw new HttpError(404, "no such participant");
    if (person.displayName === body.displayName) return c.json({ participant: person });

    store.renameParticipant(target, body.displayName);
    console.warn(
      JSON.stringify({
        msg: "participant_renamed",
        adminParticipantId: admin.participantId,
        participantId: target,
        from: person.displayName,
        to: body.displayName,
      }),
    );
    return c.json({ participant: store.getParticipant(target) });
  });

  /** Remove a message. The transcript row survives; the removal is the overlay, and it is reversible. */
  app.post("/messages/:id/removal", async (c) => {
    const who = requireModerator(c, auth());
    const messageId = Number(c.req.param("id"));
    if (!Number.isInteger(messageId) || messageId <= 0) throw new HttpError(404, "no such message");
    const body = await parseBody(c, RemovalBody, config.MAX_BODY_BYTES);
    let removed;
    try {
      removed = store.removeMessage({ messageId, moderatorId: who.participantId, reason: body.reason });
    } catch (error) {
      throw toHttp(error);
    }
    bus.publishConversationEvent({
      type: "message_removed",
      conversationId: removed.conversationId,
      messageId,
      removedByName: store.getParticipant(who.participantId)?.displayName ?? "a moderator",
      reason: body.reason,
    });
    return c.json({ message: removed });
  });

  app.delete("/messages/:id/removal", (c) => {
    const who = requireModerator(c, auth());
    const messageId = Number(c.req.param("id"));
    if (!Number.isInteger(messageId) || messageId <= 0) throw new HttpError(404, "no such message");
    let restored;
    try {
      restored = store.restoreMessage(messageId);
    } catch (error) {
      throw toHttp(error);
    }
    bus.publishConversationEvent({ type: "message_restored", conversationId: restored.conversationId, messageId });
    return c.json({ message: restored, by: who.participantId });
  });

  /** Muting keeps the participant in the room and able to read. It removes the microphone, not the seat. */
  app.post("/rooms/:id/mutes", async (c) => {
    const who = requireModerator(c, auth());
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    const body = await parseBody(c, MembershipBody, config.MAX_BODY_BYTES);
    if (!store.isMember(body.participantId, roomId)) throw new HttpError(404, "that participant is not in this room");
    if (body.participantId === who.participantId) throw new HttpError(422, "a moderator cannot mute themselves here");
    store.mute(roomId, body.participantId);
    bus.publishConversationEvent({ type: "participant_muted", conversationId: roomId, participantId: body.participantId });
    return c.json({ ok: true }, 201);
  });

  app.delete("/rooms/:id/mutes", async (c) => {
    requireModerator(c, auth());
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    const body = await parseBody(c, MembershipBody, config.MAX_BODY_BYTES);
    store.unmute(roomId, body.participantId);
    bus.publishConversationEvent({ type: "participant_unmuted", conversationId: roomId, participantId: body.participantId });
    return c.json({ ok: true });
  });

  /** Who is muted here — moderation state, so moderators and admins only. */
  app.get("/rooms/:id/moderation", (c) => {
    const who = requireModerator(c, auth());
    const roomId = c.req.param("id");
    if (!store.getConversation(roomId)) throw new HttpError(404, "no such room");
    return c.json({
      muted: store.listMuted(roomId).map((entry) => ({
        participantId: entry.participant.id,
        displayName: entry.participant.displayName,
        mutedAt: entry.mutedAt,
      })),
      canModerate: who.isAdmin || who.isModerator,
    });
  });

  /** Renaming a room is moderation hygiene: titles drift, and people need to find the room again. */
  app.patch("/rooms/:id", async (c) => {
    requireModerator(c, auth());
    const roomId = c.req.param("id");
    const body = await parseBody(c, RenameBody, config.MAX_BODY_BYTES);
    let renamed;
    try {
      renamed = store.renameConversation(roomId, body.name);
    } catch (error) {
      throw toHttp(error);
    }
    bus.publishConversationEvent({ type: "room_renamed", conversationId: roomId, name: renamed.name ?? "" });
    return c.json({ room: renamed });
  });

  // ---- conversations & messages ----------------------------------------------

  /**
   * Admin-only browser over every conversation on the server, including ones the admin was never placed in.
   * This is the entry point for peeking, so it exists as its own route rather than a flag on `/conversations`:
   * the ordinary listing must keep returning exactly what the caller can see as a participant.
   */
  app.get("/admin/conversations", (c) => {
    requireAdmin(c, auth());
    return c.json({
      peekDmsEnabled: config.ADMIN_PEEK_DMS,
      conversations: store.listAllConversationsWithStats().map(({ conversation, memberCount, messageCount, lastActivityAt }) => {
        // Sorted by name rather than by join order. `membersOf` breaks join-time ties on the participant id, and
        // a DM created in one transaction joins both parties in the same millisecond — so an unsorted title would
        // read "Alice ↔ Bob" today and "Bob ↔ Alice" after a restore, for a conversation that never changed.
        const members = [...store.membersOf(conversation.id)].sort((a, b) =>
          a.displayName < b.displayName ? -1 : a.displayName > b.displayName ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
        // A DM has no name of its own, and the reader is usually neither party — so show both sides.
        const title =
          conversation.kind === "room"
            ? conversation.name ?? "room"
            : members.map((member) => member.displayName).join(" ↔ ") || "direct message";
        return { id: conversation.id, kind: conversation.kind, title, members, memberCount, messageCount, lastActivityAt };
      }),
    });
  });

  /** Conversations the caller belongs to, titled and with the DM peer resolved for display. */
  app.get("/conversations", (c) => {
    const who = principal(c);
    return c.json({
      conversations: store.listConversationsFor(who.participantId).map((conversation) => {
        const muted = store.isMuted(who.participantId, conversation.id);
        if (conversation.kind === "room") {
          return { id: conversation.id, kind: conversation.kind, title: conversation.name ?? "room", peer: null, muted, createdAt: conversation.createdAt };
        }
        const peer = store.membersOf(conversation.id).find((member) => member.id !== who.participantId) ?? null;
        return {
          id: conversation.id,
          kind: conversation.kind,
          // Plain display name: the sidebar already groups DMs separately, so no sigil prefix.
          title: peer ? peer.displayName : "direct message",
          peer: peer === null ? null : { id: peer.id, kind: peer.kind, displayName: peer.displayName, avatarUrl: peer.avatarUrl },
          muted,
          createdAt: conversation.createdAt,
        };
      }),
    });
  });

  /**
   * Read a conversation's log. Members read; the admin credential may also read without membership, and that
   * is marked in the payload so a client never has to guess why it was handed a room it is not in. Anyone else
   * still gets 403 — see `authorizeRead`.
   */
  app.get("/conversations/:id/messages", (c) => {
    const id = c.req.param("id");
    const conversation = store.getConversation(id);
    if (!conversation) throw new HttpError(404, "no such conversation");
    const peeking = authorizeRead(c, conversation);
    const after = queryInt(c.req.query("after"), "after", { fallback: 0, max: Number.MAX_SAFE_INTEGER });
    const limit = queryInt(c.req.query("limit"), "limit", { fallback: 100, min: 1, max: 500 });
    return c.json({ messages: store.listMessages(id, { after, limit }), ...(peeking ? { peek: true } : {}) });
  });

  /**
   * Markdown transcript of one conversation, for keeping or sharing outside this server.
   *
   * Gated exactly like a message read — membership, or an admin peek — because an export is the same
   * information with a longer shelf life. A peeked export says so in its front matter and in the document body,
   * so a transcript that left the server this way is distinguishable from one a participant exported.
   * Removed messages appear as tombstones, never their originals — see export.ts.
   */
  app.get("/conversations/:id/export.md", (c) => {
    const who = principal(c);
    const id = c.req.param("id");
    const conversation = store.getConversation(id);
    if (!conversation) throw new HttpError(404, "no such conversation");
    const peeking = authorizeRead(c, conversation);

    // Walk the paged read rather than adding an unbounded store query: 500 hydrated rows at a time,
    // hard-stopped so one huge transcript cannot pin memory for the whole process.
    const messages: Message[] = [];
    for (;;) {
      const after = messages.length === 0 ? 0 : (messages[messages.length - 1]?.id ?? 0);
      const page = store.listMessages(id, { after, limit: 500 });
      if (page.length === 0) break;
      messages.push(...page);
      if (page.length < 500 || messages.length >= EXPORT_MESSAGE_CEILING) break;
    }

    const members = store.membersOf(id);
    const peer = conversation.kind === "room" ? null : members.find((member) => member.id !== who.participantId) ?? null;
    const title = conversation.kind === "room" ? conversation.name ?? "room" : peer?.displayName ?? "direct message";
    const markdown = conversationMarkdown(
      { conversation, title, participants: members.map((member) => ({ displayName: member.displayName, kind: member.kind })) },
      messages,
      { exportedBy: store.getParticipant(who.participantId)?.displayName, adminPeek: peeking },
    );

    return new Response(markdown, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${exportFileName(title, id)}"`,
        "cache-control": "no-store",
      },
    });
  });

  app.post("/messages", async (c) => {
    const who = principal(c);
    enforce(messageLimit, who.participantId);
    const body = await parseBody(c, MessageBody, config.MAX_BODY_BYTES);
    if (body.attachments.length > config.ATTACHMENTS_PER_MESSAGE) {
      throw new HttpError(422, `at most ${config.ATTACHMENTS_PER_MESSAGE} attachments per message`);
    }
    // An operator directive is a message *signed* as operator, not merely typed by someone who happens to
    // hold admin rights: the credential in use is the intent signal, and it is the only thing that can put
    // text outside <untrusted>. Nothing in the body influences this.
    const authority = who.isAdmin && who.via === "admin-token" ? "operator" : "participant";
    if (authority === "operator" && !store.isMember(who.participantId, body.conversationId)) {
      // Posting as operator means speaking as the admin participant, and posting still requires membership
      // — that invariant is worth more than a special case beside it. So the admin joins, silently and
      // idempotently, rather than the route inventing a way to speak into a room it is not in.
      store.join(who.participantId, body.conversationId);
    }
    const message = store.postMessage({
      conversationId: body.conversationId,
      authorId: who.participantId,
      body: body.body,
      ...(body.replyTo === undefined ? {} : { replyTo: body.replyTo }),
      ...(body.attachments.length > 0 ? { attachments: body.attachments } : {}),
      authority,
    });
    bus.publish(message);
    return c.json({ message }, 201);
  });

  app.post("/dms", async (c) => {
    const who = principal(c);
    enforce(writeLimit, `dm:${who.participantId}`);
    const body = await parseBody(c, DmBody, config.MAX_BODY_BYTES);
    if (body.participantId === who.participantId) throw new HttpError(422, "cannot DM yourself");
    const other = store.getParticipant(body.participantId);
    if (!other) throw new HttpError(404, "no such participant");
    // Guests are low trust: they may open DMs with agents and staff, never with other guests. Agents hold the
    // same boundary in the other direction, but narrowed to what it was actually protecting — cold outreach.
    // Sharing a room IS the introduction, so an agent may follow a conversation into private mail from there;
    // it still cannot reach across the server to a guest nobody brought it next to.
    const me = store.getParticipant(who.participantId);
    if (me?.trust === "low" && other.trust === "low") {
      throw new HttpError(403, "guests cannot DM other guests");
    }
    if (who.isAgent && other.trust === "low" && !store.sharesRoomWith(who.participantId, other.id)) {
      throw new HttpError(403, "agents may only DM a guest they already share a room with");
    }
    return c.json({ conversation: store.getOrCreateDm(who.participantId, other.id) }, 201);
  });

  // ---- attachments ------------------------------------------------------------

  /**
   * Upload a file. The body is the raw bytes — one request per file, no multipart framing to parse — and
   * what comes back is an id to reference from POST /messages. Content type is decided by sniffing the
   * bytes; the declared type only helps tell text from binary, never overrides a real signature.
   */
  app.post("/attachments", async (c) => {
    const who = principal(c);
    enforce(writeLimit, `upload:${who.participantId}`);
    if (!deps.blobs) throw new HttpError(503, "attachments are not enabled on this server");
    const declared = c.req.header("content-type") ?? undefined;
    const bytes = new Uint8Array(await readCappedBytes(c.req.raw, config.ATTACHMENT_MAX_BYTES));
    let stored;
    try {
      stored = await deps.blobs.put(bytes, declared);
    } catch (error) {
      throw toHttp(error);
    }
    store.recordAttachment({ id: stored.id, contentType: stored.contentType, sizeBytes: stored.sizeBytes, uploadedBy: who.participantId });
    return c.json({ attachment: { id: stored.id, contentType: stored.contentType, sizeBytes: stored.sizeBytes } }, 201);
  });

  /**
   * Read a blob. Authorization is membership in the conversation that references it (or being the
   * uploader) — otherwise an id would be all you need, and this server would be a public file host with
   * a chat front end.
   */
  app.get("/attachments/:id", async (c) => {
    const who = principal(c);
    const id = c.req.param("id");
    if (!deps.blobs) throw new HttpError(503, "attachments are not enabled on this server");
    if (!store.getAttachment(id)) throw new HttpError(404, "no such attachment");
    if (!store.canReadAttachment(id, who.participantId)) throw new HttpError(403, "not a member of the conversation this file belongs to");
    const bytes = await deps.blobs.get(id);
    if (bytes === null) throw new HttpError(410, "the stored file is missing");
    const record = store.getAttachment(id)!;
    // Downloads get the attachment disposition and a nosniff-following cache key: same-origin, but an
    // uploaded HTML or SVG must never execute because somebody pasted its URL.
    return new Response(Buffer.from(bytes), {
      headers: {
        "content-type": record.contentType,
        "content-length": String(record.sizeBytes),
        "content-disposition": `inline; filename="${encodeURIComponent(id.slice(-16))}"`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=86400, immutable",
      },
    });
  });

  // ---- agents (admin only) ----------------------------------------------------

  app.get("/agents", (c) => {
    const who = principal(c);
    const agents = store.listAgents();
    return c.json({
      agents: agents.map((agent) => {
        const participant = store.getParticipant(agent.participantId);
        const publicView = {
          participantId: agent.participantId,
          displayName: participant?.displayName ?? "?",
          enabled: agent.enabled,
          // Worth showing without admin rights: whether someone is home. The pause *timestamp* stays in
          // the admin-only config.
          paused: agent.pausedAt !== null,
        };
        // Endpoint and persona details are admin-only configuration.
        return who.isAdmin ? { ...publicView, config: agent } : publicView;
      }),
    });
  });

  /** A tool policy naming something we do not have is a configuration mistake, not a silent no-op. */
  const checkToolPolicy = (policy: readonly string[] | undefined): void => {
    const unknown = (policy ?? []).filter((name) => !KNOWN_MODEL_TOOLS.includes(name as (typeof KNOWN_MODEL_TOOLS)[number]));
    if (unknown.length > 0) throw new HttpError(422, `unknown tools in policy: ${unknown.join(", ")}`);
  };

  app.post("/agents", async (c) => {
    requireAdmin(c, auth());
    const body = await parseBody(c, NewAgentInput, config.MAX_BODY_BYTES);
    checkToolPolicy(body.toolPolicy);
    const created = store.createAgent(body);
    return c.json(created, 201);
  });

  app.patch("/agents/:id", async (c) => {
    requireAdmin(c, auth());
    const body = await parseBody(c, AgentPatch, config.MAX_BODY_BYTES);
    checkToolPolicy(body.toolPolicy);
    return c.json({ agent: store.updateAgent(c.req.param("id"), body) });
  });

  app.delete("/agents/:id", (c) => {
    requireAdmin(c, auth());
    store.deleteAgent(c.req.param("id"));
    return c.json({ ok: true });
  });

  // ---- operator control: pause, resume, stop ---------------------------------

  /** Shared validation for the three control routes: admin, a runtime to talk to, and a real agent. */
  const controlTarget = (c: Context): { agentId: string; control: NonNullable<AppDeps["agentControl"]> } => {
    requireAdmin(c, auth());
    if (!deps.agentControl) throw new HttpError(503, "no agent runtime is attached to this server");
    const agentId = c.req.param("id");
    if (typeof agentId !== "string" || !store.getAgent(agentId)) throw new HttpError(404, "no such agent");
    return { agentId, control: deps.agentControl };
  };

  /**
   * Pause: no new turn starts, and messages sent meanwhile are never claimed — so unpausing does not
   * release a backlog of stale replies. Durable across restarts. An in-flight turn finishes normally;
   * `stop` is the one that ends it.
   */
  app.post("/agents/:id/pause", (c) => {
    const { agentId, control } = controlTarget(c);
    control.pause(agentId);
    const agent = store.getAgent(agentId);
    return c.json({ ok: true, paused: true, pausedAt: agent?.pausedAt ?? null });
  });

  /** Resume, re-queueing any turn that was held mid-queue when the pause landed. */
  app.post("/agents/:id/resume", async (c) => {
    const { agentId, control } = controlTarget(c);
    const requeued = await control.resume(agentId);
    return c.json({ ok: true, paused: false, requeued });
  });

  /**
   * Stop the current chain of thought in place and drop what was queued behind it. Every reply the agent
   * owed is settled unread, which is what keeps a restart from running it later. New messages are still
   * answered — to keep the agent silent as well, pause it.
   */
  app.post("/agents/:id/stop", async (c) => {
    const { agentId, control } = controlTarget(c);
    const { settled, aborted } = await control.stop(agentId);
    return c.json({ ok: true, aborted, settled });
  });

  // ---- agent API credentials (admin issues, agent uses) -------------------------

  /**
   * Mint a credential an LLM user authenticates with. The plaintext appears in this response and
   * nowhere else — the database keeps only its digest — so it must be shown once and stored by the
   * caller. An agent may hold several tokens at once, which makes rotation issue-then-revoke instead
   * of a window where nothing works.
   */
  app.post("/agents/:id/tokens", async (c) => {
    requireAdmin(c, auth());
    enforce(writeLimit, "token-issue");
    const agentId = c.req.param("id");
    if (!store.getAgent(agentId)) throw new HttpError(404, "no such agent");
    const body = await parseBody(c, TokenLabelBody, config.MAX_BODY_BYTES);

    const { token, hash } = generateAgentToken();
    const record = store.createAgentToken(agentId, hash, body.label);
    return c.json({ token, ...record }, 201);
  });

  app.get("/agents/:id/tokens", (c) => {
    requireAdmin(c, auth());
    const agentId = c.req.param("id");
    if (!store.getAgent(agentId)) throw new HttpError(404, "no such agent");
    return c.json({ tokens: store.listAgentTokens(agentId, { includeRevoked: c.req.query("all") === "1" }) });
  });

  app.delete("/agents/:id/tokens/:tokenId", (c) => {
    requireAdmin(c, auth());
    const agentId = c.req.param("id");
    const revoked = store.revokeAgentToken(agentId, Number(c.req.param("tokenId")));
    if (!revoked) throw new HttpError(404, "no such token");
    return c.json({ ok: true });
  });

  /**
   * Model discovery for one OpenAI-compatible endpoint (SPEC §6): the admin UI uses it to offer
   * ids a server actually serves instead of requiring them to be typed from memory.
   */
  app.get("/models", async (c) => {
    requireAdmin(c, auth());
    // Shared bucket: discovery reaches a third-party endpoint, so it is limited per process rather
    // than per admin token (there is usually exactly one admin).
    enforce(writeLimit, "discovery");
    const baseUrl = c.req.query("baseUrl") ?? "";
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported protocol");
    } catch {
      throw new HttpError(422, "baseUrl must be an absolute http(s) URL");
    }
    const apiKey = envCredentialResolver()(c.req.query("apiKeyRef") ?? null);
    try {
      return c.json({ models: await discoverModels(baseUrl, apiKey) });
    } catch (error) {
      throw new HttpError(502, `discovery failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  /** Admin-only introspection into an agent's short and long term memory (SPEC §5). */
  app.get("/agents/:id/memory", (c) => {
    // Admin sees everything; an agent authenticating with its own credential may read its own memory
    // and nothing else (SPEC: agents act as themselves, but never inspect another's).
    const who = principal(c);
    const agentId = c.req.param("id");
    if (!who.isAdmin && !(who.isAgent && who.participantId === agentId)) throw new HttpError(403, "admin access required");
    if (!store.getAgent(agentId)) throw new HttpError(404, "no such agent");
    return c.json({
      memory: store.getMemory(agentId),
      // What the agent chose to remember. Default view is what has not been folded into long-term
      // memory yet; `?all=1` includes distilled notes.
      notes: store.listAgentNotes(agentId, { state: c.req.query("all") === "1" ? "all" : "undistilled", limit: 200 }),
      // Scratchpad notes are stored as a structured document; decode it for readability and fall
      // back to raw text so nothing is hidden if the format ever changes.
      scratchpads: store.listScratchpads(agentId).map((pad) => {
        let parsed: unknown = pad.notes;
        try {
          parsed = JSON.parse(pad.notes) as unknown;
        } catch {
          /* keep raw */
        }
        return { ...pad, roomName: store.getConversation(pad.conversationId)?.name ?? pad.conversationId, notes: parsed };
      }),
    });
  });

  /**
   * Turn accounting for one agent (admin only): totals, per-room spend, and recent turns. Token
   * counts are whatever the provider reported — local servers often report zero, which is shown as
   * zero rather than estimated. `?window=24h|7d` limits the totals; recent turns are always returned.
   */
  app.get("/agents/:id/usage", (c) => {
    requireAdmin(c, auth());
    const agentId = c.req.param("id");
    if (!store.getAgent(agentId)) throw new HttpError(404, "no such agent");
    const window = c.req.query("window");
    const hours = window === "24h" ? 24 : window === "7d" ? 168 : undefined;
    return c.json({
      agentId,
      totals: store.agentUsage(agentId, hours ? { since: new Date(Date.now() - hours * 3_600_000) } : {}),
      window: window ?? "all",
      byRoom: store.agentUsageByRoom(agentId),
      recent: store.listAgentTurns(agentId, 25),
    });
  });

  // ---- approval queue and tool audit (SPEC §approval gates) -------------------------------

  /**
   * Tool calls, newest first — the pending ones are the inbox. Admin-only: these rows carry the
   * arguments a model offered, which can quote anything the agent has been told.
   */
  app.get("/approvals", (c) => {
    requireAdmin(c, auth());
    const state = c.req.query("state") ?? "pending";
    if (state !== "pending" && state !== "decided" && state !== "all") throw new HttpError(422, "state must be pending, decided or all");
    const agentId = c.req.query("agentId");
    const limit = queryInt(c.req.query("limit"), "limit", { fallback: 50, min: 1, max: 500 });
    const records = store.listToolCalls({ state, ...(agentId ? { agentId } : {}), limit });
    return c.json({
      approvals: records.map((record) => ({
        ...record,
        agentName: store.getParticipant(record.agentId)?.displayName ?? "(removed agent)",
        roomName: record.conversationId === null ? null : (store.getConversation(record.conversationId)?.name ?? null),
      })),
      pending: store.countPendingApprovals(),
    });
  });

  /**
   * Answer one request. The signal is delivered first and the row records it second: if the process
   * dies between the two, the gate reflects the delivered decision onto the row when the call wakes,
   * so the audit trail ends up telling the truth either way. A decision that arrives after the call
   * stopped waiting is kept — a person did decide — but reported as too late rather than as a success.
   */
  app.post("/approvals/:id/decision", async (c) => {
    const who = requireAdmin(c, auth());
    enforce(writeLimit, `approval:${who.participantId}`);
    const id = Number(c.req.param("id"));
    const body = await parseBody(c, ApprovalDecisionBody, config.MAX_BODY_BYTES);

    const record = store.getToolCall(id);
    if (!record) throw new HttpError(404, "no such tool call");
    if (!record.requiresApproval) throw new HttpError(422, "this call never needed approval");
    if (record.approvalState !== "pending") throw new HttpError(409, `already ${record.approvalState}`);
    if (!deps.approvals) throw new HttpError(503, "no agent runtime is attached to this server");

    const approved = body.decision === "approve";
    const delivered = await deps.approvals.deliver(record.taskId, approved, body.note);
    const tooLate = delivered === "closed" || delivered === "not_found";
    const decided = store.decideToolCall(id, {
      approved,
      decidedBy: who.participantId,
      note: tooLate ? `${body.note} (arrived after the call stopped waiting)`.trim() : body.note,
    });
    bus.publishNotice({ type: "approval_decided", approvalId: id, decision: approved ? "approved" : "denied" });

    return c.json({
      approval: decided ?? record,
      delivered: !tooLate,
      ...(tooLate ? { warning: "the call was no longer waiting; the decision is recorded but nothing will run" } : {}),
    });
  });

  // ---- realtime ---------------------------------------------------------------

  /**
   * SSE stream of the global message log. The client sends its last seen id (`after`); we replay
   * from the store, then tail live events, dropping anything at or below the cursor so a
   * reconnect can neither lose nor duplicate a message (SPEC §4).
   */
  app.get("/stream", (c) => {
    const who = principal(c);
    const afterParam = Number(c.req.query("after") ?? store.latestMessageId());
    let cursor = Number.isFinite(afterParam) && afterParam >= 0 ? afterParam : store.latestMessageId();
    const heartbeatMs = deps.heartbeatMs ?? 15_000;

    // Membership is resolved once per conversation per publish and shared by every connection: asking the
    // store per subscriber was ~⅓ of server CPU at 200 SSE streams (SPIKE-HA.md §1). The scope's lifetime
    // is one fan-out, so it needs no invalidation — joins and leaves simply apply to the next message.
    const canSee = (conversationId: string, delivery: DeliveryContext): boolean =>
      delivery.memo(`members:${conversationId}`, () => store.memberIds(conversationId)).has(who.participantId);
    const encode = new TextEncoder();
    // How far a stream's queue may back up before the connection is dropped rather than buffered.
    // Chosen well above ordinary burst delivery (a reconnect costs the client a round trip) and far
    // below anything that would itself be memory pressure.
    const maxQueuedEvents = deps.maxQueuedStreamEvents ?? 512;

    activeStreams += 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        // Backpressure. Without this the queue in front of a slow reader is unbounded: one client that
        // stops reading holds every event published afterwards (measured ~10 MB per 6k events, growing
        // forever), which is a memory-exhaustion vector any client can reach by opening a stream and not
        // draining it. Dropping costs latency, not messages: an SSE client reconnects with its last id
        // and replays from history. Assigned below, once cleanup exists.
        let overflowCheck = (): void => undefined;
        const send = (event: string, data: unknown): void => {
          if (closed) return;
          try {
            controller.enqueue(encode.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            closed = true;
            return;
          }
          overflowCheck();
        };

        send("hello", { cursor });

        // Catch up on whatever happened between the client's cursor and now. Its own delivery scope, for
        // the same reason: a reconnect over a busy log touches many messages in few conversations.
        const catchUp = createDeliveryScope();
        for (const message of store.listMessagesSince(cursor)) {
          cursor = message.id;
          if (canSee(message.conversationId, catchUp)) send("message", message);
        }

        // Moderation changes are for the people in that conversation, and nobody else: a removal should
        // not announce itself server-wide.
        const unsubscribeConversationEvents = bus.subscribeConversationEvents((event, delivery) => {
          // Membership-scoped, except for the announcement that a room exists — there are no members
          // to filter by yet, and joining is open to anyone who can see the browser.
          if (event.type !== "room_created" && !canSee(event.conversationId, delivery)) return;
          send("conversation", event);
        });

        // Approval requests are an admin concern; other clients get no notice of them.
        const unsubscribeNotices = who.isAdmin
          ? bus.subscribeNotices((notice) => {
              send("notice", notice);
            })
          : undefined;

        const unsubscribe = bus.subscribe((message, delivery) => {
          if (message.id <= cursor) return; // already covered by the catch-up read
          cursor = message.id;
          if (canSee(message.conversationId, delivery)) send("message", message);
        });
        const heartbeat = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encode.encode(": ping\n\n"));
          } catch {
            closed = true;
          }
        }, heartbeatMs);

        // Cleanup runs when the client disconnects and the stream is cancelled.
        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          activeStreams = Math.max(0, activeStreams - 1);
          unsubscribe();
          unsubscribeNotices?.();
          unsubscribeConversationEvents();
          clearInterval(heartbeat);
          try {
            controller.close();
          } catch {
            // Already closed or errored; nothing to release.
          }
        };

        overflowCheck = (): void => {
          // `desiredSize` is the stream's own congestion signal: it goes negative as unread chunks pile
          // up, and is null once the stream is closed.
          const queued = controller.desiredSize;
          if (queued !== null && queued <= -maxQueuedEvents) cleanup();
        };
        c.req.raw.signal.addEventListener("abort", cleanup, { once: true });
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  });

  // ---- built web client (optional) ----------------------------------------------

  if (deps.staticRoot !== undefined) {
    const root = deps.staticRoot;
    const isApiPath = (path: string): boolean => API_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

    // Cache policy for the bundle only; API responses keep their own headers. Vite fingerprints
    // asset filenames, so those are immutable while anything that can change in place (HTML) is not.
    app.use("*", async (c, next) => {
      await next();
      if (isApiPath(c.req.path)) return;
      c.res.headers.set("Cache-Control", c.req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
    });

    // Registered last: matched API routes have already finalized their responses.
    app.use("/*", serveStatic({ root }));
    app.get("*", (c) => {
      if (isApiPath(c.req.path)) throw new HttpError(404, "not found");
      const shell = join(root, "index.html");
      if (!existsSync(shell)) throw new HttpError(404, "web client is not built");
      return c.html(readFileSync(shell, "utf8"));
    });
  }

  return app;
}

/**
 * Query parameters are as untrusted as request bodies and must fail the same way: a 422 naming the
 * parameter. Before this they failed two other ways — a raw Zod issue dump, and SQLite's "datatype
 * mismatch" — both surfaced as 500s, which is wrong for a client mistake and leaks internals. One more
 * reason to check the value rather than pass it along: in SQLite a negative `LIMIT` means *no limit*.
 */
function queryInt(raw: string | undefined, name: string, options: { fallback: number; min?: number; max: number }): number {
  if (raw === undefined || raw === "") return options.fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < (options.min ?? 0) || value > options.max) {
    throw new HttpError(422, `${name} must be a whole number between ${options.min ?? 0} and ${options.max}`);
  }
  return value;
}

async function parseBody<T extends z.ZodType>(c: Context, schema: T, maxBytes: number): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readCappedBody(c.req.raw, maxBytes));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "request body must be valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(422, `invalid request: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

function requireAdmin(c: Context, deps: AuthDeps): Principal {
  const who = requirePrincipal(c, deps);
  if (!who.isAdmin) throw new HttpError(403, "admin access required");
  return who;
}

/**
 * Moderation authority: admins implicitly, moderators explicitly. Agents are excluded by construction —
 * `isModerator` is never set for an agent credential, so a compromised agent cannot delete the record of
 * what it said.
 */
function requireModerator(c: Context, deps: AuthDeps): Principal {
  const who = requirePrincipal(c, deps);
  if (!who.isAdmin && !who.isModerator) throw new HttpError(403, "moderator access required");
  return who;
}

/**
 * Binary twin of `readCappedBody`: same two-stage ceiling (declared length first, then the running total),
 * because an upload is exactly the case where a client may lie about — or omit — Content-Length.
 */
async function readCappedBytes(request: Request, maxBytes: number): Promise<ArrayBuffer> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, `upload exceeds ${maxBytes} bytes`);
  if (!request.body) return new ArrayBuffer(0);
  // Typed as a byte stream explicitly: `Request.body` arrives as `ReadableStream<Uint8Array>` in one
  // lib and `ReadableStream<any>` in another, and the difference shows up as lost inference below.
  const reader = (request.body as ReadableStream<Uint8Array<ArrayBuffer>>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, `upload exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Read a request body with a hard ceiling. `Content-Length` is checked first because it rejects the
 * obvious case without reading anything; the running total catches a client that streams an oversized
 * body without declaring its length.
 */
async function readCappedBody(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > 0 && declared > maxBytes) {
    throw new HttpError(413, `request body exceeds ${maxBytes} bytes`);
  }
  if (!request.body) return "";

  // Typed explicitly: the DOM/undici stream types disagree about the chunk type across lib versions.
  const reader: ReadableStreamDefaultReader<Uint8Array> = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
