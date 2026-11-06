import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { relay } from './routes/relay.js'
import { memory } from './routes/memory.js'
import { stripeRoute } from './routes/stripe.js'
import { track } from './routes/track.js'
import { v1 } from './routes/v1.js'
import { mcp } from './routes/mcp.js'

const app = new Hono()

app.use('*', cors({ origin: '*' }))

app.get('/', (c) => c.json({ status: 'Crossagent.si API running', engine: 'Engram' }))

app.get('/admin/engram-test', async (c) => {
  const steps: any[] = []
  try {
    // Step 1: test embedding
    const embedRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${process.env.GEMINI_API_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'models/gemini-embedding-001', content: { parts: [{ text: 'test' }] } }) }
    )
    const embedData = await embedRes.json() as any
    steps.push({ step: 'embed', ok: !embedData.error, dim: embedData.embedding?.values?.length, error: embedData.error?.message })

    // Step 2: test LLM fact extraction
    const { GoogleGenerativeAI } = await import('@google/generative-ai')
    const genai = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)
    const model = genai.getGenerativeModel({ model: 'gemini-1.5-flash' })
    const r = await model.generateContent('Return exactly this JSON: [{"content":"Tanmay is a product manager","type":"fact"}]')
    const text = r.response.text().trim()
    steps.push({ step: 'llm', ok: true, text: text.slice(0, 200) })

    // Step 3: test DB connection
    const pg = await import('pg')
    const pool = new pg.default.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
    const dbr = await pool.query('SELECT COUNT(*) FROM engram_memories')
    steps.push({ step: 'db', ok: true, count: dbr.rows[0].count })
    await pool.end()

    return c.json({ ok: true, steps, env: { hasGemini: !!process.env.GEMINI_API_KEY, hasDb: !!process.env.DATABASE_URL } })
  } catch (e: any) {
    return c.json({ ok: false, steps, error: e.message }, 500)
  }
})

app.get('/admin/setup', async (c) => {
  if (!process.env.DATABASE_URL) return c.json({ error: 'DATABASE_URL not set' }, 500)
  try {
    const pg = await import('pg')
    const { Pool } = pg.default
    const db = new Pool({ connectionString: process.env.DATABASE_URL })

    await db.query(`CREATE EXTENSION IF NOT EXISTS vector`)
    await db.query(`DROP TABLE IF EXISTS engram_memories CASCADE`)
    await db.query(`
      CREATE TABLE IF NOT EXISTS engram_memories (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id     TEXT NOT NULL,
        content     TEXT NOT NULL,
        embedding   vector(3072),
        mem_type    TEXT NOT NULL DEFAULT 'fact',
        src_agent   TEXT DEFAULT '',
        tgt_agent   TEXT DEFAULT '',
        strength    REAL NOT NULL DEFAULT 1.0,
        is_latest   BOOLEAN NOT NULL DEFAULT TRUE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at  TIMESTAMPTZ
      )
    `)
    await db.query(`CREATE INDEX IF NOT EXISTS engram_user_idx ON engram_memories(user_id)`)
    await db.query(`CREATE INDEX IF NOT EXISTS engram_type_idx ON engram_memories(user_id, mem_type)`)
    await db.query(`CREATE INDEX IF NOT EXISTS engram_live_idx ON engram_memories(user_id, is_latest) WHERE is_latest = TRUE`)
    await db.query(`
      CREATE TABLE IF NOT EXISTS engram_profiles (
        user_id      TEXT PRIMARY KEY,
        static_facts JSONB NOT NULL DEFAULT '[]',
        dynamic_ctx  JSONB NOT NULL DEFAULT '[]',
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    const { rows } = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)
    await db.end()
    return c.json({ ok: true, tables: rows.map((r: any) => r.tablename) })
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500)
  }
})

app.route('/v1', v1)
app.route('/mcp', mcp)
app.route('/relay', relay)
app.route('/memory', memory)
app.route('/stripe', stripeRoute)
app.route('/track', track)

export default app
