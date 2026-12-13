import { Hono } from 'hono'
import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { randomBytes } from 'crypto'
import pg from 'pg'
import 'dotenv/config'
import { sendApiKeyEmail } from '../lib/email.js'

const { Pool } = pg

// ─── pg pool (existing install tracking) ─────────────────────────────────────

let _pool: pg.Pool | null = null
function pool(): pg.Pool {
  if (!_pool) _pool = new Pool({ connectionString: process.env.DATABASE_URL })
  return _pool
}

let schemaReady = false
async function ensureSchema() {
  if (schemaReady || !process.env.DATABASE_URL) return
  const db = pool()
  await db.query(`
    CREATE TABLE IF NOT EXISTS ca_installs (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event      TEXT NOT NULL,
      user_id    TEXT,
      user_agent TEXT,
      version    TEXT,
      platform   TEXT,
      country    TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await db.query(`CREATE INDEX IF NOT EXISTS ca_installs_event_idx      ON ca_installs(event)`)
  await db.query(`CREATE INDEX IF NOT EXISTS ca_installs_created_at_idx ON ca_installs(created_at)`)
  schemaReady = true
}

// ─── Supabase client (mention/event analytics) ───────────────────────────────

let _sb: SupabaseClient | null = null
function sb(): SupabaseClient {
  if (!_sb) {
    _sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, {
      auth: { persistSession: false },
    })
  }
  return _sb
}

const ALLOWED_EVENTS = ['mention_resolved', 'mention_error', 'install', 'popup_open', 'memory_saved'] as const

// ─── Router ───────────────────────────────────────────────────────────────────

export const track = new Hono()

// POST /track — anonymous event ping from Chrome extension (fire-and-forget)
track.post('/', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const { event, target, source, sessionId, version, errorMsg } = body as Record<string, string>

    if (!event || !ALLOWED_EVENTS.includes(event as typeof ALLOWED_EVENTS[number])) {
      return c.json({ ok: true })
    }

    if (process.env.SUPABASE_URL) {
      await sb().from('engram_events').insert({
        event,
        target: target ?? null,
        source: source ?? null,
        session_id: sessionId ?? null,
        version: version ?? null,
        error_msg: errorMsg ?? null,
      })
    }
  } catch {}

  return c.json({ ok: true })
})

// POST /track/download
track.post('/download', async (c) => {
  try {
    await ensureSchema()
    const body = await c.req.json() as { userId?: string; userAgent?: string; country?: string }
    const db = pool()
    await db.query(
      `INSERT INTO ca_installs (event, user_id, user_agent, country)
       VALUES ('download', $1, $2, $3)`,
      [body.userId ?? null, body.userAgent ?? null, body.country ?? null]
    )
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500)
  }
})

// POST /track/install
track.post('/install', async (c) => {
  try {
    await ensureSchema()
    const body = await c.req.json() as { userId: string; version?: string; platform?: string }
    if (!body.userId) return c.json({ error: 'userId required' }, 400)
    const db = pool()
    await db.query(
      `INSERT INTO ca_installs (event, user_id, version, platform)
       VALUES ('install', $1, $2, $3)`,
      [body.userId, body.version ?? null, body.platform ?? null]
    )
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500)
  }
})

// POST /track/email — capture email from extension, issue eng_ key, send via Resend
track.post('/email', async (c) => {
  try {
    const { email, sessionId } = await c.req.json() as { email?: string; sessionId?: string }

    if (!email || !email.includes('@')) return c.json({ error: 'invalid email' }, 400)
    if (!process.env.SUPABASE_URL) return c.json({ error: 'db not configured' }, 503)

    const label = `extension:${email}`
    const { data: existing } = await sb()
      .from('engram_api_keys')
      .select('key')
      .eq('label', label)
      .limit(1)

    let apiKey: string
    let isNew = false

    if (existing?.length) {
      apiKey = existing[0].key
    } else {
      apiKey = 'eng_' + randomBytes(24).toString('hex')
      const userId = 'ext_' + Buffer.from(email).toString('base64').slice(0, 16)
      await sb().from('engram_api_keys').insert({
        user_id: userId,
        key: apiKey,
        label,
        created_at: new Date().toISOString(),
      })
      isNew = true
    }

    if (sessionId) {
      try {
        await sb().from('engram_events').insert({
          event: 'email_captured',
          session_id: sessionId,
          source: email,
          version: 'extension',
        })
      } catch {}
    }

    if (isNew) {
      await sendApiKeyEmail(email, apiKey).catch(() => {})
    }

    return c.json({ ok: true, apiKey, isNew })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /track/stats — public summary (counts only, no PII)
track.get('/stats', async (c) => {
  const result: Record<string, unknown> = {}

  // pg-based install stats
  try {
    if (process.env.DATABASE_URL) {
      await ensureSchema()
      const db = pool()
      const [downloads, installs, today, week] = await Promise.all([
        db.query(`SELECT COUNT(*) AS n FROM ca_installs WHERE event = 'download'`),
        db.query(`SELECT COUNT(*) AS n FROM ca_installs WHERE event = 'install'`),
        db.query(`SELECT COUNT(*) AS n FROM ca_installs WHERE event = 'install' AND created_at >= NOW() - INTERVAL '24 hours'`),
        db.query(`SELECT COUNT(*) AS n FROM ca_installs WHERE event = 'install' AND created_at >= NOW() - INTERVAL '7 days'`),
      ])
      result.downloads = parseInt(downloads.rows[0].n, 10)
      result.installs  = parseInt(installs.rows[0].n, 10)
      result.installs_today = parseInt(today.rows[0].n, 10)
      result.installs_7d   = parseInt(week.rows[0].n, 10)
    }
  } catch {}

  // Supabase-based mention analytics
  try {
    if (process.env.SUPABASE_URL) {
      const since7d  = new Date(Date.now() - 7  * 24 * 60 * 60 * 1000).toISOString()
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

      const [totalRes, weekRes, agentsRes, dauRes] = await Promise.all([
        sb().from('engram_events').select('*', { count: 'exact', head: true }).eq('event', 'mention_resolved'),
        sb().from('engram_events').select('*', { count: 'exact', head: true }).eq('event', 'mention_resolved').gte('created_at', since7d),
        sb().from('engram_events').select('target').eq('event', 'mention_resolved'),
        sb().from('engram_events').select('session_id').eq('event', 'mention_resolved').gte('created_at', since24h),
      ])

      const agentCounts: Record<string, number> = {}
      for (const row of (agentsRes.data ?? [])) {
        if (row.target) agentCounts[row.target] = (agentCounts[row.target] ?? 0) + 1
      }

      result.total_mentions = totalRes.count ?? 0
      result.mentions_7d    = weekRes.count ?? 0
      result.dau            = new Set((dauRes.data ?? []).map((r: any) => r.session_id).filter(Boolean)).size
      result.agents         = agentCounts
    }
  } catch {}

  return c.json(result)
})
