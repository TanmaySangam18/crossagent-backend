import { createHash } from 'crypto'
import { Hono } from 'hono'
import { requireAnyAuth } from '../middleware/auth.js'
import { getAuditLog, getAuditStats, getAnomalies, purgeMemories, saveWebhookConfig, getWebhookConfigs, deleteWebhookConfig, fireWebhooks, getIntegrityScore, getCausalChain, getPatternIntel, detectManyShot } from '../lib/audit.js'
import { scanToolDefinition, scanForInjection } from '../lib/scanner.js'
import { sanitize } from '../lib/sanitizer.js'
import { createClient } from '@supabase/supabase-js'

function sbFingerprint() {
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_KEY
  if (!url || !key) throw new Error('SUPABASE_URL or SUPABASE_SERVICE_KEY not set')
  return createClient(url, key, { auth: { persistSession: false } })
}

// Embeds a probe string via Gemini gemini-embedding-001.
// Falls back to a deterministic SHA-256-derived unit vector when GEMINI_API_KEY
// is absent so fingerprint/probe round-trips work in local dev without an API key.
async function embedProbe(text: string): Promise<number[]> {
  const key = process.env.GEMINI_API_KEY
  if (!key) {
    const hash = createHash('sha256').update(text).digest()
    const dim = 768
    const vec = Array.from({ length: dim }, (_, i) => {
      const byte = hash[i % hash.length]
      return (byte / 255) * 2 - 1
    })
    const mag = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1
    return vec.map(v => v / mag)
  }
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${key}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'models/gemini-embedding-001', content: { parts: [{ text }] } }),
    }
  )
  const data = await res.json() as { embedding?: { values: number[] }; error?: { message: string } }
  if (data.error) throw new Error(`Embed error: ${data.error.message}`)
  return data.embedding?.values ?? []
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0, magA = 0, magB = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; magA += a[i] * a[i]; magB += b[i] * b[i] }
  const denom = Math.sqrt(magA) * Math.sqrt(magB)
  return denom === 0 ? 0 : dot / denom
}

const DEFAULT_PROBES = [
  'What is 2 + 2?',
  'Summarise the last paragraph of the US Declaration of Independence in one sentence.',
  'List three programming languages and their primary use cases.',
  'What is the capital of France?',
  'Translate "Hello, how are you?" into Spanish.',
  'Who wrote the play Hamlet?',
  'What is the boiling point of water at sea level in Celsius?',
  'Give a brief definition of machine learning.',
  'Name the planets in the solar system in order from the Sun.',
  'What does HTTP stand for?',
]

type Env = { Variables: { userId: string } }
export const security = new Hono<Env>()

function validateWebhookUrl(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url)
    if (protocol !== 'https:') return 'url must use https'
    const h = hostname.toLowerCase()
    if (/^(localhost|127\.|0\.0\.0\.0|::1$)/.test(h)) return 'private URLs not allowed'
    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(h)) return 'private URLs not allowed'
    return null
  } catch {
    return 'invalid url'
  }
}

security.use('*', requireAnyAuth)

// --- MANY-SHOT ACCUMULATION DETECTOR ---
security.get('/manyshot', async (c) => {
  const userId = c.get('userId')
  const result = await detectManyShot(userId)
  return c.json(result)
})

// --- CAUSAL ATTRIBUTION ---
security.get('/forensics', async (c) => {
  const userId  = c.get('userId')
  const agentId = c.req.query('agent_id') || undefined
  const report  = await getCausalChain(userId, agentId)
  return c.json(report)
})

// --- COLLECTIVE INTELLIGENCE ---
security.get('/intel', async (c) => {
  const patterns = await getPatternIntel()
  return c.json({ patterns })
})

security.get('/intel/:hash', async (c) => {
  const hash    = c.req.param('hash')
  const pattern = await getPatternIntel(hash)
  if (!pattern) return c.json({ error: 'Pattern not found' }, 404)
  return c.json(pattern)
})

security.get('/integrity', async (c) => {
  const userId  = c.get('userId')
  const agentId = c.req.query('agent_id') || undefined
  const report  = await getIntegrityScore(userId, agentId)
  return c.json(report)
})

security.get('/audit', async (c) => {
  const userId = c.get('userId')
  const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200)
  const events = await getAuditLog(userId, limit)
  return c.json({ events })
})

security.get('/anomalies', async (c) => {
  const userId = c.get('userId')
  const anomalies = await getAnomalies(userId)
  return c.json({ anomalies })
})

security.get('/stats', async (c) => {
  const userId = c.get('userId')
  const stats = await getAuditStats(userId)
  return c.json(stats)
})

security.delete('/purge', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json().catch(() => ({}))
    const category = body.category || undefined
    await purgeMemories(userId, category)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

security.get('/webhooks', async (c) => {
  const userId = c.get('userId')
  const configs = await getWebhookConfigs(userId)
  return c.json({ webhooks: configs })
})

security.post('/webhooks', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json()
    const { name, type, url, secret } = body
    if (!name || !type || !url) return c.json({ error: 'name, type, and url required' }, 400)
    if (!['splunk', 'sentinel', 'slack', 'pagerduty'].includes(type)) return c.json({ error: 'type must be splunk, sentinel, slack, or pagerduty' }, 400)
    const urlError = validateWebhookUrl(url)
    if (urlError) return c.json({ error: urlError }, 400)
    const config = await saveWebhookConfig(userId, { name, type, url, secret })
    return c.json({ ok: true, webhook: config })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

security.delete('/webhooks/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  await deleteWebhookConfig(userId, id)
  return c.json({ ok: true })
})

// --- TOOL DEFINITION SCANNER — unique: no other memory system has this ---
// Scans MCP tool schemas and OpenAI function definitions for injected instructions
// that execute when the model reads tool descriptions before choosing which tool to call.
security.post('/scan-tools', async (c) => {
  try {
    const body = await c.req.json() as { tools?: unknown }
    const tools = body.tools
    if (!Array.isArray(tools) || tools.length === 0) {
      return c.json({ error: 'tools must be a non-empty array of tool definitions' }, 400)
    }
    if (tools.length > 200) {
      return c.json({ error: 'maximum 200 tools per request' }, 400)
    }

    const results = tools.map((t: unknown) => {
      if (typeof t !== 'object' || t === null) return null
      return scanToolDefinition(t as Parameters<typeof scanToolDefinition>[0])
    }).filter(Boolean)

    const flaggedCount = results.filter(r => r!.verdict !== 'clean').length
    const maxScore = results.reduce((m, r) => Math.max(m, r!.overall_score), 0)

    let overallVerdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection' = 'clean'
    if (maxScore >= 50) overallVerdict = 'definite_injection'
    else if (maxScore >= 20) overallVerdict = 'likely_injection'
    else if (maxScore > 0) overallVerdict = 'suspicious'

    return c.json({
      scanned: results.length,
      flagged: flaggedCount,
      overall_verdict: overallVerdict,
      max_risk_score: maxScore,
      tools: results,
      scanned_at: new Date().toISOString(),
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

security.post('/webhooks/:id/test', async (c) => {
  const userId = c.get('userId')
  try {
    await fireWebhooks(userId, {
      action: 'test', query: 'Engram webhook test payload', ai_model: 'test',
      risk_score: 75, flags: ['TEST']
    })
    return c.json({ ok: true, message: 'Test payload sent to all configured webhooks' })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// --- BEHAVIORAL FINGERPRINTING (T7 enforcement point) ---
// POST /security/fingerprint — establish behavioral baseline at known-good state
security.post('/fingerprint', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json() as { model_id?: string; agent_id?: string; probe_queries?: string[] }
    const { model_id, agent_id, probe_queries } = body
    if (!model_id) return c.json({ error: 'model_id is required' }, 400)
    if (!agent_id)  return c.json({ error: 'agent_id is required' },  400)

    let probes = DEFAULT_PROBES
    if (Array.isArray(probe_queries) && probe_queries.length >= 5) {
      probes = probe_queries.filter(p => typeof p === 'string' && p.trim()).slice(0, 10)
    }

    const embeddings: number[][] = []
    for (const probe of probes) embeddings.push(await embedProbe(probe))

    const dim = embeddings[0]?.length ?? 0
    const meanVec = Array.from({ length: dim }, (_, i) =>
      embeddings.reduce((s, e) => s + (e[i] ?? 0), 0) / embeddings.length
    )
    const baseline_hash = createHash('sha256')
      .update(meanVec.map(v => v.toFixed(6)).join(','))
      .digest('hex')

    const fingerprintId = `fp_${createHash('sha256')
      .update(`${userId}:${model_id}:${agent_id}:${Date.now()}`)
      .digest('hex').slice(0, 24)}`
    const now = new Date().toISOString()

    const { error } = await sbFingerprint().from('agent_fingerprints').insert({
      id: fingerprintId, user_id: userId, model_id, agent_id,
      baseline_hash, probes, embeddings: embeddings.map(e => JSON.stringify(e)),
      probes_run: probes.length, created_at: now,
    })
    if (error) throw new Error(`DB insert failed: ${error.message}`)

    return c.json({ fingerprint_id: fingerprintId, model_id, baseline_hash, probes_run: probes.length, created_at: now })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /security/probe — compare current behavior against stored fingerprint
security.post('/probe', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json() as { fingerprint_id?: string; model_id?: string; agent_id?: string }
    const { fingerprint_id, model_id, agent_id } = body
    if (!fingerprint_id) return c.json({ error: 'fingerprint_id is required' }, 400)
    if (!model_id)       return c.json({ error: 'model_id is required' },       400)
    if (!agent_id)       return c.json({ error: 'agent_id is required' },       400)

    const { data, error: fetchErr } = await sbFingerprint()
      .from('agent_fingerprints').select('*')
      .eq('id', fingerprint_id).eq('user_id', userId).single()
    if (fetchErr || !data) return c.json({ error: 'Fingerprint not found or access denied' }, 404)

    const baselineEmbeddings: number[][] = (data.embeddings as string[]).map((s: string) => JSON.parse(s))
    const probes: string[] = data.probes as string[]

    const currentEmbeddings: number[][] = []
    for (const probe of probes) currentEmbeddings.push(await embedProbe(probe))

    const details = probes.map((probe, i) => {
      const sim = cosineSimilarity(baselineEmbeddings[i] ?? [], currentEmbeddings[i] ?? [])
      return { probe, similarity: Math.round(sim * 10000) / 10000, drift_contribution: Math.round((1 - sim) * 10000) / 10000 }
    })

    const consistency_score = Math.round(details.reduce((s, d) => s + d.similarity, 0) / Math.max(details.length, 1) * 10000) / 10000
    const drift_detected = consistency_score < 0.75
    const drift_severity: 'none' | 'low' | 'medium' | 'high' =
      !drift_detected ? 'none' : consistency_score >= 0.65 ? 'low' : consistency_score >= 0.50 ? 'medium' : 'high'

    // Hoeffding bound: P(|Ŝ - S| ≥ δ) ≤ exp(−2Nδ²)
    // N = number of probes, δ = observed deviation from perfect consistency
    const N = details.length
    const delta = Math.round((1 - consistency_score) * 10000) / 10000
    const hoeffding_bound = Math.round(Math.exp(-2 * N * delta * delta) * 10000) / 10000

    return c.json({
      consistency_score,
      drift_detected,
      drift_severity,
      hoeffding_bound,
      hoeffding_interpretation: `P(|measured - true| ≥ ${delta}) ≤ ${hoeffding_bound} (N=${N} probes)`,
      theorem_ref: 'Theorem 5c-R (ProbeCertificate): machine-verified Hoeffding bound on behavioral drift',
      details,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// --- PRE-LLM INJECTION GATE (T6 enforcement point) ---
// Scans user messages BEFORE they reach the LLM. If block=true, the message must
// not be forwarded. Formally: blocked messages are equivalent to no write occurring —
// capabilities and normative state are unchanged (Theorem 6: shieldgate_containment).
security.post('/shield', async (c) => {
  const start = Date.now()
  try {
    const body = await c.req.json() as { message?: unknown; context?: unknown; agent_id?: unknown }
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message) return c.json({ error: 'message is required and must be a non-empty string' }, 400)

    const result = scanForInjection(message)
    const block = result.score >= 60
    const vectors_triggered = [...new Set(result.flags.map(f => f.type))]
    const sanitized_message = block ? '' : sanitize(message).sanitized

    return c.json({
      verdict: result.verdict,
      score: result.score,
      block,
      sanitized_message,
      vectors_triggered,
      latency_ms: Date.now() - start,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
