import { assertEquals, assert } from 'jsr:@std/assert@1';
import { createApp } from '../api/app.ts';
import { makeDeps, auth, json } from './fakes.ts';

const BASE = 'http://localhost/api';
const call = (app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}) => app.request(`${BASE}${path}`, init);

Deno.test('health and 404 are JSON', async () => {
  const app = createApp(makeDeps().deps);
  const h = await call(app, '/health');
  assertEquals(h.status, 200);
  assertEquals((await h.json()).status, 'ok');
  const nf = await call(app, '/nope');
  assertEquals(nf.status, 404);
  assertEquals(await nf.json(), { error: 'Not found' });
});

Deno.test('CORS: allowed origin, preflight, disallowed origin, no origin', async () => {
  const app = createApp(makeDeps({ env: { FRONTEND_URL: 'https://preview.example.com' } }).deps);

  const ok = await call(app, '/health', { headers: { Origin: 'https://streamrotate.com' } });
  assertEquals(ok.headers.get('access-control-allow-origin'), 'https://streamrotate.com');
  assertEquals(ok.headers.get('access-control-allow-credentials'), 'true');

  const fromEnv = await call(app, '/health', { headers: { Origin: 'https://preview.example.com' } });
  assertEquals(fromEnv.headers.get('access-control-allow-origin'), 'https://preview.example.com');

  const cap = await call(app, '/health', { headers: { Origin: 'capacitor://localhost' } });
  assertEquals(cap.headers.get('access-control-allow-origin'), 'capacitor://localhost');

  const pre = await call(app, '/services', {
    method: 'OPTIONS',
    headers: { Origin: 'https://streamrotate.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
  });
  assertEquals(pre.status, 204);
  assertEquals(pre.headers.get('access-control-allow-methods'), 'GET,HEAD,PUT,PATCH,POST,DELETE');
  assertEquals(pre.headers.get('access-control-allow-headers'), 'authorization,content-type');

  const bad = await call(app, '/health', { headers: { Origin: 'https://evil.example' } });
  assertEquals(bad.status, 500);
  assertEquals(bad.headers.get('access-control-allow-origin'), null);

  const none = await call(app, '/health');
  assertEquals(none.status, 200);
  assertEquals(none.headers.get('access-control-allow-origin'), null);
});

Deno.test('auth: same 401 messages as Express', async () => {
  const app = createApp(makeDeps().deps);
  for (const [headers, msg] of [
    [{}, 'Missing or invalid authorization header'],
    [{ Authorization: 'Token abc' }, 'Missing or invalid authorization header'],
    [{ Authorization: 'Bearer bad-token' }, 'Invalid or expired token'],
    [{ Authorization: 'Bearer throw-token' }, 'Token verification failed'],
  ] as const) {
    for (const path of ['/services', '/shows/x/episodes', '/suggestions', '/account/preferences']) {
      const r = await call(app, path, { headers });
      assertEquals(r.status, 401, path);
      assertEquals(await r.json(), { error: msg });
    }
  }
});

Deno.test('public routes need no auth: tmdb and waitlist', async () => {
  const app = createApp(makeDeps().deps);
  assertEquals((await call(app, '/tmdb/search?q=x')).status, 200);
  assertEquals((await call(app, '/waitlist', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"a@b.co"}' })).status, 201);
});

Deno.test('malformed JSON body is a 400', async () => {
  const app = createApp(makeDeps().deps);
  const r = await call(app, '/services', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{nope' });
  assertEquals(r.status, 400);
});

Deno.test('tmdb: builds the same upstream URLs and passes errors through', async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const fetchFake = (async (url: string, init?: RequestInit) => {
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (url.includes('/tv/404')) return new Response('{"status_message":"not found"}', { status: 404 });
    if (url.includes('/tv/boom')) throw new Error('down');
    return new Response('{"ok":true}', { status: 200 });
  }) as unknown as typeof fetch;
  const app = createApp(makeDeps({ fetch: fetchFake }).deps);

  assertEquals((await call(app, '/tmdb/search')).status, 400);
  assertEquals(await (await call(app, '/tmdb/search?q=the%20bear')).json(), { ok: true });
  await call(app, '/tmdb/show/42');
  await call(app, '/tmdb/show/42/season/2');
  await call(app, '/tmdb/show/42/providers');
  await call(app, '/tmdb/show/42/videos');
  assertEquals(seen.map((s) => s.url), [
    'https://api.themoviedb.org/3/search/tv?query=the+bear&include_adult=false&language=en-US&page=1',
    'https://api.themoviedb.org/3/tv/42?language=en-US&append_to_response=seasons',
    'https://api.themoviedb.org/3/tv/42/season/2?language=en-US',
    'https://api.themoviedb.org/3/tv/42/watch/providers',
    'https://api.themoviedb.org/3/tv/42/videos?language=en-US',
  ]);
  assert(seen.every((s) => s.auth === 'Bearer tmdb-test'));

  const nf = await call(app, '/tmdb/show/404');
  assertEquals(nf.status, 404);
  assertEquals(await nf.json(), { status_message: 'not found' });
  const down = await call(app, '/tmdb/show/boom');
  assertEquals(down.status, 500);
  assertEquals(await down.json(), { error: 'TMDB request failed' });
});

Deno.test('suggestions: same model/limits, parsing and errors', async () => {
  const six = JSON.stringify([{ title: 'A', why: 'w', service: 's', genre: 'g' }]);
  const m = makeDeps({ anthropicText: `Here you go:\n${six}\nEnjoy` });
  const r = await call(createApp(m.deps), '/suggestions', { method: 'POST', headers: auth });
  assertEquals(r.status, 200);
  assertEquals(await r.json(), JSON.parse(six));
  assertEquals(m.anthropicCalls[0].model, 'claude-haiku-4-5');
  assertEquals(m.anthropicCalls[0].max_tokens, 1024);
  // Context came from the user's own (RLS-scoped) client.
  assert(m.log.filter((q) => ['shows', 'services', 'show_dislikes'].includes(q.table)).every((q) => q.client === 'user:good-token'));

  const garbage = await call(createApp(makeDeps({ anthropicText: 'no json here' }).deps), '/suggestions', { method: 'POST', headers: auth });
  assertEquals(garbage.status, 500);
  assertEquals(await garbage.json(), { error: 'Could not parse AI response' });

  const thrower = makeDeps({ anthropicText: () => { throw Object.assign(new Error('overloaded'), { status: 529 }); } });
  const fail = await call(createApp(thrower.deps), '/suggestions', { method: 'POST', headers: auth });
  assertEquals(fail.status, 500);
  assertEquals(await fail.json(), { error: 'Failed to generate suggestions' });

  const bad = await call(createApp(makeDeps().deps), '/suggestions/replace', { method: 'POST', ...json({ existing: 'x' }) });
  assertEquals(bad.status, 400);

  const rep = makeDeps({ anthropicText: '{"title":"B","why":"w","service":"s","genre":"g"}' });
  const ok = await call(createApp(rep.deps), '/suggestions/replace', { method: 'POST', ...json({ existing: [{ title: 'A' }], index: 3 }) });
  assertEquals(await ok.json(), { suggestion: { title: 'B', why: 'w', service: 's', genre: 'g' }, index: 3 });
  assertEquals(rep.anthropicCalls[0].max_tokens, 256);
});

Deno.test('shows: /:id/episodes/watched is not treated as an episode id', async () => {
  const m = makeDeps({ answer: (q) => (q.table === 'shows' ? { data: { id: 's1' } } : { data: null }) });
  const r = await call(createApp(m.deps), '/shows/s1/episodes/watched', { method: 'PUT', ...json({}) });
  assertEquals(await r.json(), { ok: true });
  const upd = m.log.find((q) => q.table === 'episodes')!;
  assertEquals(upd.ops[0], ['update', [{ watched: true }]]);
  assertEquals(upd.ops.slice(1), [['eq', ['show_id', 's1']]]);
});

Deno.test('shows: someone else\'s show is a 404', async () => {
  const m = makeDeps({ answer: (q) => (q.table === 'shows' ? { data: null, error: { message: 'no rows', code: 'PGRST116' } } : {}) });
  const r = await call(createApp(m.deps), '/shows/other/episodes', { headers: auth });
  assertEquals(r.status, 404);
  assertEquals(await r.json(), { error: 'Show not found' });
});

Deno.test('services: validation, 201 on create, 204 on delete, scoped to user', async () => {
  const m = makeDeps({ answer: (q) => ({ data: { id: 'svc1', table: q.table } }) });
  const app = createApp(m.deps);
  assertEquals((await call(app, '/services', { method: 'POST', ...json({}) })).status, 400);
  const created = await call(app, '/services', { method: 'POST', ...json({ name: 'Netflix', cost_monthly: 15.49 }) });
  assertEquals(created.status, 201);
  const ins = m.log.find((q) => q.ops[0]?.[0] === 'insert')!;
  assertEquals(ins.ops[0][1][0], { user_id: 'user-1', name: 'Netflix', cost_monthly: 15.49, billing_date: null, is_free: false, cancel_url: null, active: true });
  const del = await call(app, '/services/svc1', { method: 'DELETE', headers: auth });
  assertEquals(del.status, 204);
  assertEquals(m.log.at(-1)!.ops, [['delete', []], ['eq', ['id', 'svc1']], ['eq', ['user_id', 'user-1']]]);
});

Deno.test('account: preferences, feedback validation, deletion', async () => {
  const m = makeDeps({ answer: (q) => (q.table === 'users' ? { data: { email_reminders: false, stripe_customer_id: null } } : {}) });
  const app = createApp(m.deps);
  assertEquals(await (await call(app, '/account/preferences', { headers: auth })).json(), { email_reminders: false });
  assertEquals((await call(app, '/account/preferences', { method: 'PATCH', ...json({ email_reminders: 'yes' }) })).status, 400);
  assertEquals((await call(app, '/account/feedback', { method: 'POST', ...json({ message: 'hi' }) })).status, 400);
  assertEquals((await call(app, '/account/feedback', { method: 'POST', ...json({ message: 'x'.repeat(5001) }) })).status, 400);

  const del = await call(app, '/account', { method: 'DELETE', headers: auth });
  assertEquals(del.status, 200);
  assertEquals(await del.json(), { success: true, cancelledSubscriptions: 0 });
  assertEquals(m.log.at(-1)!.table, 'auth.admin.deleteUser');
});

Deno.test('waitlist: validation and duplicate email', async () => {
  const dup = makeDeps({ answer: () => ({ error: { message: 'duplicate', code: '23505' } }) });
  const app = createApp(dup.deps);
  const h = { headers: { 'Content-Type': 'application/json' } };
  assertEquals((await call(app, '/waitlist', { method: 'POST', ...h, body: '{"email":"nope"}' })).status, 400);
  const r = await call(app, '/waitlist', { method: 'POST', ...h, body: '{"email":"a@b.co"}' });
  assertEquals(r.status, 200);
  assertEquals(await r.json(), { message: 'You are already on the waitlist!' });
});
