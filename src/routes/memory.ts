import { Hono } from 'hono'
import Groq from 'groq-sdk'
import { storeInteraction, recallActivity, listMemories, countMonthlyInteractions } from '../lib/mem0.js'
import { sendReceipt } from '../lib/email.js'

const memory = new Hono()
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY! })

// Check if user is allowed another interaction (free tier = 25/month)
memory.get('/usage', async (c) => {
  const userId = c.req.query('userId')
  if (!userId) return c.json({ error: 'userId required' }, 400)
  try {
    const count = await countMonthlyInteractions(userId)
    const FREE_LIMIT = 25
    return c.json({ count, limit: FREE_LIMIT, allowed: count < FREE_LIMIT })
  } catch (e: any) {
    // On error, allow the interaction so we never silently block users
    return c.json({ count: 0, limit: 25, allowed: true })
  }
})

// Called by the extension after it gets a real AI response — stores in Mem0 + sends email
memory.post('/store', async (c) => {
  try {
    const { userId, userEmail, sourceAgent, targetAgent, message, response } = await c.req.json()
    if (!userId) return c.json({ error: 'userId required' }, 400)

    await storeInteraction({ userId, sourceAgent, targetAgent, question: message, response })

    if (userEmail) {
      sendReceipt({ to: userEmail, sourceAgent, targetAgent, question: message, response }).catch(() => {})
    }

    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.get('/list', async (c) => {
  const userId = c.req.query('userId')
  if (!userId) return c.json({ error: 'userId required' }, 400)
  try {
    const memories = await listMemories(userId)
    return c.json({ memories })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

memory.post('/ask', async (c) => {
  const { userId, question } = await c.req.json()

  const memories = await recallActivity(userId, question)
  const memoryContext = memories.map((m: any) => `- ${m.memory}`).join('\n')

  const result = await groq.chat.completions.create({
    model: 'qwen/qwen3.8-27b',
    messages: [
      {
        role: 'system',
        content: `You are Claude, an AI with memory of your cross-agent activity. Here is your activity log:\n\n${memoryContext || 'No activity yet.'}\n\nAnswer the user naturally based on this memory.`,
      },
      { role: 'user', content: question },
    ],
  })

  const response = result.choices[0]?.message?.content || ''
  return c.json({ response })
})

export { memory }
