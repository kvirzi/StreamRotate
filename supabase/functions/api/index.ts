// Supabase Edge Function entrypoint: StreamRotate API (replaces the Express
// backend on Railway). All routes live under /api, so the frontend only
// changes VITE_API_URL to https://<project-ref>.supabase.co/functions/v1
import { createApp } from './app.ts';
import { realDeps } from './lib/deps.ts';

const app = createApp(realDeps());
Deno.serve(app.fetch);
