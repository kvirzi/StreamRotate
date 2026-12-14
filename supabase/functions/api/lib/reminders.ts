// Port of backend/src/lib/reminders.ts (including the PR #1 change: no
// fallback HMAC key, fail loudly when WEBHOOK_SECRET is unset). Token format
// is byte-for-byte identical, so unsubscribe links signed by the Express
// backend keep verifying here as long as WEBHOOK_SECRET is the same value.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import type { Deps, Env } from './deps.ts';
import { sendBillingReminder, BillingReminderItem, NextUp } from './email.ts';
import { catalogCancelUrl, catalogSignupUrl } from './serviceCatalog.ts';

const baseUrl = (env: Env) => env('PUBLIC_API_URL') || env('FRONTEND_URL') || 'https://streamrotate.com';

// Days until the next occurrence of a day-of-month billing date (mirrors the
// frontend getDaysUntilBilling). Uses the runtime clock, which is UTC here,
// as it was on Railway.
export function daysUntilBilling(billingDate: number | null, today = new Date()): number | null {
  if (!billingDate) return null;
  const next = new Date(today.getFullYear(), today.getMonth(), billingDate);
  if (next <= today) next.setMonth(next.getMonth() + 1);
  return Math.ceil((next.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}

function unsubscribeSecret(env: Env): string {
  const secret = env('WEBHOOK_SECRET');
  if (!secret) throw new Error('WEBHOOK_SECRET is not set; refusing to sign or verify unsubscribe tokens');
  return secret;
}

export function unsubscribeToken(env: Env, userId: string): string {
  return createHmac('sha256', unsubscribeSecret(env)).update(userId).digest('hex').slice(0, 32);
}

export function verifyUnsubscribeToken(env: Env, userId: string, token: string): boolean {
  const expected = unsubscribeToken(env, userId);
  return expected.length === token.length && timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}

function unsubscribeUrl(env: Env, userId: string): string {
  return `${baseUrl(env)}/api/notify/unsubscribe?u=${userId}&t=${unsubscribeToken(env, userId)}`;
}

/**
 * Email every user whose active paid subscriptions renew in one of
 * `targetDays` (unless they opted out). Shared by pg_cron and the manual
 * endpoint. Logic identical to the Express version.
 */
export async function runBillingReminders(deps: Deps, targetDays: number[], onlyEmail?: string, debug = false): Promise<{
  usersEmailed: number;
  servicesMatched: number;
  debug?: any;
}> {
  const { env, supabaseAdmin } = deps;
  unsubscribeSecret(env); // fail before doing any work

  const { data: services, error } = await supabaseAdmin
    .from('services')
    .select('user_id, name, cost_monthly, billing_date, cancel_url, users!inner(email, email_reminders)')
    .eq('active', true)
    .eq('is_free', false)
    .not('billing_date', 'is', null);
  if (error) throw error;

  const byUser = new Map<string, { email: string; items: BillingReminderItem[] }>();
  for (const s of ((services || []) as any[])) {
    const days = daysUntilBilling(s.billing_date);
    if (days === null || !targetDays.includes(days)) continue;
    const user = Array.isArray(s.users) ? s.users[0] : s.users;
    if (!user || user.email_reminders === false || !user.email) continue;
    if (onlyEmail && user.email.toLowerCase() !== onlyEmail.toLowerCase()) continue;

    const renewal = new Date();
    renewal.setDate(renewal.getDate() + days);
    const renewalLabel = renewal.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    const item: BillingReminderItem = {
      name: s.name,
      cost_monthly: s.cost_monthly,
      days,
      renewalLabel,
      cancel_url: s.cancel_url || catalogCancelUrl(s.name),
    };
    const entry = byUser.get(s.user_id) || { email: user.email as string, items: [] as BillingReminderItem[] };
    entry.items.push(item);
    byUser.set(s.user_id, entry);
  }

  if (!byUser.size) return { usersEmailed: 0, servicesMatched: 0 };

  const userIds = [...byUser.keys()];
  const [{ data: allServices }, { data: allShows }] = await Promise.all([
    supabaseAdmin.from('services').select('id, user_id, name, active, is_free').in('user_id', userIds),
    supabaseAdmin.from('shows').select('user_id, service_id, title, status, episodes_remaining').in('user_id', userIds).neq('status', 'done'),
  ]);

  const showsByService = new Map<string, { title: string; status: string }[]>();
  for (const row of (allShows || []) as any[]) {
    if (!row.service_id) continue;
    const list = showsByService.get(row.service_id) || [];
    list.push({ title: row.title, status: row.status });
    showsByService.set(row.service_id, list);
  }
  const servicesByUser = new Map<string, any[]>();
  for (const svc of (allServices || []) as any[]) {
    const list = servicesByUser.get(svc.user_id) || [];
    list.push(svc);
    servicesByUser.set(svc.user_id, list);
  }

  function pickNextUp(userId: string, renewingNames: Set<string>): NextUp | null {
    const svcs = servicesByUser.get(userId) || [];
    let best: { name: string; count: number; inactive: boolean; shows: { title: string; status: string }[] } | null = null;
    for (const svc of svcs) {
      if (renewingNames.has(svc.name.toLowerCase())) continue;
      const svcShows = showsByService.get(svc.id) || [];
      if (!svcShows.length) continue;
      const inactive = !svc.active;
      const better = !best || svcShows.length > best.count ||
        (svcShows.length === best.count && inactive && !best.inactive);
      if (better) best = { name: svc.name, count: svcShows.length, inactive, shows: svcShows };
    }
    if (!best) return null;
    const ordered = [...best.shows].sort((a, b) =>
      (a.status === 'watching' ? 0 : 1) - (b.status === 'watching' ? 0 : 1));
    return {
      serviceName: best.name,
      signupUrl: catalogSignupUrl(best.name),
      shows: ordered.slice(0, 3).map((s) => s.title),
      active: !best.inactive,
    };
  }

  let emailed = 0;
  let matched = 0;
  const debugInfo: any[] = [];
  for (const [userId, { email, items }] of byUser) {
    matched += items.length;
    const renewingNames = new Set(items.map((i) => i.name.toLowerCase()));
    const nextUp = pickNextUp(userId, renewingNames);
    if (debug) {
      debugInfo.push({
        email,
        renewing: [...renewingNames],
        services: (servicesByUser.get(userId) || []).map((svc: any) => ({
          name: svc.name, active: svc.active, is_free: svc.is_free,
          nonDoneShows: (showsByService.get(svc.id) || []).length,
        })),
        chosenNextUp: nextUp,
        nonDoneShows: ((allShows || []) as any[])
          .filter((sh) => sh.user_id === userId)
          .map((sh) => ({ title: sh.title, service_id: sh.service_id, status: sh.status })),
      });
    }
    if (!debug) {
      await sendBillingReminder(env, deps.fetch, email, items, nextUp, unsubscribeUrl(env, userId));
      emailed++;
    }
  }
  return { usersEmailed: emailed, servicesMatched: matched, ...(debug ? { debug: debugInfo } : {}) };
}
