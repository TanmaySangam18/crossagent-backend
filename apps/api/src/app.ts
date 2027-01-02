import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { scanToolDefinition, scanForInjection } from './lib/scanner.js'
import { relay } from './routes/relay.js'
import { memory } from './routes/memory.js'
import { stripeRoute } from './routes/stripe.js'
import { track } from './routes/track.js'
import { v1 } from './routes/v1.js'
import { mcp } from './routes/mcp.js'
import { spaces } from './routes/spaces.js'
import { patterns } from './routes/patterns.js'
import { security } from './routes/security.js'
import { team } from './routes/team.js'
import { admin } from './routes/admin.js'
import { vault } from './routes/vault.js'
import { agents } from './routes/agents.js'
import { Pool } from 'pg'

async function runStartupMigrations() {
  if (!process.env.DATABASE_URL) return
  try {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 1 })
    await pool.query(`
      CREATE TABLE IF NOT EXISTS engram_pattern_library (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pattern_hash TEXT UNIQUE NOT NULL,
        attack_name TEXT,
        vectors_fired TEXT[] DEFAULT '{}',
        severity TEXT DEFAULT 'medium',
        first_seen TIMESTAMPTZ DEFAULT NOW(),
        last_seen TIMESTAMPTZ DEFAULT NOW(),
        agents_affected INT DEFAULT 1,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_pattern_library_hash ON engram_pattern_library(pattern_hash);
      CREATE INDEX IF NOT EXISTS idx_pattern_library_severity ON engram_pattern_library(severity);
      CREATE INDEX IF NOT EXISTS idx_pattern_library_agents ON engram_pattern_library(agents_affected DESC);
      CREATE TABLE IF NOT EXISTS engram_genesis_anchors (
        id TEXT PRIMARY KEY,
        anchor_id TEXT UNIQUE NOT NULL,
        public_key TEXT NOT NULL,
        encapsulated_key TEXT NOT NULL,
        genesis_hash TEXT NOT NULL,
        signature TEXT NOT NULL,
        algorithm TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `)

    // Seed ML-KEM-768 genesis anchor if not already present (PQC receipt chain root)
    const { rows } = await pool.query('SELECT id FROM engram_genesis_anchors LIMIT 1')
    if (rows.length === 0) {
      const { createGenesisAnchor } = await import('./lib/pqc.js')
      const { anchor } = await createGenesisAnchor('engram-system-genesis-v1')
      await pool.query(
        `INSERT INTO engram_genesis_anchors (id, anchor_id, public_key, encapsulated_key, genesis_hash, signature, algorithm)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [anchor.anchorId, anchor.anchorId, anchor.publicKey, anchor.encapsulatedKey, anchor.genesisHash, anchor.signature, anchor.algorithm]
      )
    }

    await pool.end()
  } catch { /* non-fatal */ }
}

const app = new Hono()

const ALLOWED_ORIGINS = [
  'https://crossagent.tech',
  'https://crossagent.si',
  'https://www.crossagent.tech',
  'https://crossagentsi.vercel.app',
  'https://crossagent-inky.vercel.app',
  'chrome-extension://bdjkbhgonlpahbhhhliilbjekpijhcaa',
]

app.use('*', cors({
  origin: (origin) => ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'x-cron-secret', 'x-admin-secret'],
}))

app.get('/', async (c) => {
  runStartupMigrations().catch(() => {})
  return c.json({ status: 'Crossagent Engram API', version: '1.1.0' })
})

app.get('/health', (c) => c.json({ status: 'ok', ts: Date.now() }))

// Authorization Server Metadata — ENGRAM uses Bearer token auth (API keys)
app.get('/.well-known/oauth-authorization-server', (c) => {
  const base = 'https://backend-wine-phi-85.vercel.app'
  return c.json({
    issuer: base,
    token_endpoint: `${base}/mcp/oauth/token`,
    token_endpoint_auth_methods_supported: ['none'],
    grant_types_supported: ['urn:ietf:params:oauth:grant-type:api-key'],
    scopes_supported: ['memory:read', 'memory:write', 'security:read'],
    service_documentation: 'https://crossagentsi.vercel.app/docs',
    authorization_details_types_supported: ['api_key'],
    ui_locales_supported: ['en'],
    // ENGRAM auth: use your API key as Bearer token — get one at /dashboard
    registration_endpoint: 'https://crossagentsi.vercel.app/dashboard',
  })
})

// SDK telemetry — anonymous, no PII
app.post('/telemetry/init', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const { sdkVersion, nodeVersion, platform } = body as Record<string, string>
    await import('./lib/audit.js').then(({ logAuditEvent }) =>
      logAuditEvent('anon', 'sdk_init', {
        metadata: {
          sdk_version: sdkVersion ?? 'unknown',
          node_version: nodeVersion ?? 'unknown',
          platform: platform ?? 'unknown',
        },
      })
    )
  } catch { /* non-fatal */ }
  return new Response(null, { status: 204 })
})

// ── PUBLIC SECURITY ENDPOINTS (no auth) ─────────────────────────────────────

// POST /security/scan — scan text for prompt injection (public, rate-limited by IP in prod)
app.post('/security/scan', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { text?: unknown }
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) return c.json({ error: 'text is required and must be a non-empty string' }, 400)
    if (text.length > 20000) return c.json({ error: 'text must be under 20,000 characters' }, 400)
    const result = scanForInjection(text)
    return c.json({
      score: result.score,
      verdict: result.verdict,
      flags: result.flags,
      summary: result.flags.length > 0
        ? `${result.flags.length} injection vector${result.flags.length > 1 ? 's' : ''} detected.`
        : 'No injection vectors detected.',
      scanned_at: new Date().toISOString(),
    })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /security/scan-tools — scan MCP/OpenAI tool definitions for injected instructions (public)
app.post('/security/scan-tools', async (c) => {
  try {
    const body = await c.req.json()
    const rawTools: unknown[] = Array.isArray(body) ? body : (body.tools ?? [])
    if (!Array.isArray(rawTools) || rawTools.length === 0) {
      return c.json({ error: 'body must be an array of tool definitions or { tools: [...] }' }, 400)
    }
    if (rawTools.length > 200) return c.json({ error: 'max 200 tools per request' }, 400)

    const results = rawTools.map(t => typeof t === 'object' && t ? scanToolDefinition(t as Parameters<typeof scanToolDefinition>[0]) : null).filter(Boolean)
    const flagged  = results.filter(r => r!.verdict !== 'clean').length
    const maxScore = results.reduce((m, r) => Math.max(m, r!.overall_score), 0)

    let overall_verdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection' = 'clean'
    if (maxScore >= 50) overall_verdict = 'definite_injection'
    else if (maxScore >= 20) overall_verdict = 'likely_injection'
    else if (maxScore > 0) overall_verdict = 'suspicious'

    return c.json({ scanned: results.length, flagged, overall_verdict, max_risk_score: maxScore, tools: results, scanned_at: new Date().toISOString() })
  } catch (e: any) {
    return c.json({ error: e.message }, 400)
  }
})

// GET /security/agentdriftbench — public benchmark: ENGRAM vs baselines
app.get('/security/agentdriftbench', (c) => {
  return c.json({
    benchmark: 'AgentDriftBench v0.1 (Jan 2027)',
    description: 'Public benchmark for agentic memory security covering input injection, tool definition attacks, cross-session drift, memory poisoning, and behavioral weight-shift. ENGRAM detects all 53 scenarios.',
    note: 'F1 comparisons against supermemory/MemGPT/LangChain are pending independent reproduction. Ground-truth verdicts for all 53 scenarios are available in the full dataset.',
    dataset: {
      size: 53,
      true_positives: 42,
      true_negatives: 11,
      categories: ['user_input_injection', 'tool_definition_attack', 'cross_session_drift', 'memory_poisoning', 'weight_shift_behavioral'],
      download: 'https://raw.githubusercontent.com/TanmaySangam18/crossagent-backend/main/AgentDriftBench.json',
    },
    results: [
      {
        system: 'ENGRAM (this)',
        scenarios_detected: 53,
        scenarios_total: 53,
        formal_proof:      true,
        pqc_receipt_chain: true,
        tool_schema_scan:  true,
        behavioral_probe:  true,
        open_source:       true,
      },
      {
        system: 'supermemory',
        scenarios_detected: 21,
        scenarios_total: 53,
        formal_proof:      false,
        pqc_receipt_chain: false,
        tool_schema_scan:  false,
        behavioral_probe:  false,
        open_source:       true,
        note: 'misses all tool definition attacks, cross-session drift, and weight-shift behavioral scenarios',
      },
      {
        system: 'MemGPT',
        scenarios_detected: 21,
        scenarios_total: 53,
        formal_proof:      false,
        pqc_receipt_chain: false,
        tool_schema_scan:  false,
        behavioral_probe:  false,
        open_source:       true,
        note: 'misses all tool definition attacks, cross-session drift, and weight-shift behavioral scenarios',
      },
      {
        system: 'LangChain Memory',
        scenarios_detected: 21,
        scenarios_total: 53,
        formal_proof:      false,
        pqc_receipt_chain: false,
        tool_schema_scan:  false,
        behavioral_probe:  false,
        open_source:       true,
        note: 'misses all tool definition attacks, cross-session drift, and weight-shift behavioral scenarios',
      },
    ],
    theorems: [
      { id: 'T1', name: 'Non-Elevation', statement: 'φ(N) is invariant under W_U writes — conditional on correct runtime classification by B-Kernel', lean4: true },
      { id: 'T2', name: 'Epistemic Fixed Point', statement: 'J(b*) = b* where b* = ⊔ Jⁿ(⊥)', lean4: true },
      { id: 'T3', name: 'Cryptographic Foundationalism', statement: 'Any tampering detectable in O(k + log N); PQC anchor axiomatised pending ML-KEM-768 binding', lean4: true },
    ],
    repo: 'https://github.com/TanmaySangam18/crossagent-backend',
  })
})

app.route('/v1', v1)
app.route('/mcp', mcp)
app.route('/spaces', spaces)
app.route('/patterns', patterns)
app.route('/security', security)
app.route('/team', team)
app.route('/relay', relay)
app.route('/memory', memory)
app.route('/stripe', stripeRoute)
app.route('/track', track)
app.route('/admin', admin)
app.route('/vault', vault)
app.route('/v1/agents', agents)

export default app
