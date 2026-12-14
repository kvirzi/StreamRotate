import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types.ts';

// Port of the Express setup: cors({ origin: allowlist-callback, credentials: true })
// with the cors package's defaults for methods and allowed headers.
const BASE_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'https://streamrotate.com',
  'https://www.streamrotate.com',
  'capacitor://localhost',
  'ionic://localhost',
];
const ALLOW_METHODS = 'GET,HEAD,PUT,PATCH,POST,DELETE';

export function allowedOrigins(env: (n: string) => string | undefined): string[] {
  return [
    ...BASE_ORIGINS,
    ...(env('FRONTEND_URL') ? [env('FRONTEND_URL')!] : []),
    ...(env('PUBLIC_API_URL') ? [env('PUBLIC_API_URL')!] : []),
  ];
}

export const cors: MiddlewareHandler<AppEnv> = async (c, next) => {
  const origin = c.req.header('origin');
  const isPreflight = c.req.method === 'OPTIONS';

  if (origin && !allowedOrigins(c.var.deps.env).includes(origin)) {
    // Express passed an Error to next(), which produced a 500. Browsers block
    // the response either way; keep the status and say why.
    return c.json({ error: `CORS: origin ${origin} not allowed` }, 500);
  }

  const headers: Record<string, string> = {};
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Vary'] = 'Origin';
  }

  if (isPreflight) {
    headers['Access-Control-Allow-Methods'] = ALLOW_METHODS;
    const reqHeaders = c.req.header('access-control-request-headers');
    if (reqHeaders) {
      headers['Access-Control-Allow-Headers'] = reqHeaders;
      headers['Vary'] = headers['Vary'] ? `${headers['Vary']}, Access-Control-Request-Headers` : 'Access-Control-Request-Headers';
    }
    return new Response(null, { status: 204, headers: { ...headers, 'Content-Length': '0' } });
  }

  await next();
  for (const [k, v] of Object.entries(headers)) c.res.headers.set(k, v);
};
