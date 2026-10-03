import { Hono } from 'hono'
import Groq from 'groq-sdk'
import Anthropic from '@anthropic-ai/sdk'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { storeInteraction } from '../lib/mem0.js'
import { sendReceipt } from '../lib/email.js'
import 'dotenv/config'

const relay = new Hono()
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY! })
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  chatgpt: 'ChatGPT',
  groq: 'Groq',
}

function buildMessages(
  targetAgent: string,
  sourceAgent: string,
  userRequest: string,
  thread: { role: string; content: string }[]
): { system: string; user: string } {
  const name = AGENT_NAMES[targetAgent.toLowerCase()] || targetAgent

  const system = `You are ${name}. You are being called into a live conversation happening on ${sourceAgent} via Crossagent.si, a protocol that lets multiple AI agents collaborate in the same thread. Be direct and natural. Do not introduce yourself or explain what you are doing — just respond to the task.`

  let user = userRequest

  if (thread && thread.length > 0) {
    const recentThread = thread.slice(-6) // last 6 messages to keep context tight
    const ctx = recentThread
      .map((m) => {
        const speaker = m.role === 'assistant' ? sourceAgent : 'User'
        return `${speaker}: ${m.content.slice(0, 800)}`
      })
      .join('\n\n')
    user = `Here is the recent conversation on ${sourceAgent}:\n\n${ctx}\n\n---\n\n${userRequest}`
  }

  return { system, user }
}

async function callGemini(system: string, user: string): Promise<string> {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)
  const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash', systemInstruction: system })
  const chat = model.startChat({ history: [] })
  const result = await chat.sendMessage(user)
  return result.response.text()
}

async function callClaude(system: string, user: string): Promise<string> {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY not configured')
  const msg = await anthropic.messages.create({
    model: 'claude-opus-4-5',
    max_tokens: 2048,
    system,
    messages: [{ role: 'user', content: user }],
  })
  return (msg.content[0] as Anthropic.TextBlock).text || ''
}

async function callGroq(system: string, user: string, model = 'llama-3.1-8b-instant'): Promise<string> {
  const result = await groq.chat.completions.create({
    model,
    max_tokens: 1024,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  })
  return result.choices[0]?.message?.content || ''
}

relay.post('/', async (c) => {
  try {
    const { userId, userEmail, sourceAgent, targetAgent, message, thread } = await c.req.json()

    if (!userId || !targetAgent || !message) {
      return c.json({ error: 'Missing required fields: userId, targetAgent, message' }, 400)
    }

    const src = sourceAgent || 'ChatGPT'
    const { system, user } = buildMessages(targetAgent, src, message, thread || [])
    const target = targetAgent.toLowerCase()

    let response: string

    if (target === 'gemini' && process.env.GEMINI_API_KEY) {
      try {
        response = await callGemini(system, user)
        console.log('✓ Real Gemini responded')
      } catch (err: any) {
        console.warn('⚠ Gemini failed, falling back to Groq:', err.message)
        response = await callGroq(system, user)
        console.log('✓ Groq fallback responded for @gemini')
      }
    } else if (target === 'claude' && anthropic) {
      try {
        response = await callClaude(system, user)
        console.log('✓ Real Claude API responded')
      } catch (err: any) {
        console.warn('⚠ Claude API failed, falling back to Groq:', err.message)
        response = await callGroq(system, user)
        console.log('✓ Groq fallback responded for @claude')
      }
    } else if (target === 'groq') {
      response = await callGroq(system, user)
      console.log('✓ Groq responded for @groq')
    } else {
      response = await callGroq(system, user)
      console.log(`✓ Groq responded for @${targetAgent}`)
    }

    try {
      await storeInteraction({ userId, sourceAgent: src, targetAgent, question: message, response })
      console.log('✓ Stored in Mem0')
    } catch (e) {
      console.error('✗ Mem0 store failed:', e)
    }

    if (userEmail) {
      try {
        await sendReceipt({ to: userEmail, sourceAgent: src, targetAgent, question: message, response })
        console.log('✓ Email sent to', userEmail)
      } catch (e) {
        console.error('✗ Email failed:', e)
      }
    }

    return c.json({ response, agent: targetAgent })

  } catch (e: any) {
    console.error('✗ Relay error:', e)
    return c.json({ error: e.message || 'Internal server error' }, 500)
  }
})

export { relay }
