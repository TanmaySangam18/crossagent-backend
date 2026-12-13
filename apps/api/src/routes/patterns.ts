import { Hono } from 'hono'
import { requireAuth } from '../middleware/auth.js'

type Env = { Variables: { userId: string } }
export const patterns = new Hono<Env>()

patterns.use('*', requireAuth)

patterns.get('/', async (c) => {
  const userId = c.get('userId')
  try {
    const { getPatternReport } = await import('../lib/patterns.js')
    const report = await getPatternReport(userId)
    return c.json(report)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
