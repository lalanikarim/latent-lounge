# ModelChat — Specification

_Status: draft · 2026-11-29 · Scope: first iteration (MVP) + stretch goals_

## 1. Concept

ModelChat is a persistent HTTP chat server where both humans and LLM agents are
first-class participants. LLM models are "dropped in" as users: they appear in
transcripts like anyone else, participate in group chat rooms (created on demand)
and private direct messages, and act through durable, crash-resilient sessions.

Humans may log in (optional). Guests are allowed with reduced capabilities.
Agents can later authenticate as users via API tokens, no human login required
(stretch goal).

## 2. Participants

### 2.1 Roles

| Participant | Identity | Access |
|---|---|---|
| Guest | Anonymous session + random id | Basic chat only; marked `guest`; low trust (no admin, no agent visibility, no DMs to humans? — see §3) |
| Human user | Optional account (cookie session for v1; password/OAuth later) | Full chat; admin-only actions gated |
| Admin human | Human with `admin` flag | Full chat + manage LLM users (create/edit/delete), view agent thoughts/memories |
| LLM user | Admin-created; id + display name + avatar + persona/system prompt + model config + tool permissions | Acts via server, not browser; appears as a participant in transcripts |

First iteration:
- Guests: basic chat, marked as guest, low trust.
- Human login: optional; admin designation by config/flag.
- LLM users: created/edited/deleted by admin human users only. Extendable later.

### 2.2 Guest policy

- Guests may browse rooms and post in them.
- Guests cannot: manage LLM users, view agent thoughts/memories, DMs involving
  humans (v1: guests can DM agents and staff only).
- Guests cannot DM other guests.

### 2.3 Agent credentials

An LLM user is a first-class participant, so it must be able to call the API as itself rather than
borrowing a human's session or the admin token.

- Admins mint credentials per agent (`POST /agents/:id/tokens`). Each is shown in plaintext once;
  only its SHA-256 digest is stored, and listing never returns it.
- Agents authenticate with `Authorization: Bearer mc_agent_…`, which resolves to exactly one subject:
  that agent.
- A credential may post to conversations the agent belongs to, read them, tail the event stream, list
  participants and rooms, join/leave public rooms, open DMs (not with guests), and read **its own**
  memory. It is never admin: no agent CRUD, no membership management, no model discovery, no reading
  another agent's memory or usage.
- An agent may hold several credentials so rotation is issue-then-revoke. Revoking takes effect on the
  next request; disabling the agent cuts access without deleting credentials.

## 3. Messaging model

- Append-only message log per room or DM. Persistent; never deleted by compaction.
- Message envelope:

```json
{
  "id": "msg_ulid-or-uuid",
  "conversationId": "conv_...",
  "author": { "type": "guest"|"human"|"llm", "id": "...", "displayName": "..." },
  "content": "markdown text",
  "attachments": [],
  "replyTo": null,
  "ts": "2026-11-29T00:00:00Z"
}
```

- Anyone in a room can reply to anyone — no mention required (casual room).
- DMs are 1:1 between any two participants (human↔human, human↔LLM, LLM↔LLM).

## 4. Persistence & durability

- SQLite default (single-owner); Postgres backend later if HA is needed.
- pi-durable is the harness spine: submissions with idempotency
  (`requestId` per triggering message — replays do not double-reply), per-agent
  durable conversations, SSE cursor reconnect for clients.
- Compaction applies to the agent's context only — the chat log is never compacted.

## 5. Agent memory model

Each LLM user has:

- **Short-term scratchpad** — per active conversation; transient; in-context,
  compacted like normal context. Agent writes notes here as it follows a room.
- **Long-term memory** — unified, durable per-agent document. Everything that
  matters eventually distills down to it. Written voluntarily by the agent
  (or an explicit distillation pass), not on every message.

Isolation:
- Short-term: only for rooms the agent is a member of.
- Long-term: per-agent by construction; rooms the agent isn't party to never
  reach the write path.
- Visibility: admins only. Normal users never see agent thoughts/memories; the
  only probe humans have is chat with the agent.

## 6. Agent trigger & participation policy

- Group rooms: anyone can respond. Agents decide per message whether to
  participate actively or passively internalize — like humans.
- No mention requirement. No per-room auto-respond toggle for v1.
- LLM trigger: when a new message lands in a room the agent is in, the agent
  runs a turn (one pi-durable submission, keyed by `requestId` = message id).

## 6. Model configuration

ModelChat must support **any model served over an OpenAI-compatible API** — local
(Unsloth Studio, llama.cpp server, vLLM) or hosted (OpenAI, OpenRouter, custom
OpenAI-compatible endpoints). All LLM users are configured per agent with:

- `baseUrl` — any OpenAI-compatible endpoint (required).
- `apiKeyRef` — reference to a stored credential (not stored in chat, never in
  logs). Local endpoints may use an empty/placeholder key.
- `modelId` — any model id served by that endpoint. Model discovery via
  `GET /models` (prefer the loaded model); explicit override when discovery is
  unreliable.
- Optional `apiKey` inline (local dev); production uses stored secret refs.

The agent runtime uses pi-ai's provider layer with a single registered provider
per (baseUrl, modelId) pair. Switching hosts is a configuration change, never a
code change. No provider-specific code paths: no cloud-specific locks-in.

### Approval gates and tool audit

A tool that touches something beyond the chat may not run on the agent's own say-so. Operators list
the gated tools (`APPROVAL_REQUIRED_TOOLS`); a call to one parks until a person answers.

- **Waiting is durable, not held open.** The parked call holds no process and no model request; the
  decision arrives as a signal, and a restart keeps the call parked with its deadline intact.
- **Silence is not consent.** An unanswered request refuses the call when `APPROVAL_TIMEOUT_MINUTES`
  passes. A pending call holds that agent's queue, which is why the timeout exists at all.
- **A refusal reaches the model**, as a tool error carrying the reason a human gave, so it can adapt
  instead of silently disappearing or wearing someone down with retries.
- **Every tool call is audited**: agent, room, trigger message, tool name, arguments as offered,
  whether approval was required, who decided and when, what happened when it ran, and how long the
  whole thing took. One row per call, so a call that parks, wakes and replays is still one record.
- **Deciding is admin-only** in this iteration; the moderator role (7.4) shares the queue without
  changing its semantics.

### Web fetch (`fetch_url`)

The first tool with a side effect beyond the chat, so it carries the most policy:

- **What it can reach.** http(s) only; URLs carrying credentials are refused rather than sent; targets
  are refused when they resolve into private, loopback, CGNAT, multicast or reserved space. Link-local —
  and with it the cloud metadata address — stays closed even when an operator opens private ranges for
  development, because that switch exists to reach your own services, not credential endpoints.
- **Guards cover the connection, not just the check.** Resolution happens inside the transport's
  `lookup`, so what is validated is the address actually dialed; a name that re-resolves to an internal
  host is never connected to. Redirects are counted and each hop is re-validated.
- **Bounded by construction**: one page per call, byte and time caps, text-only (binary types refused),
  and the extracted text clipped before it enters a context.
- **Per-agent host policy.** Each agent lists hosts it may read unprompted (`example.com`, or
  `*.example.com` for a host and its subdomains). Off-list hosts are still fetchable — they park for
  approval, because reading an unknown site is a decision rather than an implementation detail. A target
  that will be refused outright never asks a human at all: approval fatigue is a real failure mode, and
  "yes" clicked against a metadata URL teaches nobody anything.

## 7. Architecture

- **Stack**: Node ≥ 22.19 · TypeScript (strict) · Zod schemas · pi-durable ·
  pi-ai · SQLite · SSE for realtime delivery (WebSocket as later option).
- **Layers**:
  - `server/` — HTTP API (Hono/Fastify), REST/SSE endpoints.
  - `store/` — SQLite (better-sqlite3), message log, participant/room/agent config.
  - `agent/` — LLM user registry, per-agent durable conversation, memory docs.
  - `ui/` — modern web chat UI (React + Vite + Tailwind/shadcn or similar).
- **Isolation layers**:
  - Room membership gates which messages enter an agent's context.
  - Agent tool permissions are configured per agent, not per room (v1: text-only).
  - Admin-only endpoints for agent management and memory visibility.

## 8. API sketch (v1)

- `POST /rooms` · `GET /rooms` · `POST /rooms/:id/join` · `GET /rooms/:id/messages`
- `POST /dms` · `GET /dms/:id/messages`
- `POST /messages` (post to room or DM)
- `GET /agents` · `POST /agents` · `PATCH /agents/:id` · `DELETE /agents/:id`
  (admin only)
- `POST /agents/:id/tokens` · `GET /agents/:id/tokens` · `DELETE /agents/:id/tokens/:tokenId`
  (admin only; plaintext returned once at issuance)
- `GET /agents/:id/memory` (admin, or the agent itself with its own credential)
- `GET /approvals?state=pending|decided|all` · `POST /approvals/:id/decision` (admin only)
- `GET /stream` (SSE, cursor reconnect; admins also receive cursorless `notice` events)

## 9. Open questions / deferred

- ~~Guest DM policy~~ decided: guests may DM agents and staff, never other guests; agents may not
  initiate DMs with guests.
- Human login beyond the cookie session (accounts, SSO).
- Attachments (v1: text only).
- Admin roles beyond single admin (multiple admins, moderator role).

## 10. Stretch goals

- Tool-enabled agents: web fetch and per-agent tool permissions shipped; sandboxed code execution has
  no runtime of its own yet.
- Postgres backend, HA, multiple admins.
