// The NSE backend (repo NSE-BACKEND, its own service and database) does everything with NSE Invest: onboarding
// individuals, HUFs and companies, their documents, orders, mandates and SIPs. This admin backend never talks to NSE
// itself. It signs staff in, checks their permission (hufs.manage), and passes the call on with the service key, the
// staff member's id and name, and the visitor's IP. The dashboard's URLs stay as they were (/hufs/..., /individuals/...,
// /public/huf-consent/...), so the dashboard doesn't know there is a second service.
// Fintech Primitives (the app's investors) stays where it was: the app backend's Admin API (upstream.ts).
import { randomUUID } from 'node:crypto';

import { audit, authenticate, need } from './auth.ts';
import { config } from './config.ts';
import { Download, HttpError, type Ctx, type Handler, type Router } from './http.ts';

/** NSE calls can be slow (60 s each), and "Create investor" makes several in a row. */
const TimeoutMs = 180_000;

export const nseBackendConfigured = (): boolean => Boolean(config.nseBackend.key);

function headersFor(ctx: Ctx | null): Record<string, string> {
  const h: Record<string, string> = { 'x-nse-service-key': config.nseBackend.key, accept: 'application/json' };
  if (ctx?.staff) {
    h['x-staff-id'] = ctx.staff.id;
    // Headers are ASCII: a name like "Ashish Kumār" goes URI-encoded.
    h['x-staff-name'] = encodeURIComponent(ctx.staff.fullName);
  }
  if (ctx?.ip) {
    h['x-client-ip'] = ctx.ip;
    // Only an IP the dashboard vouched for (DASHBOARD_PROXY_KEY) is the visitor's own: the NSE backend records it as a
    // karta's consent evidence only then (in production).
    h['x-client-ip-vouched'] = ctx.ipFromDashboard ? '1' : '0';
  }
  if (ctx?.userAgent) h['x-client-user-agent'] = ctx.userAgent;
  return h;
}

async function send(method: string, pathAndQuery: string, body: unknown, ctx: Ctx | null): Promise<Response> {
  if (!nseBackendConfigured()) throw HttpError.unavailable('The NSE backend is not configured on this server (NSE_BACKEND_URL, NSE_BACKEND_KEY).');
  // One id for this call on both sides: every NSE backend log line of it carries this id, so a failure seen here is
  // found there by searching for it.
  const requestId = randomUUID();
  try {
    return await fetch(`${config.nseBackend.url}${pathAndQuery}`, {
      method,
      headers: { ...headersFor(ctx), 'x-request-id': requestId, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TimeoutMs),
    });
  } catch (error) {
    const timedOut = (error as Error).name === 'TimeoutError';
    console.error(`[nse-backend] ${method} ${pathAndQuery.split('?')[0]} ${timedOut ? 'timed out' : 'unreachable'} (request ${requestId}): ${(error as Error).message}`);
    throw new HttpError(502, 'NSE_BACKEND_UNAVAILABLE', timedOut
      ? 'The NSE backend took too long to answer. If you were sending something to NSE, check the client before trying again.'
      : "Couldn't reach the NSE backend. Try again in a minute.", { requestId });
  }
}

/** The NSE backend's answer as this API's own: its data, a file, nothing (204), or its error with the same status. */
async function answer(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) {
    const disposition = res.headers.get('content-disposition') ?? '';
    const name = disposition.match(/filename="([^"]+)"/)?.[1] ?? 'download';
    return new Download(name, type || 'application/octet-stream', Buffer.from(await res.arrayBuffer()), disposition.startsWith('inline'));
  }
  const json = (await res.json().catch(() => null)) as { data?: unknown; error?: { code?: string; message?: string } & Record<string, unknown> } | null;
  if (res.ok) return json?.data;
  const { code, message, ...details } = json?.error ?? {};
  throw new HttpError(res.status, code ?? 'NSE_BACKEND_ERROR', message ?? `The NSE backend answered HTTP ${res.status}.`, details);
}

/** A background read (no staff member): the Investors list rows, compliance findings, notices, counts. */
export async function nseBackend<T>(pathAndQuery: string): Promise<T> {
  return (await answer(await send('GET', pathAndQuery, undefined, null))) as T;
}

/** Passes the call on as it came: same method, path, query and body. Changes are also logged here, by staff member. */
const proxy: Handler = async (ctx) => {
  const query = ctx.query.toString();
  const result = await answer(await send(ctx.method, `${ctx.path}${query ? `?${query}` : ''}`, ctx.body, ctx));
  if (ctx.staff && ctx.method !== 'GET') await audit(ctx, `nse.${ctx.method.toLowerCase()}`, ctx.path);
  return result;
};

/** Every NSE screen's API, passed on to the NSE backend. */
export function nseRoutes(router: Router): void {
  const staff = [authenticate('full'), need('hufs.manage')];
  for (const area of ['/hufs', '/individuals']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE'] as const) {
      router.add(method, area, ...staff, proxy);
      router.add(method, `${area}/*`, ...staff, proxy);
    }
  }
  // The karta's / signatory's consent page: no staff session, the unguessable token in the URL is the key.
  router.get('/public/huf-consent/:token', proxy);
  router.post('/public/huf-consent/:token', proxy);
}
