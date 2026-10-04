import { Hono } from 'hono'
import { countMonthlyMemories, listAllMemories, deleteMemory, searchMemories, askMemory, getProfile, addMemory } from '../lib/engram.js'
import { sendReceipt } from '../lib/email.js'

const memory = new Hono()

memory.get('/usage', async (c) => {
  const userId = c.req.query('userId')
  if (!userId) return c.json({ error: 'userId required' }, 400)
  const count = await countMonthlyMemories(userId)
  return c.json({ count, limit: 200, allowed: count < 200 })
})

memory.get('/list', async (c) => {
  const userId = c.req.query('userId')
  if (!userId) return c.json({ error: 'userId required' }, 400)
  try {
    const memories = await listAllMemories(userId)
    return c.json({ memories })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/search', async (c) => {
  const userId = c.req.query('userId')
  const q = c.req.query('q')
  if (!userId || !q) return c.json({ error: 'userId and q required' }, 400)
  try {
    const memories = await searchMemories(userId, q)
    return c.json({ memories })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/profile', async (c) => {
  const userId = c.req.query('userId')
  if (!userId) return c.json({ error: 'userId required' }, 400)
  try {
    const profile = await getProfile(userId)
    return c.json({ profile })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// DELETE /memory/delete/:id?userId=  (id is a UUID string)
memory.delete('/delete/:id', async (c) => {
  const userId = c.req.query('userId')
  const id = c.req.param('id')
  if (!userId || !id) return c.json({ error: 'userId and id required' }, 400)
  try {
    await deleteMemory(userId, id)
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /memory/ask — natural language query over user's memories
memory.post('/ask', async (c) => {
  try {
    const { userId, question } = await c.req.json()
    if (!userId || !question) return c.json({ error: 'userId and question required' }, 400)
    const response = await askMemory(userId, question)
    return c.json({ response })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /memory/store — called by extension after every native response
memory.post('/store', async (c) => {
  try {
    const { userId, userEmail, sourceAgent, targetAgent, message, response } = await c.req.json()
    if (!userId) return c.json({ error: 'userId required' }, 400)

    // Store in Engram synchronously — return debug info
    let debug: any = {}
    try {
      await addMemory({ userId, question: message, response, sourceAgent, targetAgent })
      debug.engram = 'ok'
    } catch (storeErr: any) {
      console.error('✗ Engram store failed:', storeErr.message)
      debug.engram = `error: ${storeErr.message}`
    }

    const { listAllMemories } = await import('../lib/engram.js')
    debug.memories = (await listAllMemories(userId)).length

    if (userEmail) {
      sendReceipt({ to: userEmail, sourceAgent, targetAgent, question: message, response }).catch(() => {})
    }
    return c.json({ ok: true, debug })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

export { memory }
