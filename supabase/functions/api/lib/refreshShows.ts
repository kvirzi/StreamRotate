// Port of backend/src/lib/refreshShows.ts (axios -> fetch). Refreshes
// next_air_date / tv_status / total_seasons for every tracked show and pulls
// newly aired episodes for the latest season.
import type { Deps } from './deps.ts';
import { syncSeasonEpisodes } from './episodeSync.ts';

const TMDB_BASE = 'https://api.themoviedb.org/3';
const FINISHED_STATUSES = new Set(['Ended', 'Canceled']);

export async function refreshAllShowMeta(deps: Deps): Promise<{ checked: number; updated: number }> {
  const { env, supabaseAdmin } = deps;
  const { data: shows, error } = await supabaseAdmin
    .from('shows')
    .select('id, tmdb_id, next_air_date, tv_status, total_seasons')
    .not('tmdb_id', 'is', null);
  if (error) throw error;

  let updated = 0;
  for (const s of (shows || []) as any[]) {
    try {
      const resp = await deps.fetch(`${TMDB_BASE}/tv/${s.tmdb_id}?language=en-US`, {
        headers: { Authorization: `Bearer ${env('TMDB_API_KEY')}` },
      });
      if (!resp.ok) throw new Error(`Request failed with status code ${resp.status}`);
      const data = await resp.json();
      const next = data.next_episode_to_air?.air_date || null;
      const status = data.status || null;
      const seasons = data.number_of_seasons ?? null;

      if (next !== s.next_air_date || status !== s.tv_status || seasons !== s.total_seasons) {
        await supabaseAdmin.from('shows')
          .update({ next_air_date: next, tv_status: status, total_seasons: seasons })
          .eq('id', s.id);
        updated++;
      }
      if (seasons && !FINISHED_STATUSES.has(status)) {
        await syncSeasonEpisodes(env, deps.fetch, supabaseAdmin, s.id, s.tmdb_id, seasons);
      }
    } catch (err) {
      console.error(`[refreshShows] tmdb ${s.tmdb_id} failed:`, (err as any)?.message || err);
    }
  }
  return { checked: (shows || []).length, updated };
}
