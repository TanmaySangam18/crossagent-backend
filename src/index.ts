import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { relay } from './routes/relay.js'
import { memory } from './routes/memory.js'
import { stripeRoute } from './routes/stripe.js'
import 'dotenv/config'

const app = new Hono()

app.use('*', cors({ origin: '*' }))

app.get('/', (c) => c.json({ status: 'Crossagent.si API running', engine: 'Engram' }))

// One-shot schema initializer — hit once after deploy to create tables/extensions
app.get('/admin/setup', async (c) => {
  if (!process.env.DATABASE_URL) return c.json({ error: 'DATABASE_URL not set' }, 500)
  try {
    const pg = await import('pg')
    const { Pool } = pg.default
    const db = new Pool({ connectionString: process.env.DATABASE_URL })

    await db.query(`CREATE EXTENSION IF NOT EXISTS vector`)
    // Drop and recreate if vector dimension changed (table is always empty at setup time)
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
    await db.query(`CREATE INDEX IF NOT EXISTS engram_user_idx  ON engram_memories(user_id)`)
    await db.query(`CREATE INDEX IF NOT EXISTS engram_type_idx  ON engram_memories(user_id, mem_type)`)
    await db.query(`CREATE INDEX IF NOT EXISTS engram_live_idx  ON engram_memories(user_id, is_latest) WHERE is_latest = TRUE`)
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

// Debug: synchronous addMemory test — remove after confirming e2e works
app.post('/admin/test-memory', async (c) => {
  try {
    const { addMemory, listAllMemories } = await import('./lib/engram.js')
    await addMemory({
      userId: 'debug_test',
      question: 'I work as a software engineer in Boston and prefer dark mode',
      response: 'Dark mode is great for long coding sessions. Boston has a vibrant tech community.',
      sourceAgent: 'ChatGPT',
      targetAgent: 'gemini',
    })
    const memories = await listAllMemories('debug_test')
    return c.json({ ok: true, count: memories.length, memories })
  } catch (e: any) {
    return c.json({ ok: false, error: e.message, stack: e.stack }, 500)
  }
})

app.route('/relay', relay)
app.route('/memory', memory)
app.route('/stripe', stripeRoute)

const port = parseInt(process.env.PORT || '3001')
serve({ fetch: app.fetch, port }, () => {
  console.log(`Crossagent backend running on port ${port} · Engram memory engine`)
})
