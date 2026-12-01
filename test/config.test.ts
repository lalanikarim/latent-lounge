import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("applies defaults for an empty environment", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      HOST: "127.0.0.1",
      PORT: 8787,
      DATA_DIR: "./data",
      LOG_LEVEL: "info",
      NODE_ENV: "development",
    });
    expect(config.ADMIN_TOKEN).toBeUndefined();
  });

  it("coerces numeric and enum values", () => {
    const config = loadConfig({ PORT: "9000", LOG_LEVEL: "debug", NODE_ENV: "test" });
    expect(config.PORT).toBe(9000);
    expect(config.LOG_LEVEL).toBe("debug");
    expect(config.NODE_ENV).toBe("test");
  });

  it("rejects an out-of-range port with a field-level message", () => {
    expect(() => loadConfig({ PORT: "70000" })).toThrow(/PORT/);
  });

  it("defaults the agent reply chain to two hops and accepts a tighter budget", () => {
    expect(loadConfig({}).AGENTS_MAX_REPLY_CHAIN).toBe(2);
    // Zero is meaningful, not an error: it means agents answer people and nothing else.
    expect(loadConfig({ AGENTS_MAX_REPLY_CHAIN: "0" }).AGENTS_MAX_REPLY_CHAIN).toBe(0);
    expect(() => loadConfig({ AGENTS_MAX_REPLY_CHAIN: "-1" })).toThrow(/AGENTS_MAX_REPLY_CHAIN/);
    expect(() => loadConfig({ AGENTS_MAX_REPLY_CHAIN: "500" })).toThrow(/AGENTS_MAX_REPLY_CHAIN/);
  });

  it("rejects a short admin token", () => {
    expect(() => loadConfig({ ADMIN_TOKEN: "too-short" })).toThrow(/ADMIN_TOKEN/);
  });

  it("requires an admin token and a session secret in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/ADMIN_TOKEN is required/);
    expect(() => loadConfig({ NODE_ENV: "production", ADMIN_TOKEN: "a-long-enough-secret" })).toThrow(
      /SESSION_SECRET is required/,
    );
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        ADMIN_TOKEN: "a-long-enough-secret",
        SESSION_SECRET: "another-long-enough-secret",
      }),
    ).not.toThrow();
  });
});

describe("pinned dependency", () => {
  it("loads the pinned pi-durable package surface", async () => {
    const durable = await import("@earendil-works/pi-durable");
    expect(typeof durable.Harness.open).toBe("function");
    expect(typeof durable.MemoryStorage).toBe("function");
    expect(typeof durable.createRegistry).toBe("function");
  });
});
