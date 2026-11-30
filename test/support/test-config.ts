// Configuration for HTTP tests: real defaults from loadConfig, so new fields never need to be
// mirrored here, with only the values a test cares about overridden.
import { loadConfig, type Config } from "../../src/config.ts";

export function testConfig(overrides: Record<string, string | undefined> = {}): Config {
  return loadConfig({
    HOST: "127.0.0.1",
    PORT: "0",
    DATA_DIR: "./data",
    LOG_LEVEL: "error",
    NODE_ENV: "test",
    ...overrides,
  });
}
