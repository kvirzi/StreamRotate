import { test } from 'node:test';
import assert from 'node:assert/strict';

// reminders.ts imports lib/supabase, which builds a client at import time.
// Placeholder values let it load; no request is ever made in these tests.
process.env.SUPABASE_URL ||= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-placeholder';
process.env.SUPABASE_ANON_KEY ||= 'test-placeholder';

test('unsubscribe tokens throw when WEBHOOK_SECRET is unset (no dev-secret fallback)', async () => {
  delete process.env.WEBHOOK_SECRET;
  const { unsubscribeToken, verifyUnsubscribeToken, runBillingReminders } = await import('../src/lib/reminders');
  assert.throws(() => unsubscribeToken('user-1'), /WEBHOOK_SECRET is not set/);
  assert.throws(() => verifyUnsubscribeToken('user-1', 'x'.repeat(32)), /WEBHOOK_SECRET is not set/);
  // The reminder run must fail before it queries or emails anyone.
  await assert.rejects(runBillingReminders([3]), /WEBHOOK_SECRET is not set/);
});

test('unsubscribe tokens round-trip when WEBHOOK_SECRET is set', async () => {
  process.env.WEBHOOK_SECRET = 'test-only-secret';
  const { unsubscribeToken, verifyUnsubscribeToken } = await import('../src/lib/reminders');
  const t = unsubscribeToken('user-1');
  assert.equal(t.length, 32);
  assert.equal(verifyUnsubscribeToken('user-1', t), true);
  assert.equal(verifyUnsubscribeToken('user-2', t), false);
  assert.equal(verifyUnsubscribeToken('user-1', 'short'), false);
});
