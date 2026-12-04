// The admin's side of the NSE backend (nse-backend.ts) against a stand-in for it: NSE screens are passed on only for
// staff with hufs.manage, with the service key, who is acting and the visitor's IP; answers, errors and files come back
// as they were; the NSE backend's notices are filed once each; its compliance findings become alerts, and an
// unreachable NSE backend never closes them. Uses DATABASE_URL in a throwaway schema.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { after, before, test } from 'node:test';

process.env['DB_SCHEMA'] = `admin_test_${randomBytes(4).toString('hex')}`;
process.env['ADMIN_DATA_KEY'] = randomBytes(32).toString('base64');
process.env['NSE_BACKEND_KEY'] = 'test-nse-service-key-0123456789abcdef0123';
process.env['DASHBOARD_PROXY_KEY'] = 'test-dashboard-key';

const { closeDb, migrate, run, all } = await import('../src/db.ts');
const { seedRoles } = await import('../src/auth.ts');
const { config } = await import('../src/config.ts');
const { handle, Router } = await import('../src/http.ts');
const { newToken, tokenId, newId } = await import('../src/security.ts');
const { nseRoutes } = await import('../src/nse-backend.ts');
const { pullNseNotices } = await import('../src/notifications.ts');
const { nseDetections } = await import('../src/routes/compliance.ts');

// --- a stand-in for the NSE backend ------------------------------------------------------------------------------
const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
let up = true;
let notices: { seq: number; key: string; kind: string; severity: string; title: string; detail: string; href: string; permission: string | null }[] = [];
const nse = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
  const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (!up) return json(503, { error: { code: 'DOWN', message: 'down' } });
  if (req.headers['x-nse-service-key'] !== process.env['NSE_BACKEND_KEY']) return json(401, { error: { code: 'UNAUTHENTICATED', message: 'no key' } });
  const url = new URL(req.url!, 'http://x');
  if (url.pathname === '/nse/v1/hufs/options') return json(200, { data: { nse: { environment: 'UAT' } } });
  if (url.pathname.endsWith('/create')) return json(400, { error: { code: 'VALIDATION_ERROR', message: 'Verify the PAN first.', fields: { pan: 'Press Verify PAN.' } } });
  if (url.pathname.endsWith('/aof')) { res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="RSP0000003_AOF.pdf"' }); return res.end('%PDF-1.4 x'); }
  if (url.pathname === '/nse/v1/notices') {
    const after = Number(url.searchParams.get('after'));
    const items = notices.filter((n) => n.seq > after);
    return json(200, { data: { items, next: items.at(-1)?.seq ?? after } });
  }
  if (url.pathname === '/nse/v1/compliance') {
    return json(200, { data: [{ kind: 'FATCA_REJECTED', severity: 'HIGH', dedupeKey: 'huf_fatca_rejected:h1', userExtId: null, entity: { type: 'huf', id: 'h1' }, title: 'FATCA rejected for X HUF', detail: 'KFin.' }] });
  }
  return json(200, { data: { method: req.method, path: url.pathname, query: url.search } });
});

let server: Server;
let base = '';
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

async function staff(name: string, role: string) {
  const id = newId();
  const now = new Date().toISOString();
  await run('INSERT INTO staff (id, email, full_name, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?, 0, ?)', id, `${name}@risips.test`, name, 'x', now);
  await run('INSERT INTO staff_roles (staff_id, role_key) VALUES (?, ?)', id, role);
  const token = newToken();
  await run("INSERT INTO sessions (id, staff_id, mfa_state, created_at, expires_at, last_seen_at) VALUES (?, ?, 'VERIFIED', ?, ?, ?)", tokenId(token), id, now, new Date(Date.now() + 3_600_000).toISOString(), now);
  tokens[name] = token;
  ids[name] = id;
}

async function call(who: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/api/v1/admin${path}`, {
    method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

before(async () => {
  await migrate();
  await seedRoles();
  await staff('Asha Kumār', 'OPERATIONS');
  await staff('support', 'SUPPORT');
  await new Promise<void>((resolve) => nse.listen(0, '127.0.0.1', resolve));
  config.nseBackend.url = `http://127.0.0.1:${(nse.address() as { port: number }).port}/nse/v1`;
  const router = new Router();
  nseRoutes(router);
  server = createServer((req, res) => void handle(router, '/api/v1/admin', req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => {
  server.close();
  nse.close();
  await run(`DROP SCHEMA ${process.env['DB_SCHEMA']} CASCADE`);
  await closeDb();
});

test('NSE screens are passed on for staff with hufs.manage, with the key, who is acting, and the query and body', async () => {
  assert.equal((await call(null, 'GET', '/hufs')).status, 401, 'no session');
  assert.equal((await call('support', 'GET', '/hufs')).status, 403, 'support has no hufs.manage');
  assert.equal(seen.length, 0, 'neither reached the NSE backend');

  let res = await call('Asha Kumār', 'GET', '/hufs?type=COMPANY&status=DRAFT');
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as any).data, { method: 'GET', path: '/nse/v1/hufs', query: '?type=COMPANY&status=DRAFT' });
  const h = seen.at(-1)!.headers;
  assert.equal(h['x-nse-service-key'], process.env['NSE_BACKEND_KEY']);
  assert.equal(h['x-staff-id'], ids['Asha Kumār']);
  assert.equal(decodeURIComponent(String(h['x-staff-name'])), 'Asha Kumār');

  res = await call('Asha Kumār', 'PUT', '/individuals/11111111-1111-4111-8111-111111111111/steps/bank', { accountNo: '1234' });
  assert.equal(((await res.json()) as any).data.path, '/nse/v1/individuals/11111111-1111-4111-8111-111111111111/steps/bank');
  assert.deepEqual(JSON.parse(seen.at(-1)!.body), { accountNo: '1234' });
  assert.equal((await all("SELECT 1 FROM audit_log WHERE action = 'nse.put'")).length, 1, 'changes are logged here too');
});

test("the NSE backend's errors and files come back as they were", async () => {
  let res = await call('Asha Kumār', 'POST', '/individuals/11111111-1111-4111-8111-111111111111/create');
  assert.equal(res.status, 400);
  assert.deepEqual(((await res.json()) as any).error, { code: 'VALIDATION_ERROR', message: 'Verify the PAN first.', fields: { pan: 'Press Verify PAN.' } });
  res = await call('Asha Kumār', 'GET', '/individuals/11111111-1111-4111-8111-111111111111/aof');
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition') ?? '', /filename="RSP0000003_AOF.pdf"/);
  assert.equal(Buffer.from(await res.arrayBuffer()).toString(), '%PDF-1.4 x');
});

test("the karta's consent page needs no session; only an IP the dashboard vouched for is passed as vouched", async () => {
  await call(null, 'POST', '/public/huf-consent/abc', { agree: true }, { 'x-risips-client-ip': '203.0.113.50', 'x-risips-proxy-key': 'test-dashboard-key' });
  let h = seen.at(-1)!.headers;
  assert.equal(h['x-client-ip'], '203.0.113.50');
  assert.equal(h['x-client-ip-vouched'], '1');
  assert.equal(h['x-staff-id'], undefined);
  await call(null, 'POST', '/public/huf-consent/abc', { agree: true }, { 'x-risips-client-ip': '203.0.113.50', 'x-risips-proxy-key': 'wrong' });
  h = seen.at(-1)!.headers;
  assert.notEqual(h['x-client-ip'], '203.0.113.50');
  assert.equal(h['x-client-ip-vouched'], '0');
});

test("the NSE backend's notices are filed once each, in order", async () => {
  notices = [
    { seq: 1, key: 'huf-event:e1', kind: 'Investor', severity: 'LOW', title: 'ASHA RAO is active on NSE', detail: 'RSP0000003 can invest now.', href: '/investors/onboarding/x', permission: 'hufs.manage' },
    { seq: 2, key: 'huf:x:fatca-rejected:kfin:', kind: 'HUF', severity: 'HIGH', title: "KFin rejected X HUF's FATCA", detail: '.', href: '/onboarding/hufs/x', permission: 'hufs.manage' },
  ];
  assert.equal(await pullNseNotices(), 2);
  assert.equal(await pullNseNotices(), 0, 'read after the last one filed');
  notices.push({ seq: 3, key: 'huf-event:e1', kind: 'Investor', severity: 'LOW', title: 'a repeat of the same event', detail: '.', href: '/', permission: 'hufs.manage' });
  await pullNseNotices();
  const filed = await all<{ title: string }>("SELECT title FROM notifications WHERE key LIKE 'huf%' ORDER BY created_at");
  assert.deepEqual(filed.map((n) => n.title), ['ASHA RAO is active on NSE', "KFin rejected X HUF's FATCA"]);
});

test('compliance: the NSE backend\'s findings come through; when it is down they are unknown (null), not cleared', async () => {
  const found = await nseDetections();
  assert.equal(found?.[0]?.dedupeKey, 'huf_fatca_rejected:h1');
  up = false;
  try {
    assert.equal(await nseDetections(), null);
    const res = await call('Asha Kumār', 'GET', '/hufs');
    assert.equal(res.status, 503, "the NSE backend's own status comes back");
  } finally {
    up = true;
  }
});

test('Investors book: the Pending KYC and KYC Rejections cards count over everyone', async () => {
  const { kycSummary } = await import('../src/routes/investor-book.ts');
  const now = Date.now();
  const row = (over: Record<string, unknown>) => ({
    id: newId(), href: '/x', name: 'X', guardianName: null, type: 'ADULT', source: 'NSE', pan: null, family: null, folios: 0, aum: '0.00', activeSips: 0,
    kyc: 'PENDING', kycStage: 'IDENTITY_CHECK', kycRejection: null, kycResubmitted: false, addedBy: 'Ops', status: 'INACTIVE', elss: false, onboarding: true,
    onboardedAt: new Date(now - 3 * 86_400_000).toISOString(), ...over,
  }) as never;
  const rejection = (daysAgo: number) => ({ reason: 'r', category: 'NAME_MISMATCH', source: 'DIGIO', at: new Date(now - daysAgo * 86_400_000).toISOString(), attempts: 1, fixable: true });
  const s = kycSummary([
    row({}),
    row({ onboardedAt: new Date(now).toISOString(), kycResubmitted: true }),
    row({ kyc: 'REJECTED', kycStage: null, kycRejection: rejection(2) }),
    row({ kyc: 'REJECTED', kycStage: null, kycRejection: rejection(10) }),
    row({ kyc: 'VERIFIED', kycStage: null, onboardedAt: new Date(now - 30 * 86_400_000).toISOString() }),
  ]);
  assert.equal(s.pending, 2);
  assert.equal(s.pendingAddedToday, 1);
  assert.equal(s.oldestPendingSince, new Date(now - 3 * 86_400_000).toISOString(), 'the verified investor is not waiting');
  assert.equal(s.rejected, 2);
  assert.equal(s.rejectedThisWeek, 1);
  assert.equal(s.resubmitted, 1);
});
