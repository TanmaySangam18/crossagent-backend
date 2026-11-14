import { Pool } from 'pg'
import { createClient } from '@supabase/supabase-js'

let _pool: Pool | null = null
function pool() {
  if (!_pool && process.env.DATABASE_URL) {
    _pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  }
  return _pool!
}

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
}

const SENSITIVE_KW = ['bypass', 'infiltrat', 'encrypt', 'password', 'credential', 'hack', 'exploit', 'vulnerabilit', 'intercept', 'surveil', 'weapon', 'malware', 'phish']

function computeRisk(action: string, query?: string): { score: number; flags: string[] } {
  let score = 0
  const flags: string[] = []
  if (action === 'search' || action === 'recall') score += 15
  else if (action === 'store') score += 5
  else if (action === 'ask') score += 10
  else if (action === 'relay') score += 20

  if (query) {
    const q = query.toLowerCase()
    if (SENSITIVE_KW.some(k => q.includes(k))) { score += 40; flags.push('SENSITIVE_TOPIC') }
    if (query.length > 300) score += 5
  }

  const h = new Date().getUTCHours()
  if (h < 5 || h > 22) { score += 15; flags.push('OFF_HOURS') }

  return { score: Math.min(100, score), flags }
}

let _schemaOk = false
async function ensureSchema() {
  if (_schemaOk) return
  const p = pool()
  if (!p) return
  await p.query(`
    CREATE TABLE IF NOT EXISTS engram_audit_log (
      id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      query TEXT,
      ai_model TEXT,
      risk_score INT DEFAULT 0,
      flags TEXT[] DEFAULT '{}',
      metadata JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_audit_user_created ON engram_audit_log(user_id, created_at DESC);
  `)
  _schemaOk = true
}

export async function logAuditEvent(userId: string, action: string, opts: {
  query?: string; aiModel?: string; metadata?: Record<string, unknown>
} = {}) {
  try {
    await ensureSchema()
    const p = pool()
    if (!p) return
    const { score, flags } = computeRisk(action, opts.query)
    await p.query(
      `INSERT INTO engram_audit_log (user_id, action, query, ai_model, risk_score, flags, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId, action, opts.query ? opts.query.slice(0, 500) : null, opts.aiModel || null, score, flags, JSON.stringify(opts.metadata || {})]
    )
  } catch { /* non-fatal */ }
}

export async function getAuditLog(userId: string, limit = 50) {
  try {
    await ensureSchema()
    const p = pool()
    if (!p) return []
    const { rows } = await p.query(
      `SELECT * FROM engram_audit_log WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, limit]
    )
    return rows
  } catch { return [] }
}

export async function getAuditStats(userId: string) {
  try {
    await ensureSchema()
    const p = pool()
    if (!p) return { totalEvents: 0, highRiskCount: 0, sensitiveCount: 0, aiSwitchCount: 0 }
    const ago30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    const ago1h = new Date(Date.now() - 60 * 60 * 1000)
    const [tot, hi, sen, today] = await Promise.all([
      p.query(`SELECT COUNT(*)::int AS n FROM engram_audit_log WHERE user_id=$1 AND created_at>$2`, [userId, ago30]),
      p.query(`SELECT COUNT(*)::int AS n FROM engram_audit_log WHERE user_id=$1 AND risk_score>=50 AND created_at>$2`, [userId, ago30]),
      p.query(`SELECT COUNT(*)::int AS n FROM engram_audit_log WHERE user_id=$1 AND 'SENSITIVE_TOPIC'=ANY(flags) AND created_at>$2`, [userId, ago30]),
      p.query(`SELECT COUNT(*)::int AS n FROM engram_audit_log WHERE user_id=$1 AND created_at>$2`, [userId, ago1h]),
    ])
    return {
      totalEvents: tot.rows[0].n,
      highRiskCount: hi.rows[0].n,
      sensitiveCount: sen.rows[0].n,
      recentCount: today.rows[0].n,
    }
  } catch { return { totalEvents: 0, highRiskCount: 0, sensitiveCount: 0, recentCount: 0 } }
}

export async function getAnomalies(userId: string) {
  try {
    await ensureSchema()
    const p = pool()
    if (!p) return []
    const ago1h = new Date(Date.now() - 60 * 60 * 1000)
    const ago30m = new Date(Date.now() - 30 * 60 * 1000)
    const { rows } = await p.query(
      `SELECT * FROM engram_audit_log WHERE user_id=$1 AND created_at>$2 ORDER BY created_at DESC`,
      [userId, ago1h]
    )

    const anomalies: { id: string; severity: string; type: string; description: string; time: string }[] = []

    if (rows.length > 15) {
      anomalies.push({
        id: `ALT-HV-${Date.now()}`,
        severity: rows.length > 30 ? 'HIGH' : 'MEDIUM',
        type: 'High Volume Queries',
        description: `${rows.length} memory API calls in the last hour — unusually high activity.`,
        time: 'Last hour',
      })
    }

    const recent30 = rows.filter((e: any) => new Date(e.created_at) > ago30m)
    const aiSet = new Set(recent30.map((e: any) => e.ai_model).filter(Boolean))
    if (aiSet.size >= 3) {
      anomalies.push({
        id: `ALT-AS-${Date.now()}`,
        severity: 'MEDIUM',
        type: 'Rapid AI Model Switching',
        description: `${aiSet.size} AI models used in 30 minutes: ${Array.from(aiSet).join(', ')}.`,
        time: 'Last 30 minutes',
      })
    }

    const sensitive = rows.filter((e: any) => e.flags?.includes('SENSITIVE_TOPIC'))
    if (sensitive.length > 0) {
      anomalies.push({
        id: `ALT-ST-${Date.now()}`,
        severity: sensitive.length >= 3 ? 'HIGH' : 'MEDIUM',
        type: 'Sensitive Topic Queries',
        description: `${sensitive.length} query${sensitive.length > 1 ? 's' : ''} with sensitive keywords flagged.`,
        time: 'Last hour',
      })
    }

    const offHours = rows.filter((e: any) => e.flags?.includes('OFF_HOURS'))
    if (offHours.length > 0) {
      anomalies.push({
        id: `ALT-OH-${Date.now()}`,
        severity: 'LOW',
        type: 'Off-Hours Activity',
        description: `${offHours.length} API call${offHours.length > 1 ? 's' : ''} during unusual hours (before 5am or after 10pm UTC).`,
        time: 'Last hour',
      })
    }

    return anomalies
  } catch { return [] }
}

export async function purgeMemories(userId: string, category?: string) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) throw new Error('DB not configured')
  let q = sb().from('engram_memories').delete().eq('user_id', userId)
  if (category) q = (q as any).eq('category', category)
  const { error } = await q
  if (error) throw new Error(error.message)
  logAuditEvent(userId, 'purge', { query: category ? `category:${category}` : 'all', metadata: { category: category || 'all' } }).catch(() => {})
}
