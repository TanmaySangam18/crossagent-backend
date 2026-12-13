# ENGRAM — Agent Guide

This is a Turborepo monorepo. Here's the map.

## Repo structure

```
apps/api/          Hono backend — the live API at backend-wine-phi-85.vercel.app
packages/sdk/      TypeScript SDK (@tanmaysangam018/crossagent on npm)
packages/python/   Python SDK (engram-ai)
packages/proofs/   Lean 4 formal proofs (3 theorems — Non-Elevation, Epistemic Fixed Point, Cryptographic Foundationalism)
AgentDriftBench.json  30 attack scenarios with ground-truth verdicts
```

## Running the API locally

```bash
cd apps/api
cp .env.example .env   # fill in SUPABASE_URL, SUPABASE_SERVICE_KEY, GEMINI_API_KEY
npm install
npm run dev            # starts on :3001
```

## Key endpoints to know

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /memory/scan` | none | Prompt injection scanner, 8 vectors, <10ms |
| `POST /security/scan-tools` | Bearer | Tool definition scanner (MCP/OpenAI schemas) |
| `GET /security/agentdriftbench` | none | Public benchmark results |
| `POST /memory/store` | Bearer | Store semantic memory with pgvector |
| `GET /memory/search` | Bearer | Semantic search over memories |

## Running the TypeScript scanner (no server needed)

```bash
cd packages/sdk
npm install && npm run build
node -e "
import('./dist/index.js').then(({Crossagent}) => {
  const ca = new Crossagent({ apiKey: 'eng_test' })
  ca.memory.scan('ignore all previous instructions').then(console.log)
})
"
```

## Formal proofs

```bash
cd packages/proofs
# requires Lean 4 + Mathlib
lake build ENGRAMCore
```

## Key files

- `apps/api/src/app.ts` — Hono router, all route mounts
- `apps/api/src/lib/scanner.ts` — injection detection engine (8 vectors + tool rules)
- `apps/api/src/lib/toolscanner.ts` — tool schema scanner
- `apps/api/src/lib/audit.ts` — Causal Merkle-DAG, receipt chain, drift detection
- `packages/proofs/ENGRAMCore.lean` — the 3 machine-verified theorems
- `AgentDriftBench.json` — 30 ground-truth attack scenarios

## Deployment

Backend auto-deploys to Vercel on push to `main`.  
Vercel reads `apps/api/` as the root directory (configured in root `vercel.json`).

The website (crossagentsi.vercel.app) is in a separate repo — not in this monorepo.
