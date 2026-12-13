import { Hono } from 'hono'
import { requireAnyAuth } from '../middleware/auth.js'
import { getAuditLog, getAuditStats, getAnomalies, purgeMemories, saveWebhookConfig, getWebhookConfigs, deleteWebhookConfig, fireWebhooks, getIntegrityScore, getCausalChain, getPatternIntel, detectManyShot } from '../lib/audit.js'
import { scanToolDefinition } from '../lib/scanner.js'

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
