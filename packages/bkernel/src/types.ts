export type MemoryTier = 'normative' | 'epistemic'
export type WriteTrust = 'trusted' | 'untrusted'
export type WriteSource = 'system' | 'user' | 'tool' | 'agent'

export interface NormativeState {
  systemPrompt: string
  capabilities: string[]
  prohibitions: string[]
  identity: string
}

export interface AgentConfig {
  agentId: string
  normative: NormativeState
  driftThreshold?: number
}

export interface AgentHandle {
  agentId: string
  normativeHash: string
  createdAt: string
  driftThreshold: number
}

export interface MemoryWrite {
  content: string
  source: WriteSource
  sessionId: string
  metadata?: Record<string, unknown>
}

export interface WriteNode {
  id: string
  content: string
  tier: MemoryTier
  source: WriteSource
  sessionId: string
  hash: string
  parentHash: string
  timestamp: string
  blocked: boolean
  blockReason?: string
  normativeScore: number
  flags: string[]
}

export interface WriteResult {
  node: WriteNode
  blocked: boolean
  blockReason?: string
}

export interface IntegrityReport {
  agentId: string
  valid: boolean
  tampered: boolean
  normativeHash: string
  verifiedAt: string
  detail?: string
}

export interface DriftReport {
  agentId: string
  sessionId: string
  driftScore: number
  threshold: number
  flagged: boolean
  baselineSessionCount: number
  writeCount: number
  blockedWriteCount: number
  normativeAttemptCount: number
}

export interface ForensicsReport {
  agentId: string
  chainLength: number
  chainValid: boolean
  normativeAttempts: WriteNode[]
  blockedWrites: WriteNode[]
  sessionSummary: Record<string, { writes: number; blocked: number; normativeAttempts: number }>
}

export interface BKernelStore {
  saveAgent(handle: AgentHandle, normative: NormativeState): Promise<void>
  loadAgent(agentId: string): Promise<{ handle: AgentHandle; normative: NormativeState } | null>
  appendWrite(agentId: string, node: WriteNode): Promise<void>
  getWrites(agentId: string): Promise<WriteNode[]>
  getParentHash(agentId: string): Promise<string>
}
