# StreamRotate API: Supabase Edge Function

One function, `api`, replaces the Express backend on Railway. Every route
keeps its path under `/api`, so the frontend only changes its base URL:

```
VITE_API_URL=https://<project-ref>.supabase.co/functions/v1
# frontend calls  ${VITE_API_URL}/api/services  →  function "api", path /api/services
```

| Phase | Routes | Status |
|---|---|---|
| 1 | `/api/tmdb/*`, `/api/suggestions*`, `/api/services*`, `/api/shows*` (incl. episodes), `/api/account*`, `/api/waitlist`, `/api/health` | done |
| 2 | `/api/notify/*` (signup webhook, reminders, refresh, unsubscribe, bot cleanup) + pg_cron + signup trigger | done |
| 3 | `/api/stripe/*` (checkout, portal, webhook with signature check + idempotency) | done |

Differences from Express (intentional, minor):
- Health check is `/api/health` (everything in this function lives under `/api`).
- Malformed JSON bodies get `400 {"error":"Invalid JSON body"}` instead of an HTML error page.
- An unhandled exception returns `500 {"error":"Internal server error"}` (Express 4 left the request hanging).
- Owner notification emails go to the `OWNER_EMAIL` secret instead of an address hardcoded in the source.
- The unsubscribe page is plain text: Supabase serves function responses on `*.supabase.co` as `text/plain`.
- `billing-reminders` / `refresh-shows` accept `?onlyAtEasternHour=N` (used by pg_cron; see below).
- `billing-reminders` without `?days=` uses `BILLING_REMINDER_DAYS` (default 3), like the old scheduler.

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
| `STRIPE_SECRET_KEY` | checkout, portal, account deletion | a Stripe **test-mode** key (`sk_test_…`) |
| `STRIPE_WEBHOOK_SECRET` | webhook signature check | the test-mode endpoint's `whsec_…` |
| `STRIPE_PRO_MONTHLY_PRICE_ID` / `STRIPE_PRO_ANNUAL_PRICE_ID` | checkout | test-mode price ids |
| `RESEND_API_KEY` | feedback email | optional on staging |
| `EMAIL_DRY_RUN` | log emails instead of sending | `true` on staging |
| `OWNER_EMAIL` | where feedback/signup/payment notices go | your address |
| `FRONTEND_URL` | CORS + Stripe redirect URLs | `https://streamrotate.com` |
| `PUBLIC_API_URL` | CORS + base of unsubscribe links in emails | `https://<ref>.supabase.co/functions/v1` (**required**, or links point at the frontend) |
| `WEBHOOK_SECRET` | `/api/notify/*` header check + unsubscribe link signing | production: the **same value as Railway** (keeps old links valid) |
| `BILLING_REMINDER_DAYS` | reminder lead time(s), e.g. `3,1` | optional, default `3` |

## Daily jobs and signup webhook (database side)

`supabase/migrations/20261201120000_api_caller_and_signup_trigger.sql` adds
`private.call_api()` (pg_net) and the `notify-signup` trigger on `auth.users`;
`20261201120100_daily_jobs_pg_cron.sql` schedules:

| Job | Schedule (UTC) | Runs at |
|---|---|---|
| `streamrotate-refresh-shows` | `0 7,8 * * *` | 3am US Eastern |
| `streamrotate-billing-reminders` | `0 13,14 * * *` | 9am US Eastern |

Each job fires at both candidate UTC hours; the function skips the one that
isn't the target Eastern hour, so daylight saving is handled. The function URL
and webhook secret come from Vault (`streamrotate_api_url`,
`streamrotate_webhook_secret`), never plain text in SQL.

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
