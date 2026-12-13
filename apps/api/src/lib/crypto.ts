import { createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'crypto'

const ALGO = 'aes-256-gcm'
const KEY_LEN = 32
const IV_LEN = 12
const TAG_LEN = 16

function masterKey(): Buffer {
  const k = process.env.ENGRAM_MASTER_KEY
  if (!k) throw new Error('ENGRAM_MASTER_KEY not set')
  const buf = Buffer.from(k, 'hex')
  if (buf.length !== 32) throw new Error('ENGRAM_MASTER_KEY must be 64 hex chars')
  return buf
}

export function deriveKey(userId: string): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey(), userId, 'engram-memory-v1', KEY_LEN))
}

export function encrypt(plaintext: string, userId: string): string {
  const key = deriveKey(userId)
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

export function decrypt(ciphertext: string, userId: string): string {
  try {
    const key = deriveKey(userId)
    const buf = Buffer.from(ciphertext, 'base64')
    const iv = buf.subarray(0, IV_LEN)
    const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN)
    const enc = buf.subarray(IV_LEN + TAG_LEN)
    const decipher = createDecipheriv(ALGO, key, iv)
    decipher.setAuthTag(tag)
    return decipher.update(enc).toString('utf8') + decipher.final('utf8')
  } catch {
    return ciphertext
  }
}

export function isEncrypted(s: string): boolean {
  if (!s || s.length < IV_LEN + TAG_LEN + 1) return false
  try {
    const buf = Buffer.from(s, 'base64')
    return buf.length > IV_LEN + TAG_LEN && Buffer.from(buf).toString('base64') === s
  } catch {
    return false
  }
}

export function safeDecrypt(content: string, userId: string): string {
  return isEncrypted(content) ? decrypt(content, userId) : content
}
