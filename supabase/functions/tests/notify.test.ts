import { assertEquals, assert, assertMatch } from 'jsr:@std/assert@1';
import { FakeTime } from 'jsr:@std/testing@1/time';
import { createApp } from '../api/app.ts';
import { buildBillingReminderEmail } from '../api/lib/email.ts';
import { unsubscribeToken, daysUntilBilling } from '../api/lib/reminders.ts';
import { catalogCancelUrl, catalogSignupUrl } from '../api/lib/serviceCatalog.ts';
import { easternHour } from '../api/lib/easternTime.ts';
import { makeDeps } from './fakes.ts';

const fixture = JSON.parse(await Deno.readTextFile(new URL('./parity-fixture.json', import.meta.url)));
const BASE = 'http://localhost/api/notify';
const SECRET = 'test-webhook-secret';
const hdr = (extra: Record<string, string> = {}) => ({ 'x-webhook-secret': SECRET, 'Content-Type': 'application/json', ...extra });

// ---- parity with the original Express code -------------------------------

Deno.test('parity: billing reminder email HTML/subject identical to Express', () => {
  for (const { input, output } of fixture.emails) {
    assertEquals(buildBillingReminderEmail(input.items, input.nextUp, input.unsub), output);
  }
});

Deno.test('parity: unsubscribe tokens identical (old email links keep working)', () => {
  const env = (n: string) => (n === 'WEBHOOK_SECRET' ? 'parity-test-secret' : undefined);
  for (const { userId, token } of fixture.tokens) assertEquals(unsubscribeToken(env, userId), token);
});

Deno.test('parity: daysUntilBilling and service catalog', () => {
  for (const { billingDate, today, result } of fixture.days) assertEquals(daysUntilBilling(billingDate, new Date(today)), result);
  for (const { name, cancel, signup } of fixture.catalog) {
    assertEquals(catalogCancelUrl(name), cancel);
    assertEquals(catalogSignupUrl(name), signup);
  }
});

// ---- US Eastern guard ------------------------------------------------------

Deno.test('easternHour follows daylight saving', () => {
  assertEquals(easternHour(new Date('2026-07-15T13:00:00Z')), 9); // EDT, UTC-4
  assertEquals(easternHour(new Date('2026-07-15T14:00:00Z')), 10);
  assertEquals(easternHour(new Date('2026-12-15T14:00:00Z')), 9); // EST, UTC-5
  assertEquals(easternHour(new Date('2026-12-15T13:00:00Z')), 8);
  assertEquals(easternHour(new Date('2026-12-15T08:00:00Z')), 3);
  assertEquals(easternHour(new Date('2026-07-15T07:00:00Z')), 3);
});

Deno.test('cron guard: runs only at the requested Eastern hour', async () => {
  const time = new FakeTime(new Date('2026-12-15T13:00:00Z')); // 8am EST
  try {
    const m = makeDeps({ env: { WEBHOOK_SECRET: SECRET } });
    const app = createApp(m.deps);
    const skipped = await (await app.request(`${BASE}/billing-reminders?onlyAtEasternHour=9`, { method: 'POST', headers: hdr() })).json();
    assertEquals(skipped.skipped, true);
    assertEquals(m.log.length, 0); // no DB work at all
    time.tick(60 * 60 * 1000); // 14:00Z = 9am EST
    const ran = await (await app.request(`${BASE}/billing-reminders?onlyAtEasternHour=9`, { method: 'POST', headers: hdr() })).json();
    assertEquals(ran.ok, true);
    assertEquals(ran.skipped, undefined);
    assert(m.log.some((q) => q.table === 'services'));
  } finally {
    time.restore();
  }
});

// ---- auth --------------------------------------------------------------------

Deno.test('notify routes: 401 without the right secret, or when WEBHOOK_SECRET is unset', async () => {
  for (const env of [{ WEBHOOK_SECRET: SECRET }, {}] as Record<string, string>[]) {
    const app = createApp(makeDeps({ env }).deps);
    for (const p of ['/signup', '/billing-reminders', '/refresh-shows', '/cleanup-bots']) {
      for (const headers of [{}, { 'x-webhook-secret': 'wrong' }] as Record<string, string>[]) {
        const r = await app.request(`${BASE}${p}`, { method: 'POST', headers });
        assertEquals(r.status, 401, p);
        assertEquals(await r.json(), { error: 'Unauthorized' });
      }
    }
  }
});

// ---- signup + email transport ---------------------------------------------

Deno.test('signup: emails OWNER_EMAIL via Resend with the record email', async () => {
  const sent: any[] = [];
  const fetchFake = (async (url: string, init?: RequestInit) => {
    sent.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return new Response('{"id":"x"}', { status: 200 });
  }) as unknown as typeof fetch;
  const app = createApp(makeDeps({ env: { WEBHOOK_SECRET: SECRET, OWNER_EMAIL: 'owner@example.com', RESEND_API_KEY: 're_test' }, fetch: fetchFake }).deps);
  const r = await app.request(`${BASE}/signup`, { method: 'POST', headers: hdr(), body: JSON.stringify({ record: { email: 'new@user.com' } }) });
  assertEquals(await r.json(), { ok: true });
  assertEquals(sent.length, 1);
  assertEquals(sent[0].url, 'https://api.resend.com/emails');
  assertEquals(sent[0].headers.get('authorization'), 'Bearer re_test');
  assertEquals(sent[0].body.to, 'owner@example.com');
  assertEquals(sent[0].body.from, 'StreamRotate <notifications@streamrotate.com>');
  assertMatch(sent[0].body.html, /new@user\.com/);
});

Deno.test('EMAIL_DRY_RUN=true logs and never calls Resend', async () => {
  let called = false;
  const fetchFake = (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch;
  const app = createApp(makeDeps({ env: { WEBHOOK_SECRET: SECRET, OWNER_EMAIL: 'o@x.com', RESEND_API_KEY: 're', EMAIL_DRY_RUN: 'true' }, fetch: fetchFake }).deps);
  const r = await app.request(`${BASE}/signup`, { method: 'POST', headers: hdr(), body: '{"record":{"email":"a@b.c"}}' });
  assertEquals(r.status, 200);
  assertEquals(called, false);
});

// ---- billing reminders end to end (fakes) ---------------------------------

Deno.test('billing reminders: picks renewing services, skips opted-out, sends the Express template', async () => {
  const today = new Date();
  const inDays = (n: number) => new Date(today.getTime() + n * 864e5).getDate();
  const services = [
    { user_id: 'u1', name: 'Netflix', cost_monthly: 15.49, billing_date: inDays(3), cancel_url: null, users: { email: 'u1@x.com', email_reminders: true } },
    { user_id: 'u2', name: 'Hulu', cost_monthly: 7.99, billing_date: inDays(3), cancel_url: null, users: { email: 'u2@x.com', email_reminders: false } },
    { user_id: 'u3', name: 'Max', cost_monthly: 9.99, billing_date: inDays(10), cancel_url: null, users: { email: 'u3@x.com', email_reminders: true } },
  ];
  const sent: any[] = [];
  const fetchFake = (async (_u: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}'); }) as unknown as typeof fetch;
  const m = makeDeps({
    env: { WEBHOOK_SECRET: SECRET, RESEND_API_KEY: 're', PUBLIC_API_URL: 'https://api.example.test/functions/v1' },
    fetch: fetchFake,
    answer: (q) => {
      const sel = String(q.ops.find((o) => o[0] === 'select')?.[1][0] ?? '');
      if (q.table === 'services' && sel.startsWith('user_id, name')) return { data: services };
      if (q.table === 'services') return { data: [{ id: 's-netflix', user_id: 'u1', name: 'Netflix', active: true, is_free: false }, { id: 's-peacock', user_id: 'u1', name: 'Peacock', active: false, is_free: false }] };
      if (q.table === 'shows') return { data: [{ user_id: 'u1', service_id: 's-peacock', title: 'Poker Face', status: 'queued' }] };
      return { data: [] };
    },
  });
  const r = await createApp(m.deps).request(`${BASE}/billing-reminders?days=3`, { method: 'POST', headers: hdr() });
  const body = await r.json();
  assertEquals(body.usersEmailed, 1);
  assertEquals(body.servicesMatched, 1);
  assertEquals(sent.length, 1);
  assertEquals(sent[0].to, 'u1@x.com');
  assertEquals(sent[0].subject, '⏰ Netflix renews in 3 days');
  assertMatch(sent[0].html, /https:\/\/www\.netflix\.com\/cancelplan/); // catalog fallback
  assertMatch(sent[0].html, /Reactivate Peacock/); // next-up picks the inactive service with a backlog
  assertMatch(sent[0].html, /https:\/\/api\.example\.test\/functions\/v1\/api\/notify\/unsubscribe\?u=u1&amp;t=[0-9a-f]{32}/);
});

Deno.test('billing reminders: 500 before any DB work when WEBHOOK_SECRET would be missing for links', async () => {
  // authorized() needs the secret, so simulate a run where it disappears mid-way: call the lib directly.
  const { runBillingReminders } = await import('../api/lib/reminders.ts');
  const m = makeDeps({ env: {} });
  let threw = false;
  try { await runBillingReminders(m.deps, [3]); } catch (e) { threw = /WEBHOOK_SECRET is not set/.test(String(e)); }
  assert(threw);
  assertEquals(m.log.length, 0);
});

// ---- unsubscribe -------------------------------------------------------------

Deno.test('unsubscribe: valid token flips email_reminders off; bad token 400; no secret 500', async () => {
  const env = { WEBHOOK_SECRET: SECRET };
  const m = makeDeps({ env });
  const app = createApp(m.deps);
  const t = unsubscribeToken((n) => (env as any)[n], 'user-9');
  const ok = await app.request(`${BASE}/unsubscribe?u=user-9&t=${t}`);
  assertEquals(ok.status, 200);
  assertMatch(await ok.text(), /unsubscribed from renewal reminder emails/);
  const upd = m.log.find((q) => q.table === 'users')!;
  assertEquals(upd.ops, [['update', [{ email_reminders: false }]], ['eq', ['id', 'user-9']]]);

  assertEquals((await app.request(`${BASE}/unsubscribe?u=user-9&t=${'0'.repeat(32)}`)).status, 400);
  assertEquals((await app.request(`${BASE}/unsubscribe?u=user-9`)).status, 400);
  assertEquals((await createApp(makeDeps({ env: {} }).deps).request(`${BASE}/unsubscribe?u=user-9&t=${t}`)).status, 500);
});

// ---- refresh shows -----------------------------------------------------------

Deno.test('refresh-shows: updates changed metadata and syncs latest season', async () => {
  const fetchFake = (async (url: string) => {
    if (url.includes('/season/')) return new Response(JSON.stringify({ episodes: [{ episode_number: 1, name: 'E1', air_date: '2026-01-01' }] }));
    return new Response(JSON.stringify({ next_episode_to_air: { air_date: '2026-12-24' }, status: 'Returning Series', number_of_seasons: 2 }));
  }) as unknown as typeof fetch;
  const m = makeDeps({
    env: { WEBHOOK_SECRET: SECRET, TMDB_API_KEY: 't' }, fetch: fetchFake,
    answer: (q) => (q.table === 'shows' && q.ops[0]?.[0] === 'select'
      ? { data: [{ id: 'sh1', tmdb_id: 42, next_air_date: null, tv_status: 'Returning Series', total_seasons: 1 }] }
      : { data: [] }),
  });
  const r = await createApp(m.deps).request(`${BASE}/refresh-shows`, { method: 'POST', headers: hdr() });
  assertEquals(await r.json(), { ok: true, checked: 1, updated: 1 });
  const upd = m.log.find((q) => q.table === 'shows' && q.ops[0]?.[0] === 'update')!;
  assertEquals(upd.ops[0][1][0], { next_air_date: '2026-12-24', tv_status: 'Returning Series', total_seasons: 2 });
  assert(m.log.some((q) => q.table === 'episodes' && q.ops[0]?.[0] === 'insert'));
});
