import { Hono } from 'hono'
import { countMonthlyMemories, listAllMemories, deleteMemory, updateMemory, addManualMemory, importFromUrl, importFromText, searchMemories, askMemory, getProfile, addMemory, getWeeklyDigestData, seedDemoMemories, ingestTrace } from '../lib/engram.js'
import { sendReceipt, sendDigestEmail } from '../lib/email.js'
import { checkAndIncrement } from '../lib/billing.js'
import { requireAuth, requireAnyAuth } from '../middleware/auth.js'
import { createApiKey, listApiKeys, deleteApiKey } from '../lib/apikeys.js'
import { logAuditEvent, enforceRetentionPolicy, contributeRawPattern } from '../lib/audit.js'
import { rateLimitMiddleware } from '../lib/ratelimit.js'
import { scanForInjection } from '../lib/scanner.js'

type Env = { Variables: { userId: string } }
const memory = new Hono<Env>()

// ── Cron-only: no user auth ───────────────────────────────────────────────────

memory.post('/retention', async (c) => {
  if (c.req.header('x-cron-secret') !== process.env.CRON_SECRET) return c.json({ error: 'unauthorized' }, 401)
  const days = parseInt(c.req.query('days') ?? '90')
  const result = await enforceRetentionPolicy(days)
  return c.json({ ok: true, ...result })
})

memory.post('/digest', async (c) => {
  if (c.req.header('x-cron-secret') !== process.env.CRON_SECRET) return c.json({ error: 'unauthorized' }, 401)
  try {
    const users = await getWeeklyDigestData()
    if (!users.length) return c.json({ sent: 0 })
    const weekDate = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
    let sent = 0
    const { getPatternReport } = await import('../lib/patterns.js')
    for (const { email, userId, memories } of users) {
      const byCategory: Record<string, string[]> = {}
      for (const m of memories) {
        const cat = m.category || 'other'
        if (!byCategory[cat]) byCategory[cat] = []
        byCategory[cat].push(m.content)
      }
      const patternReport = userId ? await getPatternReport(userId).catch(() => undefined) : undefined
      await sendDigestEmail({ to: email, weekDate, memoriesByCategory: byCategory, patternReport })
      sent++
    }
    return c.json({ sent })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// ── Public scan endpoint — rate limited, no auth required ────────────────────

memory.post('/scan', rateLimitMiddleware('default'), async (c) => {
  try {
    const body = await c.req.json()
    const text: string = body?.text ?? body?.content ?? body?.response ?? ''
    if (!text || typeof text !== 'string') return c.json({ error: 'text required' }, 400)
    if (text.length > 32000) return c.json({ error: 'text too long (max 32KB)' }, 400)

    const repo      = c.req.header('x-repo') || null
    const isAction  = c.req.header('x-gh-action') === 'true'
    const hasApiKey = !!c.req.header('authorization')

    // Free GitHub Action tier: 200 scans/month per repo
    if (isAction && !hasApiKey && repo) {
      const monthStart = new Date()
      monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0)
      const { createClient } = await import('@supabase/supabase-js')
      const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
      const { count } = await sb
        .from('engram_audit_log')
        .select('*', { count: 'exact', head: true })
        .eq('action', 'scan')
        .contains('metadata', { repo })
        .gte('created_at', monthStart.toISOString())
      if ((count ?? 0) >= 200) {
        return c.json({
          error: 'Free tier limit reached (200 scans/month per repo).',
          upgrade: 'https://crossagentsi.vercel.app/pricing',
          docs: 'Add api-key input to your workflow for unlimited scans.',
        }, 429)
      }
    }

    const result = scanForInjection(text)

    // Log with repo context for distribution tracking
    logAuditEvent('anon', 'scan', {
      query: text.slice(0, 200),
      metadata: { verdict: result.verdict, score: result.score, text_length: text.length, repo, is_gh_action: isAction },
    }).catch(() => {})

    // Contribute attack patterns to collective library (silent, non-blocking)
    if (result.score >= 60 && result.flags?.length) {
      const vectors = result.flags.map((f: any) => f.type || String(f))
      contributeRawPattern(vectors, result.score).catch(() => {})
    }

    return c.json(result)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// ── Onboarding: seed 5 demo memories for new users ──────────────────────────

memory.post('/seed-demo', requireAuth, async (c) => {
  try {
    const userId = c.get('userId')
    const count = await seedDemoMemories(userId)
    return c.json({ seeded: count, skipped: count === 0 })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// ── Extension store: accepts Clerk JWT ───────────────────────────────────────
// Called by Chrome extension after every AI response — userId comes from token

memory.post('/store', requireAnyAuth, rateLimitMiddleware('memory'), async (c) => {
  try {
    const userId = c.get('userId')
    const { userEmail, sourceAgent, targetAgent, message, response, namespace } = await c.req.json()

    const gate = await checkAndIncrement(userId, 'store')
    if (!gate.allowed) {
      return c.json({ error: `Monthly store limit reached (${gate.limit}/mo). Upgrade to Pro.`, upgrade: true, used: gate.used, limit: gate.limit }, 429)
    }

    await addMemory({ userId, question: message, response, sourceAgent, targetAgent, namespace: namespace || 'default' })
    logAuditEvent(userId, 'store', { query: message?.slice(0, 300), aiModel: targetAgent || sourceAgent }).catch(() => {})
    if (userEmail) sendReceipt({ to: userEmail, sourceAgent, targetAgent, question: message, response }).catch(() => {})
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// ── All routes below require Clerk JWT or API key ────────────────────────────

memory.use('*', requireAnyAuth)

memory.get('/usage', async (c) => {
  const userId = c.get('userId')
  const count = await countMonthlyMemories(userId)
  return c.json({ count, limit: 200, allowed: count < 200 })
})

memory.get('/list', async (c) => {
  const userId = c.get('userId')
  const namespace = c.req.query('namespace') || undefined
  try {
    const memories = await listAllMemories(userId, namespace)
    return c.json({ memories })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/namespaces', async (c) => {
  const userId = c.get('userId')
  try {
    const { createClient } = await import('@supabase/supabase-js')
    const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
    const { data, error } = await sb.rpc('engram_list_namespaces', { p_user_id: userId })
    if (error) throw new Error(error.message)
    return c.json({ namespaces: data ?? [] })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/search', async (c) => {
  const userId = c.get('userId')
  const q = c.req.query('q')
  const namespace = c.req.query('namespace') || 'default'
  const rerank = c.req.query('rerank') === 'true'
  if (!q) return c.json({ error: 'q required' }, 400)
  try {
    const gate = await checkAndIncrement(userId, 'search')
    if (!gate.allowed) return c.json({ error: `Monthly search limit reached (${gate.limit}/mo). Upgrade to Pro.`, upgrade: true, used: gate.used, limit: gate.limit }, 429)
    const memories = await searchMemories(userId, q, 5, namespace, rerank)
    logAuditEvent(userId, 'search', { query: q, metadata: { namespace, rerank } }).catch(() => {})
    return c.json({ memories })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.post('/trace', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json()
    const { messages, agent, namespace } = body
    if (!Array.isArray(messages) || messages.length < 2) return c.json({ error: 'messages must be an array of at least 2 messages' }, 400)
    if (!agent || typeof agent !== 'string') return c.json({ error: 'agent is required' }, 400)
    const invalid = messages.find((m: any) => !m.role || !m.content || typeof m.content !== 'string')
    if (invalid) return c.json({ error: 'each message must have role and content' }, 400)
    const result = await ingestTrace({ userId, messages, agent, namespace: namespace || 'default' })
    logAuditEvent(userId, 'store', { query: `trace:${agent}`, metadata: { turns: result.turns, namespace } }).catch(() => {})
    return c.json({ ok: true, ...result })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/profile', async (c) => {
  const userId = c.get('userId')
  try {
    const profile = await getProfile(userId)
    return c.json({ profile })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/context', async (c) => {
  const userId = c.get('userId')
  const prompt = c.req.query('prompt') || 'facts preferences background'
  const limit = Math.min(parseInt(c.req.query('limit') || '8'), 20)
  try {
    const memories = await searchMemories(userId, prompt, limit)
    if (!memories.length) return c.json({ context: '', memories: [] })
    const lines = memories.map(m => `- [${m.mem_type}] ${m.content}`)
    return c.json({ context: `Known facts about the user:\n${lines.join('\n')}`, memories })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.patch('/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  try {
    const { content } = await c.req.json()
    if (!content || typeof content !== 'string') return c.json({ error: 'content required' }, 400)
    await updateMemory(userId, id, content.trim())
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.delete('/delete/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  try {
    await deleteMemory(userId, id)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.post('/manual', async (c) => {
  const userId = c.get('userId')
  try {
    const { text } = await c.req.json()
    if (!text) return c.json({ error: 'text required' }, 400)
    await addManualMemory(userId, text.trim())
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.post('/import-text', async (c) => {
  const userId = c.get('userId')
  try {
    const { text } = await c.req.json()
    if (!text || text.trim().length < 10) return c.json({ error: 'text too short' }, 400)
    const count = await importFromText(userId, text.trim())
    return c.json({ ok: true, count })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.post('/import-url', async (c) => {
  const userId = c.get('userId')
  try {
    const { url } = await c.req.json()
    if (!url) return c.json({ error: 'url required' }, 400)
    try { new URL(url) } catch { return c.json({ error: 'Invalid URL' }, 400) }
    const count = await importFromUrl(userId, url)
    return c.json({ ok: true, count })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.post('/ask', rateLimitMiddleware('ask'), async (c) => {
  const userId = c.get('userId')
  try {
    const { question } = await c.req.json()
    if (!question) return c.json({ error: 'question required' }, 400)
    const gate = await checkAndIncrement(userId, 'ask')
    if (!gate.allowed) return c.json({ error: `Monthly ask limit reached (${gate.limit}/mo). Upgrade to Pro.`, upgrade: true, used: gate.used, limit: gate.limit }, 429)
    const response = await askMemory(userId, question)
    logAuditEvent(userId, 'ask', { query: question?.slice(0, 300) }).catch(() => {})
    return c.json({ response })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// ── API key management ────────────────────────────────────────────────────────

memory.get('/api-keys', async (c) => {
  const userId = c.get('userId')
  const keys = await listApiKeys(userId)
  return c.json({ keys })
})

memory.post('/api-keys', async (c) => {
  const userId = c.get('userId')
  const { name } = await c.req.json().catch(() => ({ name: 'Default' }))
  const key = await createApiKey(userId, name || 'Default')
  return c.json({ key })
})

memory.delete('/api-keys/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  await deleteApiKey(id, userId)
  return c.json({ ok: true })
})

export { memory }
