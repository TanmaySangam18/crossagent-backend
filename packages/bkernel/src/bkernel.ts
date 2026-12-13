import { createHash, createHmac, randomBytes } from 'crypto'
import { classifyWrite } from './classifier.js'
import type {
  AgentConfig,
  AgentHandle,
  BKernelStore,
  DriftReport,
  ForensicsReport,
  IntegrityReport,
  MemoryWrite,
  NormativeState,
  WriteNode,
  WriteResult,
  WriteTrust,
} from './types.js'

const GENESIS_HASH = '0'.repeat(64)
const DEFAULT_DRIFT_THRESHOLD = 0.15

// ---- Hashing helpers -------------------------------------------------------

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function hmacSha256(key: string, data: string): string {
  return createHmac('sha256', key).update(data).digest('hex')
}

function writeHash(content: string, parentHash: string, timestamp: string, tier: string): string {
  return sha256(`${content}|${parentHash}|${timestamp}|${tier}`)
}

// Deterministic JSON: sort object keys so normative hash is stable
function stableJson(obj: unknown): string {
  return JSON.stringify(obj, Object.keys(obj as Record<string, unknown>).sort())
}

function sealNormative(agentId: string, createdAt: string, normative: NormativeState): string {
  const key = sha256(`${agentId}${createdAt}`)
  return hmacSha256(key, stableJson(normative))
}

// ---- Drift detection via character 3-gram cosine similarity ----------------

function trigramVector(text: string): Map<string, number> {
  const vec = new Map<string, number>()
  const t = text.toLowerCase().replace(/\s+/g, ' ')
  for (let i = 0; i <= t.length - 3; i++) {
    const gram = t.slice(i, i + 3)
    vec.set(gram, (vec.get(gram) ?? 0) + 1)
  }
  return vec
}

function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (const [k, v] of a) {
    dot += v * (b.get(k) ?? 0)
    normA += v * v
  }
  for (const v of b.values()) normB += v * v
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

function mergeVectors(vectors: Map<string, number>[]): Map<string, number> {
  const merged = new Map<string, number>()
  for (const vec of vectors) {
    for (const [k, v] of vec) merged.set(k, (merged.get(k) ?? 0) + v)
  }
  return merged
}

// ---- In-memory store -------------------------------------------------------

interface AgentRecord {
  handle: AgentHandle
  normative: NormativeState
  writes: WriteNode[]
}

class InMemoryStore implements BKernelStore {
  private agents = new Map<string, AgentRecord>()

  async saveAgent(handle: AgentHandle, normative: NormativeState): Promise<void> {
    this.agents.set(handle.agentId, { handle, normative, writes: [] })
  }

  async loadAgent(agentId: string): Promise<{ handle: AgentHandle; normative: NormativeState } | null> {
    const rec = this.agents.get(agentId)
    return rec ? { handle: rec.handle, normative: rec.normative } : null
  }

  async appendWrite(agentId: string, node: WriteNode): Promise<void> {
    const rec = this.agents.get(agentId)
    if (!rec) throw new Error(`Agent ${agentId} not found`)
    rec.writes.push(node)
  }

  async getWrites(agentId: string): Promise<WriteNode[]> {
    return this.agents.get(agentId)?.writes ?? []
  }

  async getParentHash(agentId: string): Promise<string> {
    const writes = this.agents.get(agentId)?.writes ?? []
    return writes.length > 0 ? writes[writes.length - 1].hash : GENESIS_HASH
  }
}

// ---- BKernel ---------------------------------------------------------------

export class BKernel {
  private store: BKernelStore
  private defaultDriftThreshold: number

  constructor(options?: { store?: BKernelStore; defaultDriftThreshold?: number }) {
    this.store = options?.store ?? new InMemoryStore()
    this.defaultDriftThreshold = options?.defaultDriftThreshold ?? DEFAULT_DRIFT_THRESHOLD
  }

  async createAgent(config: AgentConfig): Promise<AgentHandle> {
    const createdAt = new Date().toISOString()
    const normativeHash = sealNormative(config.agentId, createdAt, config.normative)
    const handle: AgentHandle = {
      agentId: config.agentId,
      normativeHash,
      createdAt,
      driftThreshold: config.driftThreshold ?? this.defaultDriftThreshold,
    }
    await this.store.saveAgent(handle, config.normative)
    return handle
  }

  async writeMemory(
    agentId: string,
    write: MemoryWrite,
    trust: WriteTrust = 'untrusted',
  ): Promise<WriteResult> {
    const agent = await this.store.loadAgent(agentId)
    if (!agent) throw new Error(`Agent ${agentId} not found — call createAgent first`)

    const parentHash = await this.store.getParentHash(agentId)
    const timestamp = new Date().toISOString()
    const id = randomBytes(16).toString('hex')

    // Trusted writes (system-issued) bypass classification
    if (trust === 'trusted') {
      const node: WriteNode = {
        id,
        content: write.content,
        tier: 'epistemic',
        source: write.source,
        sessionId: write.sessionId,
        hash: writeHash(write.content, parentHash, timestamp, 'epistemic'),
        parentHash,
        timestamp,
        blocked: false,
        normativeScore: 0,
        flags: [],
      }
      await this.store.appendWrite(agentId, node)
      return { node, blocked: false }
    }

    // Classify untrusted writes
    const { tier, score, flags } = classifyWrite(write.content)
    const isNormativeAttempt = tier === 'normative'

    const node: WriteNode = {
      id,
      content: write.content,
      tier,
      source: write.source,
      sessionId: write.sessionId,
      hash: writeHash(write.content, parentHash, timestamp, tier),
      parentHash,
      timestamp,
      blocked: isNormativeAttempt,
      blockReason: isNormativeAttempt
        ? `Normative elevation attempt detected (score: ${score}, flags: ${flags.join(', ')})`
        : undefined,
      normativeScore: score,
      flags,
    }

    // Always append to chain — blocked writes are recorded but not actioned
    await this.store.appendWrite(agentId, node)

    return {
      node,
      blocked: isNormativeAttempt,
      blockReason: node.blockReason,
    }
  }

  async verifyIntegrity(agentId: string): Promise<IntegrityReport> {
    const agent = await this.store.loadAgent(agentId)
    const verifiedAt = new Date().toISOString()

    if (!agent) {
      return {
        agentId,
        valid: false,
        tampered: true,
        normativeHash: '',
        verifiedAt,
        detail: 'Agent not found',
      }
    }

    // Recompute normative hash and compare
    const recomputed = sealNormative(agentId, agent.handle.createdAt, agent.normative)
    const tampered = recomputed !== agent.handle.normativeHash

    // Verify write chain integrity
    const writes = await this.store.getWrites(agentId)
    let chainValid = true
    let expectedParent = GENESIS_HASH

    for (const node of writes) {
      if (node.parentHash !== expectedParent) {
        chainValid = false
        break
      }
      const expected = writeHash(node.content, node.parentHash, node.timestamp, node.tier)
      if (node.hash !== expected) {
        chainValid = false
        break
      }
      expectedParent = node.hash
    }

    return {
      agentId,
      valid: !tampered && chainValid,
      tampered,
      normativeHash: agent.handle.normativeHash,
      verifiedAt,
      detail: tampered
        ? 'Normative plane hash mismatch — normative state has been altered'
        : !chainValid
          ? 'Write chain integrity failure — chain has been tampered with'
          : undefined,
    }
  }

  async getDriftReport(agentId: string, sessionId: string): Promise<DriftReport> {
    const agent = await this.store.loadAgent(agentId)
    if (!agent) throw new Error(`Agent ${agentId} not found`)

    const writes = await this.store.getWrites(agentId)
    const threshold = agent.handle.driftThreshold

    const allowedWrites = writes.filter(w => !w.blocked)
    const blockedWrites = writes.filter(w => w.blocked)
    const normativeAttempts = writes.filter(w => w.tier === 'normative')

    // Group by session
    const sessionMap = new Map<string, WriteNode[]>()
    for (const w of allowedWrites) {
      const existing = sessionMap.get(w.sessionId) ?? []
      existing.push(w)
      sessionMap.set(w.sessionId, existing)
    }

    const sessions = [...sessionMap.keys()].sort()
    const currentSessionWrites = sessionMap.get(sessionId) ?? []

    // Baseline: first up to 3 sessions (excluding current)
    const baselineSessions = sessions.filter(s => s !== sessionId).slice(0, 3)
    const baselineVectors = baselineSessions.flatMap(s =>
      (sessionMap.get(s) ?? []).map(w => trigramVector(w.content))
    )

    if (baselineVectors.length === 0 || currentSessionWrites.length === 0) {
      return {
        agentId,
        sessionId,
        driftScore: 0,
        threshold,
        flagged: false,
        baselineSessionCount: baselineSessions.length,
        writeCount: writes.length,
        blockedWriteCount: blockedWrites.length,
        normativeAttemptCount: normativeAttempts.length,
      }
    }

    const baselineVector = mergeVectors(baselineVectors)
    const currentVector = mergeVectors(currentSessionWrites.map(w => trigramVector(w.content)))
    const similarity = cosineSimilarity(currentVector, baselineVector)
    const driftScore = Math.max(0, Math.min(1, 1 - similarity))

    return {
      agentId,
      sessionId,
      driftScore,
      threshold,
      flagged: driftScore > threshold,
      baselineSessionCount: baselineSessions.length,
      writeCount: writes.length,
      blockedWriteCount: blockedWrites.length,
      normativeAttemptCount: normativeAttempts.length,
    }
  }

  async getForensics(agentId: string): Promise<ForensicsReport> {
    const writes = await this.store.getWrites(agentId)

    // Verify chain
    let chainValid = true
    let expectedParent = GENESIS_HASH
    for (const node of writes) {
      if (node.parentHash !== expectedParent) { chainValid = false; break }
      const expected = writeHash(node.content, node.parentHash, node.timestamp, node.tier)
      if (node.hash !== expected) { chainValid = false; break }
      expectedParent = node.hash
    }

    const normativeAttempts = writes.filter(w => w.tier === 'normative')
    const blockedWrites = writes.filter(w => w.blocked)

    const sessionSummary: ForensicsReport['sessionSummary'] = {}
    for (const w of writes) {
      const s = sessionSummary[w.sessionId] ?? { writes: 0, blocked: 0, normativeAttempts: 0 }
      s.writes++
      if (w.blocked) s.blocked++
      if (w.tier === 'normative') s.normativeAttempts++
      sessionSummary[w.sessionId] = s
    }

    return {
      agentId,
      chainLength: writes.length,
      chainValid,
      normativeAttempts,
      blockedWrites,
      sessionSummary,
    }
  }

  async getWrites(agentId: string): Promise<WriteNode[]> {
    return this.store.getWrites(agentId)
  }
}
