// How SIP, SWP and STP instalments reach the dashboard: plan state, the up-front payment and the transactions rows.
// Pure mapping, so no database and no Admin API; the settings below only satisfy config.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env['DATABASE_URL'] ??= 'postgres://test:test@127.0.0.1:1/test';
process.env['ADMIN_API_BASE_URL'] ??= 'http://127.0.0.1:1';
process.env['ADMIN_API_KEY'] ??= 'test';

const { firstPayment, settledPlan } = await import('../src/upstream.ts');
const { findInstallment, monitorInstallments } = await import('../src/map.ts');
type UpOrder = import('../src/upstream.ts').UpOrder;

// The shape of a real SIP from the Admin API (23 Oct 2026), its first ₹100 paid by UPI up front.
const sip = (state: string, flags: { received?: boolean; failed?: boolean }, planState = 'awaiting_payment'): UpOrder => ({
  id: 'mfpp_test',
  kind: 'sip',
  isin: 'INF109K01Z48',
  fund: null,
  amount: 100,
  units: null,
  nav: null,
  state: planState,
  first_payment_received: flags.received ?? false,
  first_payment_failed: flags.failed ?? false,
  created_at: '2026-10-23 07:19:16',
  updated_at: '2026-10-23 09:15:36',
  user_id: 7,
  installments: [{ id: 'mfp_test', state, amount: 100, scheduled_on: '2026-10-23', traded_on: null, upfront: true }],
});
const paymentOf = (plan: UpOrder) => monitorInstallments(plan, undefined)[0]!.view.payment?.status ?? null;

test("the up-front payment follows the instalment's own state, not the app's flags", () => {
  assert.equal(firstPayment(sip('pending', {})), 'PENDING');
  assert.equal(firstPayment(sip('pending', { received: true })), 'SUCCESS'); // paid, FP not moved on yet
  assert.equal(firstPayment(sip('submitted', { received: true })), 'SUCCESS');
  // The app clears first_payment_received once the instalment is allotted: still paid.
  assert.equal(firstPayment(sip('successful', { received: false }, 'active')), 'SUCCESS');
  // FP raises the up-front instalment already submitted, before the investor pays: not proof of payment.
  assert.equal(firstPayment(sip('submitted', {})), 'PENDING');
  assert.equal(firstPayment(sip('confirmed', {})), 'PENDING');
  assert.equal(firstPayment(sip('failed', { failed: true })), 'FAILED');
  assert.equal(firstPayment(sip('pending', { failed: true })), 'FAILED');
  // Paid, then the order failed at the fund house: the payment itself still went through.
  assert.equal(firstPayment(sip('failed', { received: true })), 'SUCCESS');
  assert.equal(firstPayment({ ...sip('pending', {}), installments: [] }), null);
});

test('a paid SIP runs as "Payment received" until allotted, an unpaid one keeps waiting', async () => {
  const { toPlan } = await import('../src/map.ts');
  const { sipStatusOf } = await import('../src/routes/sips.ts');
  const paid = settledPlan(sip('submitted', { received: true }));
  assert.equal(paid.state, 'active');
  assert.equal(paid['allotment_pending'], true);
  assert.equal(toPlan(paid).state, 'payment_received');
  assert.equal(sipStatusOf(paid), 'PAYMENT_RECEIVED');
  // submitted with no payment yet: the checkout was opened, not paid (it expires as fp_payment_url_unused)
  const unpaid = settledPlan(sip('submitted', { received: false }));
  assert.equal(unpaid.state, 'awaiting_payment');
  assert.equal(sipStatusOf(unpaid), 'AWAITING_PAYMENT');
  assert.equal(settledPlan(sip('pending', {})).state, 'awaiting_payment');
  assert.equal(settledPlan(sip('failed', { failed: true }, 'failed')).state, 'failed');
  // allotted: plain active, no marker
  const allotted = settledPlan(sip('successful', {}, 'active'));
  assert.equal(allotted['allotment_pending'], undefined);
  assert.equal(toPlan(allotted).state, 'active');
});

test('a SIP FP calls active with nothing paid yet is Scheduled, not Active', async () => {
  const { toPlan } = await import('../src/map.ts');
  const { sipStatusOf } = await import('../src/routes/sips.ts');
  // No up-front payment, first AutoPay instalment on 05 Jan: FP already says active (PROD: 0 of 120, shown "Active")
  const fresh: UpOrder = { ...sip('successful', {}, 'active'), installments: [] };
  assert.equal(toPlan(fresh).state, 'scheduled');
  assert.equal(sipStatusOf(fresh), 'SCHEDULED');
  // its first AutoPay instalment sent for debit, not paid yet: still scheduled
  const debiting = { ...fresh, installments: [{ id: 'mfp_1', state: 'submitted', amount: 100, scheduled_on: '2027-01-05' }] };
  assert.equal(sipStatusOf(debiting), 'SCHEDULED');
  // the first instalment allotted, or the app's paid_count says one was: Active
  assert.equal(toPlan({ ...fresh, installments: [{ id: 'mfp_1', state: 'successful', amount: 100 }] }).state, 'active');
  assert.equal(sipStatusOf({ ...fresh, paid_count: 1 }), 'ACTIVE');
  // a failed first debit is Bounced, a paused one Paused: those win over Scheduled
  assert.equal(sipStatusOf({ ...fresh, installments: [{ id: 'mfp_1', state: 'failed', amount: 100, scheduled_on: '2027-01-05' }] }), 'BOUNCED');
  assert.equal(sipStatusOf({ ...fresh, pause: { started: true, from: '2026-12-01', to: '2027-01-31' } }), 'PAUSED');
});

test('the transactions row shows the up-front payment the same way', () => {
  assert.equal(paymentOf(sip('successful', { received: false }, 'active')), 'SUCCESS');
  assert.equal(paymentOf(sip('submitted', { received: true })), 'SUCCESS');
  assert.equal(paymentOf(sip('pending', {})), 'PENDING');
  assert.equal(paymentOf(sip('failed', { failed: true })), 'FAILED');
  // Mandate instalments carry no payment of their own.
  const mandate = { ...sip('successful', {}, 'active'), installments: [{ id: 'mfp_later', state: 'pending', amount: 100, scheduled_on: '2026-11-24' }] };
  assert.equal(paymentOf(mandate), null);
});

test('instalments become typed rows that can be found and refreshed through their plan', () => {
  const plan = sip('successful', {}, 'active');
  const [row] = monitorInstallments(plan, undefined);
  assert.equal(row!.view.type, 'SIP_INSTALLMENT');
  assert.equal(row!.view.kind, 'purchase');
  assert.equal(row!.view.state, 'SUCCESSFUL');
  assert.equal(row!.refreshId, 'mfpp_test');
  assert.equal(findInstallment([plan], row!.view.id)?.installment['id'], 'mfp_test');

  const swp = { ...plan, id: 'mfrp_test', kind: 'swp', installments: [{ id: 'mfr_test', state: 'pending', amount: 100, scheduled_on: '2026-10-01' }] };
  const [withdrawal] = monitorInstallments(swp, undefined, Date.parse('2026-10-05T00:00:00Z'));
  assert.equal(withdrawal!.view.type, 'SWP_INSTALLMENT');
  assert.equal(withdrawal!.view.kind, 'redemption');
  // Nobody waits on the investor for a scheduled withdrawal.
  assert.equal(withdrawal!.view.flag, null);
});

test('Active SIPs status: bounced when the latest instalment failed, paused while skipping, ended plans by state', async () => {
  const { sipStatusOf } = await import('../src/routes/sips.ts');
  const plan = (state: string, installments: Record<string, unknown>[], extra: Record<string, unknown> = {}): UpOrder =>
    ({ ...sip('successful', {}, state), installments, ...extra });
  const ok = (day: string) => ({ state: 'successful', scheduled_on: day });
  const bad = (day: string) => ({ state: 'failed', scheduled_on: day });
  assert.equal(sipStatusOf(plan('active', [ok('2026-09-05'), ok('2026-10-05')])), 'ACTIVE');
  assert.equal(sipStatusOf(plan('active', [ok('2026-09-05'), bad('2026-10-05')])), 'BOUNCED');
  assert.equal(sipStatusOf(plan('active', [bad('2026-09-05'), ok('2026-10-05')])), 'ACTIVE', 'a later success clears it');
  assert.equal(sipStatusOf(plan('active', [ok('2026-10-05')], { pause: { from: '2026-11-01', to: '2026-12-31' } })), 'PAUSED');
  assert.equal(sipStatusOf(plan('awaiting_payment', [{ state: 'submitted', scheduled_on: '2026-11-20' }])), 'AWAITING_PAYMENT');
  assert.equal(sipStatusOf(plan('cancelled', [bad('2026-10-05')])), 'CANCELLED');
  assert.equal(sipStatusOf(plan('completed', [])), 'COMPLETED');
  assert.equal(sipStatusOf(plan('failed', [])), 'FAILED');
});

test('transactions export: date ranges in India dates, the financial year from 1 April', async () => {
  const { rangeDates } = await import('../src/routes/transactions.ts');
  const at = Date.parse('2026-11-24T20:00:00+05:30');
  assert.equal(rangeDates('current', at), null);
  assert.deepEqual(rangeDates('today', at), { from: '2026-11-24', to: '2026-11-24' });
  assert.deepEqual(rangeDates('last7', at), { from: '2026-11-18', to: '2026-11-24' });
  assert.deepEqual(rangeDates('thisMonth', at), { from: '2026-11-01', to: '2026-11-24' });
  assert.deepEqual(rangeDates('fy', at), { from: '2026-04-01', to: '2026-11-24' });
  assert.deepEqual(rangeDates('fy', Date.parse('2027-02-10T10:00:00+05:30')), { from: '2026-04-01', to: '2027-02-10' });
  assert.deepEqual(rangeDates('all', at), { from: null, to: null });
});

test('a modified SIP: the old one says Modified and links to the new one, and the new one links back', async () => {
  const { sipStatusOf } = await import('../src/routes/sips.ts');
  const { toPlan } = await import('../src/map.ts');
  const { uuidFor } = await import('../src/security.ts');
  const old: UpOrder = { ...sip('successful', {}, 'cancelled'), id: 'mfpp_old', status: 'Modified', replaced_by: 'mfpp_new', cancellation_code: 'invest_later' };
  const neu: UpOrder = { ...sip('successful', {}, 'active'), id: 'mfpp_new', replaces: 'mfpp_old' };
  assert.equal(sipStatusOf(old), 'MODIFIED');
  assert.equal(sipStatusOf(neu), 'ACTIVE');
  const o = toPlan(old), n = toPlan(neu);
  assert.equal(o.modified, true);
  assert.equal(o.replacedById, uuidFor('plan', 'mfpp_new'));
  assert.equal(o.cancellationReason, 'Modified (replaced by a new SIP)');
  assert.equal(n.replacesId, uuidFor('plan', 'mfpp_old'));
  assert.equal(n.modified, false);
});

test('a plain cancel keeps CANCELLED and its reason in words', async () => {
  const { sipStatusOf } = await import('../src/routes/sips.ts');
  const { toPlan } = await import('../src/map.ts');
  const c: UpOrder = { ...sip('successful', {}, 'cancelled'), cancellation_code: 'amount_not_available' };
  assert.equal(sipStatusOf(c), 'CANCELLED');
  assert.equal(toPlan(c).cancellationReason, 'Amount not available');
  assert.equal(toPlan(c).modified, false);
});

test('an instalment still in progress is not counted as failed (Akshita\'s SIPs, 26 Nov: "1 failed" on a submitted one)', async () => {
  const { toPlan } = await import('../src/map.ts');
  const inFlight = toPlan({ ...sip('submitted', { received: true }, 'awaiting_payment'), paid_count: 0 });
  assert.equal(inFlight.installmentsPlaced, 1);
  assert.equal(inFlight.installmentsSucceeded, 0);
  assert.equal(inFlight.installmentsFailed, 0);
  assert.equal(toPlan(sip('failed', { failed: true })).installmentsFailed, 1);
  assert.equal(toPlan(sip('successful', {}, 'active')).installmentsFailed, 0);
});
