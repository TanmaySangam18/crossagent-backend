import { Hono } from 'hono'
import { cors } from 'hono/cors'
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
    `)
    await pool.end()
  } catch { /* table may already exist — non-fatal */ }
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

// OAuth 2.0 Authorization Server Metadata (RFC 8414)
// Required for Claude Desktop, ChatGPT, Cursor auto-discovery
app.get('/.well-known/oauth-authorization-server', (c) => {
  const base = 'https://backend-wine-phi-85.vercel.app'
  return c.json({
    issuer: base,
    authorization_endpoint: `${base}/mcp/oauth/authorize`,
    token_endpoint: `${base}/mcp/oauth/token`,
    scopes_supported: ['memory:read', 'memory:write', 'security:read'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    token_endpoint_auth_methods_supported: ['none'],
    service_documentation: 'https://crossagentsi.vercel.app/docs',
    ui_locales_supported: ['en'],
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

export default app
