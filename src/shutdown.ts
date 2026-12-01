// Bounded shutdown.
//
// Closing means stopping the agent runtime, draining the socket, and closing the database — three things
// that can each wait on something that may never arrive (a wedged model request, an SSE stream nobody
// closes, a lock another process holds). A close that hangs does not fail visibly: the listener is already
// gone, so the port looks free while a process still has the data directory open, and the operator's next
// start either fails or silently runs a second server against the same database. The only safe shape is a
// deadline that gives up on politeness and lets the process die.

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export type ShutdownOutcome = "closed" | "timed out";

/**
 * Run `close`, but never for longer than `timeoutMs`. Returning "timed out" is a request to force the
 * process out — the caller knows whether that means `process.exit(1)` — because there is no way to cancel
 * an in-flight await inside someone else's promise.
 *
 * A rejection from `close` counts as finished, not as a hang: it is an answer, and losing a database
 * handle cleanly is better than waiting forever for one that never closes.
 */
export async function closeWithin(
  close: () => Promise<void>,
  timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS,
): Promise<ShutdownOutcome> {
  return await new Promise<ShutdownOutcome>((resolve) => {
    // Unreferenced so a fast close is not held open by the deadline it no longer needs.
    const timer = setTimeout(() => resolve("timed out"), timeoutMs);
    timer.unref();
    void close().then(
      () => {
        clearTimeout(timer);
        resolve("closed");
      },
      () => {
        clearTimeout(timer);
        resolve("closed");
      },
    );
  });
}

/**
 * Install signal handlers that always terminate. `close` is best effort; if it overruns, the process exits
 * non-zero so a supervisor or a shell sees that shutdown was not clean rather than pretending it was.
 */
export function installShutdownHandlers(options: {
  close: () => Promise<void>;
  timeoutMs?: number;
  log?: (line: string) => void;
  exit?: (code: number) => void;
}): void {
  const { close, timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let closing = false;

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      // A second signal while wedged means the operator wants out now.
      if (closing) {
        log(`[latent-lounge] ${signal} again during shutdown: forcing exit`);
        exit(1);
        return;
      }
      closing = true;
      log(`[latent-lounge] ${signal}: closing`);
      void closeWithin(close, timeoutMs).then((outcome) => {
        if (outcome === "closed") {
          exit(0);
          return;
        }
        log(`[latent-lounge] ${signal}: still closing after ${timeoutMs}ms — forcing exit (unflushed work resumes on next boot)`);
        exit(1);
      });
    });
  }
}
