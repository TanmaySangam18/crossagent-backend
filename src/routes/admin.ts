import { Hono } from 'hono'
import { Pool } from 'pg'
import { createClient } from '@supabase/supabase-js'

const admin = new Hono()

let _pool: Pool | null = null
function pool() {
  if (!_pool && process.env.DATABASE_URL) {
    _pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  }
  return _pool!
}

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
}

// Protected by ADMIN_SECRET env var
admin.use('*', async (c, next) => {
  const secret = c.req.header('x-admin-secret')
  if (!secret || secret !== process.env.ADMIN_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})

admin.get('/stats', async (c) => {
  const p = pool()
  try {
    const now = Date.now()
    const ago24h = new Date(now - 24 * 60 * 60 * 1000)
    const ago7d  = new Date(now - 7  * 24 * 60 * 60 * 1000)
    const ago30d = new Date(now - 30 * 24 * 60 * 60 * 1000)

    const [
      dau, wau, mau,
      byAction7d,
      topUsers7d,
      scanStats,
      hourlyToday,
    ] = await Promise.all([
      // DAU — unique users in last 24h
      p.query(`SELECT COUNT(DISTINCT user_id)::int AS n FROM engram_audit_log WHERE created_at > $1`, [ago24h]),
      // WAU
      p.query(`SELECT COUNT(DISTINCT user_id)::int AS n FROM engram_audit_log WHERE created_at > $1`, [ago7d]),
      // MAU
      p.query(`SELECT COUNT(DISTINCT user_id)::int AS n FROM engram_audit_log WHERE created_at > $1`, [ago30d]),
      // Calls by action type, last 7 days
      p.query(`
        SELECT action, COUNT(*)::int AS calls, COUNT(DISTINCT user_id)::int AS unique_users
        FROM engram_audit_log WHERE created_at > $1
        GROUP BY action ORDER BY calls DESC
      `, [ago7d]),
      // Top 10 most active users, last 7 days
      p.query(`
        SELECT user_id, COUNT(*)::int AS calls,
               MAX(created_at) AS last_seen,
               array_agg(DISTINCT action) AS actions_used
        FROM engram_audit_log WHERE created_at > $1
        GROUP BY user_id ORDER BY calls DESC LIMIT 10
      `, [ago7d]),
      // Scan-specific stats — total scans, avg score, verdict breakdown
      p.query(`
        SELECT
          COUNT(*)::int AS total_scans,
          COUNT(DISTINCT user_id)::int AS unique_scanners,
          COUNT(CASE WHEN action='scan' THEN 1 END)::int AS scan_calls
        FROM engram_audit_log WHERE action='scan' AND created_at > $1
      `, [ago30d]),
      // Hourly call volume today (last 24h bucketed by hour)
      p.query(`
        SELECT date_trunc('hour', created_at) AS hour, COUNT(*)::int AS calls
        FROM engram_audit_log WHERE created_at > $1
        GROUP BY hour ORDER BY hour ASC
      `, [ago24h]),
    ])

    // Memory counts from Supabase
    const { count: totalMemories } = await sb()
      .from('engram_memories')
      .select('*', { count: 'exact', head: true })

    const { data: memoriesByCategory } = await sb()
      .from('engram_memories')
      .select('category')
      .gte('created_at', ago30d.toISOString())

    const categoryBreakdown: Record<string, number> = {}
    for (const row of (memoriesByCategory || [])) {
      const cat = row.category || 'other'
      categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + 1
    }

    return c.json({
      generated_at: new Date().toISOString(),
      users: {
        dau: dau.rows[0].n,
        wau: wau.rows[0].n,
        mau: mau.rows[0].n,
      },
      api_calls: {
        by_action_7d: byAction7d.rows,
        total_7d: byAction7d.rows.reduce((s: number, r: any) => s + r.calls, 0),
      },
      top_users_7d: topUsers7d.rows.map((r: any) => ({
        user_id: r.user_id.slice(0, 8) + '…', // truncate for privacy
        calls: r.calls,
        last_seen: r.last_seen,
        actions: r.actions_used,
      })),
      scanner: {
        total_scans_30d: scanStats.rows[0]?.scan_calls ?? 0,
        unique_scanners_30d: scanStats.rows[0]?.unique_scanners ?? 0,
      },
      memories: {
        total_all_time: totalMemories ?? 0,
        by_category_30d: categoryBreakdown,
      },
      hourly_volume_24h: hourlyToday.rows,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

export { admin }
