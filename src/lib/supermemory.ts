import Supermemory from 'supermemory'
import 'dotenv/config'

const client = new Supermemory({ apiKey: process.env.SUPERMEMORY_API_KEY! })

function containerTag(userId: string): string {
  // Supermemory containerTag: max 100 chars, alphanumeric + hyphens, underscores, dots
  return userId.replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 100)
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
  if (!process.env.SUPERMEMORY_API_KEY) {
    console.warn('⚠ SUPERMEMORY_API_KEY not set — skipping memory store')
    return
  }
  try {
    const content = `[${sourceAgent} → ${targetAgent}]\nUser: ${question.slice(0, 500)}\n${targetAgent}: ${response.slice(0, 800)}`
    await client.add({
      content,
      containerTag: containerTag(userId),
      taskType: 'memory',
      metadata: { sourceAgent, targetAgent },
    })
    console.log(`✓ Supermemory stored for ${userId}`)
  } catch (e) {
    console.warn('⚠ addMemory failed (non-fatal):', (e as any).message)
  }
}

export async function searchMemories(
  userId: string,
  query: string,
  limit = 5
): Promise<Array<{ content: string; mem_type: string; src_agent: string; tgt_agent: string; score: number }>> {
  if (!process.env.SUPERMEMORY_API_KEY) return []
  try {
    const res = await client.search({
      q: query,
      containerTag: containerTag(userId),
      limit,
      searchMode: 'memories',
    })
    return res.results
      .filter((r) => r.memory)
      .map((r) => ({
        content: r.memory!,
        mem_type: 'fact',
        src_agent: (r.metadata?.sourceAgent as string) || '',
        tgt_agent: (r.metadata?.targetAgent as string) || '',
        score: r.similarity,
      }))
  } catch (e) {
    console.warn('⚠ searchMemories failed (non-fatal):', (e as any).message)
    return []
  }
}

export async function listAllMemories(userId: string) {
  if (!process.env.SUPERMEMORY_API_KEY) return []
  try {
    const res = await client.search({
      q: 'user preferences facts conversations history',
      containerTag: containerTag(userId),
      limit: 60,
      searchMode: 'memories',
    })
    return res.results
      .filter((r) => r.memory)
      .map((r) => ({
        id: r.id,
        content: r.memory!,
        mem_type: 'fact',
        src_agent: (r.metadata?.sourceAgent as string) || '',
        tgt_agent: (r.metadata?.targetAgent as string) || '',
        created_at: r.updatedAt,
      }))
  } catch {
    return []
  }
}

export async function deleteMemory(userId: string, id: string) {
  if (!process.env.SUPERMEMORY_API_KEY) return
  try {
    await client.memories.forget({ containerTag: containerTag(userId), id })
  } catch (e) {
    console.warn('⚠ deleteMemory failed:', (e as any).message)
  }
}

export async function askMemory(userId: string, question: string): Promise<string> {
  if (!process.env.SUPERMEMORY_API_KEY) return 'Memory backend not configured.'
  try {
    const res = await client.search({
      q: question,
      containerTag: containerTag(userId),
      limit: 8,
      searchMode: 'memories',
    })
    const hits = res.results.filter((r) => r.memory)
    if (!hits.length) return "I don't have any memories about that yet. Start chatting with agents to build your memory."
    const lines = hits.map((r) => {
      const src = (r.metadata?.sourceAgent as string) || ''
      const tgt = (r.metadata?.targetAgent as string) || ''
      const via = src && tgt ? ` [${src} → ${tgt}]` : ''
      return `• ${r.memory}${via}`
    })
    return `From your memory:\n${lines.join('\n')}`
  } catch (e) {
    return `Could not retrieve memories: ${(e as any).message}`
  }
}

export async function countMonthlyMemories(_userId: string): Promise<number> {
  // Supermemory manages rate limiting — always allow
  return 0
}
