import { Hono } from 'hono'
import Stripe from 'stripe'
import { upsertSubscription, cancelSubscriptionByCustomer, getUserPlan, getUsage, FREE_LIMITS } from '../lib/billing.js'
import 'dotenv/config'

const stripeRoute = new Hono()

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY not set')
  return new Stripe(process.env.STRIPE_SECRET_KEY)
}

const PLAN_PRICES: Record<string, string | undefined> = {
  pro: process.env.STRIPE_PRICE_PRO,
  team: process.env.STRIPE_PRICE_TEAM,
}

stripeRoute.post('/checkout', async (c) => {
  try {
    const { plan, userId, userEmail } = await c.req.json()

    if (!plan || !PLAN_PRICES[plan]) {
      return c.json({ error: `Invalid plan. Available: ${Object.keys(PLAN_PRICES).join(', ')}` }, 400)
    }

    const stripe = getStripe()
    const webUrl = process.env.WEB_URL || 'http://localhost:3000'

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: PLAN_PRICES[plan]!, quantity: 1 }],
      client_reference_id: userId,
      customer_email: userEmail || undefined,
      success_url: `${webUrl}/dashboard?upgraded=${plan}`,
      cancel_url: `${webUrl}/pricing`,
      metadata: { userId, plan },
      allow_promotion_codes: true,
    })

    return c.json({ url: session.url })
  } catch (e: any) {
    console.error('✗ Stripe checkout error:', e.message)
    return c.json({ error: e.message }, 500)
  }
})

stripeRoute.post('/webhook', async (c) => {
  const sig = c.req.header('stripe-signature')
  const body = await c.req.text()

  if (!sig || !process.env.STRIPE_WEBHOOK_SECRET) {
    return c.text('Webhook not configured', 400)
  }

  let event: Stripe.Event
  try {
    event = getStripe().webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET)
  } catch (e: any) {
    console.error('✗ Webhook signature failed:', e.message)
    return c.text('Invalid signature', 400)
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session
    const userId = session.metadata?.userId
    const plan = session.metadata?.plan ?? 'pro'
    const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id ?? ''
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id ?? ''

    if (userId) {
      await upsertSubscription(userId, customerId, subscriptionId, plan, 'active')
      console.log(`✓ Subscription saved — userId: ${userId}, plan: ${plan}`)
    }
  }

  if (event.type === 'customer.subscription.updated') {
    const sub = event.data.object as Stripe.Subscription
    const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id
    if (sub.status === 'past_due' || sub.status === 'unpaid') {
      await cancelSubscriptionByCustomer(customerId)
      console.log(`✗ Subscription degraded to free — customerId: ${customerId}`)
    }
  }

  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data.object as Stripe.Subscription
    const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id
    await cancelSubscriptionByCustomer(customerId)
    console.log(`✗ Subscription cancelled — customerId: ${customerId}`)
  }

  return c.json({ received: true })
})

// PATCH /stripe/email — save user email for weekly digest (requires Clerk JWT)
stripeRoute.patch('/email', async (c) => {
  try {
    const { verifyClerkJWT } = await import('../lib/auth.js')
    const header = c.req.header('Authorization')
    if (!header?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401)
    const userId = await verifyClerkJWT(header.slice(7))
    const { email } = await c.req.json()
    if (!email) return c.json({ error: 'email required' }, 400)
    const { createClient } = await import('@supabase/supabase-js')
    const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
    await supabase.from('user_subscriptions').upsert({ user_id: userId, email, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /stripe/status — returns plan + this month's usage (requires Clerk JWT)
stripeRoute.get('/status', async (c) => {
  try {
    const { verifyClerkJWT } = await import('../lib/auth.js')
    const header = c.req.header('Authorization')
    if (!header?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401)
    const userId = await verifyClerkJWT(header.slice(7))
    const [plan, usage] = await Promise.all([getUserPlan(userId), getUsage(userId)])
    return c.json({ plan, usage, limits: FREE_LIMITS })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

export { stripeRoute }
