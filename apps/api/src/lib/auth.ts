import { verifyToken } from '@clerk/backend'

export async function verifyClerkJWT(token: string): Promise<string> {
  const payload = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY! })
  if (!payload?.sub) throw new Error('Invalid token payload')
  return payload.sub
}
