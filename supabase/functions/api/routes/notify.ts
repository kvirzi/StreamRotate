// Port of backend/src/routes/notify.ts. Same shared-secret check
// (x-webhook-secret === WEBHOOK_SECRET), same responses.
//
// Addition for pg_cron: billing-reminders and refresh-shows accept
// ?onlyAtEasternHour=N and skip (200 {ok:true, skipped:true}) unless it is
// hour N in America/New_York. Without the parameter they run immediately,
// exactly like the Express manual triggers.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';
import { notifyNewSignup } from '../lib/email.ts';
import { runBillingReminders, verifyUnsubscribeToken } from '../lib/reminders.ts';
import { refreshAllShowMeta } from '../lib/refreshShows.ts';
import { easternHour } from '../lib/easternTime.ts';

const router = new Hono<AppEnv>();

function authorized(c: any): boolean {
  const expected = c.var.deps.env('WEBHOOK_SECRET');
  return !!expected && c.req.header('x-webhook-secret') === expected;
}

function easternSkip(c: any): Response | null {
  const want = c.req.query('onlyAtEasternHour');
  if (want === undefined) return null;
  const now = easternHour();
  if (Number(want) === now) return null;
  return c.json({ ok: true, skipped: true, reason: `easternHour=${now}, want ${want}` });
}

const parseDays = (s: string) => s.split(',').map((d) => parseInt(d.trim(), 10)).filter((d) => Number.isFinite(d));

// POST /api/notify/signup — called by the notify-signup trigger on auth.users.
router.post('/signup', async (c) => {
  if (!authorized(c)) return c.json({ error: 'Unauthorized' }, 401);
  try {
    const body = c.var.body;
    const email = body?.record?.email || body?.email || 'unknown';
    await notifyNewSignup(c.var.deps.env, c.var.deps.fetch, email);
    return c.json({ ok: true });
  } catch (err) {
    console.error('Signup notification error:', err);
    return c.json({ error: 'Notification failed' }, 500);
  }
});

// POST /api/notify/billing-reminders[?days=3,1][&email=][&debug=1][&onlyAtEasternHour=9]
router.post('/billing-reminders', async (c) => {
  if (!authorized(c)) return c.json({ error: 'Unauthorized' }, 401);
  const skip = easternSkip(c);
  if (skip) return skip;
  // Express defaulted to 3 here; the scheduler used BILLING_REMINDER_DAYS.
  // pg_cron calls this route, so honour the env default too.
  const targetDays = parseDays(c.req.query('days') || c.var.deps.env('BILLING_REMINDER_DAYS') || '3');
  const onlyEmail = c.req.query('email') || undefined;
  const debug = c.req.query('debug') === '1';
  try {
    const stats = await runBillingReminders(c.var.deps, targetDays, onlyEmail, debug);
    console.log('[cron] billing reminders', JSON.stringify({ targetDays, onlyEmail: onlyEmail || null, usersEmailed: stats.usersEmailed, servicesMatched: stats.servicesMatched }));
    return c.json({ ok: true, targetDays, onlyEmail: onlyEmail || null, ...stats });
  } catch (err) {
    console.error('Billing reminder error:', err);
    return c.json({ error: 'Reminder run failed' }, 500);
  }
});

// POST /api/notify/refresh-shows[?debug=1][&onlyAtEasternHour=3]
router.post('/refresh-shows', async (c) => {
  if (!authorized(c)) return c.json({ error: 'Unauthorized' }, 401);
  const skip = easternSkip(c);
  if (skip) return skip;
  try {
    const stats = await refreshAllShowMeta(c.var.deps);
    console.log('[cron] show metadata refreshed', JSON.stringify(stats));
    if (c.req.query('debug') === '1') {
      const { data: shows } = await c.var.deps.supabaseAdmin
        .from('shows').select('title, status, tmdb_id, next_air_date, tv_status').order('title');
      return c.json({ ok: true, ...stats, shows });
    }
    return c.json({ ok: true, ...stats });
  } catch (err) {
    console.error('Show refresh error:', err);
    return c.json({ error: 'Refresh failed' }, 500);
  }
});

// POST /api/notify/cleanup-bots[?dots=3][&confirm=1] — dry run by default.
router.post('/cleanup-bots', async (c) => {
  if (!authorized(c)) return c.json({ error: 'Unauthorized' }, 401);
  const minDots = Math.max(1, parseInt(String(c.req.query('dots') || '3'), 10) || 3);
  const confirm = c.req.query('confirm') === '1';
  const countDots = (local: string) => (local.match(/\./g) || []).length;
  const admin = c.var.deps.supabaseAdmin;
  try {
    const candidates: { id: string; email: string; dots: number }[] = [];
    for (let page = 1; page < 1000; page++) {
      const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
      if (error) throw error;
      const users = data?.users || [];
      for (const u of users) {
        const email = (u.email || '').toLowerCase();
        const [local, domain] = email.split('@');
        if (!local || (domain !== 'gmail.com' && domain !== 'googlemail.com')) continue;
        const dots = countDots(local);
        if (dots >= minDots) candidates.push({ id: u.id, email, dots });
      }
      if (users.length < 200) break;
    }
    if (!candidates.length) return c.json({ ok: true, minDots, candidates: 0, toDelete: 0, deleted: 0 });

    const ids = candidates.map((x) => x.id);
    const active = new Set<string>();
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const [{ data: s }, { data: sv }] = await Promise.all([
        admin.from('shows').select('user_id').in('user_id', chunk),
        admin.from('services').select('user_id').in('user_id', chunk),
      ]);
      for (const r of (s || []) as any[]) active.add(r.user_id);
      for (const r of (sv || []) as any[]) active.add(r.user_id);
    }
    const toDelete = candidates.filter((x) => !active.has(x.id));
    let deleted = 0;
    if (confirm) {
      for (const x of toDelete) {
        const { error } = await admin.auth.admin.deleteUser(x.id);
        if (!error) deleted++;
      }
    }
    return c.json({
      ok: true, minDots, dryRun: !confirm,
      candidates: candidates.length, toDelete: toDelete.length, deleted,
      sample: toDelete.slice(0, 20).map((x) => ({ email: x.email, dots: x.dots })),
    });
  } catch (err) {
    console.error('Bot cleanup error:', err);
    return c.json({ error: 'Cleanup failed' }, 500);
  }
});

// Supabase serves Edge Function responses on *.supabase.co as text/plain
// (HTML is rewritten), so the unsubscribe page is plain text rather than the
// small HTML page Express returned. Same wording.
const UNSUB_OK = "StreamRotate\n\nYou've been unsubscribed from renewal reminder emails.\nYou can turn them back on anytime in the app's Reminders tab.\n";

// GET /api/notify/unsubscribe?u=<userId>&t=<token> — one-click opt-out.
router.get('/unsubscribe', async (c) => {
  const userId = c.req.query('u') || '';
  const token = c.req.query('t') || '';
  let ok: boolean;
  try {
    ok = Boolean(userId && token && verifyUnsubscribeToken(c.var.deps.env, userId, token));
  } catch (err) {
    console.error('Unsubscribe unavailable:', err);
    return c.text('Unsubscribe is temporarily unavailable. Please try again later or turn off reminders in the app.', 500);
  }
  if (!ok) return c.text('Invalid or expired unsubscribe link.', 400);
  try {
    await c.var.deps.supabaseAdmin.from('users').update({ email_reminders: false }).eq('id', userId);
  } catch (err) {
    console.error('Unsubscribe error:', err);
  }
  return c.text(UNSUB_OK);
});

export default router;
