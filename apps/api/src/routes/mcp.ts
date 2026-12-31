import { Hono } from 'hono'
import { requireApiKey } from '../middleware/auth.js'

type Env = { Variables: { userId: string } }
export const mcp = new Hono<Env>()

const SERVER_INFO = {
  name: 'crossagent-engram',
  version: '2.0.0',
  description: 'Engram — persistent cross-AI memory by Crossagent. Store, search, and recall facts across Claude, ChatGPT, Gemini, Grok, Perplexity, Mistral, and Copilot.',
}

// userId is implicit from API key — no longer a tool parameter
const TOOLS = [
  {
    name: 'remember',
    description: 'Store a fact, preference, or current activity in Engram memory. Auto-categorized by AI. Use namespace to share memory across agents.',
    inputSchema: {
      type: 'object',
      properties: {
        content:   { type: 'string', description: 'The fact or memory to store (one sentence, ≤ 20 words)' },
        mem_type:  { type: 'string', enum: ['fact', 'preference', 'episode'], default: 'fact', description: 'fact=permanent, preference=like/dislike, episode=current activity' },
        namespace: { type: 'string', description: 'Memory namespace for cross-agent sharing (default: "default")', default: 'default' },
      },
      required: ['content'],
    },
  },
  {
    name: 'recall',
    description: 'Search Engram memory using hybrid BM25 + vector search with optional Gemini reranking. Returns the most relevant stored facts.',
    inputSchema: {
      type: 'object',
      properties: {
        query:     { type: 'string', description: 'What to search for in memory' },
        limit:     { type: 'number', description: 'Max results (default: 8)', default: 8 },
        namespace: { type: 'string', description: 'Memory namespace to search (default: "default")', default: 'default' },
        rerank:    { type: 'boolean', description: 'Use Gemini cross-encoder reranking for higher precision (default: false)', default: false },
      },
      required: ['query'],
    },
  },
  {
    name: 'ingest_trace',
    description: 'Ingest a Claude Code or agent session trace — extracts and stores memories from conversation turns. Compatible with Claude Code JSONL format.',
    inputSchema: {
      type: 'object',
      properties: {
        messages:  { type: 'array', description: 'Array of {role, content} message objects from the agent session', items: { type: 'object', properties: { role: { type: 'string', enum: ['user', 'assistant'] }, content: { type: 'string' } }, required: ['role', 'content'] } },
        agent:     { type: 'string', description: 'Agent identifier (e.g. "claude-code", "cursor", "codex")' },
        namespace: { type: 'string', description: 'Namespace to store trace memories (default: "default")', default: 'default' },
      },
      required: ['messages', 'agent'],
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
  // ── ENGRAM v2 Security Tools ─────────────────────────────────────────────────
  {
    name: 'scan_memory',
    description: 'VPI (Visual Prompt Injection) scanner — detects invisible Unicode, hidden HTML, off-screen CSS, system injection, and D→N normative elevation attempts. Runs the ENGRAM B-Kernel sanitizer on arbitrary content.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The content to scan for prompt injection attacks' },
      },
      required: ['content'],
    },
  },
  {
    name: 'get_receipt_chain',
    description: 'Get the Causal Merkle-DAG receipt chain for this user — O(k + log N) forensic auditability. Each receipt is a 250-byte BLAKE3 record linking memory writes causally. Implements Theorem 3 (Cryptographic Foundationalism).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max receipts to return (default: 20)', default: 20 },
        verify: { type: 'boolean', description: 'Run chain integrity verification (default: true)', default: true },
      },
    },
  },
  {
    name: 'get_capability_state',
    description: 'Get the current capability state φ(N) for this user — computed from the normative plane. Shows what tools, data scopes, and rate classes are granted. Implements Theorem 2 (Non-Elevation): only W_T trusted writes can expand capabilities.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_norm',
    description: 'Add a normative rule to the N-plane (W_T trusted write). Grants tool access, data scope, or rate class changes. Only callable by trusted principals. Implements D⊥N plane separation — normative writes are receipted separately from descriptive memory.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'The normative rule or policy (1-2 sentences)' },
        granted_by: { type: 'string', description: 'The trusted principal granting this norm (e.g. "admin", "system", your user ID)' },
        tool_grant: { type: 'string', description: 'Comma-separated ToolClass grants: read, write, delete, execute, network, admin' },
        data_scope: { type: 'string', enum: ['own', 'org', 'public', 'classified'], description: 'Data access scope to grant' },
      },
      required: ['content', 'granted_by'],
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
      const { searchMemories, addMemory, listAllMemories, getProfile, getContextString,
              getReceiptChain, getCapabilityState, addNorm, ingestTrace } = await import('../lib/engram.js')
      const a = args ?? {}

      if (name === 'remember') {
        const ns = a.namespace || 'default'
        await addMemory({ userId, question: '', response: a.content, sourceAgent: 'mcp', targetAgent: a.mem_type || 'fact', namespace: ns })
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `✓ Remembered in [${ns}]: "${a.content}"` }] } }
      }
      if (name === 'recall') {
        const mems = await searchMemories(userId, a.query, a.limit ?? 8, a.namespace || 'default', a.rerank ?? false)
        const text = mems.length ? mems.map((m: any) => `[${m.mem_type}] ${m.content}`).join('\n') : 'No relevant memories found.'
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'ingest_trace') {
        if (!Array.isArray(a.messages) || a.messages.length < 2) throw new Error('messages must be an array of at least 2')
        if (!a.agent) throw new Error('agent is required')
        const result = await ingestTrace({ userId, messages: a.messages, agent: a.agent, namespace: a.namespace || 'default' })
        const text = `✓ Trace ingested — ${result.turns} turns processed, memories extracted and stored in [${a.namespace || 'default'}]`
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
      // ── ENGRAM v2 Security Tools ───────────────────────────────────────────
      if (name === 'scan_memory') {
        const { sanitize } = await import('../lib/sanitizer.js')
        const result = sanitize(a.content ?? '')
        const verdict = result.blocked ? '🛑 BLOCKED — high-risk injection detected'
          : result.riskScore > 30 ? '⚠ SUSPICIOUS — potential injection patterns stripped'
          : '✓ CLEAN — no injection patterns detected'
        const text = [
          `Verdict: ${verdict}`,
          `Risk score: ${result.riskScore}/100`,
          `Blocked: ${result.blocked}`,
          result.stripped.length ? `Stripped: ${result.stripped.join(', ')}` : 'Stripped: (none)',
          '',
          `Sanitized content (${result.sanitized.length} chars):`,
          result.sanitized.slice(0, 500),
        ].join('\n')
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'get_receipt_chain') {
        const { verifyChain } = await import('../lib/merkle.js')
        const receipts = await getReceiptChain(userId, a.limit ?? 20)
        const verify = a.verify !== false
        const chainResult = verify ? verifyChain(receipts) : null
        const lines = receipts.map((r: any, i: number) =>
          `[${i + 1}] ${r.id.slice(0, 8)}… plane=${r.plane} trust=${r.write_trust} tag=${r.intent_tag} ${r.created_at}`
        )
        const text = [
          `Receipt chain: ${receipts.length} entries`,
          verify && chainResult ? `Chain integrity: ${chainResult.valid ? '✓ VALID' : `✗ BROKEN at ${chainResult.breakAt}`} (depth=${chainResult.depth})` : '',
          'Theorem 3 (Cryptographic Foundationalism): O(k + log N) forensic auditability',
          '',
          ...lines,
        ].filter(s => s !== '').join('\n')
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'get_capability_state') {
        const state = await getCapabilityState(userId)
        const text = [
          'Capability state φ(N):',
          `  User: ${(state as any).user_id}`,
          `  Tools: ${((state as any).tools as string[]).join(', ')}`,
          `  Data scope: ${(state as any).data_scope}`,
          `  Rate class: ${(state as any).rate_class}`,
          `  Side effects: ${(state as any).side_effects}`,
          `  N-plane write count: ${(state as any).n_write_count}`,
          '',
          `Theorem: ${(state as any).theorem_ref ?? 'Theorem 2 (Non-Elevation)'}`,
        ].join('\n')
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      if (name === 'add_norm') {
        const result = await addNorm(userId, a.content, a.granted_by, a.tool_grant, a.data_scope)
        const text = [
          '✓ Norm added to N-plane (W_T trusted write)',
          `Norm ID: ${result.normId}`,
          `Receipt ID: ${result.receiptId}`,
          `Granted by: ${a.granted_by}`,
          a.tool_grant ? `Tool grants: ${a.tool_grant}` : '',
          a.data_scope ? `Data scope: ${a.data_scope}` : '',
          '',
          'D⊥N: This write is N-plane only. Descriptive memories are unaffected.',
        ].filter(s => s !== '').join('\n')
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } }
    } catch (e: any) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}

// OAuth 2.0 discovery — required for Claude Desktop, ChatGPT, Cursor auto-discovery
mcp.get('/oauth/authorize', (c) => {
  const redirect = c.req.query('redirect_uri') || 'https://crossagentsi.vercel.app/dashboard'
  const state    = c.req.query('state') || ''
  const dest = new URL('https://crossagentsi.vercel.app/oauth/callback')
  dest.searchParams.set('redirect_uri', redirect)
  dest.searchParams.set('state', state)
  return c.redirect(dest.toString())
})

mcp.post('/oauth/token', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const { code } = body
    if (!code) return c.json({ error: 'invalid_request', error_description: 'code required' }, 400)
    return c.json({ error: 'invalid_grant', error_description: 'Use your CrossAgent API key directly as a Bearer token — get one at crossagentsi.vercel.app/dashboard' }, 400)
  } catch {
    return c.json({ error: 'server_error' }, 500)
  }
})

// GET /mcp — public manifest for directory crawlers + OAuth discovery
mcp.get('/', (c) => {
  const base = 'https://backend-wine-phi-85.vercel.app'
  return c.json({
    protocol_version: '2024-11-05',
    server_info: SERVER_INFO,
    capabilities: { tools: {} },
    tools: TOOLS,
    auth: {
      type: 'oauth2',
      authorization_url: `${base}/mcp/oauth/authorize`,
      token_url: `${base}/mcp/oauth/token`,
      scopes: ['memory:read', 'memory:write', 'security:read'],
      description: 'Use your CrossAgent API key as Bearer token — get one at crossagentsi.vercel.app/dashboard',
    },
    transport: { streamable_http: `${base}/mcp` },
  })
})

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
