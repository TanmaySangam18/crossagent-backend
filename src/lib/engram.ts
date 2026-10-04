/**
 * Engram — Crossagent's owned memory engine.
 *
 * Inspired by supermemory.ai's design philosophy:
 *   "Memory is not RAG" — facts are extracted, deduplicated, versioned,
 *   and temporally weighted; not just document chunks stored verbatim.
 *
 * Architecture:
 *   engram_memories  — atomic facts about the user, with pgvector embeddings
 *   engram_profiles  — fast static/dynamic summary per user (~50ms retrieval)
 *
 * Pipeline: ingest → LLM extract → embed → deduplicate → store → profile rebuild
 */

import pg from 'pg'
import { GoogleGenerativeAI } from '@google/generative-ai'
import 'dotenv/config'

const { Pool } = pg
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)

// ─── DB pool ──────────────────────────────────────────────────────────────────

let _pool: pg.Pool | null = null
function pool(): pg.Pool {
  if (!_pool) _pool = new Pool({ connectionString: process.env.DATABASE_URL })
  return _pool
}

let schemaReady = false
async function ensureSchema() {
  if (schemaReady || !process.env.DATABASE_URL) return
  const db = pool()
  await db.query(`CREATE EXTENSION IF NOT EXISTS vector`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS engram_memories (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     TEXT NOT NULL,
      content     TEXT NOT NULL,
      embedding   vector(3072),
      mem_type    TEXT NOT NULL DEFAULT 'fact',
      src_agent   TEXT DEFAULT '',
      tgt_agent   TEXT DEFAULT '',
      strength    REAL NOT NULL DEFAULT 1.0,
      is_latest   BOOLEAN NOT NULL DEFAULT TRUE,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at  TIMESTAMPTZ
    )
  `)
  await db.query(`CREATE INDEX IF NOT EXISTS engram_user_idx  ON engram_memories(user_id)`)
  await db.query(`CREATE INDEX IF NOT EXISTS engram_type_idx  ON engram_memories(user_id, mem_type)`)
  await db.query(`CREATE INDEX IF NOT EXISTS engram_live_idx  ON engram_memories(user_id, is_latest) WHERE is_latest = TRUE`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS engram_profiles (
      user_id    TEXT PRIMARY KEY,
      static_facts JSONB NOT NULL DEFAULT '[]',
      dynamic_ctx  JSONB NOT NULL DEFAULT '[]',
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  schemaReady = true
}

// ─── Embedding ────────────────────────────────────────────────────────────────
// Call the stable v1 endpoint directly — text-embedding-004 isn't on v1beta
// which is what @google/generative-ai SDK 0.24.x defaults to.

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
  const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' })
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
    console.log(`[Engram] extractFacts raw response: ${text.slice(0, 200)}`)
    const match = text.match(/\[[\s\S]*?\]/)
    if (!match) { console.log('[Engram] extractFacts: no JSON array found'); return [] }
    const parsed = JSON.parse(match[0]) as Fact[]
    return parsed.filter(f => f.content && ['fact', 'preference', 'episode'].includes(f.type))
  } catch (e: any) {
    console.error('[Engram] extractFacts error:', e.message)
    return []
  }
}

// ─── Deduplication ────────────────────────────────────────────────────────────

// Returns the UUID of a semantically-duplicate existing memory, or null
async function findDuplicate(userId: string, vec: number[]): Promise<string | null> {
  if (!process.env.DATABASE_URL) return null
  const db = pool()
  const r = await db.query(
    `SELECT id, 1 - (embedding <=> $1::vector) AS similarity
     FROM engram_memories
     WHERE user_id = $2 AND is_latest = TRUE
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY embedding <=> $1::vector
     LIMIT 1`,
    [JSON.stringify(vec), userId]
  )
  if (r.rows.length && r.rows[0].similarity > 0.92) return r.rows[0].id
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
  console.log(`[Engram] addMemory called for ${userId}, DB:${!!process.env.DATABASE_URL}, GEMINI:${!!process.env.GEMINI_API_KEY}`)
  if (!process.env.DATABASE_URL || !process.env.GEMINI_API_KEY) return
  try {
    await ensureSchema()
    const db = pool()
    const facts = await extractFacts(question, response, targetAgent)
    console.log(`[Engram] extracted ${facts.length} facts for ${userId}`)
    if (!facts.length) return

    let stored = 0
    for (const fact of facts) {
      const vec = await embed(fact.content)
      const dupId = await findDuplicate(userId, vec)

      if (dupId) {
        // Version the existing memory — mark old as superseded, insert updated
        await db.query(`UPDATE engram_memories SET is_latest = FALSE WHERE id = $1`, [dupId])
      }

      const expiresAt = fact.type === 'episode'
        ? new Date(Date.now() + 21 * 24 * 60 * 60 * 1000) // episodes expire in 21 days
        : null

      await db.query(
        `INSERT INTO engram_memories
           (user_id, content, embedding, mem_type, src_agent, tgt_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId, fact.content, JSON.stringify(vec), fact.type, sourceAgent, targetAgent, expiresAt]
      )
      stored++
    }

    console.log(`✓ Engram: stored ${stored} memories for ${userId}`)

    // Rebuild profile in background (non-blocking)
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
  if (!process.env.DATABASE_URL || !process.env.GEMINI_API_KEY) return []
  try {
    await ensureSchema()
    const db = pool()
    const vec = await embed(query)
    const r = await db.query(
      `SELECT id::text, content, mem_type, src_agent, tgt_agent,
              1 - (embedding <=> $1::vector) AS score
       FROM engram_memories
       WHERE user_id = $2
         AND is_latest = TRUE
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      [JSON.stringify(vec), userId, limit]
    )
    return r.rows.filter(row => row.score > 0.45)
  } catch (e) {
    console.warn('⚠ Engram searchMemories failed (non-fatal):', (e as any).message)
    return []
  }
}

export async function listAllMemories(userId: string) {
  if (!process.env.DATABASE_URL) return []
  try {
    await ensureSchema()
    const db = pool()
    const r = await db.query(
      `SELECT id::text, content, mem_type, src_agent, tgt_agent, strength, created_at, expires_at
       FROM engram_memories
       WHERE user_id = $1
         AND is_latest = TRUE
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC
       LIMIT 100`,
      [userId]
    )
    return r.rows
  } catch {
    return []
  }
}

export async function deleteMemory(userId: string, id: string) {
  if (!process.env.DATABASE_URL) return
  try {
    await ensureSchema()
    const db = pool()
    await db.query(
      `UPDATE engram_memories SET is_latest = FALSE WHERE id = $1::uuid AND user_id = $2`,
      [id, userId]
    )
  } catch (e) {
    console.warn('⚠ Engram deleteMemory failed:', (e as any).message)
  }
}

export async function askMemory(userId: string, question: string): Promise<string> {
  if (!process.env.DATABASE_URL || !process.env.GEMINI_API_KEY) {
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

    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' })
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
  if (!process.env.DATABASE_URL) return { static_facts: [], dynamic_ctx: [] }
  try {
    await ensureSchema()
    const db = pool()
    const r = await db.query(`SELECT static_facts, dynamic_ctx FROM engram_profiles WHERE user_id = $1`, [userId])
    if (!r.rows.length) return { static_facts: [], dynamic_ctx: [] }
    return { static_facts: r.rows[0].static_facts, dynamic_ctx: r.rows[0].dynamic_ctx }
  } catch {
    return { static_facts: [], dynamic_ctx: [] }
  }
}

export async function countMonthlyMemories(userId: string): Promise<number> {
  if (!process.env.DATABASE_URL) return 0
  try {
    await ensureSchema()
    const db = pool()
    const start = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    const r = await db.query(
      `SELECT COUNT(*) AS count FROM engram_memories WHERE user_id = $1 AND created_at >= $2`,
      [userId, start]
    )
    return parseInt(r.rows[0].count, 10)
  } catch {
    return 0
  }
}

// ─── Profile rebuild (background) ─────────────────────────────────────────────

async function rebuildProfile(userId: string) {
  if (!process.env.DATABASE_URL || !process.env.GEMINI_API_KEY) return
  try {
    const db = pool()
    const r = await db.query(
      `SELECT content, mem_type FROM engram_memories
       WHERE user_id = $1 AND is_latest = TRUE
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC LIMIT 40`,
      [userId]
    )
    if (!r.rows.length) return

    const facts = r.rows.filter((row: any) => row.mem_type === 'fact' || row.mem_type === 'preference')
    const episodes = r.rows.filter((row: any) => row.mem_type === 'episode')

    const staticFacts = facts.slice(0, 12).map((row: any) => row.content)
    const dynamicCtx = episodes.slice(0, 6).map((row: any) => row.content)

    await db.query(
      `INSERT INTO engram_profiles (user_id, static_facts, dynamic_ctx, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET static_facts = EXCLUDED.static_facts,
             dynamic_ctx  = EXCLUDED.dynamic_ctx,
             updated_at   = NOW()`,
      [userId, JSON.stringify(staticFacts), JSON.stringify(dynamicCtx)]
    )
  } catch {
    // non-fatal
  }
}
