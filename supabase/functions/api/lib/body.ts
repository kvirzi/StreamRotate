import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types.ts';

// Mirrors express.json(): parse application/json bodies into c.var.body,
// otherwise {}. An empty JSON body is {}. Malformed JSON is a 400 (Express
// also answered 400, as an HTML error page).
export const jsonBody: MiddlewareHandler<AppEnv> = async (c, next) => {
  let body: Record<string, any> = {};
  // The Stripe webhook must verify the exact raw bytes; let it read the body itself.
  if (c.req.path.endsWith('/stripe/webhook')) {
    c.set('body', {});
    return await next();
  }
  const type = c.req.header('content-type') || '';
  if (/\bapplication\/([\w.+-]*\+)?json\b/i.test(type) && !['GET', 'HEAD'].includes(c.req.method)) {
    const text = await c.req.text();
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        return c.json({ error: 'Invalid JSON body' }, 400);
      }
    }
  }
  c.set('body', body ?? {});
  await next();
};
