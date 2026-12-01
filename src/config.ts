// Process configuration, validated at startup. Every field has an explicit default so a
// missing environment never produces `undefined` downstream.
import { z } from "zod";

/** Environment variables are strings; accept the usual spellings of a boolean. */
const booleanFromEnv = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((value) => value === "true" || value === "1");

const EnvSchema = z.object({
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  /** Directory for the SQLite database and durable agent state. */
  DATA_DIR: z.string().min(1).default("./data"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /**
   * Exchanges kept verbatim in an agent's per-room scratchpad before older ones distill into the
   * summary and long-term memory. Lower means more model calls for memory maintenance.
   */
  MEMORY_MAX_ENTRIES: z.coerce.number().int().min(1).optional(),
  /** Shared secret for admin endpoints; required in production. */
  ADMIN_TOKEN: z.string().min(16).optional(),
  /**
   * Signing key for guest session tokens. Required in production; otherwise a random per-boot
   * key is generated, which invalidates guest sessions on restart.
   */
  SESSION_SECRET: z.string().min(16).optional(),
  /** Built web client to serve from the API origin; unset means API-only (the Vite dev server serves the UI). */
  WEB_DIST: z.string().min(1).optional(),
  /** Request bodies larger than this are refused with 413 before they are buffered. */
  MAX_BODY_BYTES: z.coerce.number().int().min(1024).max(1_048_576).default(64 * 1024),
  /** Per participant: chat messages accepted per minute, with a burst allowance of double. */
  RATE_LIMIT_MESSAGES_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(20),
  /** Per client (see TRUST_PROXY): guest sign-ups and room/DM creations allowed per minute. */
  RATE_LIMIT_WRITES_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(10),
  /** Guest session tokens expire after this many days; re-signing is one click for a guest. */
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * Read the client address from `x-forwarded-for`. Enable only when something in front of this
   * process sets it (a reverse proxy); otherwise clients could spoof their way past rate limits.
   */
  TRUST_PROXY: booleanFromEnv,
  /** Send the `Secure` cookie attribute. Defaults to on in production; set false for local http. */
  COOKIE_SECURE: booleanFromEnv.optional(),
  /**
   * Tool names that may not run until a person approves the call, comma-separated (`fetch_url,send_email`).
   * Empty means no tool is gated: the mechanism is installed and auditing every call, but nothing waits.
   */
  APPROVAL_REQUIRED_TOOLS: z.string().default(""),
  /**
   * How long an approval request stays answerable. Silence is not consent, so an unanswered request
   * refuses the call — this only decides how long a parked call can hold its agent's queue.
   */
  APPROVAL_TIMEOUT_MINUTES: z.coerce.number().int().min(1).max(7 * 24 * 60).default(60),
  /**
   * Consecutive agent-authored hops one human message may set off. Two lets an agent answer a person and one
   * other agent push back, then stop. Set to 1 (or 0) for agents that respond to people only — with several
   * agents in a room this is the difference between a discussion and a conversation with no author.
   */
  AGENTS_MAX_REPLY_CHAIN: z.coerce.number().int().min(0).max(10).default(2),
  /**
   * How much an agent-only conversation may talk per rolling hour, counted for the conversation rather than per
   * participant. The reply-chain budget above measures distance from the last human message, and in a room or DM
   * with no human in it there is no such thing — so volume is the only honest ceiling. At 20, two agents get about
   * twenty exchanges an hour and then go quiet until the window rolls on.
   */
  AGENTS_AGENT_ONLY_MESSAGES_PER_HOUR: z.coerce.number().int().min(1).max(500).default(12),
  /**
   * How many messages one agent may *start* per rolling hour with `say_in` — DMs it opened and rooms it spoke up
   * in. Self-initiated messages are the ones nobody asked for, so they get a ceiling of their own, separate from
   * any conversation's. Replies to people are not counted; an agent answering you is never rate limited by this.
   */
  AGENTS_INITIATED_MESSAGES_PER_HOUR: z.coerce.number().int().min(0).max(200).default(12),
  /** Largest attachment the server will accept. Upload bodies are exempt from MAX_BODY_BYTES, which is sized for JSON. */
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().min(1024).max(25 * 1_048_576).default(5 * 1_048_576),
  /** How many files one message may carry. */
  ATTACHMENTS_PER_MESSAGE: z.coerce.number().int().min(1).max(20).default(4),

  /** Wall-clock ceiling for one web fetch, redirects included. */
  FETCH_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(10_000),
  /** Bytes a single response may deliver before the fetcher hangs up. */
  FETCH_MAX_BYTES: z.coerce.number().int().min(1_024).max(16 * 1_048_576).default(2 * 1_048_576),
  /** Characters of extracted text handed to the model; pages are longer than contexts. */
  FETCH_MAX_CHARS: z.coerce.number().int().min(500).max(50_000).default(8_000),
  /** Redirects followed before giving up. Each hop is re-validated against the address policy. */
  FETCH_MAX_REDIRECTS: z.coerce.number().int().min(0).max(10).default(5),
  /**
   * Let fetches reach private, loopback and link-local addresses — which includes every cloud metadata
   * endpoint. Development and tests only; it is logged loudly at startup when enabled.
   */
  FETCH_ALLOW_PRIVATE_NETWORK: booleanFromEnv,
  /**
   * Allow the admin credential to read conversations it is not a member of, private DMs included. On by
   * default: an operator who cannot see what is happening on their own server cannot investigate an incident
   * on it. Set false and admins are bound by membership like everyone else — rooms they belong to only.
   * Room reads are always allowed for the admin; this flag is specifically about other people's DMs. Every
   * peek is logged either way (`msg: "admin_peek"`).
   */
  ADMIN_PEEK_DMS: z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => value === undefined || value === "true" || value === "1"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
});

export type Config = z.infer<typeof EnvSchema>;

/** Parse configuration from an environment object (defaults to `process.env`). Throws with field-level detail. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`invalid configuration:\n${issues}`);
  }
  const config = parsed.data;
  if (config.NODE_ENV === "production" && config.ADMIN_TOKEN === undefined) {
    throw new Error("invalid configuration:\n  ADMIN_TOKEN is required when NODE_ENV=production");
  }
  if (config.NODE_ENV === "production" && config.SESSION_SECRET === undefined) {
    throw new Error("invalid configuration:\n  SESSION_SECRET is required when NODE_ENV=production");
  }
  // Unset means "secure in production, plain on http dev"; an explicit value always wins.
  if (config.COOKIE_SECURE === undefined) config.COOKIE_SECURE = config.NODE_ENV === "production";
  return config;
}

/** The gated tool names from `APPROVAL_REQUIRED_TOOLS`, trimmed and de-duplicated. */
export function approvalRequiredTools(config: Config): string[] {
  return [...new Set(config.APPROVAL_REQUIRED_TOOLS.split(",").map((name) => name.trim()).filter((name) => name !== ""))];
}
