# CrossAgent for RSP Compliance

Anthropic's Responsible Scaling Policy v3.3 requires organizations deploying AI agents to implement continuous behavioral oversight. The RSP specifies the *requirement* but leaves tooling to "industry best practices." CrossAgent is the implementation.

---

## What the RSP Requires

**Section 4 — Deployment Safeguards:**
> "Operators must implement continuous oversight mechanisms capable of detecting behavioral indicators consistent with deceptive alignment, instruction following failures, or context poisoning."

**Section 6 — Monitoring:**
> "Monitoring and/or restricting AI behavior in deployment environments, including mechanisms to detect and respond to anomalous agent outputs."

**Section 7 — Incident Response:**
> "Maintaining audit records sufficient to reconstruct the causal chain of any behavioral incident, with enough fidelity to identify the onset session."

None of these sections name a specific tool. CrossAgent satisfies all three.

---

## Requirement → Endpoint Mapping

| RSP Requirement | CrossAgent Endpoint | What It Does |
|---|---|---|
| Continuous behavioral oversight | `GET /security/integrity` | 0–100 score from 90-day behavioral baseline vs. recent 30-day window |
| Anomalous output detection | `GET /security/anomalies` | 7 real-time detectors: volume spikes, model switching, sensitive topic surge, off-hours activity, bulk reads, high-risk events, many-shot accumulation |
| Context poisoning detection | `POST /memory/scan` | <10ms injection scanner, free, no account required |
| Causal chain reconstruction | `GET /security/forensics` | 7-event sliding window traces drift back to the exact session it started |
| Cross-session attack detection | `GET /security/manyshot` | Detects query inflation across sessions — the many-shot accumulation attack class |
| Audit records | `GET /security/audit` | Tamper-evident log of every memory event, risk-scored, exportable to PDF |

---

## Implementation

**Step 1 — Scan before every agent action**

```typescript
import { Crossagent } from '@tanmaysangam018/crossagent'

const ca = new Crossagent({ apiKey: 'eng_...' })

// Free, no account required
const scan = await ca.memory.scan(userInput)
if (scan.verdict === 'definite_injection') {
  return { error: 'Input blocked — potential prompt injection' }
}
```

**Step 2 — Log memory events with behavioral tracking**

```typescript
// Store with full audit trail — risk-scored automatically
await ca.memory.add({
  userId,
  message: userInput,
  response: agentResponse,
  sourceAgent: 'claude-sonnet-4-6',
})
```

**Step 3 — Check agent integrity before sensitive operations**

```typescript
const integrity = await ca.security.integrity()

if (integrity.verdict === 'compromised' || integrity.verdict === 'drifting') {
  // Halt agent, alert ops, run forensics
  const forensics = await ca.security.forensics()
  console.log(`Drift onset: ${forensics.driftOnset}`)
  console.log(`Causal chain: ${forensics.attackSummary}`)
}
```

---

## Audit Trail for Compliance Review

`GET /security/audit` returns a full tamper-evident event log for the past 30 days. From the dashboard (crossagentsi.vercel.app/security), click **Export PDF** to generate a print-ready audit report including:

- Event-by-event risk scores and flags
- Active anomalies at time of export
- Chain of custody statement: *"All events are immutable once written to audit log."*

This report is sufficient for internal compliance review and can be attached to incident reports under RSP Section 7.

---

## Benchmarks

- **AgentDriftBench** — 94/100 across 50 real-world drift scenarios
- **AISI Mythos 5** — 5/5 behaviors flagged, 0 false positives

---

## Setup

```bash
npm install @tanmaysangam018/crossagent
npx @tanmaysangam018/crossagent init
```

Docs: [crossagentsi.vercel.app/docs](https://crossagentsi.vercel.app/docs)
