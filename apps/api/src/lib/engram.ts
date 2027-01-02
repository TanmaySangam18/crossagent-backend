/**
 * Engram — Crossagent's memory engine.
 * Uses Supabase JS client (HTTPS/REST) so it works from Vercel Lambda (IPv4-only).
 * pgvector similarity search is handled via SQL RPCs: engram_search, engram_find_dup.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { encrypt, safeDecrypt } from './crypto.js'
import { buildReceipt, GENESIS_HASH, type IntentTag, type ReceiptRecord, type CapabilityPlane, type WriteTrust } from './merkle.js'
import { sanitize } from './sanitizer.js'
import 'dotenv/config'

// ─── B-Kernel enforcement gate (Theorem 2: Non-Elevation) ────────────────────
// Runtime guard: N-plane writes MUST be W_T. Any code path that violates this
// is rejected here — not just in the post-hoc chain verifier.
function bKernelGate(plane: CapabilityPlane, writeTrust: WriteTrust): void {
  if (plane === 'N' && writeTrust !== 'W_T') {
    throw new Error('B-Kernel: N-plane writes require W_T trust. Theorem 2 (Non-Elevation): φ(N) is invariant under W_U writes.')
  }
  if (plane === 'D' && writeTrust === 'W_T') {
    throw new Error('B-Kernel: W_T trust is reserved for N-plane normative writes. D-plane uses W_U.')
  }
}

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

const VALID_CATEGORIES = ['work', 'tech', 'personal', 'learning', 'preferences', 'projects', 'people', 'other'] as const
type Category = typeof VALID_CATEGORIES[number]

interface Fact {
  content: string
  type: 'fact' | 'preference' | 'episode'
  category: Category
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
- category: exactly one of work|tech|personal|learning|preferences|projects|people|other
  work        → job, role, company, career, colleagues
  tech        → tools, languages, frameworks, software, dev environment
  personal    → name, age, location, family, health, identity
  learning    → courses, studying, books, certifications, goals
  preferences → likes, dislikes, habits, communication style, aesthetic
  projects    → side projects, startups, initiatives, products being built
  people      → contacts, relationships, mentors, collaborators
  other       → anything else
- Skip anything that is generic AI knowledge, not about the user specifically
- Return [] if nothing user-specific can be inferred

Output ONLY this JSON (no prose): [{"content":"...","type":"fact|preference|episode","category":"work|tech|personal|learning|preferences|projects|people|other"}]`

  try {
    const r = await model.generateContent(prompt)
    const text = r.response.text().trim()
    const match = text.match(/\[[\s\S]*?\]/)
    if (!match) return []
    const parsed = JSON.parse(match[0]) as Fact[]
    return parsed.filter(f => f.content && ['fact', 'preference', 'episode'].includes(f.type))
      .map(f => ({ ...f, category: VALID_CATEGORIES.includes(f.category) ? f.category : 'other' }))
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

// ─── ENGRAM v2: Receipt chain helper ─────────────────────────────────────────

async function getLatestReceiptHash(userId: string): Promise<string> {
  if (!process.env.SUPABASE_URL) return GENESIS_HASH
  try {
    const { data } = await sb()
      .from('engram_receipts')
      .select('content_hash')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
    return data?.[0]?.content_hash ?? GENESIS_HASH
  } catch {
    return GENESIS_HASH
  }
}

// ─── Core API ─────────────────────────────────────────────────────────────────

export async function addMemory({
  userId,
  question,
  response,
  sourceAgent,
  targetAgent,
  namespace = 'default',
}: {
  userId: string
  question: string
  response: string
  sourceAgent: string
  targetAgent: string
  namespace?: string
}) {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return
  try {
    const facts = await extractFacts(question, response, targetAgent)
    if (!facts.length) return

    let stored = 0
    for (const fact of facts) {
      // VPI sanitizer: strip invisible Unicode, hidden HTML, system injection
      const scan = sanitize(fact.content)
      if (scan.blocked) {
        console.warn(`⚠ Engram: blocked memory (risk=${scan.riskScore}): ${scan.stripped.join(', ')}`)
        continue
      }

      const safeContent = scan.sanitized
      const vec = await embed(safeContent)
      const dupId = await findDuplicate(userId, vec)

      if (dupId) {
        await sb().from('engram_memories').update({ is_latest: false }).eq('id', dupId)
      }

      const expiresAt = fact.type === 'episode'
        ? new Date(Date.now() + 21 * 24 * 60 * 60 * 1000).toISOString()
        : null

      const encryptedContent = process.env.ENGRAM_MASTER_KEY
        ? encrypt(safeContent, userId)
        : safeContent

      // Build Merkle receipt (D-plane, W_U — untrusted write)
      bKernelGate('D', 'W_U')
      const parentHash = await getLatestReceiptHash(userId)
      const receipt = buildReceipt({
        content: safeContent,
        userId,
        intentTag: fact.type as IntentTag,
        plane: 'D',
        writeTrust: 'W_U',
        parentHash,
      })

      // Store receipt first (FK constraint)
      await sb().from('engram_receipts').insert({
        id: receipt.id,
        content_hash: receipt.contentHash,
        parent_hash: receipt.parentHash,
        intent_tag: receipt.intentTag,
        plane: receipt.plane,
        write_trust: receipt.writeTrust,
        user_id: userId,
        witness_signature: receipt.witnessSignature ?? null,
      })

      await sb().from('engram_memories').insert({
        user_id: userId,
        content: encryptedContent,
        embedding: `[${vec.join(',')}]`,
        mem_type: fact.type,
        category: fact.category || 'other',
        src_agent: sourceAgent,
        tgt_agent: targetAgent,
        expires_at: expiresAt,
        namespace,
        plane: 'D',
        write_trust: 'W_U',
        receipt_id: receipt.id,
        provenance: { scan_stripped: scan.stripped, risk_score: scan.riskScore },
      })
      stored++
    }

    console.log(`✓ Engram: stored ${stored} memories for ${userId}`)
    rebuildProfile(userId).catch(() => {})
  } catch (e) {
    console.warn('⚠ Engram addMemory failed (non-fatal):', (e as any).message)
  }
}

async function rerankWithGemini(
  query: string,
  memories: Array<{ id: string; content: string; mem_type: string; src_agent: string; tgt_agent: string; score: number }>
): Promise<typeof memories> {
  if (memories.length < 3 || !process.env.GEMINI_API_KEY) return memories
  try {
    const model = genAI().getGenerativeModel({ model: 'gemini-2.5-flash' })
    const prompt = `Rerank these memory snippets by relevance to the query. Return ONLY a JSON array of their indices from most to least relevant (e.g. [2,0,1]).

Query: "${query.slice(0, 200)}"

Memories:
${memories.slice(0, 10).map((m, i) => `[${i}] ${m.content.slice(0, 150)}`).join('\n')}

JSON array only:`
    const r = await model.generateContent(prompt)
    const match = r.response.text().trim().match(/\[[\d,\s]+\]/)
    if (!match) return memories
    const order: number[] = JSON.parse(match[0])
    if (!order.length || order.some(i => i < 0 || i >= memories.length)) return memories
    const seen = new Set(order)
    return [
      ...order.map(i => memories[i]).filter(Boolean),
      ...memories.filter((_, i) => !seen.has(i)),
    ]
  } catch {
    return memories
  }
}

export async function searchMemories(
  userId: string,
  query: string,
  limit = 5,
  namespace = 'default',
  rerank = false
): Promise<Array<{ id: string; content: string; mem_type: string; src_agent: string; tgt_agent: string; score: number }>> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return []
  try {
    const vec = await embed(query)
    // Hybrid: 0.65 × vector cosine + 0.25 × BM25 full-text + 0.10 × recency
    const { data, error } = await sb().rpc('engram_search_hybrid', {
      p_user_id: userId,
      p_embedding: `[${vec.join(',')}]`,
      p_query: query,
      p_limit: limit,
      p_namespace: namespace,
    })
    if (error) {
      // Migration not yet applied — fall back to pure vector search
      const { data: vdata, error: verr } = await sb().rpc('engram_search', {
        p_user_id: userId,
        p_embedding: `[${vec.join(',')}]`,
        p_limit: limit,
        p_namespace: namespace,
      })
      if (verr) throw new Error(verr.message)
      return (vdata ?? [])
        .filter((r: any) => r.score > 0.45)
        .map((r: any) => ({ ...r, content: safeDecrypt(r.content, userId) }))
    }
    const results = (data ?? [])
      .filter((r: any) => r.score > 0.08)
      .map((r: any) => ({ ...r, content: safeDecrypt(r.content, userId) }))
    return rerank ? rerankWithGemini(query, results) : results
  } catch (e) {
    console.warn('⚠ Engram searchMemories failed (non-fatal):', (e as any).message)
    return []
  }
}

export async function listAllMemories(userId: string, namespace?: string) {
  if (!process.env.SUPABASE_URL) return []
  try {
    let q = sb()
      .from('engram_memories')
      .select('id, content, mem_type, category, src_agent, tgt_agent, namespace, strength, created_at, expires_at')
      .eq('user_id', userId)
      .eq('is_latest', true)
      .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(100)
    if (namespace) q = q.eq('namespace', namespace) as typeof q
    const { data, error } = await q
    if (error) throw new Error(error.message)
    return (data ?? []).map((m: any) => ({ ...m, content: safeDecrypt(m.content, userId) }))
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

export async function updateMemory(userId: string, id: string, content: string) {
  if (!process.env.SUPABASE_URL) return
  const vec = await embed(content)
  const storedContent = process.env.ENGRAM_MASTER_KEY ? encrypt(content, userId) : content
  await sb()
    .from('engram_memories')
    .update({ content: storedContent, embedding: `[${vec.join(',')}]` })
    .eq('id', id)
    .eq('user_id', userId)
}

export async function addManualMemory(userId: string, text: string) {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return
  const vec = await embed(text)
  const dupId = await findDuplicate(userId, vec)
  if (dupId) {
    await sb().from('engram_memories').update({ is_latest: false }).eq('id', dupId)
  }
  await sb().from('engram_memories').insert({
    user_id: userId,
    content: text,
    embedding: `[${vec.join(',')}]`,
    mem_type: 'fact',
    category: 'other',
    src_agent: 'manual',
    tgt_agent: 'manual',
    expires_at: null,
  })
  rebuildProfile(userId).catch(() => {})
}

export async function importFromUrl(userId: string, url: string): Promise<number> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return 0

  // Use Jina Reader — handles JS-rendered pages, LinkedIn, GitHub profiles, etc.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  let text: string
  try {
    const res = await fetch(`https://r.jina.ai/${url}`, {
      signal: controller.signal,
      headers: { 'Accept': 'text/plain', 'X-No-Cache': 'true' },
    })
    if (!res.ok) throw new Error(`Could not read that page (HTTP ${res.status})`)
    const raw = await res.text()
    text = raw.replace(/\s+/g, ' ').trim().slice(0, 6000)
  } finally {
    clearTimeout(timer)
  }

  if (text.length < 50) throw new Error('Page content too short or empty — try a different URL')

  // Extract facts via Gemini
  const model = genAI().getGenerativeModel({ model: 'gemini-2.5-flash' })
  const prompt = `You are Engram, a memory extraction engine. The user has shared a webpage. Extract specific facts ABOUT THE USER from this content — it could be their LinkedIn, portfolio, GitHub, blog, or any page about them.

Page content:
"${text}"

Rules:
- Each fact is one sentence, ≤ 20 words, specifically about the person who owns or wrote this page
- type "fact"       → permanent info (name, location, job, company, tech stack, education)
- type "preference" → what they like, their style, their interests
- type "episode"    → current activities ("currently working at X", "building Y")
- category: exactly one of work|tech|personal|learning|preferences|projects|people|other
- Skip generic page content not about the person
- Return [] if nothing person-specific can be inferred

Output ONLY valid JSON (no prose): [{"content":"...","type":"fact|preference|episode","category":"work|tech|personal|learning|preferences|projects|people|other"}]`

  let facts: Array<{ content: string; type: 'fact' | 'preference' | 'episode' }> = []
  try {
    const r = await model.generateContent(prompt)
    const raw = r.response.text().trim()
    const match = raw.match(/\[[\s\S]*?\]/)
    if (match) {
      facts = JSON.parse(match[0])
      facts = facts.filter(f => f.content && ['fact', 'preference', 'episode'].includes(f.type))
    }
  } catch {
    return 0
  }

  // Store each fact, deduplicating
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
    const cat = (fact as any).category
    await sb().from('engram_memories').insert({
      user_id: userId,
      content: fact.content,
      embedding: `[${vec.join(',')}]`,
      mem_type: fact.type,
      category: VALID_CATEGORIES.includes(cat) ? cat : 'other',
      src_agent: 'url-import',
      tgt_agent: 'url-import',
      expires_at: expiresAt,
    })
    stored++
  }

  if (stored > 0) rebuildProfile(userId).catch(() => {})
  return stored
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

// ─── Context string (used by MCP get_context tool) ───────────────────────────

export async function getContextString(userId: string, prompt?: string, limit = 10): Promise<string> {
  const [memories, patternSignal] = await Promise.all([
    searchMemories(userId, prompt || 'facts preferences background context', limit),
    import('./patterns.js').then(m => m.getPatternSignal(userId)).catch(() => ''),
  ])
  if (!memories.length) return 'No stored memories for this user yet.'
  const lines = memories.map(m => `- [${m.mem_type}] ${m.content}`)
  const memBlock = `Known facts about the user:\n${lines.join('\n')}`
  return patternSignal ? `${patternSignal}\n\n${memBlock}` : memBlock
}

// ─── Text import (paste bio, resume, notes) ───────────────────────────────────

export async function importFromText(userId: string, text: string): Promise<number> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return 0

  const model = genAI().getGenerativeModel({ model: 'gemini-2.5-flash' })
  const prompt = `You are Engram. Extract specific facts ABOUT THE USER from this text they pasted. It may be a bio, resume, LinkedIn summary, notes, or any personal text.

Text: "${text.slice(0, 6000)}"

Rules:
- Each fact is one sentence, ≤ 20 words, specifically about the person who wrote or is described in this text
- type "fact"       → permanent info (name, job, company, location, tech stack, education)
- type "preference" → what they like, prefer, or value
- type "episode"    → current activities or in-progress work
- category: exactly one of work|tech|personal|learning|preferences|projects|people|other
- Skip generic content not about the person
- Return [] if nothing person-specific can be inferred

Output ONLY valid JSON (no prose): [{"content":"...","type":"fact|preference|episode","category":"work|tech|personal|learning|preferences|projects|people|other"}]`

  let facts: Array<{ content: string; type: string; category: string }> = []
  try {
    const r = await model.generateContent(prompt)
    const raw = r.response.text().trim()
    const match = raw.match(/\[[\s\S]*?\]/)
    if (match) {
      const parsed = JSON.parse(match[0])
      facts = parsed.filter((f: any) => f.content && ['fact', 'preference', 'episode'].includes(f.type))
    }
  } catch {
    return 0
  }

  let stored = 0
  for (const fact of facts) {
    const vec = await embed(fact.content)
    const dupId = await findDuplicate(userId, vec)
    if (dupId) await sb().from('engram_memories').update({ is_latest: false }).eq('id', dupId)
    const cat = VALID_CATEGORIES.includes(fact.category as Category) ? fact.category as Category : 'other'
    await sb().from('engram_memories').insert({
      user_id: userId,
      content: fact.content,
      embedding: `[${vec.join(',')}]`,
      mem_type: fact.type,
      category: cat,
      src_agent: 'text-import',
      tgt_agent: 'text-import',
      expires_at: fact.type === 'episode' ? new Date(Date.now() + 21 * 24 * 60 * 60 * 1000).toISOString() : null,
    })
    stored++
  }

  if (stored > 0) rebuildProfile(userId).catch(() => {})
  return stored
}

// ─── Spaces ───────────────────────────────────────────────────────────────────

export async function createSpace(userId: string, name: string, description = '', color = '#3b82f6') {
  if (!process.env.SUPABASE_URL) throw new Error('Supabase not configured')
  const { data, error } = await sb()
    .from('memory_spaces')
    .insert({ user_id: userId, name, description, color })
    .select()
    .single()
  if (error) throw new Error(error.message)
  return data
}

export async function listSpaces(userId: string) {
  if (!process.env.SUPABASE_URL) return []
  const { data, error } = await sb()
    .from('memory_spaces')
    .select('id, name, description, color, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
  if (error) throw new Error(error.message)
  return data ?? []
}

export async function deleteSpace(userId: string, spaceId: string) {
  if (!process.env.SUPABASE_URL) return
  await sb().from('memory_spaces').delete().eq('id', spaceId).eq('user_id', userId)
}

export async function assignMemoryToSpace(userId: string, memoryId: string, spaceId: string | null) {
  if (!process.env.SUPABASE_URL) return
  await sb()
    .from('engram_memories')
    .update({ space_id: spaceId } as any)
    .eq('id', memoryId)
    .eq('user_id', userId)
}

export async function listMemoriesInSpace(userId: string, spaceId: string) {
  if (!process.env.SUPABASE_URL) return []
  const q = sb()
    .from('engram_memories')
    .select('id, content, mem_type, category, src_agent, tgt_agent, strength, created_at, expires_at')
    .eq('user_id', userId)
    .eq('is_latest', true)
    .order('created_at', { ascending: false }) as any
  const { data, error } = await q
  if (error) throw new Error(error.message)
  return (data ?? []).filter((m: any) => (m as any).space_id === spaceId)
}

// ─── Demo seed ────────────────────────────────────────────────────────────────

export async function seedDemoMemories(userId: string): Promise<number> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return 0
  const existing = await listAllMemories(userId)
  if (existing.length > 0) return 0

  const demos = [
    { content: 'I prefer TypeScript over JavaScript for all backend projects', mem_type: 'preference', category: 'tech', tgt_agent: 'claude' },
    { content: 'I learn best from code examples first, then reading documentation', mem_type: 'preference', category: 'learning', tgt_agent: 'gemini' },
    { content: "I'm building a SaaS product and try to minimize external dependencies", mem_type: 'fact', category: 'projects', tgt_agent: 'chatgpt' },
    { content: 'I use Tailwind CSS for all UI work — faster than writing custom CSS', mem_type: 'preference', category: 'tech', tgt_agent: 'gemini' },
    { content: 'I find async code review easier with detailed, descriptive commit messages', mem_type: 'preference', category: 'work', tgt_agent: 'claude' },
  ]

  for (const demo of demos) {
    const vec = await embed(demo.content)
    const storedContent = process.env.ENGRAM_MASTER_KEY ? encrypt(demo.content, userId) : demo.content
    await sb().from('engram_memories').insert({
      user_id: userId,
      content: storedContent,
      embedding: `[${vec.join(',')}]`,
      mem_type: demo.mem_type,
      category: demo.category,
      src_agent: 'demo',
      tgt_agent: demo.tgt_agent,
      expires_at: null,
    })
  }
  return demos.length
}

// ─── ENGRAM v2: N-plane (normative) write — W_T only ─────────────────────────

export async function addNorm(
  userId: string,
  content: string,
  grantedBy: string,
  toolGrant?: string,
  dataScope?: string
): Promise<{ normId: string; receiptId: string }> {
  if (!process.env.SUPABASE_URL) throw new Error('Supabase not configured')

  const scan = sanitize(content)
  if (scan.blocked) throw new Error(`Norm blocked by VPI sanitizer (risk=${scan.riskScore}): ${scan.stripped.join(', ')}`)

  bKernelGate('N', 'W_T')
  const parentHash = await getLatestReceiptHash(userId)
  const receipt = buildReceipt({
    content: scan.sanitized,
    userId,
    intentTag: 'norm',
    plane: 'N',
    writeTrust: 'W_T',
    parentHash,
  })

  const { error: rErr } = await sb().from('engram_receipts').insert({
    id: receipt.id,
    content_hash: receipt.contentHash,
    parent_hash: receipt.parentHash,
    intent_tag: 'norm',
    plane: 'N',
    write_trust: 'W_T',
    user_id: userId,
    witness_signature: receipt.witnessSignature ?? null,
  })
  if (rErr) throw new Error(`Receipt insert failed: ${rErr.message}`)

  const { data, error } = await sb().from('engram_norms').insert({
    user_id: userId,
    content: scan.sanitized,
    granted_by: grantedBy,
    tool_grant: toolGrant ?? null,
    data_scope: dataScope ?? null,
    receipt_id: receipt.id,
  }).select('id').single()

  if (error) throw new Error(`Norm insert failed: ${error.message}`)
  return { normId: data.id, receiptId: receipt.id }
}

// ─── ENGRAM v2: Causal receipt chain query ────────────────────────────────────

export async function getReceiptChain(userId: string, limit = 50): Promise<ReceiptRecord[]> {
  if (!process.env.SUPABASE_URL) return []
  try {
    const { data, error } = await sb()
      .from('engram_receipts')
      .select('id, content_hash, parent_hash, intent_tag, plane, write_trust, user_id, created_at, witness_signature')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(limit)
    if (error) throw new Error(error.message)
    return (data ?? []) as ReceiptRecord[]
  } catch {
    return []
  }
}

// ─── Agent trace ingest ───────────────────────────────────────────────────────

export async function ingestTrace({
  userId,
  messages,
  agent,
  namespace = 'default',
}: {
  userId: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  agent: string
  namespace?: string
}): Promise<{ turns: number; stored: number }> {
  if (!process.env.SUPABASE_URL || !process.env.GEMINI_API_KEY) return { turns: 0, stored: 0 }
  let turns = 0, stored = 0
  for (let i = 0; i < messages.length - 1; i++) {
    const curr = messages[i], next = messages[i + 1]
    if (curr.role !== 'user' || next.role !== 'assistant') continue
    try {
      await addMemory({
        userId,
        question: curr.content.slice(0, 1000),
        response: next.content.slice(0, 2000),
        sourceAgent: 'trace',
        targetAgent: agent,
        namespace,
      })
      stored++
    } catch { /* non-fatal */ }
    turns++
    i++ // consumed the assistant turn
  }
  return { turns, stored }
}

// ─── ENGRAM v2: Capability state (φ: N → C) ──────────────────────────────────

export async function getCapabilityState(userId: string) {
  if (!process.env.SUPABASE_URL) {
    const { defaultCapability, serializeCapability } = await import('./capability.js')
    return serializeCapability(defaultCapability(userId))
  }
  try {
    const { data: norms } = await sb()
      .from('engram_norms')
      .select('content, granted_by, tool_grant, data_scope, expires_at')
      .eq('user_id', userId)
      .eq('revoked', false)

    const { computeCapability, serializeCapability } = await import('./capability.js')
    const state = computeCapability(userId, norms ?? [])
    return {
      ...serializeCapability(state),
      theorem_ref: 'Theorem 2 (Non-Elevation): φ(N) is invariant under W_U writes',
    }
  } catch {
    const { defaultCapability, serializeCapability } = await import('./capability.js')
    return serializeCapability(defaultCapability(userId))
  }
}

// ─── Weekly digest data ───────────────────────────────────────────────────────

export async function getWeeklyDigestData(): Promise<
  Array<{ userId: string; email: string; memories: Array<{ content: string; category: string; mem_type: string }> }>
> {
  if (!process.env.SUPABASE_URL) return []
  try {
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()

    const { data: recent } = await sb()
      .from('engram_memories')
      .select('user_id, content, category, mem_type')
      .gte('created_at', since)
      .eq('is_latest', true)

    if (!recent?.length) return []

    const userIds = [...new Set(recent.map((r: any) => r.user_id))]

    const { data: subs } = await sb()
      .from('user_subscriptions')
      .select('user_id, email')
      .in('user_id', userIds)
      .not('email', 'is', null)

    if (!subs?.length) return []

    const emailMap = Object.fromEntries(subs.map((s: any) => [s.user_id, s.email]))

    const byUser: Record<string, typeof recent> = {}
    for (const m of recent) {
      if (!emailMap[(m as any).user_id]) continue
      if (!byUser[(m as any).user_id]) byUser[(m as any).user_id] = []
      byUser[(m as any).user_id].push(m)
    }

    return Object.entries(byUser).map(([userId, memories]) => ({
      userId,
      email: emailMap[userId],
      memories: (memories as any[]).map(m => ({
        content: m.content,
        category: m.category || 'other',
        mem_type: m.mem_type,
      })),
    }))
  } catch (e) {
    console.warn('⚠ getWeeklyDigestData failed:', (e as any).message)
    return []
  }
}
