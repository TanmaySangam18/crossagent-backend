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

function buildSystemPrompt(targetAgent: string, sourceAgent: string, thread: { role: string; content: string }[]): string {
  const agentNames: Record<string, string> = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT' }
  const name = agentNames[targetAgent.toLowerCase()] || targetAgent

  let prompt = `You are ${name}, being called into a live conversation on ${sourceAgent} via Crossagent.si — a protocol that lets AI agents collaborate in the same thread.`

  if (thread.length > 0) {
    prompt += `\n\nYou have been shown the FULL conversation that just happened on ${sourceAgent}. You can see exactly what was said:\n\n`
    prompt += thread
      .map((m) => `${m.role === 'assistant' ? sourceAgent : 'User'}: ${m.content}`)
      .join('\n')
    prompt += `\n\nYou can reference anything from this conversation. Respond naturally as ${name}, as if you just joined the thread and read everything above.`
  } else {
    prompt += ` Respond naturally as ${name}.`
  }

  return prompt
}

async function callGemini(systemPrompt: string, message: string): Promise<string> {
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)
  const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash', systemInstruction: systemPrompt })
  const chat = model.startChat({ history: [] })
  const result = await chat.sendMessage(message)
  return result.response.text()
}

async function callClaude(systemPrompt: string, message: string): Promise<string> {
  if (!anthropic) throw new Error('ANTHROPIC_API_KEY not configured')
  const msg = await anthropic.messages.create({
    model: 'claude-opus-4-5',
    max_tokens: 2048,
    system: systemPrompt,
    messages: [{ role: 'user', content: message }],
  })
  return (msg.content[0] as Anthropic.TextBlock).text || ''
}

async function callGroq(systemPrompt: string, message: string): Promise<string> {
  const result = await groq.chat.completions.create({
    model: 'qwen/qwen3.8-27b',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: message },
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

    const systemPrompt = buildSystemPrompt(targetAgent, sourceAgent || 'ChatGPT', thread || [])

    let response: string
    const target = targetAgent.toLowerCase()

    if (target === 'gemini' && process.env.GEMINI_API_KEY) {
      try {
        response = await callGemini(systemPrompt, message)
        console.log('✓ Real Gemini responded')
      } catch (geminiErr: any) {
        console.warn('⚠ Gemini failed, falling back to Groq:', geminiErr.message)
        response = await callGroq(systemPrompt, message)
        console.log('✓ Groq fallback responded for @gemini')
      }
    } else if (target === 'claude' && anthropic) {
      try {
        response = await callClaude(systemPrompt, message)
        console.log('✓ Real Claude API responded')
      } catch (claudeErr: any) {
        console.warn('⚠ Claude API failed, falling back to Groq:', claudeErr.message)
        response = await callGroq(systemPrompt, message)
        console.log('✓ Groq fallback responded for @claude')
      }
    } else {
      response = await callGroq(systemPrompt, message)
      console.log(`✓ Groq responded for @${targetAgent}`)
    }

    try {
      await storeInteraction({ userId, sourceAgent, targetAgent, question: message, response })
      console.log('✓ Stored in Mem0')
    } catch (e) {
      console.error('✗ Mem0 store failed:', e)
    }

    if (userEmail) {
      try {
        await sendReceipt({ to: userEmail, sourceAgent, targetAgent, question: message, response })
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
