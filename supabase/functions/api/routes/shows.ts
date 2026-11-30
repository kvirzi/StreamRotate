// Port of backend/src/routes/shows.ts (user-scoped client, so RLS applies).
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';
import { syncSeasonEpisodes } from '../lib/episodeSync.ts';

const router = new Hono<AppEnv>();
const userClient = (c: any) => c.var.deps.userClient(c.var.accessToken);

async function ownsShow(c: any, client: any, id: string): Promise<boolean> {
  const { data: show, error } = await client.from('shows').select('id').eq('id', id).eq('user_id', c.var.userId).single();
  return !error && !!show;
}

router.get('/', async (c) => {
  const { data, error } = await userClient(c)
    .from('shows').select('*, services(name, is_free)')
    .eq('user_id', c.var.userId)
    .order('created_at', { ascending: true });
  if (error) return c.json({ error: error.message }, 500);
  return c.json(data);
});

// Aired-but-unwatched episodes grouped per show, most recently aired first.
router.get('/ready', async (c) => {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await userClient(c)
    .from('episodes')
    .select('air_date, season_number, episode_number, shows!inner(id, title, status, user_id)')
    .eq('watched', false)
    .not('air_date', 'is', null)
    .lte('air_date', today)
    .eq('shows.user_id', c.var.userId)
    .order('air_date', { ascending: true });
  if (error) return c.json({ error: error.message }, 500);

  const byShow = new Map<string, { id: string; title: string; count: number; oldestAirDate: string; newestAirDate: string }>();
  for (const row of (data || []) as any[]) {
    const show = Array.isArray(row.shows) ? row.shows[0] : row.shows;
    if (!show) continue;
    const entry = byShow.get(show.id);
    if (!entry) {
      byShow.set(show.id, { id: show.id, title: show.title, count: 1, oldestAirDate: row.air_date, newestAirDate: row.air_date });
    } else {
      entry.count += 1;
      if (row.air_date < entry.oldestAirDate) entry.oldestAirDate = row.air_date;
      if (row.air_date > entry.newestAirDate) entry.newestAirDate = row.air_date;
    }
  }
  return c.json([...byShow.values()].sort((a, b) => b.newestAirDate.localeCompare(a.newestAirDate)));
});

router.post('/', async (c) => {
  const { service_id, title, episodes_remaining, status, tv_status, next_air_date, tmdb_id, current_season, total_seasons } = c.var.body;
  if (!title) return c.json({ error: 'Show title is required' }, 400);
  const client = userClient(c);
  const { data, error } = await client
    .from('shows')
    .insert({
      user_id: c.var.userId,
      service_id: service_id || null,
      title,
      episodes_remaining: episodes_remaining || 0,
      status: status || 'queued',
      tv_status: tv_status || null,
      next_air_date: next_air_date || null,
      tmdb_id: tmdb_id || null,
      current_season: current_season || 1,
      total_seasons: total_seasons || null,
    })
    .select().single();
  if (error) return c.json({ error: error.message }, 500);

  // Best-effort: populate the tracked season so it shows in "Ready to Watch".
  if (data?.tmdb_id) {
    const { env, fetch } = c.var.deps;
    await syncSeasonEpisodes(env, fetch, client, data.id, data.tmdb_id, data.current_season || 1);
  }
  return c.json(data, 201);
});

router.put('/:id', async (c) => {
  const updates: Record<string, unknown> = {};
  const fields = ['service_id', 'title', 'episodes_remaining', 'status', 'tv_status', 'next_air_date', 'tmdb_id', 'current_season', 'total_seasons'];
  for (const field of fields) {
    if (c.var.body[field] !== undefined) updates[field] = c.var.body[field];
  }
  const { data, error } = await userClient(c)
    .from('shows').update(updates)
    .eq('id', c.req.param('id')).eq('user_id', c.var.userId)
    .select().single();
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: 'Show not found' }, 404);
  return c.json(data);
});

router.delete('/:id', async (c) => {
  const { error } = await userClient(c).from('shows').delete().eq('id', c.req.param('id')).eq('user_id', c.var.userId);
  if (error) return c.json({ error: error.message }, 500);
  return c.body(null, 204);
});

// Replace one season's episodes.
router.post('/:id/episodes', async (c) => {
  const id = c.req.param('id');
  const { episodes } = c.var.body;
  if (!Array.isArray(episodes)) return c.json({ error: 'episodes must be an array' }, 400);
  const client = userClient(c);
  if (!(await ownsShow(c, client, id))) return c.json({ error: 'Show not found' }, 404);
  if (episodes.length === 0) return c.json({ message: 'No episodes to save' }, 201);

  const seasonNumber = episodes[0].season_number;
  await client.from('episodes').delete().eq('show_id', id).eq('season_number', seasonNumber);
  const rows = episodes.map((ep: { season_number: number; episode_number: number; title: string; air_date?: string; watched?: boolean }) => ({
    show_id: id,
    season_number: ep.season_number,
    episode_number: ep.episode_number,
    title: ep.title,
    air_date: ep.air_date || null,
    watched: ep.watched || false,
  }));
  const { error } = await client.from('episodes').insert(rows);
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ message: 'Episodes saved' }, 201);
});

// Registered BEFORE '/:id/episodes/:epId' so "watched" is not taken as an
// episode id (same order as Express).
router.put('/:id/episodes/watched', async (c) => {
  const id = c.req.param('id');
  const client = userClient(c);
  if (!(await ownsShow(c, client, id))) return c.json({ error: 'Show not found' }, 404);
  await client.from('episodes').update({ watched: true }).eq('show_id', id);
  return c.json({ ok: true });
});

router.put('/:id/episodes/:epId', async (c) => {
  const id = c.req.param('id');
  const { watched } = c.var.body;
  const client = userClient(c);
  if (!(await ownsShow(c, client, id))) return c.json({ error: 'Show not found' }, 404);
  const { data, error } = await client
    .from('episodes').update({ watched })
    .eq('id', c.req.param('epId')).eq('show_id', id)
    .select().single();
  if (error) return c.json({ error: error.message }, 500);
  return c.json(data);
});

router.get('/:id/episodes', async (c) => {
  const id = c.req.param('id');
  const season = c.req.query('season');
  const client = userClient(c);
  if (!(await ownsShow(c, client, id))) return c.json({ error: 'Show not found' }, 404);
  let query = client.from('episodes').select('*').eq('show_id', id)
    .order('season_number', { ascending: true })
    .order('episode_number', { ascending: true });
  if (season) query = query.eq('season_number', Number(season));
  const { data, error } = await query;
  if (error) return c.json({ error: error.message }, 500);
  return c.json(data);
});

export default router;
