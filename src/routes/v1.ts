import { Hono } from 'hono'
import { randomBytes } from 'crypto'
import pg from 'pg'
import OpenAI from 'openai'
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
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null

const openaiClient = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null

const grokClient = process.env.XAI_API_KEY
  ? new OpenAI({ apiKey: process.env.XAI_API_KEY, baseURL: 'https://api.x.ai/v1' })
  : null

const mistralClient = process.env.MISTRAL_API_KEY
  ? new OpenAI({ apiKey: process.env.MISTRAL_API_KEY, baseURL: 'https://api.mistral.ai/v1' })
  : null

const perplexityClient = process.env.PERPLEXITY_API_KEY
  ? new OpenAI({ apiKey: process.env.PERPLEXITY_API_KEY, baseURL: 'https://api.perplexity.ai' })
  : null

// ─── Smart routing ────────────────────────────────────────────────────────────
function autoRoute(message: string): { model: string; reason: string } {
  const m = message.toLowerCase()
  if (/\b(code|function|bug|error|debug|implement|refactor|python|javascript|typescript|rust|golang)\b/.test(m))
    return { model: 'claude', reason: 'coding → claude' }
  if (/\b(latest|news|today|breaking|just now|2026|real.?time|trending|x\.com|twitter)\b/.test(m))
    return { model: 'grok', reason: 'real-time/news → grok' }
  if (/\b(research|paper|study|cite|citation|source|pubmed|arxiv|academic|evidence)\b/.test(m))
    return { model: 'perplexity', reason: 'research with citations → perplexity' }
  if (/\b(summarize|document|report|compare|analyze|overview|translate)\b/.test(m))
    return { model: 'gemini', reason: 'long-form analysis → gemini' }
  return { model: 'claude', reason: 'general → claude (default)' }
}

// ─── Model callers ────────────────────────────────────────────────────────────
async function callClaude(system: string, message: string): Promise<string> {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY not configured')
  const msg = await anthropic.messages.create({
    model: 'claude-opus-4-7',
    max_tokens: 1024,
    system,
    messages: [{ role: 'user', content: message }],
  })
  return (msg.content[0] as Anthropic.TextBlock).text
}

async function callChatGPT(system: string, message: string): Promise<string> {
  if (!openaiClient) throw new Error('OPENAI_API_KEY not configured')
  const res = await openaiClient.chat.completions.create({
    model: 'gpt-4o-mini',
    max_tokens: 1024,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: message },
    ],
  })
  return res.choices[0]?.message?.content || ''
}

async function callGemini(system: string, message: string): Promise<string> {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not configured')
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash', systemInstruction: system })
  const result = await model.startChat({}).sendMessage(message)
  return result.response.text()
}

async function callPerplexity(system: string, message: string): Promise<string> {
  if (!perplexityClient) throw new Error('PERPLEXITY_API_KEY not configured')
  const res = await perplexityClient.chat.completions.create({
    model: 'sonar',
    max_tokens: 1024,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: message },
    ],
  })
  return res.choices[0]?.message?.content || ''
}

async function callGrok(system: string, message: string): Promise<string> {
  if (!grokClient) throw new Error('XAI_API_KEY not configured')
  const res = await grokClient.chat.completions.create({
    model: 'grok-2-1212',
    max_tokens: 1024,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: message },
    ],
  })
  return res.choices[0]?.message?.content || ''
}

async function callMistral(system: string, message: string): Promise<string> {
  if (!mistralClient) throw new Error('MISTRAL_API_KEY not configured')
  const res = await mistralClient.chat.completions.create({
    model: 'mistral-small-latest',
    max_tokens: 1024,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: message },
    ],
  })
  return res.choices[0]?.message?.content || ''
}

async function callModel(model: string, system: string, message: string): Promise<string> {
  const m = model.toLowerCase()
  if (m === 'claude')      return callClaude(system, message)
  if (m === 'chatgpt' || m.startsWith('gpt')) return callChatGPT(system, message)
  if (m === 'gemini')      return callGemini(system, message)
  if (m === 'perplexity')  return callPerplexity(system, message)
  if (m === 'grok')        return callGrok(system, message)
  if (m === 'mistral')     return callMistral(system, message)
  // unknown model — fall back to claude or gemini
  return anthropic ? callClaude(system, message) : callGemini(system, message)
}

// ─── API key auth (supports x-api-key or Authorization: Bearer) ───────────────
async function authenticate(c: any): Promise<{ email: string; plan: string } | null> {
  const xKey = c.req.header('x-api-key') || ''
  const authHeader = c.req.header('Authorization') || ''
  const key = xKey || authHeader.replace(/^Bearer\s+/i, '').trim()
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

// POST /v1/keys — get or create an API key (accepts userId or email)
v1.post('/keys', async (c) => {
  try {
    await ensureSchema()
    const body = await c.req.json() as { email?: string; userId?: string; name?: string }

    // Accept either email or userId
    const rawId = body.email || body.userId
    if (!rawId) return c.json({ error: 'email or userId required' }, 400)

    // Normalize to something email-like for storage
    const email = rawId.includes('@') ? rawId : `${rawId}@crossagent.anonymous`

    const existing = await db().query(
      'SELECT key FROM api_keys WHERE email = $1 AND is_active = TRUE',
      [email]
    )
    if (existing.rows.length) return c.json({ key: existing.rows[0].key, already_existed: true })

    const key = 'ca_live_' + randomBytes(20).toString('hex')
    await db().query(
      'INSERT INTO api_keys (key, email, name) VALUES ($1, $2, $3)',
      [key, email, body.name || '']
    )
    return c.json({ key })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /v1/chat — main endpoint
// Headers: x-api-key: ca_live_xxx  (or Authorization: Bearer ca_live_xxx)
// Body: { userId, message, model?, system? }
v1.post('/chat', async (c) => {
  const account = await authenticate(c)
  if (!account) return c.json({
    error: 'Invalid or missing API key. Get one at crossagentsi.vercel.app',
  }, 401)

  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  // Accept both userId and user_id
  const userId = body.userId || body.user_id
  const { message, model: requestedModel, system: customSystem } = body
  if (!userId)  return c.json({ error: 'userId is required' }, 400)
  if (!message) return c.json({ error: 'message is required' }, 400)

  // Route to the right model
  const { model, reason } = (requestedModel && requestedModel !== 'auto')
    ? { model: requestedModel as string, reason: 'caller-specified' }
    : autoRoute(message)

  // Recall memories
  let memories: any[] = []
  let memCtx = ''
  try {
    memories = await searchMemories(userId, message)
    if (memories.length) {
      memCtx = 'Relevant context from this user\'s past conversations:\n' +
        memories.slice(0, 5).map((m: any) => `- ${m.content}`).join('\n')
    }
  } catch {}

  const system = [customSystem || 'You are a helpful AI assistant.', memCtx].filter(Boolean).join('\n\n')

  try {
    const response = await callModel(model, system, message)

    // Store memory (fire and forget)
    addMemory({ userId, question: message, response, sourceAgent: 'v1-api', targetAgent: model })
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
  const account = await authenticate(c)
  if (!account) return c.json({ error: 'Invalid API key' }, 401)

  const xKey = c.req.header('x-api-key') || ''
  const authHeader = c.req.header('Authorization') || ''
  const key = xKey || authHeader.replace(/^Bearer\s+/i, '').trim()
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
  const account = await authenticate(c)
  if (!account) return c.json({ error: 'Invalid API key' }, 401)

  const userId = c.req.query('user_id') || c.req.query('userId')
  if (!userId) return c.json({ error: 'user_id query param required' }, 400)

  try {
    const memories = await searchMemories(userId, 'everything')
    return c.json({ memories, count: memories.length })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
