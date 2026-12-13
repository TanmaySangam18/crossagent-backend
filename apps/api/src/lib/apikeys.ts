import { createHash, randomBytes } from 'crypto'
import { createClient } from '@supabase/supabase-js'

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
}

function hash(key: string) {
  return createHash('sha256').update(key).digest('hex')
}

export function generateRaw(): string {
  return `eng_${randomBytes(24).toString('base64url')}`
}

export async function createApiKey(userId: string, name = 'Default'): Promise<string> {
  const key = generateRaw()
  await sb().from('engram_api_keys').insert({ user_id: userId, key_hash: hash(key), name })
  return key
}

export async function verifyApiKey(key: string): Promise<string | null> {
  if (!key.startsWith('eng_')) return null
  const { data } = await sb()
    .from('engram_api_keys')
    .select('user_id, id')
    .eq('key_hash', hash(key))
    .single()
  if (!data) return null
  sb().from('engram_api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', data.id)
  return data.user_id
}

export async function listApiKeys(userId: string) {
  const { data } = await sb()
    .from('engram_api_keys')
    .select('id, name, created_at, last_used_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
  return data ?? []
}

export async function deleteApiKey(id: string, userId: string) {
  await sb().from('engram_api_keys').delete().eq('id', id).eq('user_id', userId)
}
