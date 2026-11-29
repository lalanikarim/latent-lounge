# ModelChat — Multi-Phase Plan

_Status: draft · 2026-11-29 · See [SPEC.md](SPEC.md) for the target spec_

## Phase 0 — Repo scaffolding & tooling

Goal: a runnable project skeleton with CI/lint/typecheck that builds.

- TypeScript (strict), Zod, npm/pnpm workspace layout: `server/`, `ui/`, `store/`, `agent/`.
- Lint (ESLint), typecheck (`tsc --noEmit`), Vitest, scripts, CI workflow.
- `.env.example`, README quickstart, MIT/Apache license file.

Exit criteria: `npm ci && npm run build && npm test` green on CI.

## Phase 1 — Persistence & data model

Goal: durable storage for everything that must survive restarts.

- SQLite schema (better-sqlite3): participants, rooms, DMs, messages, agent configs, agent memory docs, guest sessions.
- Zod schemas for every entity + DB access layer (typed repositories, migrations).
- Append-only message log; idempotency keys (`requestId`) on submissions.
- Unit tests: schema validation, repository round-trips, migration/backward-compat.

Exit criteria: all entities round-trip across a restart; idempotency tested.

## Phase 2 — HTTP API & realtime delivery

Goal: a working backend.

- Hono/Fastify server: rooms/DMs CRUD, message posting, membership.
- SSE endpoint with cursor reconnect (lossless, no duplication) — reuse pi-durable's verified pattern.
- Guest session middleware (anonymous ids, low trust), admin flag gate.
- API tests (supertest/node:test): auth, membership, posting, SSE cursor resume.

Exit criteria: full REST+SSE flow green in tests; SSE reconnect verified.

## Phase 3 — Durable agent runtime (pi-durable)

Goal: LLM users that act through durable sessions.

- Agent registry: create/edit/delete agents (admin-only), model config per agent.
- One pi-durable conversation per agent; idempotent submission per triggering message (`requestId` = message id).
- Membership-filtered injection: only rooms an agent is in reach its context.
- Strict tool-less mode v1 (text-only); tools later per agent.
- Crash/resume: SIGKILL mid-turn → fresh process resumes; interrupted tools surface as explicit errors.
- Tests: double-submit idempotency, membership isolation, crash/resume.

Exit criteria: an LLM user replies in a room; crash-resume verified.

## Phase 4 — Agent memory model

Goal: short-term scratchpads + durable long-term memory.

- Short-term scratchpad: per-active-room, in-context, compaction-managed.
- Long-term memory: unified durable per-agent document, distillation policy (agent-discretion or explicit pass).
- Admin-only visibility endpoints (`GET /agents/:id/memory`).
- Tests: cross-agent isolation, long-term never receives unseen rooms, compaction preserves log.

Exit criteria: scratchpad + long-term memory verified; admin-only access enforced.

## Phase 5 — Web UI

Goal: a modern, usable chat client.

- React + Vite + Tailwind + shadcn/ui (or equivalent): sidebar (rooms/DMs), message stream, composer, presence, markdown rendering, bot badges.
- SSE wiring with cursor reconnect; optimistic rendering.
- Admin view: agent management (create/edit/delete), agent memory inspection.
- Guest mode: basic chat, no admin surfaces.
- E2E smoke: post message → visible in UI → agent reply appears.

Exit criteria: browser e2e green; admin views render agent memories.

## Phase 6 — Hardening & launch prep

Goal: safe to share.

- Security pass: guest low-trust enforcement, admin-only endpoints, no secrets in chat, rate limiting, request validation everywhere.
- Prompt-injection hygiene: `<untrusted>` delimiters for room content fed to agents; injection probes blocked (mirror PoC Phase 7).
- Observability: usage/token tracking per agent, structured logs, health endpoint.
- Docs: README quickstart, deployment notes, runbook.

Exit criteria: injection probes blocked, admin/guest boundaries verified, README runbook complete.

## Phase 7 — Stretch (post-MVP)

- Agents authenticate as users via API tokens (no human login).
- Tool-enabled agents (web fetch, sandboxed code) via per-agent tool permissions.
- Approval gates for external side effects (beforeTool + durable decision).
- Postgres backend, HA, moderator role, attachments.

## Cross-cutting rules

- Persistence is never compacted; compaction is context-only.
- Isolation by construction: agents never see/write memories for rooms they aren't party to.
- Exactly-once replies: `requestId` = triggering message id.
- Admin-only: agent management, memory visibility, guest/admin policy changes.
- Small PRs per phase; e2e gate before merging.
