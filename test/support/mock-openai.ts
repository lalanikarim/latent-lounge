// A scripted OpenAI-compatible chat-completions endpoint for tests. It speaks the SSE chunk
// format so pi-ai exercises its real client stack against Latent Lounge's provider registration.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A scripted assistant turn: text, a tool call, or both. */
export type MockToolCall = { id: string; name: string; arguments: Record<string, unknown> };

export type MockCompletion = {
  content?: string;
  /** Emitted as OpenAI-style streaming `tool_calls` deltas with a `tool_calls` finish reason. */
  toolCalls?: MockToolCall[];
  delayMs?: number;
  status?: number;
};

export type MockOpenAI = {
  baseUrl: string;
  /** Chat completion requests received, in order. */
  requests: { body: Record<string, unknown>; headers: Record<string, string | undefined> }[];
  /** Queue one scripted reply (FIFO). Falls back to the default reply when empty. */
  enqueue(reply: MockCompletion): void;
  /** When on, requests with no queued reply fail with 500 instead of using the default reply. */
  failWhenEmpty(on: boolean): void;
  close(): Promise<void>;
};

export async function startMockOpenAI(defaultReply = "hello from the model"): Promise<MockOpenAI> {
  const requests: MockOpenAI["requests"] = [];
  const queue: MockCompletion[] = [];
  let failWhenEmpty = false;

  const server: Server = createServer((req, res) => {
    if (!req.url?.endsWith("/chat/completions") || req.method !== "POST") {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "test-model", loaded: true }, { id: "other-model" }] }));
        return;
      }
      res.writeHead(404).end();
      return;
    }

    let raw = "";
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      requests.push({
        body: JSON.parse(raw) as Record<string, unknown>,
        headers: { authorization: req.headers.authorization },
      });

      const next = queue.shift() ?? (failWhenEmpty ? { status: 500 } : { content: defaultReply });
      const respond = (): void => {
        if (next.status && next.status >= 400) {
          res.writeHead(next.status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "mock failure" } }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const model = String((JSON.parse(raw) as { model?: string }).model ?? "test-model");
        const chunk = (delta: unknown, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests.length}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;

        res.write(chunk({ role: "assistant" }, null));
        if (next.content) res.write(chunk({ content: next.content }, null));
        // Tool calls stream as per-index deltas; arguments arrive as a JSON string.
        for (const [index, call] of (next.toolCalls ?? []).entries()) {
          res.write(
            chunk(
              {
                tool_calls: [
                  { index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } },
                ],
              },
              null,
            ),
          );
        }
        res.write(chunk({}, next.toolCalls?.length ? "tool_calls" : "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
      };

      if (next.delayMs) setTimeout(respond, next.delayMs);
      else respond();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    enqueue: (reply) => queue.push(reply),
    failWhenEmpty: (on) => {
      failWhenEmpty = on;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
