// Credentials an LLM user authenticates with (SPEC: agents authenticate as users via API tokens).
//
// A token is high-entropy by construction and only its digest is stored, so reading the database
// cannot mint or replay access. The distinctive prefix lets auth branch without a lookup and lets
// logs say "an agent credential was used" without recording the credential.
import { createHash, randomBytes } from "node:crypto";

export const AGENT_TOKEN_PREFIX = "mc_agent_";

/** True for bearers that should be resolved as agent credentials rather than session tokens. */
export function looksLikeAgentToken(bearer: string): boolean {
  return bearer.startsWith(AGENT_TOKEN_PREFIX);
}

/** Digest used for storage and lookup. Same input always maps to the same digest; nothing inverts it. */
export function agentTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Mint a new credential. The plaintext is returned once for the caller to hand to the agent; only the
 * digest is kept server-side.
 */
export function generateAgentToken(): { token: string; hash: string } {
  const secret = randomBytes(32).toString("base64url");
  const token = `${AGENT_TOKEN_PREFIX}${secret}`;
  return { token, hash: agentTokenHash(token) };
}
