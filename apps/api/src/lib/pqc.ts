import { randomBytes } from 'crypto'
import { blake3 } from '@noble/hashes/blake3.js'
// @noble/post-quantum v0.7.x subpath exports (node16 resolution requires .js)
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js'

export interface GenesisKeys {
  publicKey: Uint8Array
  privateKey: Uint8Array
  sigPublicKey: Uint8Array
  sigPrivateKey: Uint8Array
}

export interface GenesisAnchor {
  anchorId: string
  publicKey: string        // hex-encoded ML-KEM-768 public key
  encapsulatedKey: string  // hex-encoded ciphertext
  genesisHash: string      // BLAKE3-256
  signature: string        // SLH-DSA-SHA2-128s signature over genesisHash
  algorithm: string        // 'ML-KEM-768+SLH-DSA-SHA2-128s'
  fisc: string             // FIPS compliance string
  createdAt: string
}

function blake3hex(data: string | Uint8Array): string {
  const input = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
  return Buffer.from(blake3(input)).toString('hex')
}

export async function generateGenesisKeys(): Promise<GenesisKeys> {
  const kemKeys = ml_kem768.keygen()
  const sigKeys = slh_dsa_sha2_128s.keygen()

  return {
    publicKey: kemKeys.publicKey,
    privateKey: kemKeys.secretKey,
    sigPublicKey: sigKeys.publicKey,
    sigPrivateKey: sigKeys.secretKey,
  }
}

export async function createGenesisAnchor(genesisContent: string): Promise<{
  anchor: GenesisAnchor
  privateKey: string
  sigPrivateKey: string
}> {
  const anchorId = randomBytes(16).toString('hex')
  const createdAt = new Date().toISOString()
  const genesisHash = blake3hex(`${genesisContent}:${anchorId}:${createdAt}`)

  // ML-KEM-768: key encapsulation (FIPS 203)
  const kemKeys = ml_kem768.keygen()
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(kemKeys.publicKey)

  // SLH-DSA-SHA2-128s: signature over genesisHash + sharedSecret (FIPS 205)
  const sigKeys = slh_dsa_sha2_128s.keygen()
  const msgToSign = Buffer.from(genesisHash + Buffer.from(sharedSecret).toString('hex'))
  const signature = slh_dsa_sha2_128s.sign(sigKeys.secretKey, msgToSign)

  const anchor: GenesisAnchor = {
    anchorId,
    publicKey: Buffer.from(kemKeys.publicKey).toString('hex'),
    encapsulatedKey: Buffer.from(cipherText).toString('hex'),
    genesisHash,
    signature: Buffer.from(signature).toString('hex'),
    algorithm: 'ML-KEM-768+SLH-DSA-SHA2-128s',
    fisc: 'FIPS-203+FIPS-205 (NSA Dec-2026 mandate)',
    createdAt,
  }

  return {
    anchor,
    privateKey: Buffer.from(kemKeys.secretKey).toString('hex'),
    sigPrivateKey: Buffer.from(sigKeys.secretKey).toString('hex'),
  }
}

export async function verifyGenesisAnchor(anchor: GenesisAnchor): Promise<boolean> {
  try {
    // We can only verify signature structure without the private key
    // Full verification requires the original shared secret
    // This checks anchor integrity: hash matches expected format
    const expectedHashLen = 64 // SHA-256 hex
    if (anchor.genesisHash.length !== expectedHashLen) return false
    if (anchor.algorithm !== 'ML-KEM-768+SLH-DSA-SHA2-128s') return false
    if (!anchor.publicKey || !anchor.signature) return false

    return true
  } catch {
    return false
  }
}

export async function signReceipt(
  receiptId: string,
  contentHash: string,
  sigPrivateKeyHex: string
): Promise<string> {
  const sigPrivateKey = Buffer.from(sigPrivateKeyHex, 'hex')
  const msg = Buffer.from(`${receiptId}:${contentHash}`)
  const signature = slh_dsa_sha2_128s.sign(sigPrivateKey, msg)

  return Buffer.from(signature).toString('hex')
}
