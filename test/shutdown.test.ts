// Shutdown has one requirement above politeness: it always terminates. These tests pin the deadline itself,
// plus the promise that a wedge is reported as unclean rather than exiting 0 and looking fine.
import { describe, expect, it, vi } from "vitest";
import { closeWithin, installShutdownHandlers } from "../src/shutdown.ts";

const neverResolving = (): Promise<void> => new Promise<void>(() => {});
const soon = (ms = 5): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("closeWithin", () => {
  it("reports closed when close finishes in time", async () => {
    expect(await closeWithin(() => soon(), 1_000)).toBe("closed");
  });

  it("treats a failing close as finished rather than waiting forever", async () => {
    // A database handle that refuses to close cleanly is an answer, not a reason to hang.
    const boom = async (): Promise<void> => {
      throw new Error("database is locked");
    };
    expect(await closeWithin(boom, 1_000)).toBe("closed");
  });

  it("gives up on a close that never finishes", async () => {
    const started = Date.now();
    expect(await closeWithin(neverResolving, 40)).toBe("timed out");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not keep the process alive while waiting on a fast close", async () => {
    // If the deadline were referenced, this module's test process would linger for its full length.
    const pending = closeWithin(() => soon(), 30_000);
    expect(await pending).toBe("closed");
  });
});

describe("shutdown handlers", () => {
  type Handlers = { exits: number[]; logs: string[] };

  /** Install, exercise, then remove exactly the listeners this call added. */
  async function withHandlers(
    options: { close: () => Promise<void>; timeoutMs?: number },
    exercise: (
      send: (signal: "SIGINT" | "SIGTERM") => void,
      state: { exits: number[]; logs: string[] },
    ) => Promise<void>,
  ): Promise<Handlers> {
    const exits: number[] = [];
    const logs: string[] = [];
    const before = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
    installShutdownHandlers({ ...options, log: (line) => logs.push(line), exit: (code) => void exits.push(code) });
    const send = (signal: "SIGINT" | "SIGTERM"): void => {
      (process as unknown as { emit(event: string): boolean }).emit(signal);
    };
    try {
      await exercise(send, { exits, logs });
    } finally {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const count = signal === "SIGINT" ? before.SIGINT : before.SIGTERM;
        for (const extra of process.listeners(signal).slice(count)) {
          process.removeListener(signal, extra);
        }
      }
    }
    return { exits, logs };
  }

  it("exits zero after a clean close", async () => {
    const { exits, logs } = await withHandlers({ close: () => soon(), timeoutMs: 1_000 }, async (send) => {
      send("SIGTERM");
      await soon(30);
    });
    expect(exits).toEqual([0]);
    expect(logs.join("\n")).toContain("closing");
  });

  it("exits non-zero when the close wedges, and says why", async () => {
    const { exits, logs } = await withHandlers({ close: neverResolving, timeoutMs: 30 }, async (send) => {
      send("SIGTERM");
      await soon(120);
    });
    expect(exits).toEqual([1]);
    expect(logs.join("\n")).toContain("forcing exit");
  });

  it("takes any second signal as an order to leave immediately", async () => {
    const { exits, logs } = await withHandlers(
      { close: neverResolving, timeoutMs: 5_000 },
      async (send, state) => {
        send("SIGTERM");
        await soon(5);
        send("SIGINT");
        // Decided on the spot, five seconds before the deadline would have got there.
        expect(state.exits).toEqual([1]);
      },
    );
    expect(exits).toEqual([1]);
    expect(logs.join("\n")).toContain("again during shutdown");
  });

  it("closes exactly once however many signals arrive", async () => {
    const close = vi.fn(neverResolving);
    await withHandlers({ close, timeoutMs: 5_000 }, async (send) => {
      send("SIGTERM");
      await soon(5);
      send("SIGINT"); // force exit; the point is that close was not started a second time
      expect(close).toHaveBeenCalledTimes(1);
    });
  });
});
