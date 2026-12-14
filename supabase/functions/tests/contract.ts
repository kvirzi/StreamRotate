// End-to-end contract test for the deployed `api` function (staging).
// Checks the same status codes and response shapes as the Express backend,
// with two real users so row-level security is exercised for real.
//
// Usage (env vars, never commit values):
//   SUPABASE_URL, API_BASE (…/functions/v1/api), ANON_KEY,
//   USER_A_EMAIL, USER_A_PASSWORD, USER_B_EMAIL, USER_B_PASSWORD
// Optional:
//   EXPECT_TMDB=1        TMDB_API_KEY secret is set: expect real TMDB data
//   RUN_AI=1             ANTHROPIC_API_KEY secret is set: call suggestions (costs a little)
//   RUN_DELETE=1         delete user B at the end (B must be recreated to rerun)
//
//   deno run --allow-net --allow-env supabase/functions/tests/contract.ts

const env = (k: string) => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
const SUPABASE_URL = env('SUPABASE_URL');
const API = env('API_BASE');
const ANON = env('ANON_KEY');

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail !== undefined ? `  -> ${JSON.stringify(detail).slice(0, 300)}` : ''}`); }
}

async function signIn(email: string, password: string): Promise<string | null> {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) return null;
  return (await r.json()).access_token;
}

async function api(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${API}${path}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: r.status, json, headers: r.headers };
}

const today = new Date();
const iso = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => iso(new Date(today.getTime() - n * 864e5));

console.log('auth');
const A = await signIn(env('USER_A_EMAIL'), env('USER_A_PASSWORD'));
const B = await signIn(env('USER_B_EMAIL'), env('USER_B_PASSWORD'));
check('user A signs in', !!A);
check('user B signs in', !!B);
if (!A || !B) Deno.exit(1);
check('no token -> 401 + Express message', (await api('GET', '/services')).json?.error === 'Missing or invalid authorization header');
check('bad token -> 401', (await api('GET', '/services', { token: 'not-a-jwt' })).status === 401);

console.log('health / 404 / CORS');
check('/api/health', (await api('GET', '/health')).json?.status === 'ok');
check('unknown route -> 404 {error:"Not found"}', (await api('GET', '/nope')).json?.error === 'Not found');
const pre = await fetch(`${API}/services`, { method: 'OPTIONS', headers: { Origin: 'https://streamrotate.com', 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'authorization' } });
await pre.body?.cancel();
check('preflight from streamrotate.com -> 204 with allow headers', pre.status === 204 && pre.headers.get('access-control-allow-origin') === 'https://streamrotate.com');
const cap = await api('GET', '/health', { headers: { Origin: 'capacitor://localhost' } });
check('capacitor://localhost allowed (iOS app)', cap.headers.get('access-control-allow-origin') === 'capacitor://localhost');
check('unknown origin rejected', (await api('GET', '/health', { headers: { Origin: 'https://evil.example' } })).status === 500);

console.log('services');
check('POST without name -> 400', (await api('POST', '/services', { token: A, body: {} })).status === 400);
const svc = await api('POST', '/services', { token: A, body: { name: 'Contract Netflix', cost_monthly: 15.49, billing_date: 12 } });
check('POST -> 201 with row', svc.status === 201 && svc.json?.name === 'Contract Netflix' && svc.json?.active === true && svc.json?.is_free === false, svc);
const svcId = svc.json?.id;
const list = await api('GET', '/services', { token: A });
check('GET lists it', list.status === 200 && Array.isArray(list.json) && list.json.some((s: any) => s.id === svcId));
const upd = await api('PUT', `/services/${svcId}`, { token: A, body: { cost_monthly: 17.99 } });
check('PUT updates only given fields', upd.status === 200 && Number(upd.json?.cost_monthly) === 17.99 && upd.json?.name === 'Contract Netflix', upd);
check("B can't see A's services", (await api('GET', '/services', { token: B })).json?.length === 0);
const bPut = await api('PUT', `/services/${svcId}`, { token: B, body: { name: 'hijack' } });
check("B can't update A's service (Express returned 500 here too)", bPut.status === 500, bPut);

console.log('shows & episodes');
check('POST show without title -> 400', (await api('POST', '/shows', { token: A, body: {} })).status === 400);
const show = await api('POST', '/shows', { token: A, body: { title: 'Contract Show', service_id: svcId, status: 'watching' } });
check('POST show -> 201', show.status === 201 && show.json?.status === 'watching' && show.json?.current_season === 1, show);
const showId = show.json?.id;
const shows = await api('GET', '/shows', { token: A });
check('GET shows includes services(name, is_free) join', shows.json?.find((s: any) => s.id === showId)?.services?.name === 'Contract Netflix', shows.json);
const eps = [
  { season_number: 1, episode_number: 1, title: 'Pilot', air_date: daysAgo(14) },
  { season_number: 1, episode_number: 2, title: 'Two', air_date: daysAgo(7) },
  { season_number: 1, episode_number: 3, title: 'Future', air_date: iso(new Date(today.getTime() + 7 * 864e5)) },
];
check('POST episodes (not array) -> 400', (await api('POST', `/shows/${showId}/episodes`, { token: A, body: { episodes: 'x' } })).status === 400);
check('POST episodes -> 201', (await api('POST', `/shows/${showId}/episodes`, { token: A, body: { episodes: eps } })).json?.message === 'Episodes saved');
check('POST empty episodes -> 201 "No episodes to save"', (await api('POST', `/shows/${showId}/episodes`, { token: A, body: { episodes: [] } })).json?.message === 'No episodes to save');
const got = await api('GET', `/shows/${showId}/episodes`, { token: A });
check('GET episodes ordered by season/episode', got.json?.map((e: any) => e.episode_number).join() === '1,2,3', got.json);
check('GET episodes ?season=2 -> []', (await api('GET', `/shows/${showId}/episodes?season=2`, { token: A })).json?.length === 0);
const ready = await api('GET', '/shows/ready', { token: A });
const r0 = ready.json?.find((r: any) => r.id === showId);
check('GET /shows/ready groups aired-unwatched (2, oldest/newest)', r0?.count === 2 && r0?.oldestAirDate === daysAgo(14) && r0?.newestAirDate === daysAgo(7), ready.json);
const ep1 = got.json?.[0]?.id;
const tog = await api('PUT', `/shows/${showId}/episodes/${ep1}`, { token: A, body: { watched: true } });
check('PUT episode watched -> row', tog.status === 200 && tog.json?.watched === true, tog);
check('PUT episodes/watched -> {ok:true} (route order)', (await api('PUT', `/shows/${showId}/episodes/watched`, { token: A, body: {} })).json?.ok === true);
check('ready queue now empty for the show', !(await api('GET', '/shows/ready', { token: A })).json?.some((r: any) => r.id === showId));
check("B gets 404 on A's episodes", (await api('GET', `/shows/${showId}/episodes`, { token: B })).status === 404);
check("B can't toggle A's episode -> 404", (await api('PUT', `/shows/${showId}/episodes/${ep1}`, { token: B, body: { watched: false } })).status === 404);
const supd = await api('PUT', `/shows/${showId}`, { token: A, body: { status: 'done', bogus_field: 'ignored' } });
check('PUT show updates allowed fields only', supd.json?.status === 'done', supd);

console.log('tmdb');
const t = await api('GET', '/tmdb/search?q=severance');
if (Deno.env.get('EXPECT_TMDB') === '1') {
  check('search returns results', t.status === 200 && Array.isArray(t.json?.results) && t.json.results.length > 0, t.json);
  const id = t.json?.results?.[0]?.id;
  check('show details', (await api('GET', `/tmdb/show/${id}`)).json?.id === id);
  check('season', Array.isArray((await api('GET', `/tmdb/show/${id}/season/1`)).json?.episodes));
  check('providers', (await api('GET', `/tmdb/show/${id}/providers`)).json?.id === id);
  check('videos', Array.isArray((await api('GET', `/tmdb/show/${id}/videos`)).json?.results));
  check('upstream 404 passed through', (await api('GET', '/tmdb/show/999999999')).status === 404);
  const tshow = await api('POST', '/shows', { token: A, body: { title: 'Contract TMDB show', tmdb_id: id, current_season: 1 } });
  const tEps = await api('GET', `/shows/${tshow.json?.id}/episodes`, { token: A });
  check('POST show with tmdb_id syncs its season episodes', tshow.status === 201 && tEps.json?.length > 0, tEps.json?.length);
  await api('DELETE', `/shows/${tshow.json?.id}`, { token: A });
} else {
  check('no TMDB key yet: TMDB 401 passed through unchanged', t.status === 401 && t.json?.status_code === 7, t.json);
}
check('search without q -> 400', (await api('GET', '/tmdb/search')).status === 400);

console.log('suggestions');
check('dislike without title -> 400', (await api('POST', '/suggestions/dislike', { token: A, body: {} })).status === 400);
check('dislike -> ok', (await api('POST', '/suggestions/dislike', { token: A, body: { title: 'Contract Disliked' } })).json?.ok === true);
check('dislike again (upsert) -> ok', (await api('POST', '/suggestions/dislike', { token: A, body: { title: 'Contract Disliked' } })).json?.ok === true);
check('replace with bad body -> 400', (await api('POST', '/suggestions/replace', { token: A, body: { existing: 'x' } })).status === 400);
if (Deno.env.get('RUN_AI') === '1') {
  const s = await api('POST', '/suggestions', { token: A });
  check('suggestions -> array of {title,why,service,genre}', s.status === 200 && Array.isArray(s.json) && s.json.length > 0 && ['title', 'why', 'service', 'genre'].every((k) => k in s.json[0]), s.json);
  const rep = await api('POST', '/suggestions/replace', { token: A, body: { existing: s.json ?? [], index: 2 } });
  check('replace -> {suggestion, index}', rep.status === 200 && rep.json?.index === 2 && typeof rep.json?.suggestion?.title === 'string', rep.json);
} else {
  console.log('  - skipped AI calls (set RUN_AI=1 once ANTHROPIC_API_KEY is set)');
}

console.log('account');
check('GET preferences defaults true', (await api('GET', '/account/preferences', { token: A })).json?.email_reminders === true);
check('PATCH preferences false', (await api('PATCH', '/account/preferences', { token: A, body: { email_reminders: false } })).json?.email_reminders === false);
check('GET preferences now false', (await api('GET', '/account/preferences', { token: A })).json?.email_reminders === false);
await api('PATCH', '/account/preferences', { token: A, body: { email_reminders: true } });
check('PATCH non-boolean -> 400', (await api('PATCH', '/account/preferences', { token: A, body: { email_reminders: 'no' } })).status === 400);
check('feedback too short -> 400', (await api('POST', '/account/feedback', { token: A, body: { message: 'hi' } })).status === 400);
check('feedback -> {ok:true}', (await api('POST', '/account/feedback', { token: A, body: { category: 'Bug', message: 'contract test feedback' } })).json?.ok === true);

console.log('waitlist');
check('invalid email -> 400', (await api('POST', '/waitlist', { body: { email: 'nope' } })).status === 400);
const wl = `contract-${Date.now()}@streamrotate-staging.test`;
check('new email -> 201', (await api('POST', '/waitlist', { body: { email: wl } })).status === 201);
const dup = await api('POST', '/waitlist', { body: { email: wl } });
check('duplicate -> 200 "already on the waitlist"', dup.status === 200 && dup.json?.message === 'You are already on the waitlist!', dup);

console.log('cleanup / delete');
check('DELETE show -> 204', (await api('DELETE', `/shows/${showId}`, { token: A })).status === 204);
check('DELETE service -> 204', (await api('DELETE', `/services/${svcId}`, { token: A })).status === 204);
check('service gone', !(await api('GET', '/services', { token: A })).json?.some((s: any) => s.id === svcId));

if (Deno.env.get('RUN_DELETE') === '1') {
  await api('POST', '/services', { token: B, body: { name: 'B service' } });
  const del = await api('DELETE', '/account', { token: B });
  check('DELETE /account (B, no Stripe customer) -> {success:true}', del.status === 200 && del.json?.success === true, del);
  check("B's old token no longer works", (await api('GET', '/services', { token: B })).status === 401);
  check('B can no longer sign in', (await signIn(env('USER_B_EMAIL'), env('USER_B_PASSWORD'))) === null);
} else {
  console.log('  - skipped account deletion (set RUN_DELETE=1)');
}

console.log(`\n${pass} passed, ${fail} failed`);
Deno.exit(fail ? 1 : 0);
