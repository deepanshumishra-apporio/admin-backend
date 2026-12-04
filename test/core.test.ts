// Checks of the pieces everything else leans on. Run with `npm test`. Uses DATABASE_URL, in a throwaway schema
// that is dropped afterwards; the Admin API is not called.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';

process.env['DB_SCHEMA'] = `admin_test_${randomBytes(4).toString('hex')}`;
process.env['ADMIN_DATA_KEY'] ??= randomBytes(32).toString('base64');

const { closeDb, migrate, run } = await import('../src/db.ts');
const { toCsv } = await import('../src/http.ts');
const { flagOf, iso, factsFor, toMonitored, investorDetail, fatcaRejection } = await import('../src/map.ts');
const {
  hashPassword, verifyPassword, uuidFor, extIdOf, flushIds, verifyTotp, newTotpSecret, passwordProblem, totpCounter, sealSecret, openSecret,
} = await import('../src/security.ts');
const { connectFailed } = await import('../src/upstream.ts');
const { seedRoles } = await import('../src/auth.ts');

before(async () => {
  await migrate();
  await seedRoles();
});
after(async () => {
  await flushIds();
  await run(`DROP SCHEMA ${process.env['DB_SCHEMA']} CASCADE`);
  await closeDb();
});

test('the schema is created and the built-in roles are seeded', async () => {
  const { all } = await import('../src/db.ts');
  const roles = await all<{ key: string }>('SELECT key FROM roles ORDER BY key');
  assert.deepEqual(roles.map((r) => r.key), ['COMPLIANCE', 'OPERATIONS', 'SUPER_ADMIN', 'SUPPORT', 'VIEWER']);
});

const order = (over: Record<string, unknown>) => ({
  id: 'mfp_1', kind: 'purchase', isin: 'INF109KC19T7', amount: 100, units: null, nav: null, state: 'submitted',
  created_at: '2026-10-19 06:49:02', updated_at: '2026-10-19 06:49:02', user_id: 1, ...over,
}) as never;

test('Admin API timestamps without a zone are read as UTC', () => {
  assert.equal(iso('2026-10-21 04:34:20'), '2026-10-21T04:34:20.000Z');
  assert.equal(iso('2026-10-21T14:54:13+05:30'), '2026-10-21T09:24:13.000Z');
  assert.equal(iso('2026-10-19'), '2026-10-19');
  assert.equal(iso(null), null);
});

test('UUIDs are stable, valid and map back to the app backend id, also from the database', async () => {
  const a = uuidFor('investor', 2);
  assert.equal(a, uuidFor('investor', '2'));
  assert.notEqual(a, uuidFor('order', 2));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(await extIdOf('investor', a), '2');
  assert.equal(await extIdOf('order', a), null);
  await flushIds();
  const { one } = await import('../src/db.ts');
  assert.deepEqual(await one('SELECT kind, ext_id FROM id_map WHERE uuid = ?', a), { kind: 'investor', ext_id: '2' });
});

test('passwords hash and verify; weak ones are refused', () => {
  const hash = hashPassword('Correct-horse-42');
  assert.ok(verifyPassword('Correct-horse-42', hash));
  assert.ok(!verifyPassword('correct-horse-42', hash));
  assert.ok(passwordProblem('short1', 'a@b.c'));
  assert.ok(passwordProblem('akashakashakash1', 'akash@x.in'));
  assert.equal(passwordProblem('Long-enough-pass-9', 'akash@x.in'), null);
});

test('TOTP matches RFC 6238 and accepts one step of drift', () => {
  const secret = newTotpSecret();
  assert.equal(secret.length, 32);
  // Recompute the current code independently.
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code = String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
  assert.ok(verifyTotp(secret, code));
  assert.ok(!verifyTotp(secret, code === '000000' ? '111111' : '000000'));
  // the step a code belongs to, so the same code can be refused a second time
  assert.equal(totpCounter(secret, code), Math.floor(Date.now() / 30_000));
  // secrets are stored sealed; older plain ones still open
  const sealed = sealSecret(secret);
  assert.ok(sealed.startsWith('v1.') && !sealed.includes(secret));
  assert.equal(openSecret(sealed), secret);
  assert.equal(openSecret(secret), secret);
});

test('an app backend that never answered may have acted; only a refused connection means nothing changed', () => {
  const failed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  assert.ok(connectFailed(failed('ECONNREFUSED')));
  assert.ok(!connectFailed(failed('ECONNRESET')));
  assert.ok(!connectFailed(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
});

test('order flags follow the original rules', () => {
  const now = Date.parse('2026-10-25T00:00:00Z');
  assert.equal(flagOf(order({ state: 'failed' }), now), 'FAILED');
  assert.equal(flagOf(order({ state: 'submitted' }), now), 'STUCK_AT_RTA');
  assert.equal(flagOf(order({ state: 'submitted', updated_at: '2026-10-24 12:00:00' }), now), null);
  assert.equal(flagOf(order({ state: 'pending', payment: { id: 1, status: 'SUCCESS' } }), now), 'PAID_NOT_CONFIRMED');
  assert.equal(flagOf(order({ state: 'pending' }), now), 'AWAITING_INVESTOR');
});

test('investor facts: stage, KYC and invested amount', () => {
  const up = { id: 1, name: 'A', email: 'a@x.in', mobile: '9', stage: 'active', kyc_compliant: true, pan_masked: '*******51C',
    signed_up_at: '2026-10-19 06:29:05', onboarded_at: '2026-10-19T06:32:54.071Z', orders: 2, plans: 0 };
  const facts = factsFor(up, [order({ state: 'successful' }), order({ id: 'mfp_2', state: 'failed' })], new Map());
  assert.equal(facts.stage, 'INVESTED');
  assert.equal(facts.kycStatus, 'COMPLETED');
  assert.equal(facts.investedAmount, 100);
  const fresh = factsFor({ ...up, stage: 'pan', kyc_compliant: false, onboarded_at: null }, [], new Map(), { pan_readiness: 'kyc_unavailable' });
  assert.equal(fresh.stage, 'KYC');
  assert.equal(fresh.kycStatus, 'PAN_CHECK_FAILED');
  const view = toMonitored(order({ state: 'successful', succeeded_at: '2026-10-21T14:54:13+05:30' }), facts);
  assert.equal(view.state, 'SUCCESSFUL');
  assert.equal(view.investor.id, uuidFor('investor', 1));
});

test('a HUF: account type, its onboarding steps, the karta link, no nominee, FATCA rejection', () => {
  const up = { id: 7, name: 'XYZ HUF', email: 'karta@x.in', mobile: '9', stage: 'huf-nse', kyc_compliant: true, pan_masked: '******234A',
    signed_up_at: '2026-10-27 07:40:00', onboarded_at: null, orders: 0, plans: 0, account_type: 'huf' as const, karta_id: 3 };
  const facts = factsFor(up, [], new Map());
  assert.equal(facts.accountType, 'HUF');
  assert.equal(facts.stage, 'ACCOUNT_SETUP');
  assert.equal(factsFor({ ...up, stage: 'huf-pan', kyc_compliant: false }, [], new Map()).stage, 'KYC');
  assert.equal(factsFor({ ...up, account_type: undefined }, [], new Map()).accountType, 'INDIVIDUAL');

  const investor = {
    ...up, dob: '2007-01-15', gender: null,
    huf: { formed_on: '2007-01-15', karta: { id: 3, name: 'Ram Kumar', pan_masked: '******234P' }, coparceners: [{ name: 'Sita', relationship: 'wife' }] },
    nse: { client_code: 'RSPH000001', registered_at: '2026-10-27 08:41:00', bank_status: 'ACTIVE', authorised: null,
      fatca: { cams: { status: 'NOT_SENT' as const }, kfin: { status: 'REJECTED' as const, remark: 'MISSING/INVALID UBO_EXCH FOR THIS PAN' } } },
  };
  const detail = investorDetail({ investor, orders: [], sips: [], stps: [], swps: [] }, null, new Map());
  assert.equal(detail.summary.accountType, 'HUF');
  assert.equal(detail.profile.taxStatus, 'HUF');
  assert.equal(detail.profile.dateOfBirth, null);
  assert.equal(detail.nomination.notApplicable, true);
  assert.deepEqual(detail.huf?.karta, { id: uuidFor('investor', 3), name: 'Ram Kumar', pan: '******234P' });
  assert.equal(detail.huf?.formedOn, '2007-01-15');
  assert.equal(detail.nse?.fatca?.kfin.status, 'REJECTED');
  assert.ok(detail.timeline.some((e) => e.event === 'Registered on NSE as RSPH000001'));
  assert.deepEqual(fatcaRejection(investor), { registrar: 'KFin', remark: 'MISSING/INVALID UBO_EXCH FOR THIS PAN' });
  assert.equal(investorDetail({ investor: { ...up, account_type: undefined }, orders: [], sips: [], stps: [], swps: [] }, null, new Map()).huf, null);
});

test("a new sign-up: the app's portfolio has no summary or holdings yet, and the record still opens", () => {
  const investor = { id: 9, name: 'New User', email: 'n@x.in', mobile: '9', stage: 'signup', kyc_compliant: false, pan_masked: null,
    signed_up_at: '2026-11-04 06:10:00', onboarded_at: null, orders: 0, plans: 0 };
  const detail = investorDetail({ investor, orders: [], sips: [], stps: [], swps: [] }, {} as never, new Map());
  assert.equal(detail.summary.accountType, 'INDIVIDUAL');
  assert.equal(detail.summary.stage, 'SIGNED_UP');
});

test("the record shows the app's mandate and fresh KYC; an older app without them shows what it did before", () => {
  const investor = { id: 12, name: 'Sip User', email: 's@x.in', mobile: '9', stage: 'active', kyc_compliant: true, pan_masked: '******123A',
    signed_up_at: '2026-10-01 06:10:00', onboarded_at: '2026-10-02 06:10:00', orders: 0, plans: 1, nominee_opted_out: true };
  const sip = { id: 'mfpp_1', kind: 'sip', isin: 'INF1', amount: 1000, units: null, nav: null, state: 'active', created_at: '2026-10-03 06:10:00',
    updated_at: '2026-10-03 06:10:00', user_id: 12, next_debit: '2026-11-10', consent: { at: '2026-10-03T06:10:00.000Z', via: 'otp' } };
  const mandate = { id: '77', status: 'APPROVED', type: 'E_MANDATE', limit: 50000, umrn_masked: '****5678', valid_from: null, valid_to: null, created_at: '2026-10-03 06:00:00' };
  const kyc = { fresh: true, form_status: 'failed', form_reason: 'Signature unclear', submitted_at: '2026-10-02 06:00:00', expires_at: null, kra_checked_at: null, kra_approved_at: null };

  const now = investorDetail({ investor: { ...investor, mandate, kyc }, orders: [], sips: [sip], stps: [], swps: [] }, null, new Map());
  assert.deepEqual(now.mandates, [{ id: '77', type: 'E_MANDATE', status: 'APPROVED', limit: '50000.00', approvedAt: null, createdAt: '2026-10-03T06:00:00.000Z' }]);
  assert.deepEqual(now.investments.plans.sips[0]!.mandate, { type: 'E_MANDATE', status: 'APPROVED' });
  assert.equal(now.investments.upcoming[0]!.mandateReady, true);
  assert.equal(now.kyc.forms[0]!.status, 'failed');
  assert.equal(now.kyc.forms[0]!.reason, 'Signature unclear');

  const older = investorDetail({ investor, orders: [], sips: [sip], stps: [], swps: [] }, null, new Map());
  assert.deepEqual(older.mandates, []);
  assert.equal(older.investments.plans.sips[0]!.mandate, null);
  assert.equal(older.investments.upcoming[0]!.mandateReady, null, 'unknown, not "not ready"');
  assert.deepEqual(older.kyc.forms, []);
});

test('CSV escapes quotes and neutralises formulas', () => {
  const csv = toCsv([{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], [{ a: '=HYPERLINK("x")', b: -12.5 }]);
  assert.equal(csv, '﻿A,B\r\n"\'=HYPERLINK(""x"")",-12.5\r\n');
});

test('dashboard asset classes: by AMFI category, index funds by what they track, ELSS by sub-category or name', async () => {
  const { assetClassOf, isElss } = await import('../src/valuation.ts');
  const f = (category: string, sub_category = '', name = 'X') => ({ isin: 'INF000000000', name, category, sub_category });
  assert.equal(assetClassOf(f('Equity', 'Flexi Cap')), 'EQUITY');
  assert.equal(assetClassOf(f('Debt', 'Liquid')), 'DEBT');
  assert.equal(assetClassOf(f('Hybrid', 'Arbitrage')), 'HYBRID');
  assert.equal(assetClassOf(f('Solution', 'Retirement')), 'HYBRID');
  assert.equal(assetClassOf(f('Index', 'Index Funds')), 'EQUITY');
  assert.equal(assetClassOf(f('Index', 'Index Funds - Debt Funds')), 'DEBT');
  assert.equal(assetClassOf(f('Fund of funds', 'FoF Domestic')), 'OTHER');
  assert.equal(assetClassOf(null), 'OTHER');
  assert.ok(isElss(f('Equity', 'ELSS- Tax Saver')));
  assert.ok(isElss(f('Equity', '', 'Axis ELSS Tax Saver Fund')));
  assert.ok(!isElss(f('Equity', 'Flexi Cap')));
});

test('the record lists every linked bank account (primary first, removed ones left out) and every AutoPay', () => {
  const investor = { id: 14, name: 'Two Banks', email: 't@x.in', mobile: '9', stage: 'active', kyc_compliant: true, pan_masked: '******123A',
    signed_up_at: '2026-10-01 06:10:00', onboarded_at: '2026-10-02 06:10:00', orders: 0, plans: 0,
    bank: { account_masked: '********1952', ifsc: 'HDFC0000250', bank_name: 'HDFC BANK', verified: true } };
  const bank = (id: number, last4: string, primary: boolean, removed_at: string | null = null) => ({
    id, account_masked: `********${last4}`, ifsc: 'HDFC0000250', bank_name: 'HDFC BANK', branch: null, verified: true, primary, added_at: null, removed_at });
  const mandate = (id: string, type: string, status: string, limit: number, bank_account_id: number) =>
    ({ id, status, type, limit, umrn_masked: null, valid_from: null, valid_to: null, created_at: '2026-12-01 06:00:00', bank_account_id });
  const banks = [bank(1, '0001', false), bank(2, '1952', true), bank(3, '0003', false, '2026-11-20T00:00:00Z')];
  const mandates = [mandate('10', 'UPI', 'APPROVED', 100000, 2), mandate('11', 'E_MANDATE', 'CREATED', 500000, 1)];

  const d = investorDetail({ investor: { ...investor, banks, mandate: mandates[0], mandates }, orders: [], sips: [], stps: [], swps: [] }, null, new Map());
  assert.deepEqual(d.bankAccounts.map((b) => [b.accountNumber, b.isPayout]), [['********1952', true], ['********0001', false]]);
  assert.equal(d.bankAccounts[0]!.id, uuidFor('bank', 14), 'the primary keeps the id the single account had');
  assert.notEqual(d.bankAccounts[1]!.id, d.bankAccounts[0]!.id);
  assert.deepEqual(d.mandates.map((m) => [m.id, m.type, m.status, m.limit]), [['10', 'UPI', 'APPROVED', '100000.00'], ['11', 'E_MANDATE', 'CREATED', '500000.00']]);

  // an older app backend: the onboarding account and the mandate in use, as before
  const older = investorDetail({ investor: { ...investor, mandate: mandates[0] }, orders: [], sips: [], stps: [], swps: [] }, null, new Map());
  assert.deepEqual(older.bankAccounts.map((b) => b.accountNumber), ['********1952']);
  assert.deepEqual(older.mandates.map((m) => m.id), ['10']);
});
