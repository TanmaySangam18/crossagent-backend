import { Hono } from 'hono'
import { randomBytes } from 'crypto'
import pg from 'pg'
import Groq from 'groq-sdk'
import Anthropic from '@anthropic-ai/sdk'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { addMemory, searchMemories } from '../lib/engram.js'
import 'dotenv/config'

const { Pool } = pg

let _pool: pg.Pool | null = null
function db(): pg.Pool {
  if (!_pool) _pool = new Pool({ connectionString: process.env.DATABASE_URL })
  return _pool
}

let schemaReady = false
async function ensureSchema() {
  if (schemaReady || !process.env.DATABASE_URL) return
  await db().query(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      key         TEXT UNIQUE NOT NULL,
      email       TEXT NOT NULL,
      name        TEXT NOT NULL DEFAULT '',
      plan        TEXT NOT NULL DEFAULT 'free',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used   TIMESTAMPTZ,
      requests    BIGINT NOT NULL DEFAULT 0,
      is_active   BOOLEAN NOT NULL DEFAULT TRUE
    )
  `)
  await db().query(`CREATE INDEX IF NOT EXISTS api_keys_key_idx ON api_keys(key)`)
  schemaReady = true
}

// ─── Model clients ────────────────────────────────────────────────────────────
const groq      = new Groq({ apiKey: process.env.GROQ_API_KEY! })
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null

// ─── Smart routing ────────────────────────────────────────────────────────────
function autoRoute(message: string): { model: string; reason: string } {
  const m = message.toLowerCase()
  if (/\b(code|function|bug|error|debug|implement|refactor|python|javascript|typescript|rust|golang)\b/.test(m))
    return { model: 'claude', reason: 'coding task → claude' }
  if (/\b(fast|quick|realtime|real-time|latest|news|today|breaking|just now|2026)\b/.test(m))
    return { model: 'groq', reason: 'speed-sensitive → groq' }
  if (/\b(research|summarize|document|paper|report|compare|analyze|overview)\b/.test(m))
    return { model: 'gemini', reason: 'research task → gemini' }
  return { model: 'claude', reason: 'general → claude (default)' }
}

// ─── Model callers ────────────────────────────────────────────────────────────
async function callClaude(system: string, message: string): Promise<string> {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY not set on server')
  const msg = await anthropic.messages.create({
    model: 'claude-opus-4-7',
    max_tokens: 1024,
    system,
    messages: [{ role: 'user', content: message }],
  })
  return (msg.content[0] as Anthropic.TextBlock).text
}

async function callGroq(system: string, message: string): Promise<string> {
  const res = await groq.chat.completions.create({
    model: 'llama-3.1-8b-instant',
    max_tokens: 512,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: message },
    ],
  })
  return res.choices[0]?.message?.content || ''
}

async function callGemini(system: string, message: string): Promise<string> {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set on server')
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash', systemInstruction: system })
  const result = await model.startChat({}).sendMessage(message)
  return result.response.text()
}

async function callModel(model: string, system: string, message: string): Promise<string> {
  if (model === 'gemini')  return callGemini(system, message)
  if (model === 'groq')    return callGroq(system, message)
  if (model === 'claude')  return anthropic ? callClaude(system, message) : callGemini(system, message)
  if (model.startsWith('gpt')) return callGroq(system, message)
  return anthropic ? callClaude(system, message) : callGemini(system, message)
}

// ─── API key auth ─────────────────────────────────────────────────────────────
async function authenticate(authHeader: string): Promise<{ email: string; plan: string } | null> {
  const key = authHeader.replace(/^Bearer\s+/i, '').trim()
  if (!key.startsWith('ca_live_')) return null
  try {
    await ensureSchema()
    const { rows } = await db().query(
      'SELECT email, plan FROM api_keys WHERE key = $1 AND is_active = TRUE',
      [key]
    )
    if (!rows.length) return null
    db().query('UPDATE api_keys SET last_used = NOW(), requests = requests + 1 WHERE key = $1', [key]).catch(() => {})
    return rows[0]
  } catch { return null }
}

// ─── Router ───────────────────────────────────────────────────────────────────
export const v1 = new Hono()

// POST /v1/keys — get an API key (one per email)
v1.post('/keys', async (c) => {
  try {
    await ensureSchema()
    const body = await c.req.json() as { email?: string; name?: string }
    if (!body.email?.includes('@')) return c.json({ error: 'Valid email required' }, 400)

    const existing = await db().query(
      'SELECT key FROM api_keys WHERE email = $1 AND is_active = TRUE',
      [body.email]
    )
    if (existing.rows.length) return c.json({ key: existing.rows[0].key, already_existed: true })

    const key = 'ca_live_' + randomBytes(20).toString('hex')
    await db().query(
      'INSERT INTO api_keys (key, email, name) VALUES ($1, $2, $3)',
      [key, body.email, body.name || '']
    )
    return c.json({ key })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /v1/chat — main endpoint
// Authorization: Bearer ca_live_xxxxx
// Body: { user_id, message, model?, system? }
v1.post('/chat', async (c) => {
  const account = await authenticate(c.req.header('Authorization') || '')
  if (!account) return c.json({
    error: 'Invalid or missing API key. Get one at crossagentsi.vercel.app',
    docs: 'https://crossagentsi.vercel.app/docs',
  }, 401)

  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const { user_id, message, model: requestedModel, system: customSystem } = body
  if (!user_id)  return c.json({ error: 'user_id is required' }, 400)
  if (!message)  return c.json({ error: 'message is required' }, 400)

  // Route
  const { model, reason } = (requestedModel && requestedModel !== 'auto')
    ? { model: requestedModel as string, reason: 'caller-specified' }
    : autoRoute(message)

  // Recall memories
  let memories: any[] = []
  let memCtx = ''
  try {
    memories = await searchMemories(user_id, message)
    if (memories.length) {
      memCtx = 'Relevant context from this user\'s past conversations:\n' +
        memories.slice(0, 5).map((m: any) => `- ${m.content}`).join('\n')
    }
  } catch {}

  const system = [customSystem || 'You are a helpful AI assistant.', memCtx].filter(Boolean).join('\n\n')

  try {
    const response = await callModel(model, system, message)

    // Store memory (fire and forget)
    addMemory({ userId: user_id, question: message, response, sourceAgent: 'v1-api', targetAgent: model })
      .catch(() => {})

    return c.json({
      response,
      model,
      memories_used: memories.length,
      routing_reason: reason,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/usage — check key usage stats
v1.get('/usage', async (c) => {
  const account = await authenticate(c.req.header('Authorization') || '')
  if (!account) return c.json({ error: 'Invalid API key' }, 401)

  const key = (c.req.header('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
  try {
    const { rows } = await db().query(
      'SELECT email, plan, requests, created_at, last_used FROM api_keys WHERE key = $1',
      [key]
    )
    return c.json(rows[0])
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/memories?user_id=xxx — inspect memories for a user
v1.get('/memories', async (c) => {
  const account = await authenticate(c.req.header('Authorization') || '')
  if (!account) return c.json({ error: 'Invalid API key' }, 401)

  const userId = c.req.query('user_id')
  if (!userId) return c.json({ error: 'user_id query param required' }, 400)

  try {
    const memories = await searchMemories(userId, 'everything')
    return c.json({ memories, count: memories.length })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
