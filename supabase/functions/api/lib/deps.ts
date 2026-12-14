import { createClient, SupabaseClient } from '@supabase/supabase-js';
import Anthropic from '@anthropic-ai/sdk';
import Stripe from 'stripe';

export type Env = (name: string) => string | undefined;

// Everything the routes touch from the outside world, injected so tests can
// substitute fakes.
export interface Deps {
  env: Env;
  supabaseAdmin: SupabaseClient;
  userClient: (accessToken: string) => SupabaseClient;
  anthropic: Pick<Anthropic, 'messages'>;
  stripe: Stripe | null;
  fetch: typeof fetch;
}

export function realDeps(): Deps {
  const env: Env = (name) => Deno.env.get(name) || undefined;
  const url = env('SUPABASE_URL')!;
  const anonKey = env('SUPABASE_ANON_KEY')!;
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY')!;

  // Same options as backend/src/lib/supabase.ts.
  const noSession = { autoRefreshToken: false, persistSession: false };
  const supabaseAdmin = createClient(url, serviceKey, { auth: noSession });
  const userClient = (token: string) =>
    createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: noSession,
    });

  // Same settings as backend/src/routes/suggestions.ts.
  const anthropic = new Anthropic({
    apiKey: env('ANTHROPIC_API_KEY'),
    timeout: 25000,
    maxRetries: 1,
  });

  // Same API version as the Express backend. Null when unset, so account
  // deletion reports a clear error for Stripe customers instead of crashing.
  const stripeKey = env('STRIPE_SECRET_KEY');
  const stripe = stripeKey
    ? new Stripe(stripeKey, {
        apiVersion: '2025-02-24.acacia',
        httpClient: Stripe.createFetchHttpClient(),
      })
    : null;

  return { env, supabaseAdmin, userClient, anthropic, stripe, fetch: globalThis.fetch.bind(globalThis) };
}
