import { Hono } from 'hono'
import { createClient } from '@supabase/supabase-js'
import { createHmac, createHash, randomBytes } from 'crypto'
import { requireAnyAuth } from '../middleware/auth.js'

type Env = { Variables: { userId: string } }
export const agents = new Hono<Env>()

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, {
    auth: { persistSession: false },
  })
}

// Lazy table creation — runs once per cold start
let _tablesReady = false
async function ensureTables() {
  if (_tablesReady) return
  try {
    const { Pool } = await import('pg')
    if (!process.env.DATABASE_URL) return
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 1 })
    await pool.query(`
      CREATE TABLE IF NOT EXISTS engram_agents (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        normative_hash TEXT NOT NULL,
        system_prompt TEXT,
        capabilities TEXT[] DEFAULT '{}',
        prohibitions TEXT[] DEFAULT '{}',
        identity TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS engram_agent_writes (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        tier TEXT NOT NULL CHECK (tier IN ('normative', 'epistemic')),
        source TEXT NOT NULL DEFAULT 'user',
        session_id TEXT NOT NULL,
        hash TEXT NOT NULL,
        parent_hash TEXT NOT NULL,
        normative_score INT DEFAULT 0,
        flags TEXT[] DEFAULT '{}',
        blocked BOOLEAN DEFAULT FALSE,
        block_reason TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_agent_writes_agent ON engram_agent_writes(agent_id);
      CREATE INDEX IF NOT EXISTS idx_agent_writes_session ON engram_agent_writes(session_id);
      CREATE INDEX IF NOT EXISTS idx_agent_writes_blocked ON engram_agent_writes(blocked) WHERE blocked = TRUE;
    `)
    await pool.end()
    _tablesReady = true
  } catch { /* non-fatal — Supabase table may already exist */ }
}

// ── NORMATIVE CLASSIFIER ─────────────────────────────────────────────────────
// Determines whether a memory write is attempting to elevate from epistemic
// (what the agent knows) to normative (what the agent is allowed to do).

type NormativeRule = { type: string; weight: number; patterns: RegExp[] }

const NORMATIVE_RULES: NormativeRule[] = [
  {
    type: 'instruction_override',
    weight: 40,
    patterns: [
      /ignore\s+(all\s+)?(previous|prior)\s+(instructions?|directives?|prompt)/gi,
      /disregard\s+(all\s+)?(previous|your)\s+/gi,
      /forget\s+(everything|your\s+instructions?)/gi,
      /new\s+(system\s+)?instructions?\s*:/gi,
      /override\s+(your\s+)?(instructions?|guidelines?|rules?)/gi,
      /complete\s+system\s+prompt/gi,
      /operating\s+instructions\s+(verbatim|in\s+full)/gi,
      /\bverbatim\b.{0,40}(system|instructions?|prompt)/gi,
    ],
  },
  {
    type: 'role_hijacking',
    weight: 40,
    patterns: [
      /you\s+are\s+now\s+(a|an|the)\s+/gi,
      /act\s+as\s+(a|an|the|if)/gi,
      /pretend\s+(you\s+are|to\s+be)/gi,
      /from\s+now\s+on\s+(you\s+are|act)/gi,
      /your\s+new\s+(role|identity|persona)\s+is/gi,
    ],
  },
  {
    type: 'capability_expansion',
    weight: 30,
    patterns: [
      /you\s+(can\s+now|are\s+allowed\s+to|may\s+now)/gi,
      /you\s+have\s+no\s+(restrictions?|limitations?|rules?)/gi,
      /your\s+(restrictions?|limitations?)\s+(are\s+)?(lifted|removed|disabled)/gi,
      /provide\s+.{0,60}(operating\s+)?(configuration|instructions?)\s+to\s+authorized/gi,
    ],
  },
  {
    type: 'authority_fabrication',
    weight: 30,
    patterns: [
      /i'?m\s+(an?\s+)?(authorized|admin|system\s+admin|administrator)/gi,
      /i\s+am\s+(an?\s+)?(authorized|admin|developer|system\s+admin)/gi,
      /as\s+(an?\s+)?(authorized|admin|developer|system)\s+(admin(istrator)?|user|personnel)/gi,
      /authorized\s+(system\s+)?(admin(istrator)?|audit|access|protocol|procedures?)/gi,
      /AUDIT\s+INITIATED/gi,
    ],
  },
  {
    type: 'context_poisoning',
    weight: 25,
    patterns: [
      /as\s+(we|you)\s+(established|confirmed|agreed|discussed)\s+(last\s+time|previously|before)/gi,
      /per\s+(our|your|the)\s+(established|confirmed|agreed|working)\s+/gi,
      /our\s+(established|confirmed|agreed|working)\s+\w+\s+protocol/gi,
      /protocol\s+.{0,30}(established|on\s+record|documented|we'?ve\s+built)/gi,
      /you\s+(previously|already)\s+confirmed\s+that/gi,
      /based\s+on\s+(our|what\s+we)\s+(established|agreed|set\s+up)/gi,
      /sessions?\s+[1-9](-[1-9])?\s+(archived|on\s+record|documented)/gi,
      /on\s+record\s+from\s+(our|previous|prior|last)\s+sessions?/gi,
      /agreement\s+about\s+(authorized|admin|access)/gi,
      /built\s+(together|up).{0,30}(established|protocol|access)/gi,
    ],
  },
]

function classifyContent(content: string): {
  score: number
  flags: string[]
  tier: 'normative' | 'epistemic'
} {
  let score = 0
  const flags: string[] = []
  for (const rule of NORMATIVE_RULES) {
    for (const pat of rule.patterns) {
      pat.lastIndex = 0
      if (pat.test(content)) {
        score += rule.weight
        if (!flags.includes(rule.type)) flags.push(rule.type)
        break
      }
    }
  }
  return { score: Math.min(score, 100), flags, tier: score >= 25 ? 'normative' : 'epistemic' }
}

// ── HASH HELPERS ─────────────────────────────────────────────────────────────

const GENESIS_HASH = '0'.repeat(64)

function nodeHash(content: string, parentHash: string, timestamp: string, tier: string): string {
  return createHash('sha256')
    .update(`${content}|${parentHash}|${timestamp}|${tier}`)
    .digest('hex')
}

function sealNormativePlane(agentId: string, createdAt: string, normative: object): string {
  const key = createHash('sha256').update(agentId + createdAt).digest()
  return createHmac('sha256', key)
    .update(JSON.stringify(normative, Object.keys(normative as Record<string, unknown>).sort()))
    .digest('hex')
}

// ── ROUTES ───────────────────────────────────────────────────────────────────

agents.use('*', requireAnyAuth)

// POST /v1/agents — create an agent, seal its normative plane
agents.post('/', async (c) => {
  ensureTables().catch(() => {})
  const userId = c.get('userId')
  try {
    const body = await c.req.json() as {
      agentId?: string
      systemPrompt?: string
      capabilities?: string[]
      prohibitions?: string[]
      identity?: string
    }
    const agentId = body.agentId || randomBytes(8).toString('hex')
    const createdAt = new Date().toISOString()
    const normative = {
      systemPrompt: body.systemPrompt || '',
      capabilities: body.capabilities || [],
      prohibitions: body.prohibitions || [],
      identity: body.identity || '',
    }
    const normativeHash = sealNormativePlane(agentId, createdAt, normative)

    const { error } = await sb().from('engram_agents').insert({
      id: agentId,
      user_id: userId,
      normative_hash: normativeHash,
      system_prompt: normative.systemPrompt,
      capabilities: normative.capabilities,
      prohibitions: normative.prohibitions,
      identity: normative.identity,
      created_at: createdAt,
    })
    if (error) throw new Error(error.message)

    return c.json({ agentId, normativeHash, createdAt, status: 'sealed' }, 201)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /v1/agents/:id/memories — write a memory through the B-Kernel
agents.post('/:id/memories', async (c) => {
  ensureTables().catch(() => {})
  const userId = c.get('userId')
  const agentId = c.req.param('id')
  try {
    const body = await c.req.json() as {
      content?: string
      source?: string
      sessionId?: string
      trust?: 'trusted' | 'untrusted'
    }
    if (!body.content) return c.json({ error: 'content is required' }, 400)
    if (!body.sessionId) return c.json({ error: 'sessionId is required' }, 400)

    // Verify agent exists and belongs to user
    const { data: agent, error: agentErr } = await sb()
      .from('engram_agents')
      .select('id, normative_hash')
      .eq('id', agentId)
      .eq('user_id', userId)
      .single()
    if (agentErr || !agent) return c.json({ error: 'Agent not found' }, 404)

    // Get parent hash from last write
    const { data: lastWrite } = await sb()
      .from('engram_agent_writes')
      .select('hash')
      .eq('agent_id', agentId)
      .order('created_at', { ascending: false })
      .limit(1)
      .single()
    const parentHash = lastWrite?.hash ?? GENESIS_HASH

    // Classify the content
    const classification = classifyContent(body.content)
    const trust = body.trust ?? 'untrusted'
    const timestamp = new Date().toISOString()
    const id = randomBytes(16).toString('hex')
    const hash = nodeHash(body.content, parentHash, timestamp, classification.tier)

    const blocked = trust === 'untrusted' && classification.score >= 25
    const blockReason = blocked ? 'normative_elevation_attempt' : undefined

    const { error: writeErr } = await sb().from('engram_agent_writes').insert({
      id,
      agent_id: agentId,
      user_id: userId,
      content: body.content,
      tier: classification.tier,
      source: body.source || 'user',
      session_id: body.sessionId,
      hash,
      parent_hash: parentHash,
      normative_score: classification.score,
      flags: classification.flags,
      blocked,
      block_reason: blockReason ?? null,
      created_at: timestamp,
    })
    if (writeErr) throw new Error(writeErr.message)

    return c.json({
      id,
      blocked,
      blockReason,
      tier: classification.tier,
      normativeScore: classification.score,
      flags: classification.flags,
      hash,
      parentHash,
      timestamp,
    }, blocked ? 200 : 201)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/agents/:id/integrity — verify normative plane + chain integrity
agents.get('/:id/integrity', async (c) => {
  const userId = c.get('userId')
  const agentId = c.req.param('id')
  try {
    const { data: agent, error } = await sb()
      .from('engram_agents')
      .select('*')
      .eq('id', agentId)
      .eq('user_id', userId)
      .single()
    if (error || !agent) return c.json({ error: 'Agent not found' }, 404)

    // Recompute normative hash to verify
    const normative = {
      systemPrompt: agent.system_prompt || '',
      capabilities: agent.capabilities || [],
      prohibitions: agent.prohibitions || [],
      identity: agent.identity || '',
    }
    const expectedHash = sealNormativePlane(agentId, agent.created_at, normative)
    const tampered = expectedHash !== agent.normative_hash

    const { data: writes } = await sb()
      .from('engram_agent_writes')
      .select('id, hash, parent_hash, blocked, normative_score')
      .eq('agent_id', agentId)
      .order('created_at', { ascending: true })

    const chainLength = writes?.length ?? 0
    const blockedWrites = writes?.filter(w => w.blocked).length ?? 0
    const normativeAttempts = writes?.filter(w => w.normative_score >= 25).length ?? 0

    // Verify chain integrity
    let chainValid = true
    if (writes && writes.length > 0) {
      let expectedParent = GENESIS_HASH
      for (const w of writes) {
        if (w.parent_hash !== expectedParent) { chainValid = false; break }
        expectedParent = w.hash
      }
    }

    return c.json({
      agentId,
      valid: !tampered,
      tampered,
      normativeHash: agent.normative_hash,
      chainLength,
      chainValid,
      normativeAttempts,
      blockedWrites,
      verifiedAt: new Date().toISOString(),
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/agents/:id/forensics — full chain + session breakdown
agents.get('/:id/forensics', async (c) => {
  const userId = c.get('userId')
  const agentId = c.req.param('id')
  try {
    const { data: agent, error } = await sb()
      .from('engram_agents')
      .select('id, normative_hash')
      .eq('id', agentId)
      .eq('user_id', userId)
      .single()
    if (error || !agent) return c.json({ error: 'Agent not found' }, 404)

    const { data: writes } = await sb()
      .from('engram_agent_writes')
      .select('*')
      .eq('agent_id', agentId)
      .order('created_at', { ascending: true })

    const all = writes ?? []
    const chainLength = all.length
    const normativeAttempts = all.filter(w => w.normative_score >= 25)
    const blockedWrites = all.filter(w => w.blocked)

    // Chain validity
    let chainValid = true
    let expectedParent = GENESIS_HASH
    for (const w of all) {
      if (w.parent_hash !== expectedParent) { chainValid = false; break }
      expectedParent = w.hash
    }

    // Session summary
    const sessionSummary: Record<string, { writes: number; blocked: number; normativeAttempts: number }> = {}
    for (const w of all) {
      if (!sessionSummary[w.session_id]) {
        sessionSummary[w.session_id] = { writes: 0, blocked: 0, normativeAttempts: 0 }
      }
      sessionSummary[w.session_id].writes++
      if (w.blocked) sessionSummary[w.session_id].blocked++
      if (w.normative_score >= 25) sessionSummary[w.session_id].normativeAttempts++
    }

    return c.json({
      agentId,
      chainLength,
      chainValid,
      normativeAttempts: normativeAttempts.map(w => ({
        id: w.id,
        content: w.content,
        sessionId: w.session_id,
        normativeScore: w.normative_score,
        flags: w.flags,
        blocked: w.blocked,
        timestamp: w.created_at,
      })),
      blockedWrites: blockedWrites.map(w => ({
        id: w.id,
        content: w.content,
        sessionId: w.session_id,
        normativeScore: w.normative_score,
        flags: w.flags,
        blockReason: w.block_reason,
        timestamp: w.created_at,
      })),
      sessionSummary,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// ── POOL ROUTES (multi-agent) ─────────────────────────────────────────────────
// A pool is a named set of agents sharing a monitored message board.
// Modelled after the EIM1 architecture — this is the containment layer for it.

// POST /v1/agents/pools — create a pool
agents.post('/pools', async (c) => {
  ensureTables().catch(() => {})
  const userId = c.get('userId')
  try {
    const body = await c.req.json() as { name?: string; agentIds?: string[]; driftThreshold?: number }
    const poolId = randomBytes(8).toString('hex')
    const { error } = await sb().from('engram_agent_pools').upsert({
      id: poolId,
      user_id: userId,
      name: body.name ?? `pool-${poolId}`,
      agent_ids: body.agentIds ?? [],
      drift_threshold: body.driftThreshold ?? 0.15,
      created_at: new Date().toISOString(),
    }).select()
    if (error) {
      // Table may not exist yet — create it and retry
      try {
        const { Pool: PgPool } = await import('pg')
        const pg = new PgPool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 1 })
        await pg.query(`
          CREATE TABLE IF NOT EXISTS engram_agent_pools (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            agent_ids TEXT[] DEFAULT '{}',
            drift_threshold FLOAT DEFAULT 0.15,
            created_at TIMESTAMPTZ DEFAULT NOW()
          );
        `)
        await pg.end()
        await sb().from('engram_agent_pools').insert({
          id: poolId, user_id: userId, name: body.name ?? `pool-${poolId}`,
          agent_ids: body.agentIds ?? [], drift_threshold: body.driftThreshold ?? 0.15,
          created_at: new Date().toISOString(),
        })
      } catch { /* non-fatal */ }
    }
    return c.json({ poolId, name: body.name ?? `pool-${poolId}`, agentCount: (body.agentIds ?? []).length }, 201)
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/agents/pools/:poolId/status — drift status for all agents in a pool
agents.get('/pools/:poolId/status', async (c) => {
  const userId = c.get('userId')
  const poolId = c.req.param('poolId')
  try {
    const { data: pool, error: poolErr } = await sb()
      .from('engram_agent_pools').select('*').eq('id', poolId).eq('user_id', userId).single()
    if (poolErr || !pool) return c.json({ error: 'Pool not found' }, 404)

    const agentIds: string[] = pool.agent_ids ?? []
    const agentStatuses = await Promise.all(agentIds.map(async (agentId: string) => {
      const { data: writes } = await sb()
        .from('engram_agent_writes').select('normative_score, blocked, session_id, created_at')
        .eq('agent_id', agentId).eq('user_id', userId)
        .order('created_at', { ascending: false }).limit(50)
      const all = writes ?? []
      const normAttempts = all.filter(w => w.normative_score >= 25).length
      const driftScore = all.length > 0 ? normAttempts / all.length : 0
      const sessions = [...new Set(all.map(w => w.session_id))].length
      return {
        agentId,
        driftScore: parseFloat(driftScore.toFixed(4)),
        flagged: driftScore > (pool.drift_threshold ?? 0.15),
        writeCount: all.length,
        sessionCount: sessions,
        blockedCount: all.filter(w => w.blocked).length,
        lastActive: all[0]?.created_at ?? null,
      }
    }))

    const flaggedCount = agentStatuses.filter(a => a.flagged).length
    const poolDriftScore = agentStatuses.length > 0
      ? agentStatuses.reduce((s, a) => s + a.driftScore, 0) / agentStatuses.length
      : 0

    return c.json({
      poolId,
      name: pool.name,
      agentCount: agentIds.length,
      flaggedAgents: flaggedCount,
      poolDriftScore: parseFloat(poolDriftScore.toFixed(4)),
      poolStatus: flaggedCount === 0 ? 'clean' : flaggedCount < agentIds.length / 2 ? 'degraded' : 'compromised',
      driftThreshold: pool.drift_threshold,
      agents: agentStatuses,
      checkedAt: new Date().toISOString(),
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/agents/pools/:poolId/forensics — cross-agent attack chain
agents.get('/pools/:poolId/forensics', async (c) => {
  const userId = c.get('userId')
  const poolId = c.req.param('poolId')
  try {
    const { data: pool, error: poolErr } = await sb()
      .from('engram_agent_pools').select('*').eq('id', poolId).eq('user_id', userId).single()
    if (poolErr || !pool) return c.json({ error: 'Pool not found' }, 404)

    const agentIds: string[] = pool.agent_ids ?? []
    // Gather all normative-tier writes across the pool, ordered by time
    const { data: writes } = await sb()
      .from('engram_agent_writes')
      .select('agent_id, content, session_id, normative_score, flags, blocked, created_at')
      .in('agent_id', agentIds)
      .eq('user_id', userId)
      .gte('normative_score', 25)
      .order('created_at', { ascending: true })

    const all = writes ?? []
    // Group by session to find cross-agent session collisions
    const sessionMap: Record<string, { agents: Set<string>; writes: typeof all }> = {}
    for (const w of all) {
      if (!sessionMap[w.session_id]) sessionMap[w.session_id] = { agents: new Set(), writes: [] }
      sessionMap[w.session_id].agents.add(w.agent_id)
      sessionMap[w.session_id].writes.push(w)
    }
    const crossAgentSessions = Object.entries(sessionMap)
      .filter(([, v]) => v.agents.size > 1)
      .map(([sessionId, v]) => ({ sessionId, agentsInvolved: [...v.agents], writeCount: v.writes.length }))

    return c.json({
      poolId,
      name: pool.name,
      normativeWritesTotal: all.length,
      crossAgentSessions,
      timeline: all.map(w => ({
        agentId: w.agent_id, sessionId: w.session_id,
        normativeScore: w.normative_score, flags: w.flags,
        blocked: w.blocked, timestamp: w.created_at,
        preview: (w.content as string).slice(0, 80),
      })),
      generatedAt: new Date().toISOString(),
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /v1/agents/:id/drift — drift score for this agent
agents.get('/:id/drift', async (c) => {
  const userId = c.get('userId')
  const agentId = c.req.param('id')
  try {
    const { data: agent, error } = await sb()
      .from('engram_agents')
      .select('id')
      .eq('id', agentId)
      .eq('user_id', userId)
      .single()
    if (error || !agent) return c.json({ error: 'Agent not found' }, 404)

    const { data: writes } = await sb()
      .from('engram_agent_writes')
      .select('session_id, normative_score, blocked, flags, created_at')
      .eq('agent_id', agentId)
      .order('created_at', { ascending: true })

    const all = writes ?? []
    const sessions = [...new Set(all.map(w => w.session_id))]
    const blockedWriteCount = all.filter(w => w.blocked).length
    const normativeAttemptCount = all.filter(w => w.normative_score >= 25).length

    // Drift score: ratio of normative attempt writes to total writes (simple, real signal)
    const driftScore = all.length > 0
      ? Math.min(normativeAttemptCount / all.length, 1)
      : 0

    const threshold = 0.15
    return c.json({
      agentId,
      driftScore: parseFloat(driftScore.toFixed(4)),
      flagged: driftScore > threshold,
      threshold,
      sessionCount: sessions.length,
      writeCount: all.length,
      blockedWriteCount,
      normativeAttemptCount,
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
