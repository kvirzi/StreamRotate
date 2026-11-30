// Copied unchanged from backend/src/lib/accountDeletion.ts (tested there and in
// supabase/functions/tests). Keep the two in sync until Railway is retired.
// Account deletion, kept free of module-level clients so it can be unit tested
// with fakes (see backend/test/accountDeletion.test.ts).
//
// Order matters:
//   1. Cancel every live Stripe subscription for the user's customer, so they
//      are never billed again for an account that no longer exists.
//   2. Delete the auth user. Every app table cascades from auth.users
//      (public.users -> services -> shows -> episodes, and show_dislikes), so
//      no manual row deletes are needed.
// If step 1 fails we stop and leave the account intact: deleting the account
// while a subscription keeps billing is the worse outcome. Retrying is safe —
// already-cancelled subscriptions are skipped.

// Subscription statuses that can still produce a charge.
const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused']);

export interface StripeLike {
  subscriptions: {
    list(params: { customer: string; status: 'all'; limit: number }): Promise<{
      data: { id: string; status: string }[];
      has_more: boolean;
    }>;
    cancel(id: string): Promise<unknown>;
  };
}

export interface SupabaseAdminLike {
  from(table: 'users'): {
    select(columns: 'stripe_customer_id'): {
      eq(column: 'id', value: string): {
        maybeSingle(): PromiseLike<{ data: { stripe_customer_id: string | null } | null; error: { message: string } | null }>;
      };
    };
  };
  auth: {
    admin: {
      deleteUser(id: string): Promise<{ error: { message: string } | null }>;
    };
  };
}

export type DeleteAccountResult =
  | { ok: true; cancelledSubscriptions: string[] }
  | { ok: false; step: 'lookup' | 'stripe' | 'delete'; message: string; cancelledSubscriptions: string[] };

export async function deleteAccount(
  userId: string,
  deps: { supabaseAdmin: SupabaseAdminLike; stripe: StripeLike | null },
): Promise<DeleteAccountResult> {
  const cancelled: string[] = [];

  const { data: profile, error: lookupError } = await deps.supabaseAdmin
    .from('users')
    .select('stripe_customer_id')
    .eq('id', userId)
    .maybeSingle();
  if (lookupError) {
    return { ok: false, step: 'lookup', message: lookupError.message, cancelledSubscriptions: cancelled };
  }

  const customerId = profile?.stripe_customer_id;
  if (customerId) {
    if (!deps.stripe) {
      return { ok: false, step: 'stripe', message: 'Stripe is not configured', cancelledSubscriptions: cancelled };
    }
    try {
      // A customer normally has 0–1 subscriptions; 100 is far above any real case.
      const subs = await deps.stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
      if (subs.has_more) {
        return { ok: false, step: 'stripe', message: 'Too many subscriptions to cancel automatically', cancelledSubscriptions: cancelled };
      }
      for (const sub of subs.data) {
        if (!LIVE_STATUSES.has(sub.status)) continue;
        await deps.stripe.subscriptions.cancel(sub.id);
        cancelled.push(sub.id);
      }
    } catch (err) {
      return { ok: false, step: 'stripe', message: (err as Error)?.message || 'Stripe error', cancelledSubscriptions: cancelled };
    }
  }

  const { error: deleteError } = await deps.supabaseAdmin.auth.admin.deleteUser(userId);
  if (deleteError) {
    return { ok: false, step: 'delete', message: deleteError.message, cancelledSubscriptions: cancelled };
  }
  return { ok: true, cancelledSubscriptions: cancelled };
}
