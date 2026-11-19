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
    if (score >= 70) {
      fireWebhooks(userId, { action, query: opts.query, ai_model: opts.aiModel, risk_score: score, flags }).catch(() => {})
    }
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

    const now = Date.now()
    const ago1h  = new Date(now - 60 * 60 * 1000)
    const ago30m = new Date(now - 30 * 60 * 1000)
    const ago30d = new Date(now - 30 * 24 * 60 * 60 * 1000)

    const [recentRes, baselineRes] = await Promise.all([
      p.query(`SELECT * FROM engram_audit_log WHERE user_id=$1 AND created_at>$2 ORDER BY created_at DESC`, [userId, ago1h]),
      p.query(`SELECT * FROM engram_audit_log WHERE user_id=$1 AND created_at>$2 AND created_at<$3`, [userId, ago30d, ago1h]),
    ])

    const rows     = recentRes.rows
    const baseline = baselineRes.rows
    const anomalies: { id: string; severity: string; type: string; description: string; time: string }[] = []

    // ── 1. Volume spike vs 30-day baseline ───────────────────────────────────
    if (baseline.length > 0) {
      const avgHourly = baseline.length / (30 * 24)
      if (rows.length > Math.max(15, avgHourly * 3)) {
        anomalies.push({
          id: `ALT-HV-${now}`,
          severity: rows.length > avgHourly * 5 ? 'HIGH' : 'MEDIUM',
          type: 'Volume Spike',
          description: `${rows.length} API calls this hour vs baseline avg of ${avgHourly.toFixed(1)}/hr — ${(rows.length / Math.max(avgHourly, 0.1)).toFixed(1)}× normal.`,
          time: 'Last hour',
        })
      }
    } else if (rows.length > 15) {
      anomalies.push({
        id: `ALT-HV-${now}`,
        severity: rows.length > 30 ? 'HIGH' : 'MEDIUM',
        type: 'High Volume Queries',
        description: `${rows.length} memory API calls in the last hour.`,
        time: 'Last hour',
      })
    }

    // ── 2. Rapid AI switching ─────────────────────────────────────────────────
    const recent30 = rows.filter((e: any) => new Date(e.created_at) > ago30m)
    const aiSet = new Set(recent30.map((e: any) => e.ai_model).filter(Boolean))
    if (aiSet.size >= 3) {
      anomalies.push({
        id: `ALT-AS-${now}`,
        severity: 'MEDIUM',
        type: 'Rapid AI Model Switching',
        description: `${aiSet.size} AI models used in 30 minutes: ${Array.from(aiSet).join(', ')}.`,
        time: 'Last 30 minutes',
      })
    }

    // ── 3. Sensitive topic spike vs baseline ─────────────────────────────────
    const sensRecent   = rows.filter((e: any) => e.flags?.includes('SENSITIVE_TOPIC')).length
    const sensBaseline = baseline.filter((e: any) => e.flags?.includes('SENSITIVE_TOPIC')).length
    const sensBaseRate = baseline.length > 0 ? sensBaseline / baseline.length : 0
    if (sensRecent > 0 && (sensRecent > 2 || sensRecent / Math.max(rows.length, 1) > sensBaseRate * 3)) {
      anomalies.push({
        id: `ALT-ST-${now}`,
        severity: sensRecent >= 3 ? 'HIGH' : 'MEDIUM',
        type: 'Sensitive Topic Surge',
        description: `${sensRecent} sensitive queries this hour (baseline rate: ${(sensBaseRate * 100).toFixed(0)}% of sessions).`,
        time: 'Last hour',
      })
    }

    // ── 4. Off-hours activity ─────────────────────────────────────────────────
    const offHours = rows.filter((e: any) => e.flags?.includes('OFF_HOURS'))
    if (offHours.length > 0) {
      anomalies.push({
        id: `ALT-OH-${now}`,
        severity: 'LOW',
        type: 'Off-Hours Activity',
        description: `${offHours.length} API call${offHours.length > 1 ? 's' : ''} outside normal hours (before 5am or after 10pm UTC).`,
        time: 'Last hour',
      })
    }

    // ── 5. Exfiltration pattern — bulk reads in short window ─────────────────
    const readActions = rows.filter((e: any) => ['search', 'recall', 'list', 'context'].includes(e.action))
    if (readActions.length > 20) {
      anomalies.push({
        id: `ALT-EX-${now}`,
        severity: 'HIGH',
        type: 'Potential Data Exfiltration',
        description: `${readActions.length} read operations in one hour — may indicate bulk memory extraction.`,
        time: 'Last hour',
      })
    }

    // ── 6. High risk score events ─────────────────────────────────────────────
    const highRisk = rows.filter((e: any) => (e.risk_score ?? 0) >= 70)
    if (highRisk.length > 0) {
      anomalies.push({
        id: `ALT-HR-${now}`,
        severity: highRisk.length >= 3 ? 'HIGH' : 'MEDIUM',
        type: 'High Risk Score Events',
        description: `${highRisk.length} event${highRisk.length > 1 ? 's' : ''} scored ≥70 risk in the last hour.`,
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

// --- WEBHOOK / ALERTING SYSTEM ---

let _webhookSchemaOk = false
async function ensureWebhookSchema() {
  if (_webhookSchemaOk) return
  const p = pool()
  if (!p) return
  await p.query(`
    CREATE TABLE IF NOT EXISTS engram_webhook_configs (
      id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT,
      enabled BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_user ON engram_webhook_configs(user_id);
  `)
  _webhookSchemaOk = true
}

export async function saveWebhookConfig(userId: string, config: {
  name: string; type: string; url: string; secret?: string
}) {
  await ensureWebhookSchema()
  const p = pool()
  if (!p) throw new Error('DB not configured')
  const { rows } = await p.query(
    `INSERT INTO engram_webhook_configs (user_id, name, type, url, secret) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, type, enabled, created_at`,
    [userId, config.name, config.type, config.url, config.secret || null]
  )
  return rows[0]
}

export async function getWebhookConfigs(userId: string) {
  await ensureWebhookSchema()
  const p = pool()
  if (!p) return []
  const { rows } = await p.query(
    `SELECT id, name, type, url, enabled, created_at FROM engram_webhook_configs WHERE user_id=$1 ORDER BY created_at DESC`,
    [userId]
  )
  return rows
}

export async function deleteWebhookConfig(userId: string, id: string) {
  await ensureWebhookSchema()
  const p = pool()
  if (!p) return
  await p.query(`DELETE FROM engram_webhook_configs WHERE id=$1 AND user_id=$2`, [id, userId])
}

async function buildWebhookPayload(type: string, event: {
  action: string; query?: string | null; ai_model?: string | null;
  risk_score: number; flags: string[]
}, userId: string, secret?: string): Promise<{ url?: string; headers: Record<string, string>; body: string }> {
  const ts = new Date().toISOString()
  const severity = event.risk_score >= 80 ? 'critical' : event.risk_score >= 60 ? 'high' : 'medium'

  if (type === 'splunk') {
    return {
      headers: { 'Content-Type': 'application/json', 'Authorization': `Splunk ${secret || ''}` },
      body: JSON.stringify({
        time: Math.floor(Date.now() / 1000),
        sourcetype: 'engram:audit', index: 'security',
        event: { action: event.action, risk_score: event.risk_score, flags: event.flags, ai_model: event.ai_model, query_preview: event.query, timestamp: ts, source: 'engram' }
      })
    }
  }
  if (type === 'sentinel') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        TimeGenerated: ts, Type: 'EngramAuditLog', user_id: userId,
        action: event.action, risk_score: event.risk_score,
        flags: event.flags?.join(','), ai_model: event.ai_model, query_preview: event.query
      })
    }
  }
  if (type === 'slack') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `🚨 Engram: High Risk Activity Detected (${event.risk_score}/100)`,
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: `🚨 Engram Security Alert` } },
          {
            type: 'section', fields: [
              { type: 'mrkdwn', text: `*Action:* \`${event.action.toUpperCase()}\`` },
              { type: 'mrkdwn', text: `*Risk Score:* ${event.risk_score}/100` },
              { type: 'mrkdwn', text: `*Flags:* ${event.flags?.join(', ') || 'none'}` },
              { type: 'mrkdwn', text: `*AI Model:* ${event.ai_model || 'unknown'}` },
            ]
          },
          { type: 'context', elements: [{ type: 'mrkdwn', text: `Engram · ${ts} · <https://crossagentsi.vercel.app/security|View Audit Log>` }] }
        ]
      })
    }
  }
  if (type === 'pagerduty') {
    return {
      url: 'https://events.pagerduty.com/v2/enqueue',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        routing_key: secret || '',
        event_action: 'trigger',
        dedup_key: `engram-${userId}-${Date.now()}`,
        payload: {
          summary: `Engram: High Risk Activity — ${event.flags?.join(', ') || event.action.toUpperCase()}`,
          source: 'engram.crossagent.si',
          severity,
          timestamp: ts,
          custom_details: { action: event.action, risk_score: event.risk_score, flags: event.flags, ai_model: event.ai_model }
        }
      })
    }
  }
  return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) }
}

export async function enforceRetentionPolicy(retentionDays = 90): Promise<{ deleted: number }> {
  const p = pool()
  if (!p) return { deleted: 0 }
  try {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
    const { rowCount } = await p.query(
      `DELETE FROM engram_audit_log WHERE created_at < $1`,
      [cutoff]
    )
    // also clean up stale rate limit windows
    await p.query(`DELETE FROM engram_rate_limits WHERE window_start < $1`, [Date.now() - 3_600_000]).catch(() => {})
    console.log(`✓ Retention: removed ${rowCount ?? 0} audit records older than ${retentionDays} days`)
    return { deleted: rowCount ?? 0 }
  } catch (e: any) {
    console.warn('⚠ Retention policy failed:', e.message)
    return { deleted: 0 }
  }
}

export async function fireWebhooks(userId: string, event: {
  action: string; query?: string | null; ai_model?: string | null;
  risk_score: number; flags: string[]
}) {
  try {
    await ensureWebhookSchema()
    const p = pool()
    if (!p) return
    const { rows: configs } = await p.query(
      `SELECT * FROM engram_webhook_configs WHERE user_id=$1 AND enabled=true`,
      [userId]
    )
    if (configs.length === 0) return
    await Promise.allSettled(configs.map(async (cfg: any) => {
      const payload = await buildWebhookPayload(cfg.type, event, userId, cfg.secret)
      const targetUrl = payload.url || cfg.url
      await fetch(targetUrl, { method: 'POST', headers: payload.headers, body: payload.body })
    }))
  } catch { /* non-fatal */ }
}
