import { Hono } from 'hono'
import { createSpace, listSpaces, deleteSpace, assignMemoryToSpace, listMemoriesInSpace } from '../lib/engram.js'
import { requireAuth } from '../middleware/auth.js'

type Env = { Variables: { userId: string } }
export const spaces = new Hono<Env>()

spaces.use('*', requireAuth)

spaces.get('/', async (c) => {
  const userId = c.get('userId')
  try {
    return c.json({ spaces: await listSpaces(userId) })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

spaces.post('/', async (c) => {
  const userId = c.get('userId')
  try {
    const { name, description, color } = await c.req.json()
    if (!name) return c.json({ error: 'name required' }, 400)
    const space = await createSpace(userId, name.trim(), description?.trim() || '', color || '#3b82f6')
    return c.json({ space }, 201)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

spaces.delete('/:id', async (c) => {
  const userId = c.get('userId')
  const id = c.req.param('id')
  try {
    await deleteSpace(userId, id)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

spaces.post('/:id/assign', async (c) => {
  const userId = c.get('userId')
  const spaceId = c.req.param('id')
  try {
    const { memoryId } = await c.req.json()
    if (!memoryId) return c.json({ error: 'memoryId required' }, 400)
    await assignMemoryToSpace(userId, memoryId, spaceId)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

spaces.post('/unassign', async (c) => {
  const userId = c.get('userId')
  try {
    const { memoryId } = await c.req.json()
    if (!memoryId) return c.json({ error: 'memoryId required' }, 400)
    await assignMemoryToSpace(userId, memoryId, null)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

spaces.get('/:id/memories', async (c) => {
  const userId = c.get('userId')
  const spaceId = c.req.param('id')
  try {
    return c.json({ memories: await listMemoriesInSpace(userId, spaceId) })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
