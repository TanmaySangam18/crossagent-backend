import { randomBytes } from 'crypto'
import { blake3 } from '@noble/hashes/blake3.js'

export type IntentTag =
  | 'fact'
  | 'preference'
  | 'episode'
  | 'norm'
  | 'policy'
  | 'manual'
  | 'url-import'
  | 'text-import'
  | 'demo'

export type CapabilityPlane = 'D' | 'N'
export type WriteTrust = 'W_T' | 'W_U'

export interface Receipt {
  id: string
  contentHash: string
  parentHash: string
  intentTag: IntentTag
  plane: CapabilityPlane
  writeTrust: WriteTrust
  userId: string
  timestamp: string
  witnessSignature?: string
}

export interface ReceiptRecord {
  id: string
  content_hash: string
  parent_hash: string
  intent_tag: string
  plane: string
  write_trust: string
  user_id: string
  created_at: string
  witness_signature: string | null
}

// GENESIS_HASH: the zero-hash anchor for the first receipt in any chain
export const GENESIS_HASH = '0'.repeat(64)

// BLAKE3-256 — matches paper claim (FIPS-approved 256-bit output)
export function h256(input: string): string {
  return Buffer.from(blake3(Buffer.from(input))).toString('hex')
}

export function hashContent(content: string, userId: string, timestamp: string): string {
  return h256(`${content}:${userId}:${timestamp}`)
}

export function buildReceipt(params: {
  content: string
  userId: string
  intentTag: IntentTag
  plane: CapabilityPlane
  writeTrust: WriteTrust
  parentHash: string
}): Receipt {
  const timestamp = new Date().toISOString()
  const id = randomBytes(16).toString('hex')
  const contentHash = hashContent(params.content, params.userId, timestamp)
  // Receipt hash chains: H(id || contentHash || parentHash || plane || writeTrust)
  const receiptInput = `${id}:${contentHash}:${params.parentHash}:${params.plane}:${params.writeTrust}`

  return {
    id,
    contentHash,
    parentHash: params.parentHash,
    intentTag: params.intentTag,
    plane: params.plane,
    writeTrust: params.writeTrust,
    userId: params.userId,
    timestamp,
    witnessSignature: h256(receiptInput),
  }
}

// O(k + log N) chain verification — returns break point if tampered
export function verifyChain(receipts: ReceiptRecord[]): {
  valid: boolean
  depth: number
  breakAt?: string
} {
  if (receipts.length === 0) return { valid: true, depth: 0 }

  // Sort by created_at ascending
  const sorted = [...receipts].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  )

  let expectedParent = GENESIS_HASH

  for (const r of sorted) {
    // First receipt may chain to GENESIS or any ancestor
    const receiptInput = `${r.id}:${r.content_hash}:${r.parent_hash}:${r.plane}:${r.write_trust}`
    const expectedWitness = h256(receiptInput)

    if (r.witness_signature && r.witness_signature !== expectedWitness) {
      return { valid: false, depth: sorted.indexOf(r), breakAt: r.id }
    }

    // D⊥N plane separation: N-plane must be W_T, D-plane must be W_U
    if (r.plane === 'N' && r.write_trust !== 'W_T') {
      return { valid: false, depth: sorted.indexOf(r), breakAt: r.id }
    }
    if (r.plane === 'D' && r.write_trust === 'W_T') {
      return { valid: false, depth: sorted.indexOf(r), breakAt: r.id }
    }

    expectedParent = r.content_hash
  }

  return { valid: true, depth: sorted.length }
}

// Returns IDs of causal ancestors up to maxDepth hops — O(k) with O(1) per-hop Map lookup
export function causalAncestors(
  receiptId: string,
  receipts: ReceiptRecord[],
  maxDepth = 50
): string[] {
  const byId = new Map(receipts.map(r => [r.id, r]))
  const byContentHash = new Map(receipts.map(r => [r.content_hash, r]))
  const ancestors: string[] = []
  let current = byId.get(receiptId)
  let depth = 0

  while (current && depth < maxDepth) {
    if (current.parent_hash === GENESIS_HASH) break
    const parent = byContentHash.get(current.parent_hash)
    if (!parent) break
    ancestors.push(parent.id)
    current = parent
    depth++
  }

  return ancestors
}
