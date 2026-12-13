import { serve } from '@hono/node-server'
import app from './app.js'
import 'dotenv/config'

const port = parseInt(process.env.PORT || '3001')
serve({ fetch: app.fetch, port }, () => {
  console.log(`Crossagent backend running on port ${port} · Engram memory engine`)
})
