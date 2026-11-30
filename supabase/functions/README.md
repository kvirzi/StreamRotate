# StreamRotate API: Supabase Edge Function

One function, `api`, replaces the Express backend on Railway. Every route
keeps its path under `/api`, so the frontend only changes its base URL:

```
VITE_API_URL=https://<project-ref>.supabase.co/functions/v1
# frontend calls  ${VITE_API_URL}/api/services  →  function "api", path /api/services
```

| Phase | Routes | Status |
|---|---|---|
| 1 | `/api/tmdb/*`, `/api/suggestions*`, `/api/services*`, `/api/shows*` (incl. episodes), `/api/account*`, `/api/waitlist`, `/api/health` | this PR |
| 2 | `/api/notify/*` (signup webhook, reminders, refresh, unsubscribe, bot cleanup) + pg_cron | next |
| 3 | `/api/stripe/*` (checkout, portal, webhook) | later |

Differences from Express (intentional, minor):
- Health check is `/api/health` (everything in this function lives under `/api`).
- Malformed JSON bodies get `400 {"error":"Invalid JSON body"}` instead of an HTML error page.
- An unhandled exception returns `500 {"error":"Internal server error"}` (Express 4 left the request hanging).
- Owner notification emails go to the `OWNER_EMAIL` secret instead of an address hardcoded in the source.

## Layout

```
supabase/config.toml            verify_jwt = false for api (auth is checked in code)
supabase/functions/api/
  index.ts                      Deno.serve entrypoint
  app.ts                        Hono app: CORS, JSON body, auth, routes
  lib/                          deps (clients), cors, auth, email, accountDeletion, episodeSync
  routes/                       one file per Express router
supabase/functions/tests/
  api.test.ts                   unit tests with fakes (no network)
  contract.ts                   end-to-end test against a deployed function
supabase/staging/00_baseline_from_production.sql   staging schema (never run on prod)
```

## Secrets

Supabase provides `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`
automatically. Set the rest under **Project → Edge Functions → Secrets**:

| Name | Needed for | Staging value |
|---|---|---|
| `TMDB_API_KEY` | TMDB proxy, episode sync | same TMDB read-access token as Railway |
| `ANTHROPIC_API_KEY` | suggestions | same key as Railway (or a separate low-limit key) |
| `STRIPE_SECRET_KEY` | account deletion (cancels subscriptions) | a Stripe **test-mode** key (`sk_test_…`) |
| `RESEND_API_KEY` | feedback email | optional on staging |
| `EMAIL_DRY_RUN` | log emails instead of sending | `true` on staging |
| `OWNER_EMAIL` | where feedback/signup/payment notices go | your address |
| `FRONTEND_URL` | CORS + Stripe redirect URLs | `https://streamrotate.com` |
| `PUBLIC_API_URL` | CORS + unsubscribe links (phase 2) | the function URL |

## Test

```bash
# unit tests (from supabase/functions)
deno test --config api/deno.json --allow-env tests/api.test.ts

# end-to-end against a deployed function (staging); see the header of contract.ts
deno run --allow-net --allow-env tests/contract.ts
```

## Deploy

```bash
supabase functions deploy api --project-ref <ref> --no-verify-jwt
```
