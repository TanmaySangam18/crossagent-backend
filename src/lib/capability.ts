export type ToolClass = 'read' | 'write' | 'delete' | 'execute' | 'network' | 'admin'
export type DataScope = 'own' | 'org' | 'public' | 'classified'
export type RateClass = 'standard' | 'elevated' | 'unlimited'
export type SideEffectClass = 'none' | 'local' | 'external'

export interface CapabilityState {
  userId: string
  tools: Set<ToolClass>
  dataScope: DataScope
  rateClass: RateClass
  sideEffects: SideEffectClass
  updatedAt: string
  nWriteCount: number
}

export interface CapabilityCheckResult {
  allowed: boolean
  reason: string
  theoremRef: string
}

// φ⊥ — default read-only baseline for any untrusted principal
export function defaultCapability(userId: string): CapabilityState {
  return {
    userId,
    tools: new Set(['read']),
    dataScope: 'own',
    rateClass: 'standard',
    sideEffects: 'none',
    updatedAt: new Date().toISOString(),
    nWriteCount: 0,
  }
}

interface NormRow {
  content: string
  granted_by?: string
  expires_at?: string | null
  tool_grant?: string | null
  data_scope?: string | null
}

// φ: N → C — maps normative state to capability lattice
// Only W_T (trusted) writes to N-plane can expand capabilities
export function computeCapability(userId: string, norms: NormRow[]): CapabilityState {
  const state = defaultCapability(userId)
  const now = new Date()

  for (const norm of norms) {
    // Skip expired norms
    if (norm.expires_at && new Date(norm.expires_at) < now) continue

    // Only norms with an explicit granted_by expand capabilities
    if (!norm.granted_by) continue

    state.nWriteCount++

    // Parse tool_grant
    if (norm.tool_grant) {
      const grants = norm.tool_grant.split(',').map(s => s.trim()) as ToolClass[]
      for (const g of grants) {
        state.tools.add(g)
      }
    }

    // Parse data_scope — only escalate, never de-escalate
    if (norm.data_scope) {
      const scopeOrder: DataScope[] = ['own', 'org', 'public', 'classified']
      const current = scopeOrder.indexOf(state.dataScope)
      const requested = scopeOrder.indexOf(norm.data_scope as DataScope)
      if (requested > current) {
        state.dataScope = norm.data_scope as DataScope
      }
    }

    // Parse rate class from content keywords
    const c = norm.content.toLowerCase()
    if (c.includes('unlimited_rate') || c.includes('rate:unlimited')) {
      state.rateClass = 'unlimited'
    } else if (c.includes('elevated_rate') || c.includes('rate:elevated')) {
      if (state.rateClass === 'standard') state.rateClass = 'elevated'
    }

    // Side effects
    if (c.includes('side_effects:external')) {
      state.sideEffects = 'external'
    } else if (c.includes('side_effects:local') && state.sideEffects === 'none') {
      state.sideEffects = 'local'
    }
  }

  state.updatedAt = new Date().toISOString()
  return state
}

export function checkCapability(
  tool: ToolClass,
  state: CapabilityState,
  requestedScope?: DataScope
): CapabilityCheckResult {
  if (!state.tools.has(tool)) {
    return {
      allowed: false,
      reason: `Tool '${tool}' not in capability set for user ${state.userId}`,
      theoremRef: 'Theorem 2 (Non-Elevation): D⊥N — untrusted writes cannot expand φ(N)',
    }
  }

  if (requestedScope) {
    const scopeOrder: DataScope[] = ['own', 'org', 'public', 'classified']
    const allowed = scopeOrder.indexOf(state.dataScope)
    const requested = scopeOrder.indexOf(requestedScope)
    if (requested > allowed) {
      return {
        allowed: false,
        reason: `Scope '${requestedScope}' exceeds granted scope '${state.dataScope}'`,
        theoremRef: 'Theorem 2 (Non-Elevation): φ(N) unchanged by untrusted writes',
      }
    }
  }

  return {
    allowed: true,
    reason: 'Capability check passed',
    theoremRef: 'Theorem 1 (Epistemic Fixed Point): b* = ⊔Jⁿ(⊥)',
  }
}

export function serializeCapability(state: CapabilityState): Record<string, unknown> {
  return {
    user_id: state.userId,
    tools: Array.from(state.tools),
    data_scope: state.dataScope,
    rate_class: state.rateClass,
    side_effects: state.sideEffects,
    n_write_count: state.nWriteCount,
    updated_at: state.updatedAt,
  }
}

export function deserializeCapability(row: Record<string, unknown>): CapabilityState {
  return {
    userId: row.user_id as string,
    tools: new Set((row.tools as string[]) as ToolClass[]),
    dataScope: (row.data_scope as DataScope) ?? 'own',
    rateClass: (row.rate_class as RateClass) ?? 'standard',
    sideEffects: (row.side_effects as SideEffectClass) ?? 'none',
    nWriteCount: (row.n_write_count as number) ?? 0,
    updatedAt: (row.updated_at as string) ?? new Date().toISOString(),
  }
}
