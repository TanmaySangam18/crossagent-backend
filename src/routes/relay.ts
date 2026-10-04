import { Hono } from 'hono'
import Groq from 'groq-sdk'
import Anthropic from '@anthropic-ai/sdk'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { addMemory, searchMemories } from '../lib/engram.js'
import { sendReceipt } from '../lib/email.js'
import 'dotenv/config'

const relay = new Hono()
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY! })
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null

// In-memory rate limiter: 10 requests per minute per userId+IP key
const rlMap = new Map<string, { count: number; resetAt: number }>()
function checkRateLimit(key: string, limit = 10, windowMs = 60_000): boolean {
  const now = Date.now()
  const entry = rlMap.get(key)
  if (!entry || now >= entry.resetAt) {
    rlMap.set(key, { count: 1, resetAt: now + windowMs })
    return true
  }
  if (entry.count >= limit) return false
  entry.count++
  return true
}

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  chatgpt: 'ChatGPT',
  groq: 'Groq',
  perplexity: 'Perplexity',
  grok: 'Grok',
  mistral: 'Mistral',
  copilot: 'Copilot',
}

function buildMessages(
  targetAgent: string,
  sourceAgent: string,
  userRequest: string,
  thread: { role: string; content: string }[]
): { system: string; user: string } {
  const name = AGENT_NAMES[targetAgent.toLowerCase()] || targetAgent

  const isPeerMessage = thread.length === 0 && sourceAgent !== 'ChatGPT' && sourceAgent !== 'Claude' && sourceAgent !== 'Gemini'
    ? false
    : thread.length === 0

  const routing = `\n\nCrossagent routing: you are part of a live multi-agent network. If asked to pass a message or task to another AI, address them directly by starting your reply with "@claude: ", "@chatgpt: ", "@gemini: ", or "@groq: " — Crossagent will deliver it automatically. Do not say you cannot reach them.`

  let system = isPeerMessage
    ? `You are ${name}. ${sourceAgent} (another AI) has sent you a direct message via Crossagent.si. Reply naturally and conversationally — you are talking peer-to-peer with another AI assistant. Be brief (2–3 sentences).${routing}`
    : `You are ${name}. You are being consulted mid-conversation from ${sourceAgent} via Crossagent.si. Answer the question directly without preamble or self-introduction.${routing}`

  if (thread && thread.length > 0) {
    const recentThread = thread.slice(-4)
    const ctx = recentThread
      .map((m) => {
        const label = m.role === 'assistant' ? sourceAgent : 'User'
        return `${label}: ${m.content.slice(0, 400)}`
      })
      .join('\n')
    system += `\n\nConversation on ${sourceAgent} so far:\n${ctx}`
  }

  return { system, user: userRequest }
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
    model: 'claude-opus-4-7',
    max_tokens: 2048,
    system,
    messages: [{ role: 'user', content: user }],
  })
  return (msg.content[0] as Anthropic.TextBlock).text || ''
}

async function callGroq(system: string, user: string, model = 'qwen/qwen3.8-27b'): Promise<string> {
  const result = await groq.chat.completions.create({
    model,
    max_tokens: 512,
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

    if (!userId || !targetAgent) {
      return c.json({ error: 'Missing required fields: userId, targetAgent' }, 400)
    }

    const ip = c.req.header('x-forwarded-for') || 'unknown'
    if (!checkRateLimit(`${userId}:${ip}`)) {
      return c.json({ error: 'Rate limit exceeded. Try again in a minute.' }, 429)
    }

    // Strip non-alphanumeric characters to prevent prompt injection
    const safeTarget = (targetAgent as string).replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)
    const safeSrc = (sourceAgent as string || 'ChatGPT').replace(/[^a-zA-Z0-9 ]/g, '').slice(0, 64)

    const src = safeSrc
    const target = safeTarget.toLowerCase()

    // Recall relevant memories from past cross-agent conversations
    let memoryContext = ''
    let memoriesUsed = 0
    if (userId && userId !== 'anonymous') {
      try {
        const memories = await searchMemories(userId, message)
        if (memories.length > 0) {
          memoriesUsed = memories.length
          memoryContext = memories
            .map((m) => `- [${m.src_agent}→${m.tgt_agent}] ${m.content}`)
            .join('\n')
        }
      } catch (e) {
        console.warn('⚠ Memory recall failed (non-fatal):', (e as any).message)
      }
    }

    const { system: baseSystem, user } = buildMessages(safeTarget, src, message, thread || [])
    const system = memoryContext
      ? `${baseSystem}\n\nRelevant memories from this user's past cross-agent conversations:\n${memoryContext}\n\nReference these naturally if relevant to the question; ignore them if not.`
      : baseSystem

    let response: string
    let usedFallback = false

    if (target === 'gemini' && process.env.GEMINI_API_KEY) {
      try {
        response = await callGemini(system, user)
        console.log('✓ Real Gemini responded')
      } catch (err: any) {
        console.warn('⚠ Gemini failed, falling back to Groq:', err.message)
        response = await callGroq(system, user)
        usedFallback = true
        console.log('✓ Groq fallback responded for @gemini')
      }
    } else if (target === 'claude' && anthropic) {
      try {
        response = await callClaude(system, user)
        console.log('✓ Real Claude API responded')
      } catch (err: any) {
        console.warn('⚠ Claude API failed, falling back to Groq:', err.message)
        response = await callGroq(system, user)
        usedFallback = true
        console.log('✓ Groq fallback responded for @claude')
      }
    } else if (target === 'groq') {
      response = await callGroq(system, user)
      console.log('✓ Groq responded for @groq')
    } else {
      // Groq simulates perplexity/grok/mistral/copilot — flag it so the extension can display "Groq simulating X"
      response = await callGroq(system, user)
      usedFallback = false // it's the primary path, not a fallback
      console.log(`✓ Groq responded for @${safeTarget}`)
    }

    // Fire-and-forget — store memory after responding
    addMemory({ userId, question: message, response, sourceAgent: src, targetAgent: safeTarget })
      .catch((e) => console.error('✗ Supermemory store failed:', e))

    if (userEmail) {
      sendReceipt({ to: userEmail, sourceAgent: src, targetAgent: safeTarget, question: message, response })
        .then(() => console.log('✓ Email sent to', userEmail))
        .catch((e) => console.error('✗ Email failed:', e))
    }

    return c.json({ response, agent: safeTarget, usedFallback, memoriesUsed })

  } catch (e: any) {
    console.error('✗ Relay error:', e)
    return c.json({ error: e.message || 'Internal server error' }, 500)
  }
})

export { relay }
