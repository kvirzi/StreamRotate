import type { Env } from './deps.ts';

// Port of backend/src/lib/email.ts (Resend). Phase 1 only needs feedback;
// the signup, payment and reminder emails arrive in phase 2/3.
//
// EMAIL_DRY_RUN=true logs the email instead of sending it (use on staging).
// OWNER_EMAIL replaces the address that was hardcoded in the Express code.
const FROM = 'StreamRotate <notifications@streamrotate.com>';

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ));
}

export async function sendEmail(
  env: Env, fetchFn: typeof fetch,
  to: string | undefined, subject: string, html: string, replyTo?: string,
): Promise<void> {
  if (!to) {
    console.warn(`email skipped (no recipient; is OWNER_EMAIL set?): ${subject}`);
    return;
  }
  if (env('EMAIL_DRY_RUN') === 'true') {
    console.log(`[EMAIL_DRY_RUN] to=${to} subject=${JSON.stringify(subject)} replyTo=${replyTo || '-'} htmlBytes=${html.length}`);
    return;
  }
  const apiKey = env('RESEND_API_KEY');
  if (!apiKey) {
    console.warn('RESEND_API_KEY not set — skipping email');
    return;
  }
  try {
    const res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to, subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
    });
    if (!res.ok) console.error(`Failed to send email: Resend HTTP ${res.status} ${await res.text()}`);
  } catch (err) {
    console.error('Failed to send email:', err);
  }
}

export async function sendFeedback(env: Env, fetchFn: typeof fetch, fromEmail: string, category: string, message: string) {
  await sendEmail(
    env, fetchFn, env('OWNER_EMAIL'),
    `💬 StreamRotate ${category}: ${message.slice(0, 60)}${message.length > 60 ? '…' : ''}`,
    `<h2>New ${escapeHtml(category)}</h2>
     <p><strong>From:</strong> ${escapeHtml(fromEmail)}</p>
     <p style="white-space:pre-wrap;border-left:3px solid #e8734a;padding-left:12px;color:#333">${escapeHtml(message)}</p>`,
    fromEmail,
  );
}
