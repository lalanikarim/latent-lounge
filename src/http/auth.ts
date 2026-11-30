// Identity: guest session tokens (stateless, HMAC-signed) and admin bearer auth.
//
// Guests are real participants with low trust — the store enforces membership before posting,
// so a guest token only ever grants access to conversations its participant joined.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { type ChatStore } from "../store/index.ts";

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "HttpError";
  }
}

/** Who is making a request: an identified participant (guest or human) or the admin token. */
export type Principal = {
  readonly participantId: string;
  readonly isAdmin: boolean;
  readonly via: "session" | "admin-token";
};

const COOKIE_NAME = "mc_session";

/** Signs and verifies `participant.signature` tokens. */
export class SessionTokens {
  readonly #secret: Buffer;

  constructor(secret: string) {
    this.#secret = Buffer.from(secret, "utf8");
  }

  static generateSecret(): string {
    return randomBytes(32).toString("hex");
  }

  sign(participantId: string): string {
    const body = Buffer.from(participantId, "utf8").toString("base64url");
    return `${body}.${createHmac("sha256", this.#secret).update(body).digest("base64url")}`;
  }

  verify(token: string): string | null {
    const [body, signature] = token.split(".");
    if (!body || !signature) return null;
    const expected = createHmac("sha256", this.#secret).update(body).digest("base64url");
    const given = Buffer.from(signature);
    const want = Buffer.from(expected);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    return Buffer.from(body, "base64url").toString("utf8");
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

  if (deps.adminToken && bearer === deps.adminToken) {
    if (!deps.adminParticipantId) throw new HttpError(500, "admin participant is not bootstrapped");
    return { participantId: deps.adminParticipantId, isAdmin: true, via: "admin-token" };
  }

  const token = extractToken(c);
  if (!token) throw new HttpError(401, "authentication required");
  const participantId = deps.tokens.verify(token);
  if (!participantId) throw new HttpError(401, "invalid or expired session");
  const participant = deps.store.getParticipant(participantId);
  if (!participant) throw new HttpError(403, "session subject no longer exists");
  return { participantId: participant.id, isAdmin: participant.isAdmin, via: "session" };
}

/**
 * Whether a request carries any credential at all. Distinguishes "anonymous visitor" (no cookie, no
 * bearer) from "presented a credential we rejected", which are different states for the client.
 */
export function hasCredentials(c: Context, deps: AuthDeps): boolean {
  return extractToken(c) !== null || (deps.adminToken !== undefined && c.req.header("authorization") !== undefined);
}

/** Cookie value attributes for a guest session. */
export function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`;
}

export function clearedSessionCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
