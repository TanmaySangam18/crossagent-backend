import { Context, Next } from 'hono'
import { Pool } from 'pg'

let _pool: Pool | null = null
function pool() {
  if (!_pool && process.env.DATABASE_URL) {
    _pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  }
  return _pool
}

const WINDOWS: Record<string, { requests: number; windowMs: number }> = {
  default: { requests: 100, windowMs: 60_000 },
  memory:  { requests: 50,  windowMs: 60_000 },
  ask:     { requests: 20,  windowMs: 60_000 },
  auth:    { requests: 10,  windowMs: 60_000 },
}

let schemaReady = false
let lastCleanup = 0

async function ensureSchema(p: Pool) {
  if (schemaReady) return
  try {
    await p.query(`
      CREATE TABLE IF NOT EXISTS engram_rate_limits (
        key          TEXT    NOT NULL,
        window_start BIGINT  NOT NULL,
        count        INT     NOT NULL DEFAULT 1,
        PRIMARY KEY (key, window_start)
      )
    `)
    schemaReady = true
  } catch {}
}

async function maybeCleanup(p: Pool) {
  const now = Date.now()
  if (now - lastCleanup < 3_600_000) return
  try {
    await p.query(`DELETE FROM engram_rate_limits WHERE window_start < ${now - 3_600_000}`)
    lastCleanup = now
  } catch {}
}

export async function checkRateLimit(key: string, tier = 'default'): Promise<{ allowed: boolean; remaining: number }> {
  const p = pool()
  if (!p) return { allowed: true, remaining: 999 }

  await ensureSchema(p)
  maybeCleanup(p).catch(() => {})

  const { requests, windowMs } = WINDOWS[tier] ?? WINDOWS.default
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs

  try {
    const { rows } = await p.query<{ count: string }>(
      `INSERT INTO engram_rate_limits (key, window_start, count) VALUES ($1, $2, 1)
       ON CONFLICT (key, window_start) DO UPDATE SET count = engram_rate_limits.count + 1
       RETURNING count`,
      [key, windowStart]
    )
    const count = parseInt(rows[0]?.count ?? '1')
    return { allowed: count <= requests, remaining: Math.max(0, requests - count) }
  } catch {
    return { allowed: true, remaining: 999 }
  }
}

export function rateLimitMiddleware(tier = 'default') {
  return async (c: Context, next: Next) => {
    const userId = c.get('userId') as string | undefined
    const ip = c.req.header('x-forwarded-for')?.split(',')[0] ?? 'unknown'
    const key = `${tier}:${userId ?? ip}`
    const { allowed, remaining } = await checkRateLimit(key, tier)
    c.header('X-RateLimit-Remaining', String(remaining))
    if (!allowed) return c.json({ error: 'Rate limit exceeded.' }, 429)
    return next()
  }
}
