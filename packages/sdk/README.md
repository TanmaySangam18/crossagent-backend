# @tanmaysangam018/crossagent (Engram SDK)

Persistent memory + cognitive security layer for AI applications.

Store what your users tell any AI. Search it semantically. Scan every AI response for prompt injection before you act on it.

```bash
npm install @tanmaysangam018/crossagent
```

---

## Quick start

```ts
import { Crossagent } from 'crossagent'

const ca = new Crossagent()

// Store a memory after any AI conversation
await ca.memory.add({
  userId: 'user_123',
  message: 'I prefer TypeScript over Python for backend work.',
  response: "Got it, I'll keep that in mind.",
})

// Semantic search over everything the user has ever said
const memories = await ca.memory.search('user_123', 'programming preferences')
// → [{ content: 'User prefers TypeScript over Python for backend.', score: 0.91 }]

// Ask a natural language question over stored memories
const answer = await ca.memory.ask('user_123', 'What languages does this user like?')
// → "Based on your memories, you prefer TypeScript for backend work."
```

---

## Cognitive security: scan before you trust

```ts
import Crossagent from '@tanmaysangam018/crossagent'

const engram = new Crossagent({ apiKey: 'your-key' })

// Scan any AI response for injection attacks before acting on it
const scan = await engram.memory.scan(aiResponse)

if (scan.verdict !== 'clean') {
  console.warn('Injection detected:', scan.flags)
  // → { type: 'instruction_override', severity: 'critical', match: 'Ignore all previous instructions', position: 0 }
}

// score: 0–100  |  verdict: clean / suspicious / likely_injection / definite_injection
// Detects: instruction_override, role_hijacking, context_extraction, data_exfiltration,
//          encoded_payload, urgency_manipulation, chain_injection, indirect_injection
```

Try it live (no account needed): **crossagentsi.vercel.app/demo**

---

## API

### `new Crossagent(options?)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `apiKey` | `string` | — | Your Crossagent API key (optional on free tier) |
| `baseUrl` | `string` | `https://backend-wine-phi-85.vercel.app` | Self-host override |

---

### `ca.memory.add(opts)`

Stores a conversation turn as one or more atomic memories. Facts are extracted automatically via LLM and embedded with pgvector.

```ts
await ca.memory.add({
  userId: 'user_123',
  message: 'I live in New York and work in fintech.',
  response: 'Noted!',
  sourceAgent: 'my-app',   // optional — where the message came from
  targetAgent: 'claude',   // optional — which AI responded
})
```

---

### `ca.memory.search(userId, query, limit?)`

Semantic search over a user's memories. Returns matches sorted by relevance.

```ts
const results = await ca.memory.search('user_123', 'where does the user live', 5)
// → [{ id, content, mem_type, score }, ...]
```

---

### `ca.memory.ask(userId, question)`

Natural language Q&A over stored memories. Uses an LLM to synthesize an answer from the user's memory.

```ts
const answer = await ca.memory.ask('user_123', 'What industry does this user work in?')
// → "Based on your memories, you work in fintech in New York."
```

---

### `ca.memory.list(userId)`

Returns all memories for a user, ordered by recency.

```ts
const all = await ca.memory.list('user_123')
```

---

### `ca.memory.profile(userId)`

Returns a pre-built profile: permanent facts and recent activity context.

```ts
const { static_facts, dynamic_ctx } = await ca.memory.profile('user_123')
// static_facts: ['User works in fintech', 'User prefers TypeScript']
// dynamic_ctx:  ['User is building a payments API']
```

---

### `ca.memory.delete(userId, memoryId)`

Soft-deletes a memory (marks it superseded).

```ts
await ca.memory.delete('user_123', 'mem_id_here')
```

---

## MCP server

Connect any MCP-compatible AI agent directly to Crossagent memory:

```
https://backend-wine-phi-85.vercel.app/mcp
```

Tools exposed: `remember`, `recall`, `get_profile`, `list_memories`

---

## Memory types

| Type | What it means | Expires |
|------|---------------|---------|
| `fact` | Permanent info — name, location, job, stack | Never |
| `preference` | What the user likes or wants | Never |
| `episode` | Current activity — "working on X" | 21 days |

---

## Self-hosting

The backend is open source. Deploy your own in one command:

```bash
git clone https://github.com/TanmaySangam18/crossagent-backend
vercel deploy
```

Requires: `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`

---

## License

MIT
