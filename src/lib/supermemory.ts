import pg from 'pg'
import { GoogleGenerativeAI } from '@google/generative-ai'
import 'dotenv/config'

const { Pool } = pg
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)

let _pool: pg.Pool | null = null
function getPool() {
  if (!_pool) _pool = new Pool({ connectionString: process.env.DATABASE_URL })
  return _pool
}

let schemaReady = false
async function ensureSchema() {
  if (schemaReady) return
  const db = getPool()
  await db.query(`CREATE EXTENSION IF NOT EXISTS vector`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS sm_memories (
      id        SERIAL PRIMARY KEY,
      user_id   TEXT NOT NULL,
      content   TEXT NOT NULL,
      embedding vector(768),
      mem_type  TEXT DEFAULT 'fact',
      src_agent TEXT,
      tgt_agent TEXT,
      strength  REAL DEFAULT 1.0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ
    )
  `)
  await db.query(`CREATE INDEX IF NOT EXISTS sm_user_idx ON sm_memories(user_id)`)
  schemaReady = true
}

async function embed(text: string): Promise<number[]> {
  const model = genAI.getGenerativeModel({ model: 'text-embedding-004' })
  const r = await model.embedContent(text)
  return r.embedding.values
}

async function extractFacts(
  question: string,
  response: string,
  targetAgent: string
): Promise<Array<{ content: string; type: string }>> {
  const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' })
  const prompt = `Extract 2-4 atomic memory facts about the USER from this AI conversation. Return JSON only.

User → ${targetAgent}: "${question.slice(0, 300)}"
${targetAgent} replied: "${response.slice(0, 400)}"

Rules:
- Each fact = one sentence, max 15 words
- Only facts about the USER (not generic AI content)
- Type: "fact" (permanent info), "preference" (what they like/want), "episode" (time-bound activity)
- If nothing useful about the user, return []

Return only: [{"content":"...","type":"fact|preference|episode"}]`

  try {
    const r = await model.generateContent(prompt)
    const text = r.response.text().trim()
    const match = text.match(/\[[\s\S]*?\]/)
    if (!match) return []
    return JSON.parse(match[0])
  } catch {
    return []
  }
}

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
  try {
    await ensureSchema()
    const db = getPool()
    const facts = await extractFacts(question, response, targetAgent)
    if (!facts.length) return

    for (const fact of facts) {
      const vec = await embed(fact.content)
      const expiresAt =
        fact.type === 'episode'
          ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
          : null
      await db.query(
        `INSERT INTO sm_memories
           (user_id, content, embedding, mem_type, src_agent, tgt_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId, fact.content, JSON.stringify(vec), fact.type, sourceAgent, targetAgent, expiresAt]
      )
    }
    console.log(`✓ Stored ${facts.length} memories for ${userId}`)
  } catch (e) {
    console.warn('⚠ addMemory failed (non-fatal):', (e as any).message)
  }
}

export async function searchMemories(
  userId: string,
  query: string,
  limit = 4
): Promise<Array<{ content: string; mem_type: string; src_agent: string; tgt_agent: string; score: number }>> {
  try {
    await ensureSchema()
    const db = getPool()
    const vec = await embed(query)
    const result = await db.query(
      `SELECT content, mem_type, src_agent, tgt_agent,
              1 - (embedding <=> $1::vector) AS score
       FROM sm_memories
       WHERE user_id = $2
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      [JSON.stringify(vec), userId, limit]
    )
    return result.rows.filter((r) => r.score > 0.5)
  } catch (e) {
    console.warn('⚠ searchMemories failed (non-fatal):', (e as any).message)
    return []
  }
}

export async function countMonthlyMemories(userId: string): Promise<number> {
  try {
    await ensureSchema()
    const db = getPool()
    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    const r = await db.query(
      `SELECT COUNT(*) AS count FROM sm_memories
       WHERE user_id = $1 AND created_at >= $2`,
      [userId, startOfMonth]
    )
    return parseInt(r.rows[0].count, 10)
  } catch {
    return 0
  }
}

export async function listAllMemories(userId: string) {
  try {
    await ensureSchema()
    const db = getPool()
    const r = await db.query(
      `SELECT id, content, mem_type, src_agent, tgt_agent, strength, created_at, expires_at
       FROM sm_memories WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    )
    return r.rows
  } catch {
    return []
  }
}

export async function deleteMemory(userId: string, id: number) {
  try {
    await ensureSchema()
    const db = getPool()
    await db.query(`DELETE FROM sm_memories WHERE id = $1 AND user_id = $2`, [id, userId])
  } catch (e) {
    console.warn('⚠ deleteMemory failed:', (e as any).message)
  }
}
