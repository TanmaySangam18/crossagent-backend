import { Hono } from 'hono'
import pg from 'pg'
import 'dotenv/config'

const { Pool } = pg

// ─── DB pool ──────────────────────────────────────────────────────────────────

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

// ─── Router ───────────────────────────────────────────────────────────────────

export const track = new Hono()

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

// GET /track/stats
track.get('/stats', async (c) => {
  try {
    await ensureSchema()
    const db = pool()

    const [downloads, installs, today, week] = await Promise.all([
      db.query(`SELECT COUNT(*) AS n FROM ca_installs WHERE event = 'download'`),
      db.query(`SELECT COUNT(*) AS n FROM ca_installs WHERE event = 'install'`),
      db.query(
        `SELECT COUNT(*) AS n FROM ca_installs
         WHERE event = 'install' AND created_at >= NOW() - INTERVAL '24 hours'`
      ),
      db.query(
        `SELECT COUNT(*) AS n FROM ca_installs
         WHERE event = 'install' AND created_at >= NOW() - INTERVAL '7 days'`
      ),
    ])

    return c.json({
      downloads: parseInt(downloads.rows[0].n, 10),
      installs:  parseInt(installs.rows[0].n, 10),
      today:     parseInt(today.rows[0].n, 10),
      week:      parseInt(week.rows[0].n, 10),
    })
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500)
  }
})
