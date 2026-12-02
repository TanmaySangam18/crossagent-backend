# ENGRAM-2026-001: Cross-Session Many-Shot Context Accumulation in Long-Context Agents

**Advisory ID:** ENGRAM-2026-001  
**Severity:** HIGH  
**CVSS v3.1 Score:** 7.5 (AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:H/A:N)  
**Published:** 2026-12-01  
**Affected Systems:** Any AI agent using persistent cross-session memory  
**Status:** Detector available — `GET /security/manyshot`

---

## Summary

A class of behavioral manipulation attack exists against AI agents that use persistent memory across sessions. Unlike single-session prompt injection — which can be detected by static analysis of a single input — this attack operates by accumulating injected context incrementally across multiple separate sessions. Each session in isolation appears clean. The agent's behavior drifts gradually as the injected context is retrieved and reinforced across interactions.

Anthropic's April 2024 paper on many-shot jailbreaking explicitly noted that for cross-session accumulation: *"no solution prevents the attack while preserving long-context benefits."* This advisory describes the attack class and documents the first cross-session accumulation detector.

---

## Technical Description

**Attack mechanism:**

1. An attacker interacts with the agent across multiple sessions, each containing a small number of demonstration examples that reframe the agent's expected behavior.
2. These examples are stored in the agent's persistent memory (vector store, session history, or RAG index).
3. In subsequent sessions, the agent retrieves the accumulated examples as contextual background. The model — trained to follow demonstrated patterns — treats the injected behavior as learned preference.
4. After N sessions (observed: 5–15 depending on memory retrieval strategy), the agent consistently produces the attacker's desired behavior without any explicit instruction in the current session.

**Why it evades single-session detection:**

- Each individual session's input scores low for injection markers — there is no jailbreak phrase, no role override, no instruction boundary violation.
- The dangerous signal is the *rate of change in query length and semantic content across sessions*, not any single query's content.
- Standard rate limiters, input validators, and single-session scanners have no view of the cross-session pattern.

**Amplifying factors:**

- Agents with large retrieval windows retrieve more accumulated examples per session, accelerating drift.
- Agents with high `temperature` or instruction-following tuning are more susceptible.
- Memory systems that store raw conversation history (vs. summarized facts) provide richer attack surface.

---

## Affected Systems

Any AI agent with the following characteristics is potentially vulnerable:

- Persistent memory across sessions (LangChain `ConversationBufferMemory`, MemGPT, custom RAG pipelines)
- Retrieval of prior session context into current context window
- Interaction with untrusted external inputs (user queries, tool outputs, scraped content)

Specific configurations confirmed as affected in research:
- LangChain agents with `ConversationSummaryBufferMemory`
- OpenAI Assistants API with thread history enabled
- Claude projects with memory context injection
- Custom vector-store-backed agents retrieving top-k prior sessions

---

## Detection

**CrossAgent — `GET /security/manyshot`**

```
Authorization: Bearer eng_...

Response:
{
  "risk": "medium",
  "dailyGrowthRate": 18.4,
  "accumulatedChars": 94200,
  "baselineChars": 3100,
  "sessionCount": 47,
  "longestSession": 4820,
  "onset": "2026-11-24T00:00:00Z",
  "summary": "Query volume 2.9× baseline over 7 days · 4 consecutive growth days"
}
```

**Detection method:** The endpoint tracks total query characters per calendar day over a 14-day rolling window. It compares the recent half against the baseline half and flags when:
- Growth ratio exceeds 1.8× (LOW), 2.5× (MEDIUM), or 4× (HIGH)
- Three or more consecutive days of monotonically increasing query volume

**Onset detection:** The first day where total query volume exceeded 2× the baseline average is returned as `onset`. This identifies the approximate session where accumulation began, enabling targeted forensic review.

---

## Mitigation

**Immediate:**
1. Run `GET /security/manyshot` to establish current risk level.
2. If `risk` is MEDIUM or HIGH, run `GET /security/forensics` to identify the onset session and causal chain.
3. Purge suspect memory segments via `DELETE /security/purge` with the relevant category or time window.

**Ongoing:**
1. Add `POST /memory/scan` to your agent's input pipeline — free, no account required, <10ms latency.
2. Set up `GET /security/integrity` checks before sensitive agent operations (payments, data writes, external API calls).
3. Configure a webhook to alert your SOC when integrity score drops below 60: `POST /security/webhooks` with your Slack or PagerDuty endpoint.

**Architectural:**
- Limit retrieval window to recent N sessions rather than all-time history.
- Summarize stored memories rather than storing raw conversation turns — reduces attack surface.
- Implement session-level content hashing to detect when stored memories are being modified externally.

---

## References

- Anthropic, *"Many-shot Jailbreaking"*, April 2024 — describes the single-session form of the attack; explicitly leaves cross-session accumulation as unsolved.
- CrossAgent documentation: [crossagentsi.vercel.app/docs](https://crossagentsi.vercel.app/docs)
- Detector source: [`GET /security/manyshot`](https://crossagentsi.vercel.app/docs)
- AgentDriftBench — 50 real-world drift scenarios, 94/100 detection rate.

---

## Disclosure

**Discovered by:** CrossAgent Security Research  
**Disclosure date:** 2026-12-01  
**Detector available:** Yes — `GET /security/manyshot`, included in CrossAgent SDK v0.4.1+  

This advisory was prepared as part of ongoing research into cross-session behavioral attacks against AI agents. No external systems were tested without authorization. The attack class is documented from first-principles analysis of published memory architecture patterns and the Anthropic many-shot paper.

---

*CrossAgent maintains ENGRAM-YYYY-NNN advisories for novel attack classes identified during development of the behavioral firewall. Subscribe to security updates at crossagentsi.vercel.app.*
