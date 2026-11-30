// Port of backend/src/routes/waitlist.ts. No auth; service role insert.
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';

const router = new Hono<AppEnv>();

router.post('/', async (c) => {
  const { email } = c.var.body;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json({ error: 'Valid email is required' }, 400);
  }
  const { error } = await c.var.deps.supabaseAdmin.from('waitlist').insert({ email }).select().single();
  if (error) {
    if (error.code === '23505') return c.json({ message: 'You are already on the waitlist!' });
    return c.json({ error: error.message }, 500);
  }
  return c.json({ message: 'Successfully added to waitlist!' }, 201);
});

export default router;
