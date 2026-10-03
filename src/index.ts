import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { relay } from './routes/relay.js'
import { memory } from './routes/memory.js'
import { stripeRoute } from './routes/stripe.js'
import 'dotenv/config'

const app = new Hono()

app.use('*', cors({ origin: '*' }))

app.get('/', (c) => c.json({ status: 'Crossagent.si API running' }))
app.route('/relay', relay)
app.route('/memory', memory)
app.route('/stripe', stripeRoute)

const port = parseInt(process.env.PORT || '3001')
serve({ fetch: app.fetch, port }, () => {
  console.log(`Crossagent backend running on port ${port}`)
})
