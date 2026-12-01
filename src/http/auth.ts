// Identity: guest session tokens (stateless, HMAC-signed) and admin bearer auth.
//
// Guests are real participants with low trust — the store enforces membership before posting,
// so a guest token only ever grants access to conversations its participant joined.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { agentTokenHash, looksLikeAgentToken } from "./agent-tokens.ts";
import { type ChatStore } from "../store/index.ts";

export class HttpError extends Error {
  readonly status: number;
  /** Extra response headers the caller needs (e.g. `retry-after` on a rate limit). */
  readonly headers: Record<string, string>;

  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.name = "HttpError";
  }
}

/** Constant-time comparison for shared secrets; length differences still leak only length. */
function secretsEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Who is making a request: a session-bearing participant (human or guest), the admin bearer token, or
 * an LLM user acting through its own API credential. `isAgent` narrows what routes allow — an agent is
 * a participant like any other, but never an administrator of the server.
 */
export type Principal = {
  readonly participantId: string;
  readonly isAdmin: boolean;
  /** May remove messages and mute within rooms. Admins hold this implicitly. */
  readonly isModerator: boolean;
  readonly isAgent: boolean;
  readonly via: "session" | "admin-token" | "agent-token";
};

const COOKIE_NAME = "ll_session";

/** Signs and verifies `participant.signature` tokens. */
/**
 * Stateless session tokens: `subject.expiry.signature`, HMAC-SHA256. Expiry is inside the signed
 * payload, so a leaked guest token stops working on its own instead of being a permanent key; a
 * guest signing in again costs one click.
 */
export class SessionTokens {
  readonly #secret: Buffer;

  constructor(secret: string) {
    this.#secret = Buffer.from(secret, "utf8");
  }

  static generateSecret(): string {
    return randomBytes(32).toString("hex");
  }

  /** Sign a token valid until `expiresAt` (default: 30 days from now). */
  sign(participantId: string, expiresAt: Date = new Date(Date.now() + 30 * 86_400_000)): string {
    const body = Buffer.from(participantId, "utf8").toString("base64url");
    const expiry = Math.floor(expiresAt.getTime() / 1000).toString(36);
    return `${body}.${expiry}.${this.#mac(`${body}.${expiry}`)}`;
  }

  /** The participant id a valid, unexpired token was signed for; null otherwise. */
  verify(token: string, now: Date = new Date()): string | null {
    const [body, expiry, signature] = token.split(".");
    if (!body || !expiry || !signature) return null;

    const given = Buffer.from(signature);
    const want = Buffer.from(this.#mac(`${body}.${expiry}`));
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;

    const expiresAt = Number.parseInt(expiry, 36);
    if (!Number.isFinite(expiresAt) || expiresAt * 1000 <= now.getTime()) return null;
    return Buffer.from(body, "base64url").toString("utf8");
  }

  #mac(payload: string): string {
    return createHmac("sha256", this.#secret).update(payload).digest("base64url");
  }
}

export function sessionCookieName(): string {
  return COOKIE_NAME;
}

function extractToken(c: Context): string | null {
  const header = c.req.header("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();

  const cookies = parseCookieHeader(c.req.header("cookie"));
  return cookies[COOKIE_NAME] ?? null;
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

/** Everything identity resolution needs; `undefined` is a real value for optional secrets. */
export type AuthDeps = {
  store: ChatStore;
  tokens: SessionTokens;
  adminToken: string | undefined;
  adminParticipantId: string | undefined;
};

/** Resolve the caller. Throws 401 when unauthenticated, 403 when the subject is gone. */
export function requirePrincipal(c: Context, deps: AuthDeps): Principal {
  const header = c.req.header("authorization");
  const bearer = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined;

  if (deps.adminToken && bearer !== undefined && secretsEqual(bearer, deps.adminToken)) {
    if (!deps.adminParticipantId) throw new HttpError(500, "admin participant is not bootstrapped");
    return { participantId: deps.adminParticipantId, isAdmin: true, isModerator: true, isAgent: false, via: "admin-token" };
  }

  // An agent credential resolves to exactly one subject: the LLM user it was issued for. The message
  // never says whether the token was unknown, revoked or belonging to a disabled agent.
  if (bearer !== undefined && looksLikeAgentToken(bearer)) {
    const subject = deps.store.resolveAgentToken(agentTokenHash(bearer));
    if (!subject) throw new HttpError(401, "invalid or revoked agent token");
    deps.store.touchAgentToken(subject.tokenId);
    // Agents are never moderators: moderation is a human judgement about other humans' messages.
    return { participantId: subject.participantId, isAdmin: false, isModerator: false, isAgent: true, via: "agent-token" };
  }

  const token = extractToken(c);
  if (!token) throw new HttpError(401, "authentication required");
  const participantId = deps.tokens.verify(token);
  if (!participantId) throw new HttpError(401, "invalid or expired session");
  const participant = deps.store.getParticipant(participantId);
  if (!participant) throw new HttpError(403, "session subject no longer exists");
  return {
    participantId: participant.id,
    isAdmin: participant.isAdmin,
    isModerator: participant.isModerator || participant.isAdmin,
    isAgent: participant.kind === "llm",
    via: "session",
  };
}

/**
 * Whether a request carries any credential at all. Distinguishes "anonymous visitor" (no cookie, no
 * bearer) from "presented a credential we rejected", which are different states for the client.
 */
export function hasCredentials(c: Context, deps: AuthDeps): boolean {
  return extractToken(c) !== null || (deps.adminToken !== undefined && c.req.header("authorization") !== undefined);
}

/**
 * Cookie value attributes for a guest session. `secure` must be on whenever the site is served over
 * TLS, or the session token would travel in cleartext on the first redirect.
 */
export function sessionCookie(token: string, { secure = false }: { secure?: boolean } = {}): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function clearedSessionCookie({ secure = false }: { secure?: boolean } = {}): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}; Max-Age=0`;
}
