// Port of backend/src/routes/stripe.ts: checkout, billing portal, webhook.
//
// Webhook differences from Express (improvements, same database effects):
// - Signature is verified on the raw body with Web Crypto
//   (constructEventAsync + SubtleCryptoProvider), the Deno/Edge equivalent of
//   express.raw + constructEvent.
// - Idempotency: every event id is recorded in public.stripe_webhook_events
//   before processing. A repeated delivery returns 200 {duplicate:true} and
//   changes nothing (no second plan update, no second payment email). If
//   processing fails, the record is removed so Stripe's retry runs it again.
// - Order-safe: the plan comes from the customer's current subscriptions in
//   Stripe, not the (possibly stale) status inside the event. Fixes a race in
//   the Express version that could leave a paying user on 'free'.
// - The owner's payment email is sent once, when the plan flips to 'pro',
//   with the real plan/amount from Stripe's price (PR #2 behavior).
import { Hono } from 'hono';
import Stripe from 'stripe';
import type { AppEnv } from '../lib/types.ts';
import { notifyNewPayment } from '../lib/email.ts';
import { formatStripePrice, planLabel } from '../lib/priceFormat.ts';

const router = new Hono<AppEnv>();
const cryptoProvider = Stripe.createSubtleCryptoProvider();

// POST /api/stripe/checkout  { plan: 'monthly' | 'annual' }   (auth required)
router.post('/checkout', async (c) => {
  const { env, stripe, supabaseAdmin } = c.var.deps;
  const { plan } = c.var.body;
  const priceId = plan === 'annual' ? env('STRIPE_PRO_ANNUAL_PRICE_ID') : env('STRIPE_PRO_MONTHLY_PRICE_ID');
  const userId = c.var.userId;
  try {
    if (!stripe) throw new Error('STRIPE_SECRET_KEY is not set');
    const { data: userData } = await supabaseAdmin
      .from('users').select('stripe_customer_id, email').eq('id', userId).single();
    let customerId = userData?.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: c.var.userEmail!,
        metadata: { supabase_user_id: userId },
      });
      customerId = customer.id;
      await supabaseAdmin.from('users').update({ stripe_customer_id: customerId }).eq('id', userId);
    }
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'subscription',
      success_url: `${env('FRONTEND_URL')}/app?upgraded=true`,
      cancel_url: `${env('FRONTEND_URL')}/app`,
    });
    return c.json({ url: session.url });
  } catch (err) {
    console.error('Stripe checkout error:', err);
    return c.json({ error: 'Failed to create checkout session' }, 500);
  }
});

// GET /api/stripe/portal   (auth required)
router.get('/portal', async (c) => {
  const { env, stripe, supabaseAdmin } = c.var.deps;
  try {
    const { data: userData } = await supabaseAdmin
      .from('users').select('stripe_customer_id').eq('id', c.var.userId).single();
    if (!userData?.stripe_customer_id) return c.json({ error: 'No billing account found' }, 404);
    if (!stripe) throw new Error('STRIPE_SECRET_KEY is not set');
    const session = await stripe.billingPortal.sessions.create({
      customer: userData.stripe_customer_id,
      return_url: `${env('FRONTEND_URL')}/app`,
    });
    return c.json({ url: session.url });
  } catch (err) {
    console.error('Stripe portal error:', err);
    return c.json({ error: 'Failed to create portal session' }, 500);
  }
});

// POST /api/stripe/webhook   (Stripe signature, no user auth)
router.post('/webhook', async (c) => {
  const { env, stripe, supabaseAdmin } = c.var.deps;
  const sig = c.req.header('stripe-signature');
  const rawBody = await c.req.text(); // exact bytes Stripe signed

  let event: Stripe.Event;
  try {
    const secret = env('STRIPE_WEBHOOK_SECRET');
    if (!stripe || !secret || !sig) throw new Error('missing Stripe config or stripe-signature header');
    event = await stripe.webhooks.constructEventAsync(rawBody, sig, secret, undefined, cryptoProvider);
  } catch (err) {
    console.error('Webhook signature verification failed:', (err as Error)?.message || err);
    return c.json({ error: 'Invalid webhook signature' }, 400);
  }

  // Idempotency: claim the event id; a second delivery hits the primary key.
  const { error: claimError } = await supabaseAdmin
    .from('stripe_webhook_events').insert({ event_id: event.id, type: event.type });
  if (claimError) {
    if (claimError.code === '23505') {
      console.log(`STRIPE_WEBHOOK_DUPLICATE id=${event.id} type=${event.type}`);
      return c.json({ received: true, duplicate: true });
    }
    console.error('Webhook processing error (claim):', claimError.message);
    return c.json({ error: 'Webhook processing failed' }, 500);
  }

  try {
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        // Stripe does not deliver events in order (staging test, 2026-12-14:
        // `updated` (active) arrived 2.7s before `created` (incomplete), and
        // trusting the payload left a paying user on 'free' -- a bug the
        // Express version has too). So ignore the status in the event and
        // ask Stripe for the customer's CURRENT subscriptions: Pro if any is
        // active or trialing. Any arrival order converges to the truth.
        const customerId = (event.data.object as Stripe.Subscription).customer as string;
        const subs = await stripe!.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
        const live = subs.data.find((s) => s.status === 'active' || s.status === 'trialing');
        const plan = live ? 'pro' : 'free';

        // Conditional update: only the event that actually flips the plan
        // gets a row back, so the owner's payment email is sent exactly once.
        const { data: flipped, error } = await supabaseAdmin.from('users')
          .update({ plan }).eq('stripe_customer_id', customerId).neq('plan', plan).select('id');
        if (error) throw error;
        console.log(`STRIPE_PLAN customer=${customerId} plan=${plan} changed=${(flipped || []).length > 0}`);

        if (plan === 'pro' && (flipped || []).length > 0) {
          try {
            const customer = await stripe!.customers.retrieve(customerId) as Stripe.Customer;
            const item = live!.items.data[0];
            await notifyNewPayment(env, c.var.deps.fetch, customer.email || 'unknown',
              planLabel(item?.price), formatStripePrice(item?.price, item?.quantity ?? 1));
          } catch { /* best-effort, as before */ }
        }
        break;
      }
    }
    console.log(`STRIPE_WEBHOOK_OK id=${event.id} type=${event.type}`);
    return c.json({ received: true });
  } catch (err) {
    console.error('Webhook processing error:', err);
    // Release the claim so Stripe's automatic retry processes it again.
    await supabaseAdmin.from('stripe_webhook_events').delete().eq('event_id', event.id);
    return c.json({ error: 'Webhook processing failed' }, 500);
  }
});

export default router;
