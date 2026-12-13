import { Resend } from 'resend'

let _resend: Resend | null = null
function resend(): Resend {
  if (!_resend) _resend = new Resend(process.env.RESEND_API_KEY ?? '')
  return _resend
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

const CAT_LABEL: Record<string, string> = {
  work: 'Work', tech: 'Tech', personal: 'Personal', learning: 'Learning',
  preferences: 'Preferences', projects: 'Projects', people: 'People', other: 'Other',
}

export async function sendDigestEmail({
  to,
  weekDate,
  memoriesByCategory,
  patternReport,
}: {
  to: string
  weekDate: string
  memoriesByCategory: Record<string, string[]>
  patternReport?: { dominant: { label: string; count: number; recentCount: number } | null; prediction: string; insight: string; anomaly: string | null }
}) {
  const totalCount = Object.values(memoriesByCategory).reduce((n, arr) => n + arr.length, 0)
  const sections = Object.entries(memoriesByCategory)
    .filter(([, items]) => items.length > 0)
    .map(([cat, items]) => `
      <div style="margin-bottom:28px;">
        <p style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:rgba(255,255,255,0.3);margin-bottom:12px;">${esc(CAT_LABEL[cat] || cat)} · ${items.length}</p>
        <ul style="list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px;">
          ${items.slice(0, 5).map(m => `<li style="font-size:14px;color:rgba(255,255,255,0.75);padding:10px 14px;background:rgba(255,255,255,0.05);border-radius:6px;border-left:2px solid rgba(255,255,255,0.15);">${esc(m)}</li>`).join('')}
        </ul>
      </div>
    `).join('')

  await resend().emails.send({
    from: 'onboarding@resend.dev',
    to,
    subject: `Your memory digest — ${weekDate} (${totalCount} new)`,
    html: `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:580px;margin:0 auto;padding:40px 32px;background:#0a0a0a;color:#fff;border-radius:12px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:40px;">
          <span style="color:#2563eb;font-size:20px;">◈</span>
          <span style="font-family:monospace;font-size:13px;font-weight:500;letter-spacing:0.04em;">crossagent.si</span>
        </div>
        <h1 style="font-size:26px;font-weight:800;letter-spacing:-0.04em;margin-bottom:6px;">Memory digest</h1>
        <p style="color:rgba(255,255,255,0.35);font-size:13px;margin-bottom:36px;font-family:monospace;">Week of ${esc(weekDate)} · ${totalCount} new ${totalCount === 1 ? 'memory' : 'memories'} stored</p>
        ${patternReport?.dominant ? `
        <div style="margin-bottom:28px;padding:20px;background:rgba(37,99,235,0.08);border:1px solid rgba(37,99,235,0.2);border-radius:10px;">
          <p style="font-family:monospace;font-size:10px;text-transform:uppercase;letter-spacing:0.14em;color:rgba(37,99,235,0.7);margin-bottom:10px;">PATTERN SIGNAL</p>
          <p style="font-size:15px;font-weight:700;color:#fff;margin-bottom:6px;">${esc(patternReport.dominant.label)}</p>
          <p style="font-size:13px;color:rgba(255,255,255,0.5);margin-bottom:12px;">${esc(patternReport.insight)}</p>
          <p style="font-size:13px;color:rgba(255,255,255,0.75);padding:10px 14px;background:rgba(255,255,255,0.05);border-radius:6px;border-left:2px solid #2563eb;">
            ${esc(patternReport.prediction)}
          </p>
          ${patternReport.anomaly ? `<p style="font-size:12px;color:rgba(234,88,12,0.8);margin-top:10px;">⚠ Anomaly: ${esc(patternReport.anomaly)}</p>` : ''}
        </div>` : ''}
        <div style="border-top:1px solid rgba(255,255,255,0.08);padding-top:28px;">
          ${sections}
        </div>
        <div style="border-top:1px solid rgba(255,255,255,0.08);margin-top:32px;padding-top:24px;">
          <p style="font-size:12px;color:rgba(255,255,255,0.25);line-height:1.6;">
            Engram learns from your cross-agent conversations and builds your memory automatically.<br>
            <a href="https://crossagentsi.vercel.app/memories" style="color:rgba(255,255,255,0.4);">View all memories →</a>
          </p>
        </div>
      </div>
    `,
  })
}

export async function sendInviteEmail({ to, teamName, inviteToken }: {
  to: string; teamName: string; inviteToken: string
}) {
  const link = `https://crossagentsi.vercel.app/team/accept?token=${inviteToken}`
  await resend().emails.send({
    from: 'onboarding@resend.dev',
    to,
    subject: `You've been invited to join ${esc(teamName)} on Engram`,
    html: `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:500px;margin:0 auto;padding:40px 32px;background:#0a0a0a;color:#fff;border-radius:12px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:40px;">
          <span style="color:#2563eb;font-size:20px;">◈</span>
          <span style="font-family:monospace;font-size:13px;font-weight:500;letter-spacing:0.04em;">crossagent.si</span>
        </div>
        <h1 style="font-size:24px;font-weight:800;letter-spacing:-0.04em;margin-bottom:12px;">You're invited to Engram</h1>
        <p style="color:rgba(255,255,255,0.6);font-size:14px;margin-bottom:36px;line-height:1.6;">
          You've been invited to join <strong style="color:#fff;">${esc(teamName)}</strong> — a shared AI memory workspace on Engram.
        </p>
        <a href="${link}" style="display:inline-block;padding:12px 28px;background:#2563eb;color:#fff;border-radius:8px;font-size:14px;font-weight:700;text-decoration:none;">
          Accept invitation →
        </a>
        <p style="color:rgba(255,255,255,0.3);font-size:12px;margin-top:32px;line-height:1.6;">
          Or paste this in your browser:<br>
          <span style="font-family:monospace;color:rgba(255,255,255,0.4);">${link}</span>
        </p>
        <div style="border-top:1px solid rgba(255,255,255,0.08);margin-top:32px;padding-top:20px;">
          <p style="font-size:12px;color:rgba(255,255,255,0.2);">If you didn't expect this, ignore this email.</p>
        </div>
      </div>
    `,
  })
}

export async function sendApiKeyEmail(to: string, apiKey: string): Promise<void> {
  if (!process.env.RESEND_API_KEY) return
  await resend().emails.send({
    from: 'onboarding@resend.dev',
    to,
    subject: 'Your Engram API key',
    html: `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:40px 32px;background:#0a0a0a;color:#fff;border-radius:12px;">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:40px;">
          <span style="color:#2563eb;font-size:20px;">◈</span>
          <span style="font-family:monospace;font-size:13px;font-weight:500;letter-spacing:0.04em;">crossagent.si</span>
        </div>
        <h1 style="font-size:24px;font-weight:800;letter-spacing:-0.04em;margin-bottom:12px;">Your Engram API key</h1>
        <p style="color:rgba(255,255,255,0.6);font-size:14px;margin-bottom:28px;line-height:1.6;">
          Paste this into the Crossagent extension popup (the key icon) to enable memory across all your AI sessions.
        </p>
        <div style="background:rgba(37,99,235,0.08);border:1px solid rgba(37,99,235,0.25);border-radius:8px;padding:16px 20px;margin-bottom:28px;">
          <p style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:rgba(37,99,235,0.7);margin-bottom:8px;">API KEY</p>
          <p style="font-family:monospace;font-size:14px;color:#fff;word-break:break-all;margin:0;">${esc(apiKey)}</p>
        </div>
        <a href="https://crossagentsi.vercel.app/docs" style="display:inline-block;padding:11px 24px;background:#2563eb;color:#fff;border-radius:7px;font-size:14px;font-weight:600;text-decoration:none;">
          Read the docs →
        </a>
        <div style="border-top:1px solid rgba(255,255,255,0.08);margin-top:36px;padding-top:20px;">
          <p style="font-size:12px;color:rgba(255,255,255,0.2);">Engram — behavioral memory for AI agents.</p>
        </div>
      </div>
    `,
  })
}

export async function sendReceipt({
  to,
  sourceAgent,
  targetAgent,
  question,
  response,
}: {
  to: string
  sourceAgent: string
  targetAgent: string
  question: string
  response: string
}) {
  await resend().emails.send({
    from: 'onboarding@resend.dev',
    to,
    subject: `${esc(targetAgent)} was called into ${esc(sourceAgent)}`,
    html: `
      <div style="font-family:monospace;max-width:600px;margin:0 auto;padding:32px;background:#fff;color:#000;">
        <h2 style="font-size:18px;font-weight:700;margin-bottom:24px;">
          Cross-Agent Activity Receipt
        </h2>
        <p style="margin-bottom:8px;"><strong>From:</strong> ${esc(sourceAgent)}</p>
        <p style="margin-bottom:8px;"><strong>Agent called:</strong> ${esc(targetAgent)}</p>
        <p style="margin-bottom:8px;"><strong>Time:</strong> ${new Date().toLocaleString()}</p>
        <hr style="border:1px solid #000;margin:24px 0;" />
        <p style="margin-bottom:8px;"><strong>You asked:</strong></p>
        <p style="background:#f5f5f5;padding:12px;border-left:3px solid #000;">${esc(question)}</p>
        <p style="margin-top:24px;margin-bottom:8px;"><strong>${esc(targetAgent)} responded:</strong></p>
        <p style="background:#f5f5f5;padding:12px;border-left:3px solid #000;">${esc(response)}</p>
        <hr style="border:1px solid #000;margin:24px 0;" />
        <p style="font-size:12px;color:#666;">crossagent.si — your AI agents, connected.</p>
      </div>
    `,
  })
}
