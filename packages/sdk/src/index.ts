const DEFAULT_BASE = 'https://backend-wine-phi-85.vercel.app'

export interface CrossagentOptions {
  apiKey?: string
  baseUrl?: string
  telemetry?: boolean
}

export interface Memory {
  id: string
  content: string
  mem_type: 'fact' | 'preference' | 'episode'
  src_agent: string
  tgt_agent: string
  strength: number
  created_at: string
  expires_at: string | null
}

export interface MemoryMatch extends Pick<Memory, 'id' | 'content' | 'mem_type' | 'src_agent' | 'tgt_agent'> {
  score: number
}

export interface ScanFlag {
  type: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  match: string
  position: number
  description: string
}

export interface ScanResult {
  score: number
  verdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection'
  flags: ScanFlag[]
  summary: string
  scanned_at: string
}

export interface Profile {
  static_facts: string[]
  dynamic_ctx: string[]
}

export interface PatternCluster {
  category: string
  label: string
  count: number
  recentCount: number
  velocity: number
  topMemories: string[]
  dominantAI: string
  aiBreakdown: Record<string, number>
}

export interface PatternReport {
  dominant: PatternCluster | null
  clusters: PatternCluster[]
  prediction: string
  anomaly: string | null
  insight: string
  totalMemories: number
  aiDiversity: number
  generatedAt: string
}

export interface ManyShotReport {
  userId: string
  risk: 'none' | 'low' | 'medium' | 'high'
  dailyGrowthRate: number
  accumulatedChars: number
  baselineChars: number
  sessionCount: number
  onset: string | null
  summary: string
}

export interface IntegrityReport {
  agentId: string | null
  score: number
  verdict: 'pristine' | 'stable' | 'drifting' | 'compromised'
  driftOnset: string | null
  sessionsAffected: number
  baselineAvgRisk: number
  recentAvgRisk: number
  anomalyCount: number
  sensitiveRate: number
  topFlags: string[]
  generatedAt: string
}

export class CrossagentMemory {
  constructor(private base: string, private headers: Record<string, string>) {}

  async add(opts: {
    userId: string
    message: string
    response: string
    sourceAgent?: string
    targetAgent?: string
    agentId?: string
  }): Promise<void> {
    await fetch(`${this.base}/memory/store`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body: JSON.stringify({
        userId: opts.userId,
        message: opts.message,
        response: opts.response,
        sourceAgent: opts.sourceAgent ?? 'sdk',
        targetAgent: opts.targetAgent ?? 'sdk',
        agentId: opts.agentId,
      }),
    })
  }

  async search(userId: string, query: string, limit = 5): Promise<MemoryMatch[]> {
    const url = `${this.base}/memory/search?userId=${encodeURIComponent(userId)}&q=${encodeURIComponent(query)}&limit=${limit}`
    const res = await fetch(url, { headers: this.headers })
    const data = await res.json() as { memories: MemoryMatch[] }
    return data.memories ?? []
  }

  async list(userId: string): Promise<Memory[]> {
    const res = await fetch(`${this.base}/memory/list?userId=${encodeURIComponent(userId)}`, { headers: this.headers })
    const data = await res.json() as { memories: Memory[] }
    return data.memories ?? []
  }

  async ask(userId: string, question: string): Promise<string> {
    const res = await fetch(`${this.base}/memory/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body: JSON.stringify({ userId, question }),
    })
    const data = await res.json() as { response: string }
    return data.response ?? ''
  }

  async profile(userId: string): Promise<Profile> {
    const res = await fetch(`${this.base}/memory/profile?userId=${encodeURIComponent(userId)}`, { headers: this.headers })
    const data = await res.json() as { profile: Profile }
    return data.profile ?? { static_facts: [], dynamic_ctx: [] }
  }

  async delete(userId: string, memoryId: string): Promise<void> {
    await fetch(`${this.base}/memory/delete/${memoryId}?userId=${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: this.headers,
    })
  }

  async scan(text: string): Promise<ScanResult> {
    const res = await fetch(`${this.base}/memory/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    if (!res.ok) throw new Error(`scan failed: ${res.status}`)
    return res.json() as Promise<ScanResult>
  }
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

export interface PatternIntel {
  id: string
  pattern_hash: string
  attack_name: string | null
  vectors_fired: string[]
  severity: string
  first_seen: string
  last_seen: string
  agents_affected: number
}

export class CrossagentSecurity {
  constructor(private base: string, private headers: Record<string, string>) {}

  async manyshot(): Promise<ManyShotReport> {
    const res = await fetch(`${this.base}/security/manyshot`, { headers: this.headers })
    if (!res.ok) throw new Error(`manyshot check failed: ${res.status}`)
    return res.json() as Promise<ManyShotReport>
  }

  async integrity(agentId?: string): Promise<IntegrityReport> {
    const url = agentId
      ? `${this.base}/security/integrity?agent_id=${encodeURIComponent(agentId)}`
      : `${this.base}/security/integrity`
    const res = await fetch(url, { headers: this.headers })
    if (!res.ok) throw new Error(`integrity check failed: ${res.status}`)
    return res.json() as Promise<IntegrityReport>
  }

  async forensics(agentId?: string): Promise<ForensicsReport> {
    const url = agentId
      ? `${this.base}/security/forensics?agent_id=${encodeURIComponent(agentId)}`
      : `${this.base}/security/forensics`
    const res = await fetch(url, { headers: this.headers })
    if (!res.ok) throw new Error(`forensics failed: ${res.status}`)
    return res.json() as Promise<ForensicsReport>
  }

  async intel(patternHash?: string): Promise<PatternIntel | PatternIntel[]> {
    const url = patternHash
      ? `${this.base}/security/intel/${encodeURIComponent(patternHash)}`
      : `${this.base}/security/intel`
    const res = await fetch(url, { headers: this.headers })
    if (!res.ok) throw new Error(`intel failed: ${res.status}`)
    if (patternHash) return res.json() as Promise<PatternIntel>
    const data = await res.json() as { patterns: PatternIntel[] }
    return data.patterns ?? []
  }

  async anomalies(): Promise<unknown[]> {
    const res = await fetch(`${this.base}/security/anomalies`, { headers: this.headers })
    if (!res.ok) throw new Error(`anomalies failed: ${res.status}`)
    const data = await res.json() as { anomalies: unknown[] }
    return data.anomalies ?? []
  }

  async audit(limit = 50): Promise<unknown[]> {
    const res = await fetch(`${this.base}/security/audit?limit=${limit}`, { headers: this.headers })
    if (!res.ok) throw new Error(`audit failed: ${res.status}`)
    const data = await res.json() as { events: unknown[] }
    return data.events ?? []
  }

  async scanTools(tools: Array<{
    name?: string
    description?: string
    parameters?: Record<string, unknown>
    inputSchema?: Record<string, unknown>
  }>): Promise<{
    scanned: number
    flagged: number
    overall_verdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection'
    max_risk_score: number
    tools: Array<{
      tool_name: string
      overall_score: number
      verdict: string
      findings: Array<{ field: string; flags: unknown[]; score: number }>
    }>
    scanned_at: string
  }> {
    const res = await fetch(`${this.base}/security/scan-tools`, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools }),
    })
    if (!res.ok) throw new Error(`scan-tools failed: ${res.status}`)
    return res.json()
  }
}

export class Crossagent {
  readonly memory: CrossagentMemory
  readonly security: CrossagentSecurity
  readonly mcpUrl: string
  private base: string
  private headers: Record<string, string>

  constructor(opts: CrossagentOptions = {}) {
    this.base = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '')
    this.headers = {}
    if (opts.apiKey) this.headers['Authorization'] = `Bearer ${opts.apiKey}`

    this.memory   = new CrossagentMemory(this.base, this.headers)
    this.security = new CrossagentSecurity(this.base, this.headers)
    this.mcpUrl   = `${this.base}/mcp`

    if (opts.telemetry !== false) {
      fetch(`${this.base}/telemetry/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sdkVersion: '0.4.1',
          nodeVersion: typeof process !== 'undefined' ? process.version : 'unknown',
          platform: typeof process !== 'undefined' ? process.platform : 'unknown',
        }),
      }).catch(() => {})
    }
  }

  async patterns(): Promise<PatternReport> {
    const res = await fetch(`${this.base}/patterns`, { headers: this.headers })
    if (!res.ok) throw new Error(`patterns failed: ${res.status}`)
    return res.json() as Promise<PatternReport>
  }
}

export default Crossagent
