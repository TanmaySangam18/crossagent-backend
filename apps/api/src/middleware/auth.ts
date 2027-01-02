import { createMiddleware } from 'hono/factory'
import { verifyClerkJWT } from '../lib/auth.js'
import { verifyApiKey } from '../lib/apikeys.js'

type AuthVars = { Variables: { userId: string } }

export const requireAuth = createMiddleware<AuthVars>(async (c, next) => {
  const header = c.req.header('Authorization')
  if (!header?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401)
  try {
    const userId = await verifyClerkJWT(header.slice(7))
    c.set('userId', userId)
    await next()
  } catch {
    return c.json({ error: 'Invalid or expired session' }, 401)
  }
})

export const requireApiKey = createMiddleware<AuthVars>(async (c, next) => {
  const header = c.req.header('Authorization')
  if (!header?.startsWith('Bearer ')) {
    return c.json({ error: 'Engram API key required. Get yours at crossagentsi.vercel.app/dashboard' }, 401)
  }
  const userId = await verifyApiKey(header.slice(7))
  if (!userId) return c.json({ error: 'Invalid API key' }, 401)
  c.set('userId', userId)
  await next()
})

// Accepts either Clerk JWT or eng_ API key — used by extension-facing routes
export const requireAnyAuth = createMiddleware<AuthVars>(async (c, next) => {
  const header = c.req.header('Authorization')
  if (!header?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401)
  const token = header.slice(7)
  if (token.startsWith('eng_')) {
    const userId = await verifyApiKey(token)
    if (!userId) return c.json({ error: 'Invalid API key' }, 401)
    c.set('userId', userId)
    await next()
  } else {
    try {
      const userId = await verifyClerkJWT(token)
      c.set('userId', userId)
      await next()
    } catch {
      return c.json({ error: 'Invalid or expired session' }, 401)
    }
  }
})
