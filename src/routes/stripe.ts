import { Hono } from 'hono'
import Stripe from 'stripe'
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
    const plan = session.metadata?.plan
    console.log(`✓ Payment confirmed — userId: ${userId}, plan: ${plan}`)
  }

  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data.object as Stripe.Subscription
    console.log(`✗ Subscription cancelled — customerId: ${sub.customer}`)
  }

  return c.json({ received: true })
})

export { stripeRoute }
