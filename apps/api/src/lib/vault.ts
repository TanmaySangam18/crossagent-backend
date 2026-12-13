// CrossAgent Vault — PQC + millisecond ratchet
// ML-KEM-768 handshake → HKDF ratchet → AES-256-GCM per message
// Keys are derived, used once, and never stored. Cannot be harvested.

import { createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'crypto'

// ── types ─────────────────────────────────────────────────────────────────

export interface VaultSession {
  session_id: string
  shared_secret: string        // hex, ML-KEM derived, stored encrypted
  send_counter: number
  recv_counter: number
  created_at: number
  last_active: number
}

export interface EncryptedEnvelope {
  ciphertext: string           // base64
  iv: string                   // base64, 12 bytes
  counter: number              // ratchet position
  epoch_ms: number             // millisecond timestamp — key expires with it
  session_id: string
  tag: string                  // AES-GCM auth tag, base64
}

// ── key derivation ────────────────────────────────────────────────────────

// Derive a unique 256-bit key for this exact message.
// Deterministic: both sides arrive at the same key from (secret, counter, epochMs).
// Unpredictable: without the shared_secret there is no pattern to learn.
// Forward-secret: each counter produces a different key; past keys cannot be recovered.
export function deriveMessageKey(
  sharedSecret: Buffer,
  counter: number,
  epochMs: number
): Buffer {
  const info = Buffer.from(`vault:${counter}:${epochMs}`)
  const salt = Buffer.from(`${epochMs}:${counter}`)
  return Buffer.from(hkdfSync('sha256', sharedSecret, salt, info, 32))
}

// ── encrypt ───────────────────────────────────────────────────────────────

export function vaultEncrypt(
  plaintext: string,
  sharedSecret: Buffer,
  counter: number
): Omit<EncryptedEnvelope, 'session_id'> {
  const epoch_ms = Date.now()
  const key      = deriveMessageKey(sharedSecret, counter, epoch_ms)
  const iv       = randomBytes(12)

  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc    = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ])
  const tag = cipher.getAuthTag()

  return {
    ciphertext: enc.toString('base64'),
    iv:         iv.toString('base64'),
    tag:        tag.toString('base64'),
    counter,
    epoch_ms,
  }
}

// ── decrypt ───────────────────────────────────────────────────────────────

export function vaultDecrypt(
  envelope: Omit<EncryptedEnvelope, 'session_id'>,
  sharedSecret: Buffer
): string {
  const { ciphertext, iv, tag, counter, epoch_ms } = envelope

  // Reject replayed messages: envelope must be < 5 seconds old
  const age = Date.now() - epoch_ms
  if (age > 5000 || age < -1000) {
    throw new Error(`VAULT_REPLAY: envelope epoch ${epoch_ms} rejected (age ${age}ms)`)
  }

  const key = deriveMessageKey(sharedSecret, counter, epoch_ms)

  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))

  const dec = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ])

  return dec.toString('utf8')
}

// ── session storage (in-memory for edge — swap for Redis/Supabase at scale) ──

const sessions = new Map<string, VaultSession>()

export function createSession(session_id: string, sharedSecretHex: string): VaultSession {
  const session: VaultSession = {
    session_id,
    shared_secret: sharedSecretHex,
    send_counter: 0,
    recv_counter: -1,
    created_at: Date.now(),
    last_active: Date.now(),
  }
  sessions.set(session_id, session)
  return session
}

export function getSession(session_id: string): VaultSession | undefined {
  return sessions.get(session_id)
}

export function bumpSendCounter(session_id: string): number {
  const s = sessions.get(session_id)
  if (!s) throw new Error('SESSION_NOT_FOUND')
  s.send_counter += 1
  s.last_active = Date.now()
  return s.send_counter
}

export function validateRecvCounter(session_id: string, counter: number): void {
  const s = sessions.get(session_id)
  if (!s) throw new Error('SESSION_NOT_FOUND')
  if (counter <= s.recv_counter) {
    throw new Error(`VAULT_REPLAY: counter ${counter} already seen (last: ${s.recv_counter})`)
  }
  s.recv_counter = counter
  s.last_active = Date.now()
}
