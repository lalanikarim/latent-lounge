// Entrypoint. Phase 0 only resolves configuration; the HTTP/SSE server lands in Phase 2 and
// the durable agent runtime in Phase 3.
import { loadConfig } from "./config.ts";

const config = loadConfig();

console.log(
  JSON.stringify({
    msg: "modelchat skeleton — no server yet (Phase 2)",
    host: config.HOST,
    port: config.PORT,
    dataDir: config.DATA_DIR,
    env: config.NODE_ENV,
  }),
);
