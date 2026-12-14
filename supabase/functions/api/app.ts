// The StreamRotate API as one Hono app. Mirrors backend/src/index.ts route by
// route: TMDB, suggestions, services, shows/episodes, account, waitlist,
// notify (emails, cron jobs), Stripe (checkout, portal, webhook).
import { Hono } from 'hono';
import type { AppEnv } from './lib/types.ts';
import type { Deps } from './lib/deps.ts';
import { cors } from './lib/cors.ts';
import { requireAuth } from './lib/auth.ts';
import { jsonBody } from './lib/body.ts';
import tmdb from './routes/tmdb.ts';
import suggestions from './routes/suggestions.ts';
import services from './routes/services.ts';
import shows from './routes/shows.ts';
import account from './routes/account.ts';
import waitlist from './routes/waitlist.ts';
import notify from './routes/notify.ts';
import stripe from './routes/stripe.ts';

export function createApp(deps: Deps) {
  // Requests arrive as /api/... because the function is named "api"
  // (https://<ref>.supabase.co/functions/v1/api/...).
  const app = new Hono<AppEnv>().basePath('/api');

  app.use('*', async (c, next) => { c.set('deps', deps); await next(); });
  app.use('*', cors);
  app.use('*', jsonBody);

  // Express served /health at the root; under this function everything is
  // below /api, so it lives at /api/health. The frontend never calls it.
  app.get('/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }));

  app.use('/services/*', requireAuth);
  app.use('/services', requireAuth);
  app.use('/shows/*', requireAuth);
  app.use('/shows', requireAuth);
  app.use('/suggestions/*', requireAuth);
  app.use('/suggestions', requireAuth);
  app.use('/account/*', requireAuth);
  app.use('/account', requireAuth);
  app.use('/stripe/checkout', requireAuth);
  app.use('/stripe/portal', requireAuth);

  app.route('/services', services);
  app.route('/shows', shows);
  app.route('/tmdb', tmdb); // No auth needed: key is server-side
  app.route('/suggestions', suggestions);
  app.route('/waitlist', waitlist);
  app.route('/account', account);
  app.route('/notify', notify); // own shared-secret check per route
  app.route('/stripe', stripe); // webhook: Stripe signature instead of user auth

  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.onError((err, c) => {
    console.error('Unhandled error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}
