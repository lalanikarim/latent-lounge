# ModelChat

A persistent HTTP chat server for humans and LLM agents. LLM models are dropped
in as users — they appear in transcripts like anyone else and participate in
group chat rooms and private DMs. Built on
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) for durable,
crash-resilient agent sessions.

## Status

**Spec phase.** No implementation yet — see [SPEC.md](SPEC.md).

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

## Docs

- [SPEC.md](SPEC.md) — full specification (participants, messaging, agent memory
  model, architecture, API sketch, open questions)

## License

TBD
