import { createClient, SupabaseClient } from '@supabase/supabase-js'
import 'dotenv/config'

let _sb: SupabaseClient | null = null
function sb(): SupabaseClient {
  if (!_sb) {
    const url = process.env.SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_KEY
    if (!url || !key) throw new Error('SUPABASE_URL or SUPABASE_SERVICE_KEY not set')
    _sb = createClient(url, key, { auth: { persistSession: false } })
  }
  return _sb
}

export const FREE_LIMITS = { store: 500, search: 500, ask: 50 } as const
type Operation = keyof typeof FREE_LIMITS

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export async function getUserPlan(userId: string): Promise<'free' | 'pro' | 'team'> {
  if (!process.env.SUPABASE_URL) return 'free'
  try {
    const { data } = await sb()
      .from('user_subscriptions')
      .select('plan, status')
      .eq('user_id', userId)
      .single()
    if (!data || data.status !== 'active') return 'free'
    return data.plan as 'pro' | 'team'
  } catch {
    return 'free'
  }
}

export async function getUsage(userId: string): Promise<{ store: number; search: number; ask: number }> {
  if (!process.env.SUPABASE_URL) return { store: 0, search: 0, ask: 0 }
  try {
    const { data } = await sb()
      .from('usage_monthly')
      .select('store_count, search_count, ask_count')
      .eq('user_id', userId)
      .eq('month', currentMonth())
      .single()
    if (!data) return { store: 0, search: 0, ask: 0 }
    return { store: data.store_count, search: data.search_count, ask: data.ask_count }
  } catch {
    return { store: 0, search: 0, ask: 0 }
  }
}

async function incrementUsage(userId: string, op: Operation) {
  try {
    await sb().rpc('increment_usage', {
      p_user_id: userId,
      p_month: currentMonth(),
      p_operation: op,
    })
  } catch (e) {
    console.warn('⚠ billing increment failed:', (e as any).message)
  }
}

export async function checkAndIncrement(
  userId: string,
  op: Operation
): Promise<{ allowed: boolean; plan: string; used: number; limit: number | null }> {
  if (!process.env.SUPABASE_URL) {
    return { allowed: true, plan: 'free', used: 0, limit: FREE_LIMITS[op] }
  }

  const plan = await getUserPlan(userId)

  if (plan !== 'free') {
    incrementUsage(userId, op).catch(() => {})
    return { allowed: true, plan, used: 0, limit: null }
  }

  const usage = await getUsage(userId)
  const used = usage[op]
  const limit = FREE_LIMITS[op]

  if (used >= limit) {
    return { allowed: false, plan: 'free', used, limit }
  }

  await incrementUsage(userId, op)
  return { allowed: true, plan: 'free', used: used + 1, limit }
}

export async function upsertSubscription(
  userId: string,
  customerId: string,
  subscriptionId: string,
  plan: string,
  status: string
) {
  if (!process.env.SUPABASE_URL) return
  await sb().from('user_subscriptions').upsert(
    { user_id: userId, stripe_customer_id: customerId, stripe_subscription_id: subscriptionId, plan, status, updated_at: new Date().toISOString() },
    { onConflict: 'user_id' }
  )
}

export async function cancelSubscriptionByCustomer(customerId: string) {
  if (!process.env.SUPABASE_URL) return
  await sb()
    .from('user_subscriptions')
    .update({ status: 'canceled', plan: 'free', updated_at: new Date().toISOString() })
    .eq('stripe_customer_id', customerId)
}
