// Port of backend/src/routes/services.ts (user-scoped client, so RLS applies).
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';

const router = new Hono<AppEnv>();

router.get('/', async (c) => {
  const client = c.var.deps.userClient(c.var.accessToken);
  const { data, error } = await client
    .from('services').select('*')
    .eq('user_id', c.var.userId).eq('active', true)
    .order('created_at', { ascending: true });
  if (error) return c.json({ error: error.message }, 500);
  return c.json(data);
});

router.post('/', async (c) => {
  const { name, cost_monthly, billing_date, is_free, cancel_url } = c.var.body;
  if (!name) return c.json({ error: 'Service name is required' }, 400);
  const client = c.var.deps.userClient(c.var.accessToken);
  const { data, error } = await client
    .from('services')
    .insert({
      user_id: c.var.userId,
      name,
      cost_monthly: cost_monthly || 0,
      billing_date: billing_date || null,
      is_free: is_free || false,
      cancel_url: cancel_url || null,
      active: true,
    })
    .select().single();
  if (error) return c.json({ error: error.message }, 500);
  return c.json(data, 201);
});

router.put('/:id', async (c) => {
  const id = c.req.param('id');
  const { name, cost_monthly, billing_date, is_free, cancel_url, active } = c.var.body;
  const client = c.var.deps.userClient(c.var.accessToken);
  const { data, error } = await client
    .from('services')
    .update({
      ...(name !== undefined && { name }),
      ...(cost_monthly !== undefined && { cost_monthly }),
      ...(billing_date !== undefined && { billing_date }),
      ...(is_free !== undefined && { is_free }),
      ...(cancel_url !== undefined && { cancel_url }),
      ...(active !== undefined && { active }),
    })
    .eq('id', id).eq('user_id', c.var.userId)
    .select().single();
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: 'Service not found' }, 404);
  return c.json(data);
});

router.delete('/:id', async (c) => {
  const client = c.var.deps.userClient(c.var.accessToken);
  const { error } = await client.from('services').delete().eq('id', c.req.param('id')).eq('user_id', c.var.userId);
  if (error) return c.json({ error: error.message }, 500);
  return c.body(null, 204);
});

export default router;
