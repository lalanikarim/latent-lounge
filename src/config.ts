// Process configuration, validated at startup. Every field has an explicit default so a
// missing environment never produces `undefined` downstream.
import { z } from "zod";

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
  return config;
}
