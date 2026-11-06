import { Hono } from 'hono'

export const mcp = new Hono()

const TOOLS = [
  {
    name: 'remember',
    description: 'Store a fact, preference, or episode about the user in Engram memory.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id:  { type: 'string', description: 'Stable user identifier' },
        content:  { type: 'string', description: 'The fact to remember' },
        mem_type: { type: 'string', enum: ['fact', 'preference', 'episode'], default: 'fact' },
      },
      required: ['user_id', 'content'],
    },
  },
  {
    name: 'recall',
    description: 'Search Engram memory for facts relevant to a query.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'string' },
        query:   { type: 'string', description: 'What to search for' },
      },
      required: ['user_id', 'query'],
    },
  },
  {
    name: 'get_profile',
    description: 'Get the full user profile — static facts and dynamic context.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'string' },
      },
      required: ['user_id'],
    },
  },
  {
    name: 'list_memories',
    description: 'List all memories for a user.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'string' },
      },
      required: ['user_id'],
    },
  },
]

mcp.get('/', (c) => c.json({
  protocol_version: '2024-11-05',
  server_info: {
    name: 'crossagent-engram',
    version: '1.0.0',
    description: 'Engram — cross-AI persistent memory by Crossagent',
  },
  capabilities: { tools: {} },
  tools: TOOLS,
}))

mcp.post('/tools/list', (c) => c.json({ tools: TOOLS }))

mcp.post('/tools/call', async (c) => {
  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ error: { code: -32700, message: 'Parse error' } }, 400)
  }

  const { name, arguments: args } = body
  if (!name || !args) {
    return c.json({ error: { code: -32602, message: 'Invalid params' } }, 400)
  }

  try {
    const { searchMemories, addMemory, listAllMemories, getProfile } = await import('../lib/engram.js')

    if (name === 'remember') {
      await addMemory({
        userId: args.user_id,
        question: '',
        response: args.content,
        sourceAgent: 'mcp',
        targetAgent: args.mem_type || 'fact',
      })
      return c.json({ content: [{ type: 'text', text: 'Memory stored.' }] })
    }

    if (name === 'recall') {
      const memories = await searchMemories(args.user_id, args.query)
      const text = memories.length
        ? memories.slice(0, 8).map((m: any) => `- ${m.content}`).join('\n')
        : 'No relevant memories found.'
      return c.json({ content: [{ type: 'text', text }] })
    }

    if (name === 'get_profile') {
      const profile = await getProfile(args.user_id)
      return c.json({ content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }] })
    }

    if (name === 'list_memories') {
      const memories = await listAllMemories(args.user_id)
      return c.json({ content: [{ type: 'text', text: JSON.stringify(memories, null, 2) }] })
    }

    return c.json({ error: { code: -32601, message: `Unknown tool: ${name}` } }, 404)
  } catch (e: any) {
    return c.json({ error: { code: -32603, message: e.message } }, 500)
  }
})
