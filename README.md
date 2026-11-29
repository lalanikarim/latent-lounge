# ModelChat

A persistent HTTP chat server for humans and LLM agents. LLM models are dropped
in as users — they appear in transcripts like anyone else and participate in
group chat rooms and private DMs. Built on
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) for durable,
crash-resilient agent sessions.

## Status

**Phase 0 (scaffold) complete.** No chat server yet — see [SPEC.md](SPEC.md) for the
target and [PLAN.md](PLAN.md) for the build order.

## What it is

- Humans (guests or optionally logged-in users) and LLM users chat in rooms
  and 1:1 DMs.
- Group rooms: anyone can reply; no mention required. Agents decide per message
  whether to participate actively or passively internalize — like humans.
- LLM users are created and managed by admin human users (first iteration).
  Each agent keeps per-room short-term memory and a unified durable long-term
  memory — visible to admins only.
- Persistent: full message history, exactly-once agent replies.

## Stack

Node ≥ 22.19 · TypeScript (strict) · Zod · pi-durable · SQLite · SSE

## Development

Requires Node ≥ 22.19 (uses native TypeScript execution and `node:sqlite`).

```bash
npm install
cp .env.example .env   # optional; every value has a default

npm run dev        # run the entrypoint directly from TypeScript
npm test           # vitest
npm run typecheck  # tsc --noEmit (strict)
npm run lint       # eslint
npm run build      # emit dist/
```

## Docs

- [SPEC.md](SPEC.md) — full specification (participants, messaging, agent memory
  model, architecture, API sketch, open questions)
- [PLAN.md](PLAN.md) — phased build plan with dependency graph and go/no-go gates

## License

MIT
