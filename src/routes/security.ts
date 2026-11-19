import { Hono } from 'hono'
import { requireAnyAuth } from '../middleware/auth.js'
import { getAuditLog, getAuditStats, getAnomalies, purgeMemories, saveWebhookConfig, getWebhookConfigs, deleteWebhookConfig, fireWebhooks } from '../lib/audit.js'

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

security.get('/webhooks', async (c) => {
  const userId = c.get('userId')
  const configs = await getWebhookConfigs(userId)
  return c.json({ webhooks: configs })
})

security.post('/webhooks', async (c) => {
  const userId = c.get('userId')
  try {
    const body = await c.req.json()
    const { name, type, url, secret } = body
    if (!name || !type || !url) return c.json({ error: 'name, type, and url required' }, 400)
    if (!['splunk', 'sentinel', 'slack', 'pagerduty'].includes(type)) return c.json({ error: 'type must be splunk, sentinel, slack, or pagerduty' }, 400)
    const config = await saveWebhookConfig(userId, { name, type, url, secret })
    return c.json({ ok: true, webhook: config })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

security.delete('/webhooks/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  await deleteWebhookConfig(userId, id)
  return c.json({ ok: true })
})

security.post('/webhooks/:id/test', async (c) => {
  const userId = c.get('userId')
  try {
    await fireWebhooks(userId, {
      action: 'test', query: 'Engram webhook test payload', ai_model: 'test',
      risk_score: 75, flags: ['TEST']
    })
    return c.json({ ok: true, message: 'Test payload sent to all configured webhooks' })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
