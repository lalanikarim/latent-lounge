// Phase 7.5 spike instrument: measures the load behaviour of a running Latent Lounge server.
//
//   node scripts/spike-load.mjs --base http://127.0.0.1:8797 --clients 20 --messages 400
//
// It signs up guests, puts them in one room, then posts concurrently and reports latency
// percentiles plus throughput. With --subscribers it additionally holds SSE connections open to
// measure fan-out cost against the same write load.
const args = parseArgs(process.argv.slice(2));
const BASE = args.base ?? "http://127.0.0.1:8797";
const CLIENTS = Number(args.clients ?? 10);
const MESSAGES = Number(args.messages ?? 200);
const SUBSCRIBERS = Number(args.subscribers ?? 0);
const PAYLOAD = "s".repeat(Number(args.payload ?? 200));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    out[key] = value;
  }
  return out;
}

async function call(path, { method = "GET", body, cookie, admin } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  if (admin) headers.authorization = `Bearer ${admin}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return text === "" ? {} : JSON.parse(text);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[index];
}

async function main() {
  const adminToken = process.env.SPIKE_ADMIN_TOKEN ?? "";
  const health = await call("/healthz");
  console.log(`target ${BASE} (latestMessageId=${health.latestMessageId}, agents=${health.agents})`);

  // One shared room, CLIENTS members.
  const organizer = await signIn(`organizer-${Date.now()}`);
  const room = (await call("/rooms", { method: "POST", body: { name: `spike-${Date.now().toString(36)}` }, cookie: organizer.cookie })).room;
  const members = [];
  for (let i = 0; i < CLIENTS; i += 1) {
    const member = await signIn(`spike-user-${i}-${Date.now().toString(36)}`);
    await call(`/rooms/${room.id}/join`, { method: "POST", cookie: member.cookie });
    members.push(member);
  }

  // Subscribers before the load, so their cost is part of what the writers compete with.
  const subscriberHandles = [];
  let eventsReceived = 0;
  for (let i = 0; i < SUBSCRIBERS; i += 1) {
    const member = members[i % members.length];
    subscriberHandles.push(await openStream(member.cookie, () => (eventsReceived += 1)));
  }

  // Warm up so the measured window is not paying for JIT or page-cache misses.
  for (let i = 0; i < 20; i += 1) {
    await call("/messages", { method: "POST", body: { conversationId: room.id, body: `warmup ${i}` }, cookie: members[i % members.length].cookie });
  }

  const latencies = [];
  const errors = new Map();
  let completed = 0;
  const startedAt = Date.now();

  async function worker(member, count) {
    for (let i = 0; i < count; i += 1) {
      const t0 = performance.now();
      try {
        await call("/messages", { method: "POST", body: { conversationId: room.id, body: `${PAYLOAD} #${i}` }, cookie: member.cookie });
        latencies.push(performance.now() - t0);
      } catch (error) {
        const key = String(error).slice(0, 120);
        errors.set(key, (errors.get(key) ?? 0) + 1);
      }
      completed += 1;
    }
  }

  const perWorker = Math.ceil(MESSAGES / CLIENTS);
  const heartbeat = setInterval(() => {
    process.stdout.write(`\r  ${completed}/${perWorker * CLIENTS} posted, ${Math.round((latencies.length / (Date.now() - startedAt)) * 1000)} msg/s   `);
  }, 500);

  await Promise.all(members.map((member) => worker(member, perWorker)));
  clearInterval(heartbeat);
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);

  console.log(`\n\nwrite path: ${latencies.length} messages, ${CLIENTS} concurrent clients, ${SUBSCRIBERS} SSE subscribers`);
  console.log(`  throughput : ${Math.round(latencies.length / elapsedSeconds)} msg/s over ${elapsedSeconds.toFixed(1)}s`);
  console.log(`  latency ms : p50=${percentile(latencies, 50).toFixed(1)} p95=${percentile(latencies, 95).toFixed(1)} p99=${percentile(latencies, 99).toFixed(1)} max=${percentile(latencies, 100).toFixed(1)}`);
  if (errors.size > 0) {
    console.log("  errors     :");
    for (const [key, count] of errors) console.log(`    ${count}× ${key}`);
  } else {
    console.log("  errors     : none (no SQLITE_BUSY surfaced as a failure)");
  }

  if (SUBSCRIBERS > 0) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const expected = latencies.length + 20;
    console.log(`  sse fan-out: ${eventsReceived} events delivered across ${SUBSCRIBERS} subscribers (≈${expected} published)`);
  }

  for (const handle of subscriberHandles) handle.abort();

  if (adminToken !== "") {
    const after = await call("/healthz");
    console.log(`\nserver after run: latestMessageId=${after.latestMessageId}, streams=${after.streams}`);
  }
}

async function signIn(displayName) {
  const result = await call("/sessions/guest", { method: "POST", body: { displayName } });
  return { cookie: `mc_session=${result.token}`, id: result.participant.id };
}

function openStream(cookie, onEvent) {
  const controller = new AbortController();
  (async () => {
    const res = await fetch(`${BASE}/stream?after=0`, { headers: { cookie }, signal: controller.signal }).catch(() => undefined);
    if (!res?.body) return;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      const text = new TextDecoder().decode(value);
      for (const frame of text.split("\n\n")) if (frame.startsWith("event: message") || frame.includes("\nevent: message")) onEvent();
    }
  })();
  return controller;
}

main().catch((error) => {
  console.error("\nspike-load failed:", error);
  process.exit(1);
});
