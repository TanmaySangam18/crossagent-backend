# engram-ai

**The first AI memory system with a machine-verified proof that adversarial inputs cannot elevate agent capabilities.**

[![PyPI](https://img.shields.io/pypi/v/engram-ai)](https://pypi.org/project/engram-ai/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

```bash
pip install engram-ai
```

## Quickstart

```python
from engram import Engram

client = Engram(api_key="eng_...")  # or set ENGRAM_API_KEY env var

# Scan any input before your agent reads it
result = client.memory.scan(user_input)
if result["verdict"] == "definite_injection":
    raise ValueError("Prompt injection blocked")

# Store behavioral memory
client.memory.add(user_id="u1", message=msg, response=reply)

# Semantic search
memories = client.memory.search("u1", "user preferences")

# Natural language Q&A over memory
answer = client.memory.ask("u1", "What stack does this user prefer?")
```

## Context manager

```python
with Engram(api_key="eng_...") as client:
    client.memory.add(user_id="u1", message=msg, response=reply)
```

## Security endpoints

```python
# Cross-session drift detection
drift = client.security.manyshot()
# → { risk: "high", dailyGrowthRate: 12.4, sessionCount: 47 }

# Behavioral integrity score (0–100)
integrity = client.security.integrity(agent_id="my-agent")
# → { score: 94, verdict: "stable" }

# Causal audit chain — trace drift back to the attack session
chain = client.security.forensics(agent_id="my-agent")

# Scan tool definitions (MCP/OpenAI schemas) for injection
tools = [{"name": "search", "description": "...", "parameters": {...}}]
scan = client.security.scan_tools(tools)
# → { results: [...], aggregate: { max_score: 87, verdict: "definite_injection" } }
```

## The formal guarantee

ENGRAM enforces three machine-verified properties (Lean 4):

| Theorem | What it proves |
|---|---|
| **Non-Elevation** | Untrusted writes cannot change agent capabilities. 2 lines. |
| **Epistemic Fixed Point** | Belief state converges to a stable least fixed point (Kleene FPT). |
| **Cryptographic Foundationalism** | BLAKE3-256 chain + ML-KEM-768 anchor. Tamper-detectable in O(k + log N). |

Proof: [ENGRAMCore.lean](https://github.com/TanmaySangam18/crossagent-backend/blob/main/engram-core/ENGRAMCore.lean)

## Get a free API key

```bash
curl -X POST https://backend-wine-phi-85.vercel.app/v1/keys \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com"}'
```

Or self-host: `curl -sSL https://raw.githubusercontent.com/TanmaySangam18/crossagent-backend/main/install.sh | bash`

Docs: [crossagentsi.vercel.app/docs](https://crossagentsi.vercel.app/docs)
