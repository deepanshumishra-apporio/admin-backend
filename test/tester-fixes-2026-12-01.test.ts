// Production tester fixes, 1 Dec 2026: PROD-ADM-001 (SIP per month on one footing), PROD-ADM-002 (a pause that hasn't
// begun is not "Paused"), PROD-ADM-006 (order tiles count instalments too), PROD-ADM-007 (name / DOB checks),
// PROD-ADM-018 (no made-up payment time). Pure mapping: no database and no Admin API.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env['DATABASE_URL'] ??= 'postgres://test:test@127.0.0.1:1/test';
process.env['ADMIN_API_BASE_URL'] ??= 'http://127.0.0.1:1';
process.env['ADMIN_API_KEY'] ??= 'test';

const { monthlyAmount, pausedNow, investments, toMonitored } = await import('../src/map.ts');
const { sipStatusOf } = await import('../src/routes/sips.ts');
type UpOrder = import('../src/upstream.ts').UpOrder;

const plan = (extra: Partial<UpOrder>): UpOrder => ({
  id: 'mfpp_x', kind: 'sip', isin: 'INF109K01Z48', fund: null, amount: 500, units: null, nav: null, state: 'active',
  created_at: '2026-11-03 10:00:00', updated_at: '2026-11-03 10:00:00', user_id: 4, installments: [], ...extra,
});

test('SIP per month: a daily SIP counts every day of the month, a monthly one its amount', () => {
  assert.equal(Math.round(monthlyAmount(plan({ frequency: 'calendar_day_daily', amount: 500 }))), 15208);
  assert.equal(monthlyAmount(plan({ frequency: 'monthly', amount: 1000 })), 1000);
  assert.equal(monthlyAmount(plan({ frequency: null, amount: 1000 })), 1000);
});

test('a pause is "Paused" only once it has begun', () => {
  const now = Date.parse('2026-11-30T12:00:00+05:30');
  // the app backend says so
  assert.equal(pausedNow(plan({ pause: { started: false, from: '2027-01-02' } }), now), false);
  assert.equal(pausedNow(plan({ pause: { started: true, from: '2027-01-02' } }), now), true);
  // an older app backend: worked out from the first skipped date (the skip window opens 2 days before it)
  assert.equal(pausedNow(plan({ pause: { from: '2027-01-02' } }), now), false);
  assert.equal(pausedNow(plan({ pause: { from: '2026-12-02' } }), now), true);
  assert.equal(pausedNow(plan({}), now), false);
  // (one instalment paid: with none it would be Scheduled, not Active)
  const paid = [{ id: 'mfp_1', state: 'successful', amount: 500, scheduled_on: '2026-11-05' }];
  assert.equal(sipStatusOf(plan({ installments: paid, pause: { started: false, from: '2027-01-02' } })), 'ACTIVE');
  assert.equal(sipStatusOf(plan({ pause: { started: true, from: '2026-12-02' } })), 'PAUSED');
});

test('order tiles count SIP instalments, as the charts do', () => {
  const lumpsum: UpOrder = { ...plan({}), id: 'mfp_l', kind: 'purchase', amount: 1000, state: 'successful' };
  const sip = plan({ installments: [
    { id: 'mfp_1', state: 'successful', amount: 500, scheduled_on: '2026-11-27' },
    { id: 'mfp_2', state: 'submitted', amount: 500, scheduled_on: '2026-11-28' },
    { id: 'mfp_3', state: 'failed', amount: 500, scheduled_on: '2026-11-29' },
  ] });
  const t = investments(4, [lumpsum], [sip], null).orderTotals;
  assert.equal(t.purchased, '1500.00');
  assert.equal(t.inFlight, 1);
  assert.equal(t.failed, 1);
});

test('a paid purchase carries no payment time (the app backend has none; its last update is not one)', () => {
  const o: UpOrder = { ...plan({}), id: 'mfp_p', kind: 'purchase', state: 'submitted', payment: { id: 9, status: 'SUCCESS' }, updated_at: '2026-11-26 09:08:00' };
  assert.deepEqual(toMonitored(o, undefined).payment, { status: 'SUCCESS', at: null });
});
