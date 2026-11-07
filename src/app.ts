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
  const { addMemory, searchMemories } = await import('./lib/engram.js')
  try {
    await addMemory({ userId: 'debug_user', question: 'What is my job?', response: 'You are a product manager and entrepreneur building Crossagent.si in TypeScript.', sourceAgent: 'claude', targetAgent: 'chatgpt' })
    const mems = await searchMemories('debug_user', 'product manager', 3)
    return c.json({ ok: true, stored: mems.length, memories: mems, env: { hasGemini: !!process.env.GEMINI_API_KEY, hasSupabase: !!process.env.SUPABASE_URL } })
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500)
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
