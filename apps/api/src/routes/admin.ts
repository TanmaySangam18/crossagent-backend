import { Hono } from 'hono'
import { createClient } from '@supabase/supabase-js'

const admin = new Hono()

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
}

admin.use('*', async (c, next) => {
  const secret = c.req.header('x-admin-secret')
  if (!secret || secret !== process.env.ADMIN_SECRET) return c.json({ error: 'unauthorized' }, 401)
  await next()
})

admin.get('/stats', async (c) => {
  try {
    const now = Date.now()
    const ago24h = new Date(now - 24 * 60 * 60 * 1000).toISOString()
    const ago7d  = new Date(now - 7  * 24 * 60 * 60 * 1000).toISOString()
    const ago30d = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
    const client = sb()

    // Fetch audit log slices via Supabase JS (HTTPS — no direct Postgres needed)
    const [log24h, log7d, log30d, memoriesTotal, memoriesCat] = await Promise.all([
      client.from('engram_audit_log').select('user_id, action, created_at').gte('created_at', ago24h),
      client.from('engram_audit_log').select('user_id, action, created_at').gte('created_at', ago7d),
      client.from('engram_audit_log').select('user_id, action, created_at').gte('created_at', ago30d).eq('action', 'scan'),
      client.from('engram_memories').select('*', { count: 'exact', head: true }),
      client.from('engram_memories').select('category').gte('created_at', ago30d),
    ])

    const rows24h = log24h.data ?? []
    const rows7d  = log7d.data  ?? []
    const scans30d = log30d.data ?? []

    // DAU / WAU / MAU — exclude 'anon' (unauthenticated scanner calls)
    const dau = new Set(rows24h.filter((r: any) => r.user_id && r.user_id !== 'anon').map((r: any) => r.user_id)).size
    const wau = new Set(rows7d.filter((r: any) => r.user_id && r.user_id !== 'anon').map((r: any) => r.user_id)).size
    const log30dFull = await client.from('engram_audit_log').select('user_id, action, created_at').gte('created_at', ago30d)
    const rows30d = log30dFull.data ?? []
    const mau = new Set(rows30d.filter((r: any) => r.user_id && r.user_id !== 'anon').map((r: any) => r.user_id)).size

    // Anonymous scanner volume (all calls including unauthenticated)
    const totalCalls24h = rows24h.length
    const totalCalls7d = rows7d.length
    const anonScans24h = rows24h.filter((r: any) => r.user_id === 'anon' && r.action === 'scan').length
    const anonScans7d = rows7d.filter((r: any) => r.user_id === 'anon' && r.action === 'scan').length

    // Calls by action (7d)
    const actionMap: Record<string, { calls: number; users: Set<string> }> = {}
    for (const r of rows7d) {
      if (!actionMap[r.action]) actionMap[r.action] = { calls: 0, users: new Set() }
      actionMap[r.action].calls++
      actionMap[r.action].users.add(r.user_id)
    }
    const byAction7d = Object.entries(actionMap)
      .map(([action, v]) => ({ action, calls: v.calls, unique_users: v.users.size }))
      .sort((a, b) => b.calls - a.calls)

    // Top 10 users (7d)
    const userMap: Record<string, { calls: number; last_seen: string; actions: Set<string> }> = {}
    for (const r of rows7d) {
      if (!userMap[r.user_id]) userMap[r.user_id] = { calls: 0, last_seen: r.created_at, actions: new Set() }
      userMap[r.user_id].calls++
      userMap[r.user_id].actions.add(r.action)
      if (r.created_at > userMap[r.user_id].last_seen) userMap[r.user_id].last_seen = r.created_at
    }
    const topUsers7d = Object.entries(userMap)
      .sort((a, b) => b[1].calls - a[1].calls)
      .slice(0, 10)
      .map(([uid, v]) => ({
        user_id: uid.slice(0, 8) + '…',
        calls: v.calls,
        last_seen: v.last_seen,
        actions: Array.from(v.actions),
      }))

    // Scanner stats (30d)
    const uniqueScanners = new Set(scans30d.map((r: any) => r.user_id)).size

    // Hourly volume (24h)
    const hourBuckets: Record<string, number> = {}
    for (const r of rows24h) {
      const h = r.created_at.slice(0, 13) + ':00:00Z'
      hourBuckets[h] = (hourBuckets[h] || 0) + 1
    }
    const hourlyVolume = Object.entries(hourBuckets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hour, calls]) => ({ hour, calls }))

    // Memory categories
    const categoryBreakdown: Record<string, number> = {}
    for (const row of (memoriesCat.data || [])) {
      const cat = (row as any).category || 'other'
      categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + 1
    }

    return c.json({
      generated_at: new Date().toISOString(),
      users: { dau, wau, mau },
      api_calls: {
        by_action_7d: byAction7d,
        total_7d: totalCalls7d,
        total_24h: totalCalls24h,
        anon_scans_24h: anonScans24h,
        anon_scans_7d: anonScans7d,
      },
      top_users_7d: topUsers7d,
      scanner: {
        total_scans_30d: scans30d.length,
        unique_scanners_30d: uniqueScanners,
      },
      memories: {
        total_all_time: memoriesTotal.count ?? 0,
        by_category_30d: categoryBreakdown,
      },
      hourly_volume_24h: hourlyVolume,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

admin.get('/repos', async (c) => {
  try {
    const client = sb()
    const monthStart = new Date()
    monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0)

    const { data } = await client
      .from('engram_audit_log')
      .select('metadata, created_at')
      .eq('action', 'scan')
      .gte('created_at', monthStart.toISOString())

    const repoMap: Record<string, { scans: number; last_seen: string; findings: number }> = {}
    for (const row of data ?? []) {
      const repo = (row as any).metadata?.repo
      if (!repo || repo === 'unknown') continue
      if (!repoMap[repo]) repoMap[repo] = { scans: 0, last_seen: (row as any).created_at, findings: 0 }
      repoMap[repo].scans++
      if ((row as any).metadata?.score >= 60) repoMap[repo].findings++
      if ((row as any).created_at > repoMap[repo].last_seen) repoMap[repo].last_seen = (row as any).created_at
    }

    const repos = Object.entries(repoMap)
      .map(([repo, v]) => ({ repo, ...v }))
      .sort((a, b) => b.scans - a.scans)
      .slice(0, 100)

    return c.json({
      generated_at: new Date().toISOString(),
      total_repos_this_month: repos.length,
      repos,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

export { admin }
