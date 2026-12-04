// The staff inbox: who sees which notification, each event once, read and unread. (The NSE clients' notices are raised
// by the NSE backend and filed here by the notice feed: test/nse-backend.test.ts.) Uses DATABASE_URL in a throwaway schema.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';

process.env['DB_SCHEMA'] = `admin_test_${randomBytes(4).toString('hex')}`;
process.env['ADMIN_DATA_KEY'] = randomBytes(32).toString('base64');

const { closeDb, migrate, run } = await import('../src/db.ts');
const { seedRoles } = await import('../src/auth.ts');
const { handle, Router } = await import('../src/http.ts');
const { newToken, tokenId, newId } = await import('../src/security.ts');
const { notify, notificationRoutes } = await import('../src/notifications.ts');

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

async function call(who: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1/admin${path}`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}` }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

before(async () => {
  await migrate();
  await seedRoles();
  await staff('ops', 'OPERATIONS');
  await staff('support', 'SUPPORT');
  const router = new Router();
  notificationRoutes(router);
  server = createServer((req, res) => void handle(router, '/api/v1/admin', req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => {
  server.close();
  await run(`DROP SCHEMA ${process.env['DB_SCHEMA']} CASCADE`);
  await closeDb();
});

test('a notice reaches the permission it names, or the one person; each event once', async () => {
  const huf = { key: 'huf:x:consent', kind: 'HUF' as const, severity: 'MEDIUM' as const, title: 'Karta gave consent: A HUF', detail: 'Ready.', href: '/onboarding/hufs/x', permission: 'hufs.manage' };
  await notify(huf);
  await notify({ ...huf, title: 'a repeat' });
  await notify({ key: 'ticket:1:assigned', kind: 'Support', severity: 'HIGH', title: 'Ticket #1 assigned to you', detail: 'Refund', href: '/support/1', permission: null, staffId: ids['support']! });

  const ops = (await call('ops', 'GET', '/notifications')).json.data;
  assert.deepEqual(ops.items.map((i: any) => i.title), ['Karta gave consent: A HUF'], 'once, and not the ticket meant for support');
  assert.equal(ops.unread, 1);
  const sup = (await call('support', 'GET', '/notifications')).json.data;
  assert.deepEqual(sup.items.map((i: any) => [i.title, i.forYou, i.assignee]), [['Ticket #1 assigned to you', true, 'support']], 'support has no hufs.manage');

  const id = ops.items[0].id;
  assert.equal((await call('ops', 'POST', `/notifications/${id}/read`)).status, 200);
  assert.equal((await call('ops', 'GET', '/notifications')).json.data.unread, 0);
  assert.equal((await call('support', 'GET', '/notifications')).json.data.unread, 1, 'reads are per person');
  await call('ops', 'POST', `/notifications/${id}/read`, { read: false });
  assert.equal((await call('ops', 'GET', '/notifications')).json.data.items[0].read, false);
  await call('support', 'POST', '/notifications/read-all');
  assert.equal((await call('support', 'GET', '/notifications')).json.data.unread, 0);
});
