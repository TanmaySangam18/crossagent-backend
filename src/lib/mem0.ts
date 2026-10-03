import MemoryClient from 'mem0ai'
import 'dotenv/config'

let _client: MemoryClient | null = null
function getClient() {
  if (!_client) _client = new MemoryClient({ apiKey: process.env.MEM0_API_KEY! })
  return _client
}

export async function storeInteraction({
  userId,
  sourceAgent,
  targetAgent,
  question,
  response,
}: {
  userId: string
  sourceAgent: string
  targetAgent: string
  question: string
  response: string
}) {
  await getClient().add(
    [
      { role: 'user', content: question },
      { role: 'assistant', content: `[${targetAgent}] ${response}` },
    ],
    {
      user_id: userId,
      metadata: {
        sourceAgent,
        targetAgent,
        timestamp: new Date().toISOString(),
        type: 'cross_agent_invocation',
      },
    }
  )
}

export async function recallActivity(userId: string, query: string) {
  const results = await getClient().search(query, { user_id: userId, limit: 10 })
  return results
}

export async function listMemories(userId: string) {
  const results = await getClient().getAll({ user_id: userId })
  return results
}

export async function countMonthlyInteractions(userId: string): Promise<number> {
  const all = await getClient().getAll({ user_id: userId })
  const now = new Date()
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  return (all as any[]).filter((m) => {
    const ts = m.metadata?.timestamp || m.created_at
    return ts && new Date(ts).getTime() >= startOfMonth
  }).length
}
