/**
 * Engram — Crossagent's memory engine.
 * Uses Supabase JS client (HTTPS/REST) so it works from Vercel Lambda (IPv4-only).
 * pgvector similarity search is handled via SQL RPCs: engram_search, engram_find_dup.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { GoogleGenerativeAI } from '@google/generative-ai'
import 'dotenv/config'

// ─── Supabase client ──────────────────────────────────────────────────────────

let _sb: SupabaseClient | null = null
function sb(): SupabaseClient {
  if (!_sb) {
    const url = process.env.SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_KEY
    if (!url || !key) throw new Error('SUPABASE_URL or SUPABASE_SERVICE_KEY not set')
    _sb = createClient(url, key, { auth: { persistSession: false } })
  }
  return _sb
}

// ─── Gemini client ────────────────────────────────────────────────────────────

let _genAI: GoogleGenerativeAI | null = null
function genAI(): GoogleGenerativeAI {
  if (!_genAI) {
    if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set')
    _genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  }
  return _genAI
}

// ─── Embedding ────────────────────────────────────────────────────────────────

async function embed(text: string): Promise<number[]> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${process.env.GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'models/gemini-embedding-001',
        content: { parts: [{ text }] },
      }),
    }
  )
  const data = await res.json() as { embedding?: { values: number[] }; error?: { message: string } }
  if (data.error) throw new Error(`Embed error: ${data.error.message}`)
  return data.embedding?.values ?? []
}

// ─── Fact extraction ──────────────────────────────────────────────────────────

interface Fact {
  content: string
  type: 'fact' | 'preference' | 'episode'
}

async function extractFacts(question: string, response: string, targetAgent: string): Promise<Fact[]> {
  const model = genAI().getGenerativeModel({ model: 'gemini-2.5-flash' })
  const prompt = `You are Engram, a memory extraction engine. Extract 1–4 atomic, specific facts about the USER from this AI conversation. Return only valid JSON.

User asked ${targetAgent}: "${question.slice(0, 400)}"
${targetAgent} replied: "${response.slice(0, 600)}"

Rules:
- Each fact is one sentence, ≤ 18 words, about the USER (not generic info)
- type "fact"       → permanent info (name, location, job, tech stack)
- type "preference" → what the user likes, prefers, or wants
- type "episode"    → time-bound activity ("working on X", "studying for Y")
- Skip anything that is generic AI knowledge, not about the user specifically
- Return [] if nothing user-specific can be inferred

Output ONLY this JSON (no prose): [{"content":"...","type":"fact|preference|episode"}]`

  try {
    const r = await model.generateContent(prompt)
    const text = r.response.text().trim()
    const match = text.match(/\[[\s\S]*?\]/)
    if (!match) return []
    const parsed = JSON.parse(match[0]) as Fact[]
    return parsed.filter(f => f.content && ['fact', 'preference', 'episode'].includes(f.type))
  } catch {
    return []
  }
}

// ─── Deduplication via RPC ────────────────────────────────────────────────────

async function findDuplicate(userId: string, vec: number[]): Promise<string | null> {
  if (!process.env.SUPABASE_URL) return null
  const { data, error } = await sb().rpc('engram_find_dup', {
    p_user_id: userId,
    p_embedding: `[${vec.join(',')}]`,
  })
  if (error || !data?.length) return null
  if (data[0].similarity > 0.92) return data[0].id
  return null
}

// ─── Core API ─────────────────────────────────────────────────────────────────

export async function addMemory({
  userId,
  question,
  response,
  sourceAgent,
  targetAgent,
}: {
  userId: string
  question: string
  response: string
  sourceAgent: string
  targetAgent: string
}) {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return
  try {
    const facts = await extractFacts(question, response, targetAgent)
    if (!facts.length) return

    let stored = 0
    for (const fact of facts) {
      const vec = await embed(fact.content)
      const dupId = await findDuplicate(userId, vec)

      if (dupId) {
        await sb().from('engram_memories').update({ is_latest: false }).eq('id', dupId)
      }

      const expiresAt = fact.type === 'episode'
        ? new Date(Date.now() + 21 * 24 * 60 * 60 * 1000).toISOString()
        : null

      await sb().from('engram_memories').insert({
        user_id: userId,
        content: fact.content,
        embedding: `[${vec.join(',')}]`,
        mem_type: fact.type,
        src_agent: sourceAgent,
        tgt_agent: targetAgent,
        expires_at: expiresAt,
      })
      stored++
    }

    console.log(`✓ Engram: stored ${stored} memories for ${userId}`)
    rebuildProfile(userId).catch(() => {})
  } catch (e) {
    console.warn('⚠ Engram addMemory failed (non-fatal):', (e as any).message)
  }
}

export async function searchMemories(
  userId: string,
  query: string,
  limit = 5
): Promise<Array<{ id: string; content: string; mem_type: string; src_agent: string; tgt_agent: string; score: number }>> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return []
  try {
    const vec = await embed(query)
    const { data, error } = await sb().rpc('engram_search', {
      p_user_id: userId,
      p_embedding: `[${vec.join(',')}]`,
      p_limit: limit,
    })
    if (error) throw new Error(error.message)
    return (data ?? []).filter((r: any) => r.score > 0.45)
  } catch (e) {
    console.warn('⚠ Engram searchMemories failed (non-fatal):', (e as any).message)
    return []
  }
}

export async function listAllMemories(userId: string) {
  if (!process.env.SUPABASE_URL) return []
  try {
    const { data, error } = await sb()
      .from('engram_memories')
      .select('id, content, mem_type, src_agent, tgt_agent, strength, created_at, expires_at')
      .eq('user_id', userId)
      .eq('is_latest', true)
      .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(100)
    if (error) throw new Error(error.message)
    return data ?? []
  } catch {
    return []
  }
}

export async function deleteMemory(userId: string, id: string) {
  if (!process.env.SUPABASE_URL) return
  try {
    await sb().from('engram_memories').update({ is_latest: false }).eq('id', id).eq('user_id', userId)
  } catch (e) {
    console.warn('⚠ Engram deleteMemory failed:', (e as any).message)
  }
}

export async function askMemory(userId: string, question: string): Promise<string> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) {
    return 'Memory backend not configured.'
  }
  try {
    const memories = await searchMemories(userId, question, 10)
    if (!memories.length) {
      return "I don't have any memories about that yet. Start chatting with agents to build your memory."
    }

    const context = memories
      .map(m => {
        const via = m.src_agent && m.tgt_agent ? ` [via ${m.src_agent}→${m.tgt_agent}]` : ''
        return `- ${m.content}${via}`
      })
      .join('\n')

    const model = genAI().getGenerativeModel({ model: 'gemini-2.5-flash' })
    const prompt = `You are Engram, a personal memory assistant. Answer the user's question using only these stored memories. Be concise, direct, and conversational. If the memories don't fully answer the question, say so.

Stored memories:
${context}

User's question: "${question}"

Answer:`

    const r = await model.generateContent(prompt)
    return r.response.text().trim()
  } catch (e) {
    return `Could not retrieve memories: ${(e as any).message}`
  }
}

export async function getProfile(userId: string): Promise<{ static_facts: string[]; dynamic_ctx: string[] }> {
  if (!process.env.SUPABASE_URL) return { static_facts: [], dynamic_ctx: [] }
  try {
    const { data } = await sb().from('engram_profiles').select('static_facts, dynamic_ctx').eq('user_id', userId).single()
    if (!data) return { static_facts: [], dynamic_ctx: [] }
    return { static_facts: data.static_facts, dynamic_ctx: data.dynamic_ctx }
  } catch {
    return { static_facts: [], dynamic_ctx: [] }
  }
}

export async function countMonthlyMemories(userId: string): Promise<number> {
  if (!process.env.SUPABASE_URL) return 0
  try {
    const start = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString()
    const { count } = await sb()
      .from('engram_memories')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .gte('created_at', start)
    return count ?? 0
  } catch {
    return 0
  }
}

// ─── Profile rebuild ──────────────────────────────────────────────────────────

async function rebuildProfile(userId: string) {
  if (!process.env.SUPABASE_URL) return
  try {
    const { data } = await sb()
      .from('engram_memories')
      .select('content, mem_type')
      .eq('user_id', userId)
      .eq('is_latest', true)
      .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(40)
    if (!data?.length) return

    const facts = data.filter((r: any) => ['fact', 'preference'].includes(r.mem_type))
    const episodes = data.filter((r: any) => r.mem_type === 'episode')

    await sb().from('engram_profiles').upsert({
      user_id: userId,
      static_facts: facts.slice(0, 12).map((r: any) => r.content),
      dynamic_ctx: episodes.slice(0, 6).map((r: any) => r.content),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id' })
  } catch {
    // non-fatal
  }
}
