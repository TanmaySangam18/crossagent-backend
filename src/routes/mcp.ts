import { Hono } from 'hono'
import { requireApiKey } from '../middleware/auth.js'

type Env = { Variables: { userId: string } }
export const mcp = new Hono<Env>()

const SERVER_INFO = {
  name: 'crossagent-engram',
  version: '1.1.0',
  description: 'Engram — persistent cross-AI memory by Crossagent. Store, search, and recall facts across Claude, ChatGPT, Gemini, Grok, Perplexity, Mistral, and Copilot.',
}

// userId is implicit from API key — no longer a tool parameter
const TOOLS = [
  {
    name: 'remember',
    description: 'Store a fact, preference, or current activity in Engram memory. Auto-categorized by AI.',
    inputSchema: {
      type: 'object',
      properties: {
        content:  { type: 'string', description: 'The fact or memory to store (one sentence, ≤ 20 words)' },
        mem_type: { type: 'string', enum: ['fact', 'preference', 'episode'], default: 'fact', description: 'fact=permanent, preference=like/dislike, episode=current activity' },
      },
      required: ['content'],
    },
  },
  {
    name: 'recall',
    description: 'Search Engram memory using semantic vector search. Returns the most relevant stored facts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for in memory' },
        limit: { type: 'number', description: 'Max results (default: 8)', default: 8 },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_context',
    description: 'Get a pre-formatted memory block to inject into any AI system prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The upcoming conversation topic' },
        limit:  { type: 'number', description: 'Max memories to include (default: 10)', default: 10 },
      },
    },
  },
  {
    name: 'get_profile',
    description: 'Get the full user profile — permanent facts and current activities.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_memories',
    description: 'List all stored memories, most recent first.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max results (default: 20)', default: 20 },
      },
    },
  },
  {
    name: 'pattern_signal',
    description: 'Get a pattern intelligence report — dominant cognitive cluster, trajectory, anomaly, and prediction of what this user is about to need. Use this to understand the user at a systems level, not just fact level.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'foundry_session',
    description: 'Record a Palantir Foundry query session — stores what dataset or ontology object the analyst queried, and what insight they derived. Builds persistent intelligence across Foundry sessions so patterns emerge over time.',
    inputSchema: {
      type: 'object',
      properties: {
        dataset: { type: 'string', description: 'The Foundry dataset, ontology type, or object queried' },
        query_intent: { type: 'string', description: 'What the analyst was trying to understand (1-2 sentences)' },
        insight: { type: 'string', description: 'What was found or concluded from the query' },
      },
      required: ['dataset', 'query_intent'],
    },
  },
]

async function handleMessage(method: string, params: any, id: any, userId: string) {
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: SERVER_INFO },
    }
  }

  if (method === 'ping' || method === 'notifications/initialized') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params ?? {}
    if (!name) return { jsonrpc: '2.0', id, error: { code: -32602, message: 'name required' } }
    try {
      const { searchMemories, addMemory, listAllMemories, getProfile, getContextString } = await import('../lib/engram.js')
      const a = args ?? {}

      if (name === 'remember') {
        await addMemory({ userId, question: '', response: a.content, sourceAgent: 'mcp', targetAgent: a.mem_type || 'fact' })
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `✓ Remembered: "${a.content}"` }] } }
      }
      if (name === 'recall') {
        const mems = await searchMemories(userId, a.query, a.limit ?? 8)
        const text = mems.length ? mems.map((m: any) => `[${m.mem_type}] ${m.content}`).join('\n') : 'No relevant memories found.'
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'get_context') {
        const ctx = await getContextString(userId, a.prompt, a.limit ?? 10)
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: ctx }] } }
      }
      if (name === 'get_profile') {
        const profile = await getProfile(userId)
        const text = [
          'Static facts:', ...(profile.static_facts.length ? profile.static_facts.map((f: string) => `- ${f}`) : ['(none)']),
          '', 'Current context:', ...(profile.dynamic_ctx.length ? profile.dynamic_ctx.map((f: string) => `- ${f}`) : ['(none)']),
        ].join('\n')
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'list_memories') {
        const all = await listAllMemories(userId)
        const text = all.slice(0, a.limit ?? 20).map((m: any) => `[${m.mem_type}] ${m.content}`).join('\n') || 'No memories stored.'
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'foundry_session') {
        const content = [
          a.dataset && `Foundry dataset queried: ${a.dataset}`,
          a.query_intent && `Query intent: ${a.query_intent}`,
          a.insight && `Insight derived: ${a.insight}`,
        ].filter(Boolean).join('. ')
        await addMemory({ userId, question: `Foundry session: ${a.dataset}`, response: content, sourceAgent: 'palantir-foundry', targetAgent: 'mcp' })
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `✓ Foundry session recorded. Pattern engine will incorporate this query into your intelligence profile.` }] } }
      }
      if (name === 'pattern_signal') {
        const { getPatternSignal, getPatternReport } = await import('../lib/patterns.js')
        const [signal, report] = await Promise.all([getPatternSignal(userId), getPatternReport(userId)])
        const clusters = report.clusters.slice(0, 4).map(c =>
          `  ${c.label}: ${c.count} memories, +${c.recentCount} this week (velocity ${c.velocity.toFixed(2)})`
        ).join('\n')
        const text = [
          signal,
          '',
          'Cluster breakdown:',
          clusters,
          '',
          `Total memories: ${report.totalMemories} · AI diversity: ${Math.round(report.aiDiversity * 100)}%`,
        ].join('\n')
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } }
    } catch (e: any) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}

// GET /mcp — public manifest for directory crawlers
mcp.get('/', (c) => c.json({
  protocol_version: '2024-11-05',
  server_info: SERVER_INFO,
  capabilities: { tools: {} },
  tools: TOOLS,
  auth: { type: 'bearer', description: 'Engram API key — get yours at crossagent.tech/dashboard' },
  transport: { streamable_http: 'https://crossagent.tech/api/mcp' },
}))

// POST /mcp — requires API key
mcp.post('/', requireApiKey, async (c) => {
  const userId = c.get('userId')
  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
  }

  const acceptsSSE = c.req.header('Accept')?.includes('text/event-stream') ?? false
  const messages = Array.isArray(body) ? body : [body]

  const results: any[] = []
  for (const msg of messages) {
    const { method, params, id } = msg ?? {}
    if (!method) continue
    if (id === undefined && method.startsWith('notifications/')) continue
    results.push(await handleMessage(method, params, id, userId))
  }

  if (acceptsSSE) {
    const payload = results.map(r => `event: message\ndata: ${JSON.stringify(r)}\n\n`).join('')
    return new Response(payload, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' },
    })
  }

  return c.json(results.length === 1 ? results[0] : results)
})
