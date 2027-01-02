import { Hono } from 'hono'
import { Pool } from 'pg'
import { createClient } from '@supabase/supabase-js'
import crypto from 'crypto'
import { requireAnyAuth } from '../middleware/auth.js'
import { sendInviteEmail } from '../lib/email.js'

type Env = { Variables: { userId: string } }
export const team = new Hono<Env>()

let _pool: Pool | null = null
function pool() {
  if (!_pool && process.env.DATABASE_URL) {
    _pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  }
  return _pool!
}

function sb() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { auth: { persistSession: false } })
}

let _schemaOk = false
async function ensureSchema() {
  if (_schemaOk) return
  await pool().query(`
    CREATE TABLE IF NOT EXISTS engram_teams (
      id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS engram_team_members (
      id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      team_id UUID REFERENCES engram_teams(id) ON DELETE CASCADE,
      user_id TEXT,
      email TEXT NOT NULL,
      role TEXT DEFAULT 'member',
      status TEXT DEFAULT 'pending',
      invite_token TEXT UNIQUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      joined_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_tm_team ON engram_team_members(team_id);
    CREATE INDEX IF NOT EXISTS idx_tm_token ON engram_team_members(invite_token);
    CREATE INDEX IF NOT EXISTS idx_tm_user ON engram_team_members(user_id);
    CREATE INDEX IF NOT EXISTS idx_tm_email ON engram_team_members(email);
  `)
  _schemaOk = true
}

async function findTeam(userId: string) {
  const p = pool()
  const { rows: owned } = await p.query(`SELECT * FROM engram_teams WHERE owner_id=$1`, [userId])
  if (owned[0]) return owned[0]
  const { rows: joined } = await p.query(
    `SELECT t.* FROM engram_teams t JOIN engram_team_members m ON m.team_id=t.id WHERE m.user_id=$1 AND m.status='active'`,
    [userId]
  )
  return joined[0] || null
}

team.use('*', requireAnyAuth)

// GET /team — team info, members, pending invites
team.get('/', async (c) => {
  const userId = c.get('userId')
  try {
    await ensureSchema()
    const myTeam = await findTeam(userId)
    if (!myTeam) return c.json({ team: null, members: [], pendingInvites: [] })

    const p = pool()
    const { rows: allMembers } = await p.query(
      `SELECT * FROM engram_team_members WHERE team_id=$1 ORDER BY created_at`,
      [myTeam.id]
    )

    const active = allMembers.filter((m: any) => m.status === 'active')
    const pending = allMembers.filter((m: any) => m.status === 'pending')

    // Memory counts from Supabase
    const memberIds = active.filter((m: any) => m.user_id).map((m: any) => m.user_id)
    const memoryCounts: Record<string, number> = {}
    if (memberIds.length > 0 && process.env.SUPABASE_URL) {
      const { data } = await sb().from('engram_memories').select('user_id').in('user_id', memberIds).eq('is_latest', true)
      for (const r of data || []) memoryCounts[r.user_id] = (memoryCounts[r.user_id] || 0) + 1
    }

    const enriched = active.map((m: any) => ({ ...m, memory_count: memoryCounts[m.user_id] || 0 }))
    return c.json({ team: myTeam, members: enriched, pendingInvites: pending })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /team — create team
team.post('/', async (c) => {
  const userId = c.get('userId')
  try {
    await ensureSchema()
    const { name } = await c.req.json()
    if (!name?.trim()) return c.json({ error: 'Team name required' }, 400)

    const existing = await findTeam(userId)
    if (existing) return c.json({ error: 'You already have a team', team: existing }, 400)

    const p = pool()
    const { rows: [created] } = await p.query(
      `INSERT INTO engram_teams (name, owner_id) VALUES ($1,$2) RETURNING *`,
      [name.trim(), userId]
    )
    await p.query(
      `INSERT INTO engram_team_members (team_id, user_id, email, role, status) VALUES ($1,$2,$3,'owner','active')`,
      [created.id, userId, '']
    )
    return c.json({ team: created })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /team/invite — invite by email
team.post('/invite', async (c) => {
  const userId = c.get('userId')
  try {
    await ensureSchema()
    const { email, teamName } = await c.req.json()
    if (!email?.trim()) return c.json({ error: 'Email required' }, 400)

    const p = pool()
    let myTeam = await findTeam(userId)

    // Auto-create team if none
    if (!myTeam) {
      const tName = teamName?.trim() || 'My Team'
      const { rows: [created] } = await p.query(
        `INSERT INTO engram_teams (name, owner_id) VALUES ($1,$2) RETURNING *`,
        [tName, userId]
      )
      myTeam = created
      await p.query(
        `INSERT INTO engram_team_members (team_id, user_id, email, role, status) VALUES ($1,$2,$3,'owner','active')`,
        [myTeam.id, userId, '']
      )
    }

    const { rows: existing } = await p.query(
      `SELECT id FROM engram_team_members WHERE team_id=$1 AND email=$2`,
      [myTeam.id, email.trim()]
    )
    if (existing.length) return c.json({ error: 'Already invited' }, 400)

    const token = crypto.randomBytes(32).toString('hex')
    await p.query(
      `INSERT INTO engram_team_members (team_id, email, invite_token, status) VALUES ($1,$2,$3,'pending')`,
      [myTeam.id, email.trim(), token]
    )

    await sendInviteEmail({ to: email.trim(), teamName: myTeam.name, inviteToken: token })
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// DELETE /team/members/:memberId — owner removes a member
team.delete('/members/:memberId', async (c) => {
  const userId = c.get('userId')
  const memberId = c.req.param('memberId')
  try {
    await ensureSchema()
    const myTeam = await findTeam(userId)
    if (!myTeam || myTeam.owner_id !== userId)
      return c.json({ error: 'Not authorized' }, 403)

    const p = pool()
    const { rows } = await p.query(
      `SELECT * FROM engram_team_members WHERE id=$1 AND team_id=$2`,
      [memberId, myTeam.id]
    )
    if (!rows.length) return c.json({ error: 'Member not found' }, 404)
    if (rows[0].role === 'owner') return c.json({ error: 'Cannot remove owner' }, 400)

    await p.query(`DELETE FROM engram_team_members WHERE id=$1`, [memberId])
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// DELETE /team/invite/:inviteId — owner revokes a pending invite
team.delete('/invite/:inviteId', async (c) => {
  const userId = c.get('userId')
  const inviteId = c.req.param('inviteId')
  try {
    await ensureSchema()
    const myTeam = await findTeam(userId)
    if (!myTeam || myTeam.owner_id !== userId)
      return c.json({ error: 'Not authorized' }, 403)

    const p = pool()
    const { rows } = await p.query(
      `SELECT * FROM engram_team_members WHERE id=$1 AND team_id=$2 AND status='pending'`,
      [inviteId, myTeam.id]
    )
    if (!rows.length) return c.json({ error: 'Invite not found' }, 404)

    await p.query(`DELETE FROM engram_team_members WHERE id=$1`, [inviteId])
    return c.json({ ok: true })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// POST /team/accept — accept invite by token
team.post('/accept', async (c) => {
  const userId = c.get('userId')
  try {
    await ensureSchema()
    const { token } = await c.req.json()
    if (!token) return c.json({ error: 'Token required' }, 400)

    const p = pool()
    const { rows } = await p.query(
      `SELECT * FROM engram_team_members WHERE invite_token=$1 AND status='pending'`,
      [token]
    )
    if (!rows.length) return c.json({ error: 'Invalid or expired invite' }, 400)

    await p.query(
      `UPDATE engram_team_members SET user_id=$1, status='active', joined_at=NOW(), invite_token=NULL WHERE id=$2`,
      [userId, rows[0].id]
    )
    return c.json({ ok: true, teamId: rows[0].team_id })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})

// GET /team/activity — recent memory events across all team members
team.get('/activity', async (c) => {
  const userId = c.get('userId')
  try {
    await ensureSchema()
    const myTeam = await findTeam(userId)
    if (!myTeam) return c.json({ activity: [] })

    const p = pool()
    const { rows: members } = await p.query(
      `SELECT user_id FROM engram_team_members WHERE team_id=$1 AND status='active' AND user_id IS NOT NULL`,
      [myTeam.id]
    )
    const memberIds = members.map((m: any) => m.user_id)
    if (!memberIds.length) return c.json({ activity: [] })

    const { data } = await sb()
      .from('engram_memories')
      .select('user_id, content, mem_type, src_agent, tgt_agent, created_at, category')
      .in('user_id', memberIds)
      .eq('is_latest', true)
      .order('created_at', { ascending: false })
      .limit(25)

    return c.json({ activity: data || [] })
  } catch (e: any) {
    return c.json({ error: e.message }, 500)
  }
})
