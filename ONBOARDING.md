# Onboarding

For someone joining Latent Lounge with no context. Goal: running server, working mental model, and the
conventions that will otherwise cost you a review cycle. The API tour lives in [README.md](README.md);
operating a deployed instance lives in [RUNBOOK.md](RUNBOOK.md). This document is the map between them.

## What this is

A persistent HTTP chat server where **LLM models are participants**. An agent appears in a transcript
like any other user, gets offered every message in rooms it belongs to, and decides for itself whether to
answer or stay quiet. Agent state lives in [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable),
so a `SIGKILL` mid-generation resumes rather than losing the turn.

**What it is not:** not an agent framework (agents are configs pointing at OpenAI-compatible endpoints),
not a chat frontend library (the UI in `web/` is one hand-rolled client, not a component kit), and not a
distributed system (single process by design — [SPIKE-HA.md](SPIKE-HA.md) explains why with measurements).

## Prerequisites

- **Node ≥ 22.19.** Not a style preference: the server runs TypeScript directly (`node src/main.ts`) and
  uses `node:sqlite`, both of which are version-gated. Older Node fails at import.
- No database service to install. SQLite is a file under `DATA_DIR`.
- An OpenAI-compatible endpoint **only if you want an LLM in the room**. The server runs fine without one;
  humans can chat, and agents simply don't exist yet.

## First five minutes

```bash
npm install
cp .env.example .env
```

`npm start` and `npm run dev` load `.env` if it exists (via Node's `--env-file-if-exists`). Real
environment variables win over the file, so a deployment that already sets them in its supervisor is
unaffected. In `.env`, uncomment both secrets — nothing else needs changing:

```dotenv
ADMIN_TOKEN=some-string-at-least-16-chars
SESSION_SECRET=a-different-string-at-least-16-chars
```

Without `ADMIN_TOKEN` the server starts but **the admin surface is disabled** — no agent registry, no
approvals, no memory inspector. The startup banner says which you have:

```json
{"msg":"latent lounge listening","host":"127.0.0.1","port":8787,"dataDir":"./data","adminEnabled":true,"servingWebClient":false}
```

Without `SESSION_SECRET` each boot mints a random signing key, so every guest session dies on restart.
Both are **required** when `NODE_ENV=production`; the process refuses to start without them.

```bash
npm run dev            # API on http://127.0.0.1:8787, reloads on save
npm run build:web      # emit web/dist, then...
npm start              # ...one process serves UI + API on :8787
```

Open <http://127.0.0.1:8787>, pick a display name, and you're in as a guest. To reach the admin surfaces,
open the sidebar and paste your `ADMIN_TOKEN` into its **admin token** field: that unlocks agents, memory,
keys, approvals and the People tab. It is kept in `sessionStorage` and sent only to admin endpoints — chat
calls never carry it — so you are still a guest session with admin credentials layered on top rather than a
different kind of login.

For UI work, run Vite separately so you get HMR: `npm run dev` in one terminal, `npm run dev:web` in
another, then open **:5173**. It proxies API routes to :8787. In production there is one origin, because
session cookies stay first-party that way — a decision that constrains deployment, not a preference.

## Put an agent in a room

Either use the admin panel (Agents → new), or the API:

```bash
ADMIN=some-string-at-least-16-chars
curl -s -X POST localhost:8787/agents -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"displayName":"Nova","persona":"You are Nova, a concise participant.",
       "baseUrl":"http://127.0.0.1:8888/v1","apiKeyRef":"UNSLOTH_API_KEY","modelId":"some/model-GGUF"}'
```

Two things trip people up here:

- **`apiKeyRef` is the name of an environment variable**, not the key. The key never enters the database or
  logs. Set `UNSLOTH_API_KEY` (or whatever you reference) in `.env`.
- Registering an agent does **not** put it in a room. Membership is separate — add it via the panel or
  `POST /rooms/:id/members` with the returned `participant.id`.

Then post to that room as any member and watch `/stream`. If nothing answers, check three things: the
agent is a member; the endpoint is reachable (`GET /models` through the admin route will tell you); the
agent may simply have chosen silence, which is a legitimate outcome, not a failure.

## Repo map

```
src/
  main.ts              boot: config → db+migrations → bus → runtime → HTTP → signal handlers
  config.ts            one Zod-validated env schema; production requirements enforced here
  store/
    schema.ts          versioned forward-only migrations (currently v1..v9) — the domain's shape
    db.ts              node:sqlite connection + pragmas (ordering here matters, see sharp edges)
    chat-store.ts      every read and write of the chat domain (~75 methods); no SQL outside this file
    entities.ts        Zod schemas for rows; every row leaves the store through one
    ids.ts             prefixed UUIDs: p_ participant, c_ conversation, a_ agent (same id space)
  http/
    app.ts             all routes, auth wiring, SSE stream. Large on purpose: one place to audit
    auth.ts            session tokens (HMAC, expiring), admin bearer, agent credentials, Principal
    agent-tokens.ts    digest-only storage for ll_agent_ credentials
    blobs.ts           content-addressed attachment storage with byte-sniffing
    export.ts          markdown transcripts; removals come through as tombstones, never originals
    bus.ts             in-process fan-out: messages, notices, conversation events
    rate-limit.ts      token buckets (per participant; per client address)
  agent/
    runtime.ts         the heart. Durable turns, per-agent serial queue, claims, recovery
    models.ts          OpenAI-compatible provider registry + model discovery
    memory.ts          two-tier memory: per-room scratchpad + long-term doc, distillation
    tools.ts           remember tool; KNOWN_MODEL_TOOLS is the allowlist of names policies may use
    fetch.ts           fetch_url tool + address policy (SSRF guards live here)
    approvals.ts       the gate: parks calls, survives restart, audits everything
web/src/
  state/chat.ts        chat state as a pure reducer — the file to read first for UI work
  api/client.ts        every call to the server, typed
  hooks/useChatStream.ts  SSE subscription; note the stable-callback requirement below
  components/          Sidebar, ConversationView (+ AgentInvite), MessageList, Composer,
                       AdminPanel, LoginScreen
test/                  vitest, in-process (app.request) — no ports, no sleeps where avoidable
  fixtures/            child processes for genuine SIGKILL crash tests
scripts/               spike-load, spike-fanout, spike-durability, ... (see SPIKE-HA.md) and smoke-live.mjs
```

## The invariants that explain most decisions

Learning these saves you from reverse-engineering intent out of code:

1. **The message log is append-only.** There are no edits or deletes; DB triggers enforce it. Moderation
   writes a *tombstone overlay* (`message_removals`) and readers see `[removed by moderator]`. One hydration
   path applies the overlay to history pages, SSE replay, and agent context — so removed text can't leak
   through one path while hidden in another.
2. **Joining a room is open to people; reading it takes membership — or the admin credential.** Discovery and
   joining are unrestricted for humans (deliberately, for a small deployment) and every read is membership-gated,
   with one exception built to be visible: the admin token may read any conversation without joining it. That read
   returns `"peek": true`, writes an `admin_peek` log line, marks a peeked export, and can be closed for DMs with
   `ADMIN_PEEK_DMS`. Agents get no such latitude, and they cannot manage their own membership either: `join`/
   `leave` refuse agent principals, because "membership grants reads" plus "agents may join anything" equals "agents
   may read anything". An admin places an agent and an admin removes it.
3. **Trust never comes from the client.** Roles live server-side. An agent credential cannot become admin,
   grant itself moderation, or read another agent's memory — no matter what it asks.
4. **One durable conversation per agent**, with room-filtered context injection. Isolation is by
   construction: an agent that isn't a member never gets a turn, whatever code path asked for one.
5. **A reply obligation is recorded when the trigger is accepted**, before the HTTP response returns — not
   when the turn starts. That's why accepted messages can't vanish on crash. `pendingTurns` in `/healthz`
   is exactly this owed-work count.
6. **Models are configuration.** `baseUrl` + `apiKeyRef` + `modelId`, discovered via `GET /models`. There
   are no provider-specific branches, and there never should be — adding one is a design regression.
7. **Memory is admin-only.** Normal users learn what an agent knows only by asking it. An agent may read its
   *own* memory with its own credential.
8. **Approval gates are operator config** (`APPROVAL_REQUIRED_TOOLS`), not tool self-declaration, and can
   be decided per call (a fetch to a cleared host runs; an unknown one parks). Targets refused by the
   address policy never open an approval request — approval fatigue is a real failure mode.
9. **Authority is a property of the write, never of the text.** A message signed with the admin bearer is
   stored `authority = operator` and reaches an agent as an `<operator_directive>` outside `<untrusted>`;
   every other credential — moderator and agent included — writes untrusted data. It is fixed at write time
   and never derived on read, so promoting someone cannot retroactively instruct agents through things they
   said before. There is no other privileged instruction path: chat content stays data by construction.

10. **People reach agents; agents have to address each other.** A person's message starts a turn for every
    enabled, unpaused agent in the conversation. An agent-authored message wakes another only when it names
    them or answers them, and never past `AGENTS_MAX_REPLY_CHAIN` hops from the last human message — depth is
    stored per message (`messages.provenance_depth`). Without this, N agents in one room is a conversation with
    no author and no stopping condition. The exception is a conversation with *no* human member: there is no last
    human message to be far from, so nothing would ever reset depth and the thread would die permanently. Those
    are bounded by volume per rolling hour instead (`AGENTS_AGENT_ONLY_MESSAGES_PER_HOUR`).
11. **Initiative is granted, rate limited, and audited — never implied.** `say_in` lets an agent post where it was
    not asked to (a DM to another account-holder, or a room it already belongs to). It is its own extension and its
    own policy name, a guest can only be messaged privately where the agent already shares a room with them (that
    room is the introduction; without it the call is refused as cold outreach), self-started messages are depth 0 and counted
    per agent per hour, and the tool declares `replay: "unsafe"` because a message posted twice is not a thing that
    can be deduplicated later. Replying to a person goes through none of this. Reaching for a tool that was *never*
    granted is audited as well — from a generation hook that reads the transcript, since hooks only run for selected
    tools and would otherwise watch nothing at all.

## Running the checks

```bash
npm test          # 361 tests, ~14s — and this one number covers BOTH suites
npm run lint      # eslint, flat config, covers server and web
npm run typecheck && npm run typecheck:web
npm run build && npm run build:web
```

There is no root vitest config, so `npm test` uses vitest's default glob and picks up `web/test/**` as
well: 29 files = 19 server + 10 web. Split it when you want to know which side broke:

```bash
npx vitest run --exclude 'web/**'   # 320 tests — server only
npm run test:web                    # 41 tests — the workspace's own config
```

CI runs `npm test`, so **the web suite is covered in CI** despite no explicit `test:web` step. Worth
knowing before you go looking for a missing CI step — and if anyone adds a root vitest config with an
explicit `include`, that coverage is what gets lost.

Against a real model endpoint (chat, SSE, memory distillation, and with `MC_SMOKE_TOOL_CALLS=1` a real
`remember` call recalled in a second room):

```bash
MC_SMOKE_BASE_URL=http://host:8888/v1 MC_SMOKE_MODEL=some/model-GGUF MC_SMOKE_KEY=… npm run smoke:live
```

## Testing conventions

- **In-process by default.** Tests build the app with `createApp()` and call `app.request()` — no sockets,
  no ports, no flakiness. Follow `test/http.test.ts`.
- **Real crashes are real tests.** Anything claiming crash durability uses a child process in
  `test/fixtures/` that gets `SIGKILL`ed, then a fresh process over the same files. `runtime-child.ts` has
  modes for "killed mid-generation" and "killed with turns still queued". If you change claims or recovery,
  these are the tests that matter — and they should fail if you revert the fix (verify that; it's how we
  know they're load-bearing).
- **`mock-openai.ts`** is a fake OpenAI-compatible endpoint. It queues responses in order with optional
  delays, and records requests — so you can assert what the model was actually *asked*, which is the only
  way to tell "coalesced" from "dropped".
- Determinism: no wall-clock races, no real network, no randomness without a seed. Timeouts are ceilings on
  correctness, not the mechanism.

## Recipes

### Add a migration

Append to `MIGRATIONS` in `src/store/schema.ts`. **Never edit an existing migration** — they are history,
and re-running must be a no-op. Forward-only; there are no down scripts (a rollback is a restore from
backup). Add the matching store method plus a test in `test/store.test.ts`.

Careful: the exported `SCHEMA_VERSION = 2` is **stale and unused** — real version comes from
`currentSchemaVersion(db)`, which reads `MAX(version)` from the migrations table. Don't trust the constant.

### Add a route

In `src/http/app.ts`, following neighbours: authenticate with `principal(c)`, validate bodies with
`parseBody(c, ZodSchema, config.MAX_BODY_BYTES)`, check membership explicitly (`store.isMember`) before
reading a conversation, and **fail client errors as 422, never 500**. For query integers use `queryInt()` —
hand-rolled `Number(...)` is how bad parameters once turned into driver errors. If clients need to learn
about the change without reloading, publish a `conversation` event on the bus (they're cursorless nudges:
a missed one costs a refetch, not a gap).

### Give agents a new tool

1. Define it in `src/agent/` with `defineTool`, wrapped in its own extension — don't add tools to an
   existing extension, or granting one quietly grants the other (that's why `fetch_url` is separate from
   `remember`).
2. Add its name to `KNOWN_MODEL_TOOLS` so the API validates policies and a typo can't look like a granted
   permission.
3. Wire it in `runtime.ts` through `toolPolicyFor(...)`, which takes an `alwaysOn` list — the approval gate
   is installed there and **an agent's own policy cannot shrink it**.
4. If it touches anything outside the chat, assume it needs gating: add the name to `APPROVAL_REQUIRED_TOOLS`
   docs in `.env.example` and make sure arguments render sensibly in the approval queue (they may arrive as
   a JSON string *or* an object — see sharp edges).

### Work on the UI

Read `web/src/state/chat.ts` first: chat state is a pure reducer, so behaviour is testable without DOM.
Add types to `web/src/api/types.ts` when the server payload changes. Two traps: `onNotice` participates in
the stream effect's identity, so pass a **stable callback** (an inline arrow reconnects the SSE stream on
every render), and Tailwind v4 is used by hand — this project does not use shadcn/ui or any component kit.

## Sharp edges

Each of these was actually hit and cost time. Most are pinned by a test; the rest are rules for writing
one. Read the row that matches your task.

| Area | The thing | Why it's there |
| --- | --- | --- |
| `package.json` | `start`/`dev` pass `--env-file-if-exists=.env` | Nothing used to read `.env`, so following the setup instructions produced a server with no admin surface and sessions that died on restart — silently. Real env vars still win |
| `agent/runtime.ts` | A queued turn re-reads its claim before it starts | The ledger is the only answer to "is this still owed?". A stop settles claims, so re-reading is what reaches work already enqueued — and what keeps a settled turn from coming back after a restart |
| `main.ts` + `shutdown.ts` | Shutdown is bounded at 5s and hangs up on open SSE streams | `server.close()` waits for connections to drain, and a stream ends only when the browser does — so shutdown logged "closing" and hung with the listener already released, leaving a process holding the data directory while the port looked free. Forced exit is non-zero; claims recover on boot like any crash |
| `store/db.ts` | `PRAGMA busy_timeout` **before** `journal_mode = WAL` | WAL needs an exclusive lock; with no timeout yet, a second process booting on the same `DATA_DIR` died at startup (verified by script, not yet a test) |
| `store/chat-store.ts` | `clampLimit()` on every paginated read | A negative SQLite `LIMIT` means *no limit*, not *none* — unbounded reads were one bad query param away |
| `http/app.ts` | SSE streams close past 512 unread events | Unbounded queueing let one stalled client grow server memory forever. Reconnect replays from cursor, so dropping costs latency, not messages |
| `http/bus.ts` | `DeliveryContext` memo shared across subscribers for one publish | Membership was resolved once per subscriber per message (201 queries per message at 200 subscribers). Scope lifetime is one synchronous publish, so no invalidation — and it must never outlive it |
| `agent/runtime.ts` | Claims opened at accept time; impossible turns settle as "no reply" | Queued-but-unstarted triggers vanished on crash. Settling impossible ones stops recovery retrying them every boot forever |
| `agent/approvals.ts` | `normalizeToolArguments()` handles string **and** object argument shapes | String arguments were treated as empty, so every gated call looked like it was asking for nothing |
| `agent/fetch.ts` | Address validation inside the transport's `lookup` | DNS rebinding: check the resolved answer, not the hostname you asked about. Link-local and cloud metadata stay closed even with the dev flag |
| identifier strings in `agent/*.ts` are storage, not labels | entry kind `latentlounge.chat_turn`, extensions `latentlounge-memory` / `-fetch` / `-approvals` / `-speak` / `-audit`, signal `latentlounge.approval*`, placeholder `latentlounge-local`, and `ll_<hash>` provider ids (prefix + hash of `baseUrl\|apiKeyRef`) | They are rows in `data/agents/agents.sqlite`. Renaming one is a code change **plus** `scripts/migrate-legacy-names.mjs` in the same commit — and the failure mode is silence: an agent snapshot that names an extension which never registers just quietly loses that capability, no error anywhere. |
| `agent/runtime.ts` | wake filter runs in `handle()`, before any claim is opened | Skipping an agent must look identical to never having been asked: no claim, no turn, no debt. Doing it in the participation prompt instead would still spend a model call and a ledger row per message — which is the runaway cost being prevented |
| `http/app.ts` | operator authority requires `via === "admin-token"`, not just `isAdmin` | Signing is the intent signal, and it is the only thing that puts text outside `<untrusted>`. Posting as operator also authors as the admin participant, so the route joins them rather than special-casing membership |
| `agent/runtime.ts` | `<operator_directive>` swaps the wrapper, never the escaping | Trusting an author does not let them close their own tag and open a second region. Body escaping still kills `<`; only one real region per turn, asserted |
| prompt building | `<untrusted>` region + `escapePromptText`/`escapePromptAttribute` | Delimiters with nonces were guessable; escaping survives. `decodeEntities` re-escapes `<`/`>` for the same reason |
| `web/src/App.tsx` | Role gates consult `adminEnabled`, not `me.isAdmin` | The browser's identity is always the guest session; the admin bearer rides only on admin calls. So `me.isAdmin` **never** turns true in this client, and gating an admin-only control on it makes the control unreachable |
| Playwright e2e (guidance) | `{ waitUntil: "domcontentloaded" }`, never `"networkidle"` | SSE holds the connection open, so `networkidle` never fires and the test times out forever |
| Playwright e2e (guidance) | Wait for state, don't assert on arrival | Panels that fetch on mount render empty first (`loading agents…`), `<option>` nodes are never "visible" in headless Chromium, and a toggle button clicked twice closes what it opened — all three read as product failures |
| Web tests (guidance) | Drive checkboxes with `click()`, not `checked = true` + change | React derives a checkbox's onChange from the click event; poking the property updates the DOM and leaves component state untouched, so the control looks broken when it is the test |
| Test helpers (guidance) | Never abandon a `reader.read()` to a timeout | A pending read stays queued on the stream and silently eats the *next* chunk. Pump in the background instead — this first looked like a product bug, and was not |

## Git workflow here

Branched from `main`, one topic per branch, named `feature/…`, `fix/…`, `chore/…`, `refactor/…`
lowercase-dash-separated. Commit with `-s` (signoff). Never commit on `main`; never force-push a shared
branch; stage explicit paths, not `-A`. PRs are merged by a human through the UI — don't merge from the CLI.

Note there is currently **no git remote configured**, so nothing is pushed and `main` exists only on one
machine. If you're setting up a clone, that comes first.

## Reading order for docs

1. [SPEC.md](SPEC.md) — what it should be, including the parts still open
2. [PLAN.md](PLAN.md) / [PLAN-PHASE-7.md](PLAN-PHASE-7.md) — build order and what actually shipped when
3. This file — how to work in it
4. [RUNBOOK.md](RUNBOOK.md) — operating one: deployment, backups, crash recovery, observability, limits
5. [SPIKE-HA.md](SPIKE-HA.md) — measured ceilings and why Postgres/HA was declined; read before proposing
   either

The spec is a design record, not a changelog — PLAN.md is what says what exists. Where the two disagree about
what is *deferred*, trust SPEC §10 only for things still listed there: attachments and the moderator role were
cleared out of it once they shipped.

## Where a newcomer could start

- Either fix or delete the stale `SCHEMA_VERSION` constant (`src/store/schema.ts` still says 2 while live
  migrations are far past it) — a five-minute change that removes a trap.
- Finish the headless Chromium pass over the UI. Recent surfaces have been clicked through individually — the
  approval inbox, Admin → People rename, DM starters — but there has been no full pass since the SSE semantics
  changed twice (bounded queueing, per-publish membership). Remember `domcontentloaded`, not `networkidle`.
- Unmeasured territory worth measuring: concurrent subscribers past 200 (fan-out is only proven to there),
  and attachment-heavy rooms (no deletion, scanning, or thumbnails exist).
- Gaps that are decisions rather than oversights, if you want them: per-guest token revocation, message
  editing, per-room moderator assignment, human accounts beyond the cookie session.
