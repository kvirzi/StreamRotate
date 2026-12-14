import { assertEquals, assert, assertMatch } from 'jsr:@std/assert@1';
import Stripe from 'stripe';
import { createApp } from '../api/app.ts';
import { makeDeps, auth, json, type Query } from './fakes.ts';

const WHSEC = 'whsec_test_secret';
const real = new Stripe('sk_test_dummy', { httpClient: Stripe.createFetchHttpClient() });
const BASE = 'http://localhost/api/stripe';

function subEvent(id: string, type: string, status: string, extra: Record<string, unknown> = {}) {
  return {
    id, type, object: 'event', api_version: '2025-02-24.acacia', created: 1765700000,
    data: { object: {
      id: 'sub_1', object: 'subscription', customer: 'cus_1', status,
      items: { data: [{ quantity: 1, price: { id: 'price_m', unit_amount: 299, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } } }] },
      ...extra,
    } },
  };
}

async function signed(payload: unknown) {
  const body = JSON.stringify(payload);
  const header = await real.webhooks.generateTestHeaderStringAsync({ payload: body, secret: WHSEC });
  return { body, headers: { 'stripe-signature': header, 'Content-Type': 'application/json' } };
}

// Stateful fakes: claimed event ids (a second insert is a 23505), the user's
// plan in the database (honours the .neq('plan', x) conditional update), and
// the customer's current subscriptions in Stripe.
function webhookDeps(opts: { failUsersUpdate?: boolean; plan?: string } = {}) {
  const claimed = new Set<string>();
  const sent: any[] = [];
  const db = { plan: opts.plan ?? 'free' };
  const stripeSubs: { id: string; status: string; items: any }[] = [];
  const fetchFake = (async (_u: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return new Response('{}'); }) as unknown as typeof fetch;
  const m = makeDeps({
    env: { STRIPE_WEBHOOK_SECRET: WHSEC, OWNER_EMAIL: 'owner@example.com', RESEND_API_KEY: 're' },
    fetch: fetchFake,
    answer: (q: Query) => {
      if (q.table === 'stripe_webhook_events' && q.ops[0][0] === 'insert') {
        const id = (q.ops[0][1][0] as any).event_id;
        if (claimed.has(id)) return { error: { message: 'duplicate key', code: '23505' } };
        claimed.add(id);
        return {};
      }
      if (q.table === 'stripe_webhook_events' && q.ops[0][0] === 'delete') {
        claimed.delete(q.ops[1][1][1] as string);
        return {};
      }
      if (q.table === 'users' && opts.failUsersUpdate) return { error: { message: 'db down' } };
      if (q.table === 'users' && q.ops[0][0] === 'update') {
        const next = (q.ops[0][1][0] as any).plan;
        if (db.plan === next) return { data: [] };
        db.plan = next;
        return { data: [{ id: 'user-1' }] };
      }
      return {};
    },
  });
  (m.deps as any).stripe = {
    webhooks: real.webhooks,
    customers: { retrieve: async () => ({ email: 'payer@example.com' }) },
    subscriptions: { list: async () => ({ data: stripeSubs, has_more: false }) },
  };
  const setStripe = (status: string | null) => {
    stripeSubs.length = 0;
    if (status) stripeSubs.push({ id: 'sub_1', status, items: subEvent('x', 'x', status).data.object.items });
  };
  return { ...m, claimed, sent, db, setStripe };
}

const planUpdates = (log: Query[]) => log.filter((q) => q.table === 'users' && q.ops[0][0] === 'update').map((q) => [q.ops[0][1][0], q.ops[1][1]]);

Deno.test('webhook: rejects missing or bad signatures with 400 and touches nothing', async () => {
  const m = webhookDeps();
  const app = createApp(m.deps);
  const { body, headers } = await signed(subEvent('evt_1', 'customer.subscription.created', 'active'));
  for (const h of [{ 'Content-Type': 'application/json' }, { ...headers, 'stripe-signature': 't=1,v1=deadbeef' }]) {
    const r = await app.request(`${BASE}/webhook`, { method: 'POST', headers: h, body });
    assertEquals(r.status, 400);
    assertEquals(await r.json(), { error: 'Invalid webhook signature' });
  }
  // tampered body with a valid header for the original body
  const r = await app.request(`${BASE}/webhook`, { method: 'POST', headers, body: body.replace('"active"', '"trialing"') });
  assertEquals(r.status, 400);
  assertEquals(m.log.length, 0);
});

Deno.test('webhook: subscription.created active -> pro + one owner email with real price', async () => {
  const m = webhookDeps();
  m.setStripe('active');
  const { body, headers } = await signed(subEvent('evt_c', 'customer.subscription.created', 'active'));
  const r = await createApp(m.deps).request(`${BASE}/webhook`, { method: 'POST', headers, body });
  assertEquals(await r.json(), { received: true });
  assertEquals(planUpdates(m.log), [[{ plan: 'pro' }, ['stripe_customer_id', 'cus_1']]]);
  assertEquals(m.db.plan, 'pro');
  assertEquals(m.sent.length, 1);
  assertEquals(m.sent[0].to, 'owner@example.com');
  assertMatch(m.sent[0].html, /payer@example\.com.*Monthly Pro.*\$2\.99\/month/s);
});

Deno.test('webhook: the same event delivered twice is processed once (idempotency)', async () => {
  const m = webhookDeps();
  m.setStripe('active');
  const app = createApp(m.deps);
  const ev = await signed(subEvent('evt_dup', 'customer.subscription.created', 'active'));
  const first = await app.request(`${BASE}/webhook`, { method: 'POST', headers: ev.headers, body: ev.body });
  const second = await app.request(`${BASE}/webhook`, { method: 'POST', headers: ev.headers, body: ev.body });
  assertEquals(await first.json(), { received: true });
  assertEquals(await second.json(), { received: true, duplicate: true });
  assertEquals(planUpdates(m.log).length, 1);
  assertEquals(m.sent.length, 1); // no second payment email
});

Deno.test('webhook: plan follows the CURRENT Stripe state, whatever the event says', async () => {
  const m = webhookDeps({ plan: 'pro' });
  const app = createApp(m.deps);
  const send = async (id: string, type: string, payloadStatus: string, stripeNow: string | null) => {
    m.setStripe(stripeNow);
    const { body, headers } = await signed(subEvent(id, type, payloadStatus));
    assertEquals((await app.request(`${BASE}/webhook`, { method: 'POST', headers, body })).status, 200);
    return m.db.plan;
  };
  assertEquals(await send('e1', 'customer.subscription.updated', 'past_due', 'past_due'), 'free');
  assertEquals(await send('e2', 'customer.subscription.updated', 'active', 'active'), 'pro');
  assertEquals(await send('e3', 'customer.subscription.deleted', 'canceled', 'canceled'), 'free');
  assertEquals(await send('e4', 'customer.subscription.deleted', 'canceled', null), 'free');
  // reactivation after a cancel is a new payment -> one email
  assertEquals(m.sent.length, 1);
});

Deno.test('webhook: out-of-order delivery (staging repro) still ends on pro, one email', async () => {
  // What Stripe really did on 2026-12-14: `updated` (active) arrived before
  // `created` (incomplete). Stripe's current state is active throughout.
  const m = webhookDeps();
  m.setStripe('active');
  const app = createApp(m.deps);
  for (const [id, type, status] of [['evt_u', 'customer.subscription.updated', 'active'], ['evt_c', 'customer.subscription.created', 'incomplete']]) {
    const { body, headers } = await signed(subEvent(id, type, status));
    assertEquals((await app.request(`${BASE}/webhook`, { method: 'POST', headers, body })).status, 200);
  }
  assertEquals(m.db.plan, 'pro'); // the Express logic would have ended on 'free'
  assertEquals(m.sent.length, 1);
  assertMatch(m.sent[0].html, /Monthly Pro.*\$2\.99\/month/s);
});

Deno.test('webhook: unhandled event types are acknowledged and recorded', async () => {
  const m = webhookDeps();
  const { body, headers } = await signed({ ...subEvent('evt_x', 'invoice.paid', 'active') });
  assertEquals(await (await createApp(m.deps).request(`${BASE}/webhook`, { method: 'POST', headers, body })).json(), { received: true });
  assert(m.claimed.has('evt_x'));
  assertEquals(planUpdates(m.log).length, 0);
});

Deno.test('webhook: processing failure -> 500 and the claim is released so Stripe can retry', async () => {
  const m = webhookDeps({ failUsersUpdate: true });
  const { body, headers } = await signed(subEvent('evt_f', 'customer.subscription.updated', 'active'));
  const r = await createApp(m.deps).request(`${BASE}/webhook`, { method: 'POST', headers, body });
  assertEquals(r.status, 500);
  assertEquals(m.claimed.has('evt_f'), false);
});

Deno.test('checkout and portal: auth, customer creation, URLs and errors match Express', async () => {
  const calls: any[] = [];
  const stripeFake = {
    customers: { create: async (p: any) => { calls.push(['customer', p]); return { id: 'cus_new' }; } },
    checkout: { sessions: { create: async (p: any) => { calls.push(['checkout', p]); return { url: 'https://checkout.stripe.test/s' }; } } },
    billingPortal: { sessions: { create: async (p: any) => { calls.push(['portal', p]); return { url: 'https://billing.stripe.test/p' }; } } },
  };
  let customer: string | null = null;
  const m = makeDeps({
    env: { FRONTEND_URL: 'https://streamrotate.com', STRIPE_PRO_MONTHLY_PRICE_ID: 'price_m', STRIPE_PRO_ANNUAL_PRICE_ID: 'price_a' },
    answer: (q) => {
      if (q.table === 'users' && q.ops[0][0] === 'update') { customer = (q.ops[0][1][0] as any).stripe_customer_id; return {}; }
      if (q.table === 'users') return { data: { stripe_customer_id: customer, email: 'u1@example.com' } };
      return {};
    },
  });
  (m.deps as any).stripe = stripeFake;
  const app = createApp(m.deps);

  assertEquals((await app.request(`${BASE}/checkout`, { method: 'POST', ...json({ plan: 'annual' }, { Authorization: '' }) })).status, 401);
  assertEquals((await app.request(`${BASE}/portal`)).status, 401);
  assertEquals(await (await app.request(`${BASE}/portal`, { headers: auth })).json(), { error: 'No billing account found' });

  const co = await app.request(`${BASE}/checkout`, { method: 'POST', ...json({ plan: 'annual' }) });
  assertEquals(await co.json(), { url: 'https://checkout.stripe.test/s' });
  assertEquals(calls[0], ['customer', { email: 'u1@example.com', metadata: { supabase_user_id: 'user-1' } }]);
  assertEquals(calls[1][1], {
    customer: 'cus_new', payment_method_types: ['card'], line_items: [{ price: 'price_a', quantity: 1 }], mode: 'subscription',
    success_url: 'https://streamrotate.com/app?upgraded=true', cancel_url: 'https://streamrotate.com/app',
  });

  await app.request(`${BASE}/checkout`, { method: 'POST', ...json({ plan: 'monthly' }) });
  assertEquals(calls.filter((c) => c[0] === 'customer').length, 1); // existing customer reused
  assertEquals(calls.at(-1)[1].line_items[0].price, 'price_m');

  assertEquals(await (await app.request(`${BASE}/portal`, { headers: auth })).json(), { url: 'https://billing.stripe.test/p' });
  assertEquals(calls.at(-1), ['portal', { customer: 'cus_new', return_url: 'https://streamrotate.com/app' }]);

  (m.deps as any).stripe = null;
  const noKey = await app.request(`${BASE}/checkout`, { method: 'POST', ...json({}) });
  assertEquals(noKey.status, 500);
  assertEquals(await noKey.json(), { error: 'Failed to create checkout session' });
});
