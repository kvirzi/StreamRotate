import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteAccount, StripeLike, SupabaseAdminLike } from '../src/lib/accountDeletion';

type Sub = { id: string; status: string };

// Records every call so tests can assert on order, not just outcome.
function fakes(opts: {
  customerId?: string | null;
  lookupError?: string;
  subs?: Sub[];
  hasMore?: boolean;
  listThrows?: string;
  cancelThrowsOn?: string;
  deleteError?: string;
}) {
  const calls: string[] = [];
  const supabaseAdmin: SupabaseAdminLike = {
    from: (table) => ({
      select: (cols) => ({
        eq: (col, value) => ({
          maybeSingle: async () => {
            calls.push(`lookup:${table}.${cols}:${col}=${value}`);
            if (opts.lookupError) return { data: null, error: { message: opts.lookupError } };
            return { data: { stripe_customer_id: opts.customerId ?? null }, error: null };
          },
        }),
      }),
    }),
    auth: {
      admin: {
        deleteUser: async (id) => {
          calls.push(`deleteUser:${id}`);
          return { error: opts.deleteError ? { message: opts.deleteError } : null };
        },
      },
    },
  };
  const stripe: StripeLike = {
    subscriptions: {
      list: async ({ customer }) => {
        calls.push(`list:${customer}`);
        if (opts.listThrows) throw new Error(opts.listThrows);
        return { data: opts.subs ?? [], has_more: opts.hasMore ?? false };
      },
      cancel: async (id) => {
        calls.push(`cancel:${id}`);
        if (id === opts.cancelThrowsOn) throw new Error('card_declined');
        return {};
      },
    },
  };
  return { calls, supabaseAdmin, stripe };
}

test('user without a Stripe customer: deletes the auth user, never calls Stripe', async () => {
  const f = fakes({ customerId: null });
  const r = await deleteAccount('u1', f);
  assert.deepEqual(r, { ok: true, cancelledSubscriptions: [] });
  assert.deepEqual(f.calls, ['lookup:users.stripe_customer_id:id=u1', 'deleteUser:u1']);
});

test('cancels only live subscriptions, and does so BEFORE deleting the user', async () => {
  const f = fakes({
    customerId: 'cus_1',
    subs: [
      { id: 'sub_active', status: 'active' },
      { id: 'sub_trial', status: 'trialing' },
      { id: 'sub_pastdue', status: 'past_due' },
      { id: 'sub_done', status: 'canceled' },
      { id: 'sub_expired', status: 'incomplete_expired' },
    ],
  });
  const r = await deleteAccount('u1', f);
  assert.deepEqual(r, { ok: true, cancelledSubscriptions: ['sub_active', 'sub_trial', 'sub_pastdue'] });
  assert.deepEqual(f.calls, [
    'lookup:users.stripe_customer_id:id=u1',
    'list:cus_1',
    'cancel:sub_active',
    'cancel:sub_trial',
    'cancel:sub_pastdue',
    'deleteUser:u1',
  ]);
});

test('Stripe cancel failure: account is NOT deleted', async () => {
  const f = fakes({
    customerId: 'cus_1',
    subs: [{ id: 'sub_a', status: 'active' }, { id: 'sub_b', status: 'active' }],
    cancelThrowsOn: 'sub_b',
  });
  const r = await deleteAccount('u1', f);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.step, 'stripe');
  assert.deepEqual(r.cancelledSubscriptions, ['sub_a']);
  assert.ok(!f.calls.includes('deleteUser:u1'));
});

test('Stripe list failure: account is NOT deleted', async () => {
  const f = fakes({ customerId: 'cus_1', listThrows: 'network down' });
  const r = await deleteAccount('u1', f);
  assert.equal(!r.ok && r.step, 'stripe');
  assert.ok(!f.calls.includes('deleteUser:u1'));
});

test('more than one page of subscriptions: refuses rather than half-cancelling', async () => {
  const f = fakes({ customerId: 'cus_1', subs: [{ id: 'sub_a', status: 'active' }], hasMore: true });
  const r = await deleteAccount('u1', f);
  assert.equal(!r.ok && r.step, 'stripe');
  assert.ok(!f.calls.some(c => c.startsWith('cancel:') || c.startsWith('deleteUser:')));
});

test('Stripe customer but Stripe not configured: account is NOT deleted', async () => {
  const f = fakes({ customerId: 'cus_1' });
  const r = await deleteAccount('u1', { supabaseAdmin: f.supabaseAdmin, stripe: null });
  assert.equal(!r.ok && r.step, 'stripe');
  assert.ok(!f.calls.includes('deleteUser:u1'));
});

test('profile lookup failure: nothing is cancelled or deleted', async () => {
  const f = fakes({ lookupError: 'db down' });
  const r = await deleteAccount('u1', f);
  assert.equal(!r.ok && r.step, 'lookup');
  assert.deepEqual(f.calls, ['lookup:users.stripe_customer_id:id=u1']);
});

test('auth delete failure is reported, with the subscriptions already cancelled', async () => {
  const f = fakes({ customerId: 'cus_1', subs: [{ id: 'sub_a', status: 'active' }], deleteError: 'boom' });
  const r = await deleteAccount('u1', f);
  assert.equal(!r.ok && r.step, 'delete');
  assert.deepEqual(r.cancelledSubscriptions, ['sub_a']);
});
