// Port of backend/src/routes/account.ts, including the PR #1 deletion fix.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';
import { sendFeedback } from '../lib/email.ts';
import { deleteAccount, StripeLike, SupabaseAdminLike } from '../lib/accountDeletion.ts';

const router = new Hono<AppEnv>();

router.get('/preferences', async (c) => {
  try {
    const { data } = await c.var.deps.supabaseAdmin
      .from('users').select('email_reminders').eq('id', c.var.userId).single();
    return c.json({ email_reminders: data?.email_reminders ?? true });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to load preferences' }, 500);
  }
});

router.patch('/preferences', async (c) => {
  try {
    const { email_reminders } = c.var.body;
    if (typeof email_reminders !== 'boolean') {
      return c.json({ error: 'email_reminders (boolean) required' }, 400);
    }
    const { error } = await c.var.deps.supabaseAdmin
      .from('users').update({ email_reminders }).eq('id', c.var.userId);
    if (error) throw error;
    return c.json({ email_reminders });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to update preferences' }, 500);
  }
});

router.post('/feedback', async (c) => {
  try {
    const category = String(c.var.body?.category || 'Feedback').slice(0, 40);
    const message = String(c.var.body?.message || '').trim();
    if (message.length < 3) return c.json({ error: 'Message is too short' }, 400);
    if (message.length > 5000) return c.json({ error: 'Message is too long' }, 400);
    await sendFeedback(c.var.deps.env, c.var.deps.fetch, c.var.userEmail || 'unknown', category, message);
    return c.json({ ok: true });
  } catch (err: any) {
    return c.json({ error: err.message || 'Failed to send feedback' }, 500);
  }
});

// Cancel any live Stripe subscription, then delete the auth user (all app
// data cascades from auth.users).
router.delete('/', async (c) => {
  const userId = c.var.userId;
  const result = await deleteAccount(userId, {
    supabaseAdmin: c.var.deps.supabaseAdmin as unknown as SupabaseAdminLike,
    stripe: c.var.deps.stripe as unknown as StripeLike | null,
  });
  if (!result.ok) {
    console.error(`ACCOUNT_DELETE_FAIL user=${userId} step=${result.step} cancelled=${result.cancelledSubscriptions.join(',') || 'none'} msg=${result.message}`);
    const error = result.step === 'stripe'
      ? 'We could not cancel your subscription, so your account was not deleted. Please try again or contact support.'
      : 'Failed to delete account. Please try again or contact support.';
    return c.json({ error }, result.step === 'stripe' ? 502 : 500);
  }
  console.log(`ACCOUNT_DELETED user=${userId} cancelled=${result.cancelledSubscriptions.join(',') || 'none'}`);
  return c.json({ success: true, cancelledSubscriptions: result.cancelledSubscriptions.length });
});

export default router;
