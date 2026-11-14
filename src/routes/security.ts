import { Hono } from 'hono'
import { requireAnyAuth } from '../middleware/auth.js'
import { getAuditLog, getAuditStats, getAnomalies, purgeMemories } from '../lib/audit.js'

type Env = { Variables: { userId: string } }
export const security = new Hono<Env>()

security.use('*', requireAnyAuth)

security.get('/audit', async (c) => {
  const userId = c.get('userId')
  const limit = Math.min(parseInt(c.req.query('limit') || '50'), 200)
  const events = await getAuditLog(userId, limit)
  return c.json({ events })
})

security.get('/anomalies', async (c) => {
  const userId = c.get('userId')
  const anomalies = await getAnomalies(userId)
  return c.json({ anomalies })
})

security.get('/stats', async (c) => {
  const userId = c.get('userId')
  const stats = await getAuditStats(userId)
  return c.json(stats)
})

security.delete('/purge', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json().catch(() => ({}))
    const category = body.category || undefined
    await purgeMemories(userId, category)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
