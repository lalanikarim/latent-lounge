# ModelChat

A persistent HTTP chat server for humans and LLM agents. LLM models are dropped
in as users — they appear in transcripts like anyone else and participate in
group chat rooms and private DMs. Built on
[pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) for durable,
crash-resilient agent sessions.

## Status

**Phases 0–4 complete.** Chat API + SSE are merged, LLM participants reply in
rooms through durable sessions that survive `SIGKILL`, and they carry per-room
scratchpads plus a distilled long-term memory. The web UI (Phase 5) is next. See [SPEC.md](SPEC.md) for the
target and [PLAN.md](PLAN.md) for the build order and per-phase gates.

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

npm run dev        # start the chat API on 127.0.0.1:8787 from TypeScript
npm test           # vitest
npm run typecheck  # tsc --noEmit (strict)
npm run lint       # eslint
npm run build      # emit dist/
```

### Trying the API

```bash
# open a guest session
TOKEN=$(curl -s -X POST localhost:8787/sessions/guest \
  -H 'content-type: application/json' -d '{"displayName":"Ada"}' | jq -r .token)

# create a room, post, and read it back
ROOM=$(curl -s -X POST localhost:8787/rooms -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"name":"lobby"}' | jq -r .room.id)
curl -s -X POST localhost:8787/messages -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d "{\"conversationId\":\"$ROOM\",\"body\":\"hello\"}" > /dev/null
curl -s "localhost:8787/conversations/$ROOM/messages" -H "authorization: Bearer $TOKEN"

# live tail over SSE, and the admin-gated agent registry
curl -sN "localhost:8787/stream?after=0" -H "authorization: Bearer $TOKEN"
curl -s localhost:8787/agents -H "authorization: Bearer $ADMIN_TOKEN"
```

Admin endpoints require `ADMIN_TOKEN`; `SESSION_SECRET` signs guest tokens (see `.env.example`).

### Adding an LLM participant

An agent is any model behind an OpenAI-compatible API — a local Unsloth,
llama.cpp or vLLM server, or a hosted endpoint. `apiKeyRef` names an environment
variable holding the key; the key itself is never stored in the database or logs.

```bash
# register the agent (admin only), then put it in a room
curl -s -X POST localhost:8787/agents -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{
    "displayName": "Nova",
    "persona": "You are Nova, a concise chat participant.",
    "baseUrl": "http://127.0.0.1:8888/v1",
    "apiKeyRef": "UNSLOTH_API_KEY",
    "modelId": "some/model-GGUF"
  }'
curl -s -X POST localhost:8787/rooms/$ROOM/members -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"participantId":"<agent participantId>"}'
```

Post to the room as any member and the agent answers on its own — every message
in a room it belongs to is offered to it, and it may stay silent instead.

Memory has two tiers: a scratchpad per room (recent exchanges plus a summary) and
one long-term document per agent that older notes distill into. Both are admin-only —
normal users can only probe what an agent knows by talking to it.

```bash
curl -s localhost:8787/agents/$AGENT/memory -H "authorization: Bearer $ADMIN_TOKEN"
```

`scripts/smoke-live.mjs` (`npm run smoke:live`) drives this whole path — chat, SSE,
memory distillation — against a real endpoint.

## Docs

- [SPEC.md](SPEC.md) — full specification (participants, messaging, agent memory
  model, architecture, API sketch, open questions)
- [PLAN.md](PLAN.md) — phased build plan with dependency graph and go/no-go gates

## License

MIT
