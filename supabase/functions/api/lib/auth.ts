import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types.ts';

// Port of backend/src/middleware/auth.ts: verifies the Supabase access token
// by asking Supabase Auth, with identical status codes and messages.
export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const authHeader = c.req.header('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid authorization header' }, 401);
  }
  const token = authHeader.substring(7);
  try {
    const { data: { user }, error } = await c.var.deps.supabaseAdmin.auth.getUser(token);
    if (error || !user) return c.json({ error: 'Invalid or expired token' }, 401);
    c.set('userId', user.id);
    c.set('userEmail', user.email);
    c.set('accessToken', token);
  } catch {
    return c.json({ error: 'Token verification failed' }, 401);
  }
  await next();
};
