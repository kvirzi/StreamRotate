// Port of backend/src/routes/tmdb.ts. No auth (same as Express).
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';

const TMDB_BASE = 'https://api.themoviedb.org/3';
const router = new Hono<AppEnv>();

// axios behavior: 2xx -> res.json(data); upstream error -> same status + body;
// network error -> 500 { error: 'TMDB request failed' }.
async function proxy(c: any, path: string, params: Record<string, string>) {
  const { env, fetch } = c.var.deps;
  const qs = new URLSearchParams(params).toString();
  try {
    const res = await fetch(`${TMDB_BASE}${path}${qs ? `?${qs}` : ''}`, {
      headers: { Authorization: `Bearer ${env('TMDB_API_KEY')}`, 'Content-Type': 'application/json' },
    });
    const text = await res.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!res.ok) {
      return c.json(data || { error: 'TMDB request failed' }, res.status);
    }
    return c.json(data, 200);
  } catch {
    return c.json({ error: 'TMDB request failed' }, 500);
  }
}

router.get('/search', (c) => {
  const q = c.req.query('q');
  if (!q) return c.json({ error: 'Query parameter q is required' }, 400);
  return proxy(c, '/search/tv', { query: q, include_adult: 'false', language: 'en-US', page: '1' });
});

router.get('/show/:tmdbId', (c) =>
  proxy(c, `/tv/${encodeURIComponent(c.req.param('tmdbId'))}`, { language: 'en-US', append_to_response: 'seasons' }));

router.get('/show/:tmdbId/season/:num', (c) =>
  proxy(c, `/tv/${encodeURIComponent(c.req.param('tmdbId'))}/season/${encodeURIComponent(c.req.param('num'))}`, { language: 'en-US' }));

router.get('/show/:tmdbId/providers', (c) =>
  proxy(c, `/tv/${encodeURIComponent(c.req.param('tmdbId'))}/watch/providers`, {}));

router.get('/show/:tmdbId/videos', (c) =>
  proxy(c, `/tv/${encodeURIComponent(c.req.param('tmdbId'))}/videos`, { language: 'en-US' }));

export default router;
