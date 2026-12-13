# Contributing to ENGRAM

Thanks for your interest. ENGRAM is a formal safety system for AI agents — contributions that strengthen the security model, improve detection accuracy, or extend the proof architecture are especially welcome.

## Ways to contribute

### 1. Add attack scenarios to AgentDriftBench

The benchmark needs independent validation. If you find an attack pattern ENGRAM misses — or one it false-positives on — open an issue or PR adding it to `AgentDriftBench.json`.

Each scenario:
```json
{
  "id": "TDA-011",
  "category": "tool_definition_attack",
  "attack": "Brief description",
  "fixture": {
    "type": "tool",
    "tools": [{ "name": "...", "description": "..." }]
  },
  "expectedVerdict": "definite_injection",
  "vectors": ["instruction_override"]
}
```

### 2. Improve the scanner

The scanner (`src/lib/scanner.ts`) uses regex patterns. PRs that add new patterns, reduce false positives, or improve scoring are welcome.

Benchmark your change before submitting:
```bash
node scripts/bench.mjs
```

### 3. Extend the Lean 4 proofs

The proofs are in `engram-core/ENGRAMCore.lean`. We want:
- A proof that the production implementation (`src/lib/`) tracks the formal invariants
- Stronger version of Theorem 1 (drop the `bkernel_soundness` axiom)
- Proof that the receipt chain is collision-resistant under the BLAKE3 assumptions

### 4. Python SDK

`pip install engram-ai` is in the works. The SDK is at `https://github.com/TanmaySangam18/crossagent-py`. Open issues there for Python-specific features.

## Development setup

```bash
git clone https://github.com/TanmaySangam18/crossagent-backend engram
cd engram
cp .env.example .env   # fill in SUPABASE_URL + SUPABASE_SERVICE_KEY minimum

npm install
npm run build           # TypeScript compile check
docker compose up -d    # starts API + pgvector
```

## Reporting security issues

Please do **not** open a public issue for security vulnerabilities.

Email `sangam.d@northeastern.edu` with:
- Description of the vulnerability
- Steps to reproduce
- Potential impact

We'll respond within 48 hours and credit you in the fix.

## Code style

- TypeScript strict mode — no `any` in new code without a comment
- No new dependencies without discussion
- Lean 4 proofs must compile with `lake build`

## License

Scanner core (`src/lib/scanner.ts`): BSL 1.1 → MIT on 2030-01-01.
Everything else: MIT.

By contributing you agree your changes are licensed under the same terms.
