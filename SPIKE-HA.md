# Phase 7.5 — Postgres / HA spike: findings and go/no-go

**Verdict: NO-GO on Postgres and on multi-process HA today.** What limits Latent Lounge is not the database,
and moving to Postgres would cost the one component that cannot follow (pi-durable's storage backend has
no shared-server implementation) while buying capacity we are nowhere near needing. Five concrete fixes
stand between the current server and anything resembling a scale problem; four are cheap, one is a real
correctness bug found by this spike.

Everything below was measured on an 8-core/16 GB machine against the real server (`node src/main.ts`,
SQLite WAL, single process unless stated). Reproduce with the scripts in `scripts/` (each prints its own
numbers; see *Reproducing* at the end).

---

## 1. Where the ceiling actually is

### Write path (the chat log)

| Concurrent writers | Throughput | p50 | p99 |
| --- | --- | --- | --- |
| 1 | ~400 msg/s | 2.5 ms | 4.0 ms |
| 10 | ~3,970 msg/s | 2.3 ms | 4.8 ms |
| 40 | ~3,600–4,000 msg/s | 4.7 ms | 90–102 ms |
| 100 | ~3,970 msg/s | 8.3 ms | 109 ms |

Throughput plateaus around **3.5–4k messages/second** no matter how many clients push: that is the
single-writer plus fsync floor, not contention. The serial case (~400 msg/s) is a single writer paying a
WAL commit per message; concurrency gets group-commit coalescing, which is where the 10× comes from.
`busy_timeout = 5000` meant **no `SQLITE_BUSY` surfaced as a failed request** at any concurrency level
tested.

4k msg/s sustained is ~350 million messages/day. A deployment that reaches it is not this project's
deployment.

### Durability (is SQLite actually safe here?)

- **2,000 of 2,000 acknowledged writes survived `SIGKILL`** (`spike-durability.mjs`). Default
  `synchronous = FULL` with WAL; nothing acknowledged was lost and nothing needed recovery.
- Storage: **~2.5 KB per message on disk for a 240-byte body** (database + WAL before checkpoint), so a
  busy year of heavy chat is tens of gigabytes, not terabytes.
- Reads stay flat: 500-message page in **5.6 ms**, conversation list in **2.2 ms**, on a 2,000-message
  history.

### Fan-out — this is the real limit

SSE delivery cost scales with subscribers, and it is work done *inside the publish path*:

Baseline sweep, same server and writer count (12 writers × 400 messages), with the statement cache already
in place:

| Concurrent SSE subscribers | Write throughput | p99 write latency | Events delivered |
| --- | --- | --- | --- |
| 0 | 2,776 msg/s | 13 ms | — |
| 50 | 1,645 msg/s | 16 ms | 21,400 (all) |
| 150 | 833 msg/s | 26 ms | 64,200 (all) |

Subscribers cost roughly a halving of write throughput each time they triple. Nothing is *lost* — every
event was delivered — but writers pay for readers, which is the wrong coupling: chat posts should not care
how many people are watching.

**Fixing the membership lookup moved this the most** (`fix/sse-fanout-membership-scope`). Fan-out now asks
"who is in this conversation?" once per published message and hands the same set to every connection, via a
delivery scope whose lifetime is one synchronous publish — so it needs no invalidation, and a join or leave
simply applies to the next message. Measured on the instruments:

| Measurement | Before | After |
| --- | --- | --- |
| `isMember()` calls per published message (200 subscribers) | 201 | **1** |
| In-process fan-out, 200 subscribers × 400 messages | ~615 msg/s | **~1,215 msg/s (+98%)** |
| HTTP sweep, 50 subscribers | 1,645 msg/s, p99 16 ms | 1,889 msg/s, p99 13 ms (+15%) |
| HTTP sweep, 150 subscribers | 833 msg/s, p99 26 ms | 1,046 msg/s, p99 19 ms (+26%) |

Note the gap between the in-process and HTTP numbers. Removing the query work nearly doubled delivery when
nothing else was in the way; over HTTP it bought 15–26%, because what remains is per-subscriber encoding
and socket writing. Anyone quoting one number without saying which layer it was measured at is selling
something.

Two causes were behind the original cost:

1. **Membership was checked per subscriber per message.** Instrumenting the store showed exactly `N+1`
   `isMember()` calls per published message (200 subscribers → 201 calls). A CPU profile of a
   200-subscriber run put `isMember` at **31.6% of all CPU**, with `postMessage` at 10% and encoding plus
   enqueue at ~7%.
2. **Every store call compiled its SQL.** All 82 query sites called `db.prepare()` inline. Caching
   prepared statements (done in this phase) gave, in paired back-to-back runs:

   | Workload | Before | After | Change |
   | --- | --- | --- | --- |
   | 200 subscribers × 400 messages | 435/445/436 msg/s | 629/612/605 msg/s | **+40%** |
   | HTTP writes, 40 clients | 2,804 msg/s, p99 138 ms | 3,593 msg/s, p99 102 ms | **+28%, tail −26%** |
   | HTTP writes, 1 client | 381 msg/s | 402 msg/s | noise (fsync-bound) |

   Note the last row: statement caching does nothing for the serial write floor, because that floor is
   disk durability. Anyone claiming query compilation as a durability win is selling something.

**Stalled consumers were a live memory-exhaustion vector.** A subscriber that never read added **~10 MB of
heap over 6,000 events** and would keep growing — reachable by any client that opens a stream and stops
draining it. Fixed in this phase: the stream now watches its own queue depth and closes the connection once
512 events sit unread (`maxQueuedStreamEvents`, tested in `test/hardening.test.ts`). Dropping costs
latency, not messages, because an SSE client reconnects with its last id and replays from history.

---

## 2. What breaks if you just run two processes

The tempting HA story — "SQLite is a file, put it on a shared disk, scale out" — was tested directly
(`spike-two-process.mjs`, `spike-sequential-start.mjs`):

| Experiment | Result |
| --- | --- |
| Both processes boot at once on a fresh `DATA_DIR` | **Second process died**: `PRAGMA journal_mode = WAL` → `SQLITE_BUSY`, because the pragma ran before `busy_timeout` was set. A startup race, not a structural wall — but fatal and unhelpful. **Fixed in this phase**; simultaneous boot is now 2/2 across runs. |
| Boot one after the other | Both run fine; concurrent readers work |
| Under write load, start a third | Starts |
| 200 concurrent writes split across both processes | **200/200 accepted**, ids unique (the sequence lives in the database), no lock errors |
| Live SSE: post to A while subscribed to B | **0 of 25 events delivered.** The bus is in-process; nothing crosses. |
| History read from B after A writes | Visible — shared log, so a *reconnecting* client catches up by accident |
| Sessions minted on A used against B | **401 unless `SESSION_SECRET` is set explicitly** (otherwise each process signs with its own ephemeral key) |
| Rate limits | Per process. Two replicas double the effective budget; N replicas, N× the limit. |

So: shared-storage multi-process *sort of* works for storage and completely does not work for live
delivery, auth defaults, or rate limiting. Making it correct means sticky sessions plus a real pub/sub
layer (Redis or Postgres `LISTEN/NOTIFY`) — a new infrastructure dependency to solve a problem we do not
have yet, while still leaving the agent half unsolved (below).

## 3. The durable agent half is the actual blocker

pi-durable owns agent state, and it is where HA would have to be won. Findings:

- **Backends shipped: `memory`, `jsonl`, `indexeddb`, `sqlite` (node/cloudflare). No Postgres, no
  MySQL.** There is a clean `Storage` interface, so writing one is possible — but the contract is not
  trivial: atomic multi-batch commits, immutable conversation/entry creation, and **globally monotonic id
  minting that stays correct across reopen**. That is a serious component to build and own, and every
  Latent Lounge upgrade would depend on it staying compatible.
- **Two processes sharing one agent store**: no corruption, no duplicate replies — but the second process
  **never drains work it can see**. `pendingTurns` sat at 1 on the survivor while nothing ran for 25
  seconds (`spike-agent-ha.mjs`, `spike-failover.mjs`).
- **Restarting the same process does resume**: claimed turns completed after restart with **no duplicate
  replies**, so exactly-once holds for work that had been claimed.

Correct HA for agents needs single-owner semantics per agent — a lease/ownership protocol, or routing each
agent's turns to exactly one process. That is real distributed-systems work on top of an experimental
dependency (pi-durable 1.7.0), not a configuration change.

One consolation from the same experiment: sharing the store across processes caused **no corruption and no
duplicate replies**, so the durable format itself is not the thing that would break if someone tried this.

## 4. A correctness bug found by this spike (unrelated to HA, more important than HA)

`POST /messages` accepts a message and queues the agent turn **in memory**; the durable claim is taken
when the turn *starts* (`claimAgentReply` inside `runTurn`), not when the trigger is accepted. If the
process dies while triggers sit in that queue, they are gone with no trace:

- 4 triggers posted, slow replies, `SIGKILL` mid-flight: after restart **2 of 4 triggers never reached the
  model at all** (confirmed from the model's own request log — they were dropped, not coalesced into
  another turn).
- `/healthz` reported `pendingTurns: 0` afterwards, so nothing surfaces the loss.

This broke the SPEC §4 promise ("exactly-once agent replies", durable submissions) in a way that matters
to users — an agent silently ignoring someone after a deploy or crash — and it was invisible to monitoring.

**Fixed after the spike**, in `fix/accept-time-reply-claims`: the ledger row is opened when the trigger is
accepted, before the response returns, so recovery can re-drive everything the server agreed to. The same
instrument now reads 3 owed turns at the moment of the kill (was 1) and answers **4 of 4** after restart,
none twice. Two regression tests cover it — one asserting the obligation exists synchronously at accept,
one killing a child process with three turns still queued — and both fail against the previous behaviour.

One judgement call worth naming: a turn that *cannot* happen (agent left the room, agent deleted) is now
settled as "no reply" instead of being left owed. Leaving it open would look safer but means recovery
retries an impossible turn on every boot forever, and a permanently non-zero `pendingTurns` stops being a
signal anyone can act on.

## 5. Decision and sequencing

**Do not migrate to Postgres. Do not add replicas.** Both would be paid for now and useful later, and the
later is not in sight. Instead:

| Priority | Work | Why | Rough shape |
| --- | --- | --- | --- |
| ~~P0~~ | ~~Persist the reply claim at accept time~~ | Accepted messages vanished on crash; broke a documented guarantee | **Landed** in `fix/accept-time-reply-claims` — 4 of 4 triggers now survive a mid-queue `SIGKILL`, with tests that fail against the old behaviour |
| ~~P1~~ | ~~Bound SSE queueing per subscriber~~ | One client could grow server memory without limit | **Landed** — stream closes past 512 unread events, 2 tests |
| ~~P1~~ | ~~Fix the WAL startup race~~ | Second process died at boot with an opaque error | **Landed** — `busy_timeout` first plus bounded retry; simultaneous boot now 2/2 in 3 runs (was 1/2) |
| ~~P2~~ | ~~Resolve membership once per published message~~ | ~⅓ of fan-out CPU, our first scaling limit | **Landed** in `fix/sse-fanout-membership-scope` — 201 → 1 query per message, +98% delivery in-process, +26% end-to-end at 150 subscribers |
| done | Prepared-statement cache | +40% fan-out, +28% concurrent writes | Landed in this phase |

**Revisit Postgres/HA when any of these is true**, all of which are observable rather than speculative:

1. Sustained writes exceed ~2,000 msg/s (half the measured plateau) — today's ceiling has 5× headroom
   after the fixes above.
2. Concurrent SSE subscribers exceed ~1,000 even after per-message membership resolution.
3. A genuine availability requirement appears (e.g. "must survive node loss"), which forces the
   pi-durable ownership question — at that point the right move is a **single agent-owning process with
   stateless web tier replicas**, not a database swap, because the web tier scales fine and agents do not.
4. Data volume makes the single-file backup/restore operational story painful (currently: tens of GB/year).

If HA does become real, the shape that fits this system is *partition by agent* (each agent's durable
conversation owned by exactly one process) with the chat log either staying SQLite per node or moving to
Postgres once pi-durable has a matching backend — not "Postgres first, figure out agents later".

## Reproducing

```bash
# Load and latency; add --subscribers N to include SSE fan-out
node scripts/spike-load.mjs --base http://127.0.0.1:8797 --clients 40 --messages 600

# Per-subscriber cost of live delivery, with store-query instrumentation
SUBS=200 MESSAGES=400 node scripts/spike-fanout.mjs

# Durability and on-disk growth across SIGKILL
node scripts/spike-durability.mjs

# Two processes, one DATA_DIR: sessions, fan-out, concurrent writes
node scripts/spike-two-process.mjs
node scripts/spike-sequential-start.mjs   # is the boot failure a race or a wall? it is a race

# Durable agents: shared store, failover, crash-resume completeness
node scripts/spike-agent-ha.mjs
node scripts/spike-failover.mjs
node scripts/spike-resume.mjs             # 2 of 4 accepted triggers lost on crash
```

Each script prints its own findings; they use temp directories and clean up after themselves. The load
harness needs a server with raised rate limits, e.g.
`RATE_LIMIT_MESSAGES_PER_MINUTE=10000 RATE_LIMIT_WRITES_PER_MINUTE=10000 PORT=8797 DATA_DIR=/tmp/spike node src/main.ts`.
