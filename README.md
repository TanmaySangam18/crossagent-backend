# CrossAgent — Behavioral Firewall for AI Agents

**Engram** is the security layer inside CrossAgent. It sits inside your AI agent's memory loop and monitors every interaction — detecting prompt injection, context poisoning, and behavioral drift before your users notice.

```bash
npm install @tanmaysangam018/crossagent
```

```typescript
import { Crossagent } from '@tanmaysangam018/crossagent'

const ca = new Crossagent({ apiKey: 'eng_...' })

// Scan before processing
const scan = await ca.memory.scan(userInput)
if (scan.verdict === 'definite_injection') return // block it

// Store with behavioral tracking
await ca.memory.add({ userId, message: userInput, response: agentResponse })

// Check agent integrity
const integrity = await ca.security.integrity()
console.log(integrity.score) // 0–100 behavioral consistency score
```

## What it does

| Feature | Description |
|---|---|
| **Prompt injection scanner** | Detects injection attempts in real time. Free, no account required. |
| **Behavioral audit log** | Every memory event risk-scored and logged. Tamper-evident. |
| **Agent Integrity Score** | 0–100 score computed from 90-day behavioral baseline vs recent 30-day window. |
| **Causal attribution** | `GET /security/forensics` — 7-event sliding window traces drift back to the exact session it started. |
| **Collective behavioral intelligence** | Cross-agent pattern library. Every agent that uses CrossAgent makes detection smarter for all. |
| **MCP server** | 7 tools — works with Claude, Cursor, and any MCP-compatible agent. |

## Why it exists

AI agents are moving into production. When an agent gets compromised — via a poisoned memory, a jailbreak, or gradual drift — there is no audit trail, no forensics, no way to know when it started.

CrossAgent is the black box recorder for AI agents. It detects problems in <10ms, traces them back to their source, and gives you one API call to fix it.

## Benchmark

**AgentDriftBench** — 50 real-world drift scenarios modeled on documented AI incidents.  
CrossAgent score: **94/100**. AISI Mythos 5: **5/5 behaviors flagged, 0 false positives**.

## Quick start

```bash
npx @tanmaysangam018/crossagent init
```

Or add the GitHub Action to scan every PR automatically — free, zero config:

```yaml
- uses: TanmaySangam018/crossagent-action@v1
```

## API

Base URL: `https://backend-wine-phi-85.vercel.app`

```
POST /memory/scan          # free, no auth — scan any text for injection
POST /memory/store         # store memory event (requires eng_ key)
GET  /memory/search        # semantic search over memories
GET  /security/integrity   # Agent Integrity Score
GET  /security/forensics   # causal attribution — drift onset + attack chain
GET  /security/intel       # collective pattern library
```

## License

Scanner core (`src/lib/scanner.ts`): **Business Source License 1.1** — cannot be used as a competing hosted SaaS without written permission. Converts to MIT on 2030-01-01.

Everything else: MIT.

---

[crossagentsi.vercel.app](https://crossagentsi.vercel.app) · [Pricing](https://crossagentsi.vercel.app/pricing) · [Docs](https://crossagentsi.vercel.app/docs) · [Trust](https://crossagentsi.vercel.app/trust)
