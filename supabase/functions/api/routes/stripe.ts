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
// - The owner's payment email shows the real plan/amount from Stripe's price
//   (PR #2 behavior) instead of hardcoded strings.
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
      case 'customer.subscription.updated': {
        const subscription = event.data.object as Stripe.Subscription;
        const customerId = subscription.customer as string;
        const isActive = subscription.status === 'active' || subscription.status === 'trialing';
        const { error } = await supabaseAdmin.from('users')
          .update({ plan: isActive ? 'pro' : 'free' }).eq('stripe_customer_id', customerId);
        if (error) throw error;

        if (event.type === 'customer.subscription.created' && isActive) {
          try {
            const customer = await stripe!.customers.retrieve(customerId) as Stripe.Customer;
            const item = subscription.items.data[0];
            await notifyNewPayment(env, c.var.deps.fetch, customer.email || 'unknown',
              planLabel(item?.price), formatStripePrice(item?.price, item?.quantity ?? 1));
          } catch { /* best-effort, as before */ }
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const subscription = event.data.object as Stripe.Subscription;
        const { error } = await supabaseAdmin.from('users')
          .update({ plan: 'free' }).eq('stripe_customer_id', subscription.customer as string);
        if (error) throw error;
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
