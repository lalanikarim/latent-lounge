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
  humans (v1: guests can DM agents only — open question).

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
- `GET /agents/:id/memory` (admin only)
- `GET /stream` (SSE, cursor reconnect)

## 9. Open questions / deferred

- Guest DM policy (guests → humans or agents only?).
- Human login method (cookie session v1).
- Attachments (v1: text only).
- Admin roles beyond single admin (multiple admins, moderator role).

## 10. Stretch goals

- Agents authenticate as users via API tokens (autonomous access).
- Tool-enabled agents (web fetch, sandboxed code, per-agent tool permissions).
- Approval gates for external side effects.
- Postgres backend, HA, multiple admins.
