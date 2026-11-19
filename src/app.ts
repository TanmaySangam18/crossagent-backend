import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { relay } from './routes/relay.js'
import { memory } from './routes/memory.js'
import { stripeRoute } from './routes/stripe.js'
import { track } from './routes/track.js'
import { v1 } from './routes/v1.js'
import { mcp } from './routes/mcp.js'
import { spaces } from './routes/spaces.js'
import { patterns } from './routes/patterns.js'
import { security } from './routes/security.js'
import { team } from './routes/team.js'
import { admin } from './routes/admin.js'

const app = new Hono()

const ALLOWED_ORIGINS = [
  'https://crossagent.tech',
  'https://crossagent.si',
  'https://www.crossagent.tech',
  'https://crossagentsi.vercel.app',
  'https://crossagent-inky.vercel.app',
  'chrome-extension://bdjkbhgonlpahbhhhliilbjekpijhcaa',
]

app.use('*', cors({
  origin: (origin) => ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'x-cron-secret', 'x-admin-secret'],
}))

app.get('/', (c) => c.json({ status: 'Crossagent Engram API', version: '1.1.0' }))

app.route('/v1', v1)
app.route('/mcp', mcp)
app.route('/spaces', spaces)
app.route('/patterns', patterns)
app.route('/security', security)
app.route('/team', team)
app.route('/relay', relay)
app.route('/memory', memory)
app.route('/stripe', stripeRoute)
app.route('/track', track)
app.route('/admin', admin)

export default app
