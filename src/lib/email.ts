import { Resend } from 'resend'

const resend = new Resend(process.env.RESEND_API_KEY!)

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
  await resend.emails.send({
    from: 'onboarding@resend.dev',
    to,
    subject: `${targetAgent} was called into ${sourceAgent}`,
    html: `
      <div style="font-family:monospace;max-width:600px;margin:0 auto;padding:32px;background:#fff;color:#000;">
        <h2 style="font-size:18px;font-weight:700;margin-bottom:24px;">
          Cross-Agent Activity Receipt
        </h2>
        <p style="margin-bottom:8px;"><strong>From:</strong> ${sourceAgent}</p>
        <p style="margin-bottom:8px;"><strong>Agent called:</strong> ${targetAgent}</p>
        <p style="margin-bottom:8px;"><strong>Time:</strong> ${new Date().toLocaleString()}</p>
        <hr style="border:1px solid #000;margin:24px 0;" />
        <p style="margin-bottom:8px;"><strong>You asked:</strong></p>
        <p style="background:#f5f5f5;padding:12px;border-left:3px solid #000;">${question}</p>
        <p style="margin-top:24px;margin-bottom:8px;"><strong>${targetAgent} responded:</strong></p>
        <p style="background:#f5f5f5;padding:12px;border-left:3px solid #000;">${response}</p>
        <hr style="border:1px solid #000;margin:24px 0;" />
        <p style="font-size:12px;color:#666;">crossagent.si — your AI agents, connected.</p>
      </div>
    `,
  })
}
