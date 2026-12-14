// Port of backend/src/lib/episodeSync.ts (axios -> fetch). Behavior unchanged:
// insert a season's episodes that aren't stored yet, never touching existing
// rows (watched checkmarks are preserved). Returns the number inserted.
import type { Env } from './deps.ts';

const TMDB_BASE = 'https://api.themoviedb.org/3';

interface SupabaseLike {
  from: (table: string) => any;
}

export async function syncSeasonEpisodes(
  env: Env, fetchFn: typeof fetch,
  client: SupabaseLike, showId: string, tmdbId: number, season: number,
): Promise<number> {
  if (!tmdbId || !season || season < 1) return 0;

  let eps: any[] = [];
  try {
    const resp = await fetchFn(`${TMDB_BASE}/tv/${tmdbId}/season/${season}?language=en-US`, {
      headers: { Authorization: `Bearer ${env('TMDB_API_KEY')}` },
    });
    if (!resp.ok) throw new Error(`Request failed with status code ${resp.status}`);
    eps = (await resp.json())?.episodes || [];
  } catch (err) {
    console.error(`[episodeSync] tmdb ${tmdbId} s${season} failed:`, (err as any)?.message || err);
    return 0;
  }
  if (!eps.length) return 0;

  const { data: existing } = await client
    .from('episodes')
    .select('episode_number')
    .eq('show_id', showId)
    .eq('season_number', season);
  const have = new Set(((existing || []) as any[]).map((e) => e.episode_number));

  const toInsert = eps
    .filter((e) => !have.has(e.episode_number))
    .map((e) => ({
      show_id: showId,
      season_number: season,
      episode_number: e.episode_number,
      title: e.name || `Episode ${e.episode_number}`,
      air_date: e.air_date || null,
      watched: false,
    }));

  if (!toInsert.length) return 0;
  const { error } = await client.from('episodes').insert(toInsert);
  if (error) {
    console.error(`[episodeSync] insert failed for show ${showId}:`, error.message);
    return 0;
  }
  return toInsert.length;
}
