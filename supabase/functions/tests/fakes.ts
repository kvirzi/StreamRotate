// Minimal fakes for unit tests. The Supabase fake records every query and
// answers from a handler, so tests can assert what was asked AND control what
// comes back.
import type { Deps } from '../api/lib/deps.ts';

export type Query = { table: string; ops: [string, unknown[]][]; client: string };
export type Answer = { data?: unknown; error?: { message: string; code?: string } | null };

export function fakeSupabase(name: string, log: Query[], answer: (q: Query) => Answer) {
  const builder = (q: Query): any =>
    new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') {
          const res = { data: null, error: null, ...answer(q) };
          return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(res).then(ok, fail);
        }
        return (...args: unknown[]) => { q.ops.push([prop, args]); return builder(q); };
      },
    });
  return {
    from(table: string) { const q: Query = { table, ops: [], client: name }; log.push(q); return builder(q); },
    auth: {
      getUser: async (token: string) =>
        token === 'good-token'
          ? { data: { user: { id: 'user-1', email: 'u1@example.com' } }, error: null }
          : token === 'throw-token' ? Promise.reject(new Error('network')) : { data: { user: null }, error: { message: 'bad' } },
      admin: { deleteUser: async (id: string) => { log.push({ table: 'auth.admin.deleteUser', ops: [['id', [id]]], client: name }); return { error: null }; } },
    },
  };
}

export function makeDeps(opts: {
  env?: Record<string, string>;
  answer?: (q: Query) => Answer;
  anthropicText?: string | (() => never);
  fetch?: typeof fetch;
} = {}) {
  const log: Query[] = [];
  const answer = opts.answer ?? (() => ({ data: [], error: null }));
  const anthropicCalls: any[] = [];
  const deps = {
    env: (n: string) => ({ TMDB_API_KEY: 'tmdb-test', ...opts.env })[n],
    supabaseAdmin: fakeSupabase('admin', log, answer),
    userClient: (token: string) => fakeSupabase(`user:${token}`, log, answer),
    anthropic: {
      messages: {
        create: async (params: any) => {
          anthropicCalls.push(params);
          if (typeof opts.anthropicText === 'function') opts.anthropicText();
          return { content: [{ type: 'text', text: opts.anthropicText ?? '[]' }] };
        },
      },
    },
    stripe: null,
    fetch: opts.fetch ?? (async () => new Response('{}', { status: 200 })),
  } as unknown as Deps;
  return { deps, log, anthropicCalls };
}

export const auth = { Authorization: 'Bearer good-token' };
export const json = (body: unknown, extra: Record<string, string> = {}) => ({
  headers: { 'Content-Type': 'application/json', ...auth, ...extra },
  body: JSON.stringify(body),
});
