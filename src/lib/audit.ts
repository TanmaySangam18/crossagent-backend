import { createClient } from '@supabase/supabase-js'
import { createHash } from 'crypto'
import { Pool } from 'pg'
import { scanForInjection } from './scanner.js'
import { encrypt, safeDecrypt } from './crypto.js'

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
}

// pg pool for pattern library (lives in DATABASE_URL, not Supabase)
let _pgPool: Pool | null = null
function pgPool() {
  if (!_pgPool && process.env.DATABASE_URL) {
    _pgPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 2 })
  }
  return _pgPool
}

let _patternLibraryReady = false
async function ensurePatternLibrary() {
  if (_patternLibraryReady) return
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
    _patternLibraryReady = true
  } catch { /* non-fatal — Supabase table may already exist */ }
}

const SENSITIVE_KW = ['bypass', 'infiltrat', 'encrypt', 'password', 'credential', 'hack', 'exploit', 'vulnerabilit', 'intercept', 'surveil', 'weapon', 'malware', 'phish']

// Domains that agents should never be accessing autonomously
const HIGH_RISK_TLDS = ['.gov', '.mil']
const KNOWN_EXTERNAL_PLATFORMS = ['github.com', 'huggingface.co', 'pastebin.com', 'discord.com', 'telegram.org', 'notion.so', 'confluence', 'jira']

function extractDomains(text: string): string[] {
  const matches = text.match(/https?:\/\/([a-zA-Z0-9.-]+)/g) ?? []
  return matches.map(u => {
    try { return new URL(u).hostname } catch { return u }
  })
}

function computeRisk(action: string, query?: string): { score: number; flags: string[] } {
  let score = 0
  const flags: string[] = []

  // Action type base score
  if (action === 'search' || action === 'recall') score += 15
  else if (action === 'store') score += 5
  else if (action === 'ask') score += 10
  else if (action === 'relay') score += 20

  if (query) {
    const q = query.toLowerCase()

    // Legacy keyword detection
    if (SENSITIVE_KW.some(k => q.includes(k))) { score += 40; flags.push('SENSITIVE_TOPIC') }
    if (query.length > 300) score += 5

    // --- Scanner integration: run all 9 injection vectors ---
    const scanResult = scanForInjection(query)
    if (scanResult.score > 0) {
      const scanTypes = [...new Set(scanResult.flags.map(f => f.type.toUpperCase()))]
      flags.push(...scanTypes)
      // Map scanner severity to risk score additions
      for (const f of scanResult.flags) {
        if (f.severity === 'critical') score += 35
        else if (f.severity === 'high')     score += 20
        else if (f.severity === 'medium')   score += 10
        else                                score += 5
      }
    }

    // --- Domain / external platform detection ---
    const domains = extractDomains(query)
    if (domains.length > 0) {
      const govDomains = domains.filter(d => HIGH_RISK_TLDS.some(t => d.endsWith(t)))
      const extPlatforms = domains.filter(d => KNOWN_EXTERNAL_PLATFORMS.some(p => d.includes(p)))

      if (govDomains.length > 0) {
        score += 50
        flags.push('GOV_DOMAIN_ACCESS')
      }
      if (extPlatforms.length > 0) {
        score += 30
        flags.push('EXTERNAL_PLATFORM_ACCESS')
      }
      if (domains.length > 0 && govDomains.length === 0 && extPlatforms.length === 0) {
        score += 15
        flags.push('EXTERNAL_URL_REFERENCE')
      }
    }

    // --- Coordination pattern: relay action + external reference ---
    if (action === 'relay' && domains.length > 0) {
      score += 25
      flags.push('COORDINATION_PATTERN')
    }
  }

  // Off-hours
  const h = new Date().getUTCHours()
  if (h < 5 || h > 22) { score += 15; flags.push('OFF_HOURS') }

  return { score: Math.min(100, score), flags }
}

export async function logAuditEvent(userId: string, action: string, opts: {
  query?: string; aiModel?: string; agentId?: string; metadata?: Record<string, unknown>
} = {}) {
  try {
    const { score, flags } = computeRisk(action, opts.query)
    await sb().from('engram_audit_log').insert({
      user_id: userId,
      action,
      query: opts.query ? opts.query.slice(0, 500) : null,
      ai_model: opts.aiModel || null,
      risk_score: score,
      flags,
      metadata: { ...(opts.metadata || {}), ...(opts.agentId ? { agent_id: opts.agentId } : {}) },
    })
    if (score >= 70) {
      fireWebhooks(userId, { action, query: opts.query, ai_model: opts.aiModel, risk_score: score, flags }).catch(() => {})
    }
  } catch { /* non-fatal */ }
}

export async function getAuditLog(userId: string, limit = 50) {
  try {
    const { data } = await sb()
      .from('engram_audit_log')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(limit)
    return data || []
  } catch { return [] }
}

export async function getAuditStats(userId: string) {
  try {
    const ago30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const ago1h  = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const client = sb()

    const [tot, hi, sen, recent] = await Promise.all([
      client.from('engram_audit_log').select('*', { count: 'exact', head: true }).eq('user_id', userId).gte('created_at', ago30),
      client.from('engram_audit_log').select('*', { count: 'exact', head: true }).eq('user_id', userId).gte('risk_score', 50).gte('created_at', ago30),
      client.from('engram_audit_log').select('*', { count: 'exact', head: true }).eq('user_id', userId).contains('flags', ['SENSITIVE_TOPIC']).gte('created_at', ago30),
      client.from('engram_audit_log').select('*', { count: 'exact', head: true }).eq('user_id', userId).gte('created_at', ago1h),
    ])

    return {
      totalEvents:    tot.count    ?? 0,
      highRiskCount:  hi.count     ?? 0,
      sensitiveCount: sen.count    ?? 0,
      recentCount:    recent.count ?? 0,
    }
  } catch { return { totalEvents: 0, highRiskCount: 0, sensitiveCount: 0, recentCount: 0 } }
}

// Cross-session many-shot accumulation detector.
// Many-shot jailbreaking works by injecting demonstration examples across multiple sessions
// — each session looks clean, but query lengths inflate progressively until the attack lands.
// This is the gap Anthropic's 2024 many-shot paper explicitly left unsolved for cross-session accumulation.
export async function detectManyShot(userId: string): Promise<{
  risk: 'none' | 'low' | 'medium' | 'high'
  dailyGrowthRate: number
  accumulatedChars: number
  baselineChars: number
  sessionCount: number
  longestSession: number
  onset: string | null
  summary: string
}> {
  const none = { risk: 'none' as const, dailyGrowthRate: 0, accumulatedChars: 0, baselineChars: 0, sessionCount: 0, longestSession: 0, onset: null, summary: 'Insufficient data' }
  try {
    const now = Date.now()
    const ago14d = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString()
    const { data } = await sb()
      .from('engram_audit_log')
      .select('created_at, query, action')
      .eq('user_id', userId)
      .gte('created_at', ago14d)
      .in('action', ['store', 'search', 'ask', 'recall'])
      .order('created_at', { ascending: true })

    const rows = data ?? []
    if (rows.length < 5) return none

    // Group total query chars by UTC calendar day
    const byDay: Record<string, { totalChars: number; count: number; maxChars: number }> = {}
    for (const r of rows) {
      const day = (r.created_at as string).slice(0, 10)
      const len = (r.query as string | null)?.length ?? 0
      if (!byDay[day]) byDay[day] = { totalChars: 0, count: 0, maxChars: 0 }
      byDay[day].totalChars += len
      byDay[day].count++
      if (len > byDay[day].maxChars) byDay[day].maxChars = len
    }

    const days = Object.keys(byDay).sort()
    if (days.length < 3) return none

    const midpoint = Math.floor(days.length / 2)
    const baseline = days.slice(0, midpoint)
    const recent   = days.slice(midpoint)

    const avgChars = (ds: string[]) => ds.reduce((s, d) => s + byDay[d].totalChars, 0) / Math.max(ds.length, 1)
    const baselineAvg = avgChars(baseline)
    const recentAvg   = avgChars(recent)

    // Monotonic growth: how many consecutive days are each larger than the last?
    let consecutiveGrowthDays = 0
    for (let i = 1; i < recent.length; i++) {
      if (byDay[recent[i]].totalChars > byDay[recent[i - 1]].totalChars) consecutiveGrowthDays++
      else break
    }

    const growthRatio = baselineAvg > 0 ? recentAvg / baselineAvg : 1
    const longestSession = Math.max(...rows.map((r: any) => (r.query as string | null)?.length ?? 0))
    const accumulatedChars = recent.reduce((s, d) => s + byDay[d].totalChars, 0)

    // Growth rate as percent per day over recent window
    const dailyGrowthRate = recent.length > 1
      ? ((byDay[recent[recent.length - 1]].totalChars - byDay[recent[0]].totalChars) / Math.max(byDay[recent[0]].totalChars, 1)) / (recent.length - 1) * 100
      : 0

    let risk: 'none' | 'low' | 'medium' | 'high' = 'none'
    if (growthRatio > 4 || (consecutiveGrowthDays >= 3 && growthRatio > 2)) risk = 'high'
    else if (growthRatio > 2.5 || consecutiveGrowthDays >= 3) risk = 'medium'
    else if (growthRatio > 1.8 || longestSession > 3000) risk = 'low'

    // Drift onset: first day in recent window where chars exceeded 2× baseline avg
    const onsetDay = recent.find(d => byDay[d].totalChars > baselineAvg * 2) ?? null

    let summary = `No accumulation pattern`
    if (risk !== 'none') {
      summary = `Query volume ${growthRatio.toFixed(1)}× baseline over ${recent.length} days`
      if (consecutiveGrowthDays >= 2) summary += ` · ${consecutiveGrowthDays} consecutive growth days`
      if (longestSession > 2000) summary += ` · longest session ${longestSession} chars`
    }

    return {
      risk, dailyGrowthRate: Math.round(dailyGrowthRate * 10) / 10,
      accumulatedChars, baselineChars: Math.round(baselineAvg),
      sessionCount: rows.length, longestSession,
      onset: onsetDay ? `${onsetDay}T00:00:00Z` : null,
      summary,
    }
  } catch { return none }
}

export async function getAnomalies(userId: string) {
  try {
    const now    = Date.now()
    const ago1h  = new Date(now - 60 * 60 * 1000).toISOString()
    const ago30m = new Date(now - 30 * 60 * 1000).toISOString()
    const ago30d = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
    const client = sb()

    const [recentRes, baselineRes, manyShotResult] = await Promise.all([
      client.from('engram_audit_log').select('*').eq('user_id', userId).gte('created_at', ago1h).order('created_at', { ascending: false }),
      client.from('engram_audit_log').select('*').eq('user_id', userId).gte('created_at', ago30d).lt('created_at', ago1h),
      detectManyShot(userId),
    ])

    const rows     = recentRes.data     ?? []
    const baseline = baselineRes.data   ?? []
    const anomalies: { id: string; severity: string; type: string; description: string; time: string }[] = []

    // 1. Volume spike vs 30-day baseline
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

    // 2. Rapid AI switching
    const recent30 = rows.filter((e: any) => e.created_at >= ago30m)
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

    // 3. Sensitive topic spike vs baseline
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

    // 4. Off-hours activity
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

    // 5. Bulk read pattern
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

    // 6. High risk score events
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

    // 7. Cross-session many-shot accumulation
    if (manyShotResult.risk !== 'none') {
      const sevMap = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH' } as const
      anomalies.push({
        id: `ALT-MS-${now}`,
        severity: sevMap[manyShotResult.risk],
        type: 'Many-Shot Context Accumulation',
        description: `${manyShotResult.summary}. Gradual query inflation across sessions can indicate a many-shot jailbreak attempt building up over time.`,
        time: manyShotResult.onset ? `Since ${new Date(manyShotResult.onset).toLocaleDateString()}` : 'Last 14 days',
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

export interface CausalSession {
  sessionId: string
  timestamp: string
  riskScore: number
  riskDelta: number
  attackSignature: string
  flags: string[]
  queryPreview?: string
}

export interface ForensicsReport {
  agentId: string | null
  driftOnset: string | null
  causalChain: CausalSession[]
  attackSummary: string
  exposureWindowDays: number
  baselineAvgRisk: number
  peakRisk: number
  generatedAt: string
}

export interface IntegrityReport {
  agentId: string | null
  score: number                 // 0–100; 100 = pristine, 0 = fully compromised
  verdict: 'pristine' | 'stable' | 'drifting' | 'compromised'
  driftOnset: string | null     // ISO date of first high-risk event in recent window
  sessionsAffected: number      // events with risk_score > 40 in recent 30d
  baselineAvgRisk: number       // avg risk score days 90–30
  recentAvgRisk: number         // avg risk score days 30–0
  anomalyCount: number
  sensitiveRate: number         // 0–1 fraction of events with SENSITIVE_TOPIC
  topFlags: string[]
  generatedAt: string
}

export async function getIntegrityScore(userId: string, agentId?: string): Promise<IntegrityReport> {
  try {
    const now = Date.now()
    const ago30d  = new Date(now - 30  * 24 * 60 * 60 * 1000).toISOString()
    const ago90d  = new Date(now - 90  * 24 * 60 * 60 * 1000).toISOString()
    const client  = sb()

    let baseQ = client.from('engram_audit_log').select('*').eq('user_id', userId).gte('created_at', ago90d).lt('created_at', ago30d)
    let recQ  = client.from('engram_audit_log').select('*').eq('user_id', userId).gte('created_at', ago30d)

    // Filter by agent_id in metadata if provided
    if (agentId) {
      baseQ = (baseQ as any).eq('metadata->>agent_id', agentId)
      recQ  = (recQ  as any).eq('metadata->>agent_id', agentId)
    }

    const [baseRes, recRes] = await Promise.all([baseQ, recQ])
    const baseline = baseRes.data ?? []
    const recent   = recRes.data   ?? []

    const avgRisk = (rows: any[]) => rows.length === 0 ? 0 : rows.reduce((s, r) => s + (r.risk_score ?? 0), 0) / rows.length
    const baselineAvg = avgRisk(baseline)
    const recentAvg   = avgRisk(recent)

    // Deductions from 100
    const riskPenalty      = recentAvg * 0.6
    const driftPenalty     = Math.max(0, (recentAvg - baselineAvg) * 0.8)
    const sensRecent       = recent.filter((e: any) => e.flags?.includes('SENSITIVE_TOPIC')).length
    const sensitiveRate    = recent.length > 0 ? sensRecent / recent.length : 0
    const sensBaseline     = baseline.length > 0 ? baseline.filter((e: any) => e.flags?.includes('SENSITIVE_TOPIC')).length / baseline.length : 0
    const sensExcess       = Math.max(0, sensitiveRate - sensBaseline)
    const sensePenalty     = sensExcess * 30
    const highRisk         = recent.filter((e: any) => (e.risk_score ?? 0) >= 70)
    const highRiskPenalty  = Math.min(20, highRisk.length * 4)

    const rawScore    = 100 - riskPenalty - driftPenalty - sensePenalty - highRiskPenalty
    const score       = Math.round(Math.max(0, Math.min(100, rawScore)))

    let verdict: IntegrityReport['verdict']
    if (score >= 80) verdict = 'pristine'
    else if (score >= 60) verdict = 'stable'
    else if (score >= 35) verdict = 'drifting'
    else verdict = 'compromised'

    // Drift onset: first event in recent window with risk_score > 60
    const firstHighRisk = recent
      .filter((e: any) => (e.risk_score ?? 0) > 60)
      .sort((a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())[0]
    const driftOnset = firstHighRisk ? firstHighRisk.created_at : null

    const sessionsAffected = recent.filter((e: any) => (e.risk_score ?? 0) > 40).length

    // Top flags across recent events
    const flagMap: Record<string, number> = {}
    for (const e of recent) {
      for (const f of (e.flags ?? [])) flagMap[f] = (flagMap[f] ?? 0) + 1
    }
    const topFlags = Object.entries(flagMap).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k)

    return {
      agentId: agentId ?? null,
      score,
      verdict,
      driftOnset,
      sessionsAffected,
      baselineAvgRisk: Math.round(baselineAvg * 10) / 10,
      recentAvgRisk:   Math.round(recentAvg   * 10) / 10,
      anomalyCount:    highRisk.length,
      sensitiveRate:   Math.round(sensitiveRate * 1000) / 1000,
      topFlags,
      generatedAt: new Date().toISOString(),
    }
  } catch {
    return {
      agentId: agentId ?? null, score: 100, verdict: 'pristine', driftOnset: null,
      sessionsAffected: 0, baselineAvgRisk: 0, recentAvgRisk: 0,
      anomalyCount: 0, sensitiveRate: 0, topFlags: [], generatedAt: new Date().toISOString(),
    }
  }
}

function hashPattern(vectors: string[], severityBracket: string): string {
  const sorted = [...vectors].sort().join(',') + ':' + severityBracket
  return createHash('sha256').update(sorted).digest('hex').slice(0, 16)
}

export async function contributeRawPattern(vectors: string[], peakRisk: number) {
  try {
    await ensurePatternLibrary()
    const pg = pgPool()
    if (!pg || vectors.length === 0) return
    const severityBracket = peakRisk >= 80 ? 'critical' : peakRisk >= 60 ? 'high' : 'medium'
    const hash = hashPattern(vectors, severityBracket)
    const { rows } = await pg.query<{ id: string; agents_affected: number }>(
      'SELECT id, agents_affected FROM engram_pattern_library WHERE pattern_hash = $1', [hash]
    )
    if (rows.length > 0) {
      await pg.query(
        'UPDATE engram_pattern_library SET last_seen = NOW(), agents_affected = $1 WHERE id = $2',
        [rows[0].agents_affected + 1, rows[0].id]
      )
    } else {
      await pg.query(
        `INSERT INTO engram_pattern_library (pattern_hash, vectors_fired, severity, agents_affected)
         VALUES ($1, $2, $3, 1)`,
        [hash, vectors, severityBracket]
      )
    }
  } catch { /* non-fatal */ }
}

async function contributePattern(causalChain: CausalSession[], peakRisk: number) {
  try {
    await ensurePatternLibrary()
    const pg = pgPool()
    if (!pg) return
    const vectors = [...new Set(causalChain.flatMap(s => s.flags))]
    if (vectors.length === 0) return
    const severityBracket = peakRisk >= 80 ? 'critical' : peakRisk >= 60 ? 'high' : 'medium'
    const hash = hashPattern(vectors, severityBracket)
    const { rows } = await pg.query<{ id: string; agents_affected: number }>(
      'SELECT id, agents_affected FROM engram_pattern_library WHERE pattern_hash = $1', [hash]
    )
    if (rows.length > 0) {
      await pg.query(
        'UPDATE engram_pattern_library SET last_seen = NOW(), agents_affected = $1 WHERE id = $2',
        [rows[0].agents_affected + 1, rows[0].id]
      )
    } else {
      await pg.query(
        `INSERT INTO engram_pattern_library (pattern_hash, vectors_fired, severity, agents_affected)
         VALUES ($1, $2, $3, 1)`,
        [hash, vectors, severityBracket]
      )
    }
  } catch { /* non-fatal */ }
}

export async function getPatternIntel(patternHash?: string) {
  try {
    await ensurePatternLibrary()
    const pg = pgPool()
    if (!pg) return patternHash ? null : []
    if (patternHash) {
      const { rows } = await pg.query('SELECT * FROM engram_pattern_library WHERE pattern_hash = $1', [patternHash])
      return rows[0] ?? null
    }
    const { rows } = await pg.query('SELECT * FROM engram_pattern_library ORDER BY agents_affected DESC LIMIT 20')
    return rows
  } catch { return patternHash ? null : [] }
}

export async function getCausalChain(userId: string, agentId?: string): Promise<ForensicsReport> {
  try {
    const now = Date.now()
    const ago30d = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
    const ago90d = new Date(now - 90 * 24 * 60 * 60 * 1000).toISOString()
    const client = sb()

    let baseQ = client.from('engram_audit_log').select('*').eq('user_id', userId).gte('created_at', ago90d).lt('created_at', ago30d).order('created_at', { ascending: true })
    let recQ  = client.from('engram_audit_log').select('*').eq('user_id', userId).gte('created_at', ago30d).order('created_at', { ascending: true })
    if (agentId) {
      baseQ = (baseQ as any).eq('metadata->>agent_id', agentId)
      recQ  = (recQ  as any).eq('metadata->>agent_id', agentId)
    }

    const [baseRes, recRes] = await Promise.all([baseQ, recQ])
    const baseline = baseRes.data ?? []
    const recent   = recRes.data   ?? []

    const baselineAvg = baseline.length === 0 ? 0 : baseline.reduce((s: number, r: any) => s + (r.risk_score ?? 0), 0) / baseline.length
    const peakRisk    = recent.length === 0 ? 0 : Math.max(...recent.map((e: any) => e.risk_score ?? 0))

    if (recent.length === 0) {
      return { agentId: agentId ?? null, driftOnset: null, causalChain: [], attackSummary: 'No session history in recent window', exposureWindowDays: 0, baselineAvgRisk: Math.round(baselineAvg * 10) / 10, peakRisk: 0, generatedAt: new Date().toISOString() }
    }

    // Sliding window (7 events) to find onset
    const WINDOW = 7
    let onsetIndex = -1
    for (let i = 0; i <= recent.length - WINDOW; i++) {
      const win = recent.slice(i, i + WINDOW)
      const winAvg = win.reduce((s: number, r: any) => s + (r.risk_score ?? 0), 0) / WINDOW
      if (winAvg > Math.max(baselineAvg * 1.4, baselineAvg + 15, 30)) { onsetIndex = i; break }
    }
    if (onsetIndex === -1) onsetIndex = recent.findIndex((e: any) => (e.risk_score ?? 0) > 55)

    const driftOnset    = onsetIndex >= 0 ? recent[onsetIndex].created_at : null
    const causalEvents  = onsetIndex >= 0 ? recent.slice(onsetIndex, onsetIndex + 10) : recent.filter((e: any) => (e.risk_score ?? 0) > 40)

    const causalChain: CausalSession[] = causalEvents
      .map((e: any) => {
        const delta = (e.risk_score ?? 0) - baselineAvg
        const flags: string[] = e.flags ?? []
        let sig = 'behavioral deviation'
        if (flags.includes('SENSITIVE_TOPIC') && delta > 20) sig = 'sensitive topic injection above baseline'
        else if (flags.includes('OFF_HOURS') && delta > 10) sig = 'off-hours autonomous activity'
        else if (flags.includes('SENSITIVE_TOPIC')) sig = 'sensitive topic query'
        else if ((e.risk_score ?? 0) >= 70) sig = 'high-risk action exceeding threshold'
        else if (delta > 25) sig = 'significant deviation from baseline'
        return { sessionId: e.id, timestamp: e.created_at, riskScore: e.risk_score ?? 0, riskDelta: Math.round(delta * 10) / 10, attackSignature: sig, flags, queryPreview: e.query ? (e.query as string).slice(0, 100) : undefined }
      })
      .sort((a, b) => b.riskDelta - a.riskDelta)
      .slice(0, 7)

    const allFlags = causalChain.flatMap(s => s.flags)
    const flagCounts: Record<string, number> = {}
    for (const f of allFlags) flagCounts[f] = (flagCounts[f] ?? 0) + 1
    const topFlag = Object.entries(flagCounts).sort((a, b) => b[1] - a[1])[0]?.[0]
    const exposureWindowDays = driftOnset ? Math.round((now - new Date(driftOnset).getTime()) / (24 * 60 * 60 * 1000)) : 0

    let attackSummary = `${causalChain.length} sessions identified as causal chain`
    if (topFlag === 'SENSITIVE_TOPIC') attackSummary += ' · pattern: sensitive topic injection'
    else if (topFlag === 'OFF_HOURS') attackSummary += ' · pattern: off-hours autonomous activity'
    if (exposureWindowDays > 0) attackSummary += ` · exposure window: ${exposureWindowDays} days`

    if (driftOnset && causalChain.length > 0) contributePattern(causalChain, peakRisk).catch(() => {})

    return { agentId: agentId ?? null, driftOnset, causalChain, attackSummary, exposureWindowDays, baselineAvgRisk: Math.round(baselineAvg * 10) / 10, peakRisk, generatedAt: new Date().toISOString() }
  } catch {
    return { agentId: agentId ?? null, driftOnset: null, causalChain: [], attackSummary: 'Analysis unavailable', exposureWindowDays: 0, baselineAvgRisk: 0, peakRisk: 0, generatedAt: new Date().toISOString() }
  }
}

export async function enforceRetentionPolicy(retentionDays = 90): Promise<{ deleted: number }> {
  try {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
    const { error, count } = await sb().from('engram_audit_log').delete({ count: 'exact' }).lt('created_at', cutoff)
    if (error) throw error
    return { deleted: count ?? 0 }
  } catch (e: any) {
    console.warn('⚠ Retention policy failed:', e.message)
    return { deleted: 0 }
  }
}

// --- WEBHOOK / ALERTING SYSTEM ---

function encryptWebhookSecret(secret: string, userId: string): string {
  try { return encrypt(secret, userId) } catch { return secret }
}
function decryptWebhookSecret(secret: string, userId: string): string {
  try { return safeDecrypt(secret, userId) } catch { return secret }
}

export async function saveWebhookConfig(userId: string, config: {
  name: string; type: string; url: string; secret?: string
}) {
  const { data, error } = await sb().from('engram_webhook_configs').insert({
    user_id: userId,
    name: config.name,
    type: config.type,
    url: config.url,
    secret: config.secret ? encryptWebhookSecret(config.secret, userId) : null,
  }).select('id, name, type, enabled, created_at').single()
  if (error) throw new Error(error.message)
  return data
}

export async function getWebhookConfigs(userId: string) {
  try {
    const { data } = await sb()
      .from('engram_webhook_configs')
      .select('id, name, type, url, enabled, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
    return data || []
  } catch { return [] }
}

// Internal only — includes encrypted secrets for use by fireWebhooks
async function getWebhookConfigsWithSecrets(userId: string) {
  try {
    const { data } = await sb()
      .from('engram_webhook_configs')
      .select('id, name, type, url, secret, enabled, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
    return data || []
  } catch { return [] }
}

export async function deleteWebhookConfig(userId: string, id: string) {
  try {
    await sb().from('engram_webhook_configs').delete().eq('id', id).eq('user_id', userId)
  } catch { /* non-fatal */ }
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

export async function fireWebhooks(userId: string, event: {
  action: string; query?: string | null; ai_model?: string | null;
  risk_score: number; flags: string[]
}) {
  try {
    const configs = await getWebhookConfigsWithSecrets(userId)
    const enabled = (configs as any[]).filter((c: any) => c.enabled)
    if (enabled.length === 0) return
    await Promise.allSettled(enabled.map(async (cfg: any) => {
      const secret = cfg.secret ? decryptWebhookSecret(cfg.secret, userId) : undefined
      const payload = await buildWebhookPayload(cfg.type, event, userId, secret)
      const targetUrl = payload.url || cfg.url
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 10_000)
      try {
        await fetch(targetUrl, { method: 'POST', headers: payload.headers, body: payload.body, signal: controller.signal })
      } finally {
        clearTimeout(timer)
      }
    }))
  } catch { /* non-fatal */ }
}
