import { Router } from 'express';
import Stripe from 'stripe';
import { AuthRequest } from '../middleware/auth';
import { sendFeedback } from '../lib/email';
import { supabaseAdmin } from '../lib/supabase';
import { deleteAccount, StripeLike, SupabaseAdminLike } from '../lib/accountDeletion';

const router = Router();

// Same API version as routes/stripe.ts. Null when the key is missing, so a
// user with a Stripe customer gets a clear error instead of a crash.
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2025-02-24.acacia' })
  : null;

// GET /api/account/preferences — current notification preferences.
router.get('/preferences', async (req: AuthRequest, res) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { data } = await supabaseAdmin
      .from('users')
      .select('email_reminders')
      .eq('id', userId)
      .single();
    // Default to on when the column/row is missing.
    res.json({ email_reminders: data?.email_reminders ?? true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to load preferences' });
  }
});

// PATCH /api/account/preferences — update notification preferences.
router.patch('/preferences', async (req: AuthRequest, res) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { email_reminders } = req.body || {};
    if (typeof email_reminders !== 'boolean') {
      return res.status(400).json({ error: 'email_reminders (boolean) required' });
    }
    const { error } = await supabaseAdmin
      .from('users')
      .update({ email_reminders })
      .eq('id', userId);
    if (error) throw error;
    res.json({ email_reminders });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to update preferences' });
  }
});

// POST /api/account/feedback — user suggestion / idea / bug report, emailed to owner.
router.post('/feedback', async (req: AuthRequest, res) => {
  try {
    const category = String(req.body?.category || 'Feedback').slice(0, 40);
    const message = String(req.body?.message || '').trim();
    if (message.length < 3) return res.status(400).json({ error: 'Message is too short' });
    if (message.length > 5000) return res.status(400).json({ error: 'Message is too long' });
    await sendFeedback(req.userEmail || 'unknown', category, message);
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to send feedback' });
  }
});

// DELETE /api/account — cancel any live Stripe subscription, then delete the
// auth user (all app data cascades from auth.users).
router.delete('/', async (req: AuthRequest, res) => {
  const userId = req.userId;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });

  const result = await deleteAccount(userId, {
    supabaseAdmin: supabaseAdmin as unknown as SupabaseAdminLike,
    stripe: stripe as unknown as StripeLike | null,
  });

  if (!result.ok) {
    console.error(`ACCOUNT_DELETE_FAIL user=${userId} step=${result.step} cancelled=${result.cancelledSubscriptions.join(',') || 'none'} msg=${result.message}`);
    const error = result.step === 'stripe'
      ? 'We could not cancel your subscription, so your account was not deleted. Please try again or contact support.'
      : 'Failed to delete account. Please try again or contact support.';
    return res.status(result.step === 'stripe' ? 502 : 500).json({ error });
  }

  console.log(`ACCOUNT_DELETED user=${userId} cancelled=${result.cancelledSubscriptions.join(',') || 'none'}`);
  res.json({ success: true, cancelledSubscriptions: result.cancelledSubscriptions.length });
});

export default router;
