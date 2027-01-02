#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

const API_KEY = process.env.ENGRAM_API_KEY
const BASE_URL = process.env.ENGRAM_BASE_URL || 'https://backend-wine-phi-85.vercel.app'

if (!API_KEY) {
  process.stderr.write('ENGRAM_API_KEY is required. Get your key at https://crossagentsi.vercel.app/dashboard\n')
  process.exit(1)
}

const TOOLS = [
  {
    name: 'remember',
    description: 'Store a fact, preference, or episode in Engram memory. Call this whenever the user shares something worth remembering across sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The memory to store' },
        mem_type: {
          type: 'string',
          enum: ['fact', 'preference', 'episode', 'norm'],
          description: 'Type of memory (default: fact)',
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'recall',
    description: 'Search Engram memory for context relevant to the current conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for' },
        limit: { type: 'number', description: 'Max results (default 5)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_context',
    description: 'Get a pre-formatted memory block to include in the system prompt. Call this at the start of a new conversation.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_profile',
    description: 'Get the full user profile — static facts, preferences, and recent context.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_memories',
    description: 'List stored memories, most recent first.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max memories to return (default 20)' },
      },
    },
  },
]

async function callTool(name, args) {
  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })

  if (!res.ok) {
    const text = await res.text().catch(() => `HTTP ${res.status}`)
    throw new Error(text)
  }

  const data = await res.json()
  if (data.error) throw new Error(data.error.message || 'Tool call failed')
  return data.result
}

const server = new Server(
  { name: 'engram', version: '1.0.0' },
  { capabilities: { tools: {} } }
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params
  return await callTool(name, args || {})
})

const transport = new StdioServerTransport()
await server.connect(transport)
