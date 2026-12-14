// Turns the Admin API's records into the shapes the dashboard renders (admin-risips/src/types/admin-api.types.ts).
// Money and units go out as decimal strings, dates as ISO strings, ids as the UUIDs from `uuidFor`.
import { config } from './config.ts';
import { uuidFor } from './security.ts';
import {
  firstPayment,
  type Lists, type UpDetailResponse, type UpFatcaStatus, type UpFund, type UpHolding, type UpInvestor, type UpInvestorDetail, type UpMandate, type UpOrder, type UpPortfolio,
} from './upstream.ts';

// --- vocabularies ------------------------------------------------------------------------------

export const KycStatuses = ['NOT_STARTED', 'PAN_CHECK_FAILED', 'IN_PROGRESS', 'FAILED', 'EXPIRED', 'COMPLETED'] as const;
export type KycStatus = (typeof KycStatuses)[number];
export const JourneyStages = ['SIGNED_UP', 'KYC', 'KYC_COMPLETED', 'PROFILE', 'ACCOUNT_SETUP', 'READY_TO_INVEST', 'INVESTED'] as const;
export type JourneyStage = (typeof JourneyStages)[number];
export type KycNextStep = 'PROVIDE_DETAILS' | 'FETCH_PROOF' | 'UPLOAD_SIGNATURE' | 'ESIGN' | 'WAITING_ON_PROVIDER';
export const KycNextSteps: KycNextStep[] = ['PROVIDE_DETAILS', 'FETCH_PROOF', 'UPLOAD_SIGNATURE', 'ESIGN', 'WAITING_ON_PROVIDER'];
export const AccountTypes = ['INDIVIDUAL', 'HUF'] as const;
export type AccountType = (typeof AccountTypes)[number];
export const AccountTypeLabels: Record<AccountType, string> = { INDIVIDUAL: 'Individual', HUF: 'HUF' };

export const KycStatusLabels: Record<KycStatus, string> = {
  NOT_STARTED: 'Not started',
  PAN_CHECK_FAILED: 'PAN check not passed',
  IN_PROGRESS: 'In progress',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
  COMPLETED: 'Completed',
};
export const StageLabels: Record<JourneyStage, string> = {
  SIGNED_UP: 'Signed up',
  KYC: 'KYC pending',
  KYC_COMPLETED: 'KYC completed',
  PROFILE: 'Profile created',
  ACCOUNT_SETUP: 'Account setup',
  READY_TO_INVEST: 'Ready to invest',
  INVESTED: 'Invested',
};
export const NextStepLabels: Record<KycNextStep, string> = {
  PROVIDE_DETAILS: 'Filling details',
  FETCH_PROOF: 'Aadhaar (DigiLocker)',
  UPLOAD_SIGNATURE: 'Signature',
  ESIGN: 'e-Sign',
  WAITING_ON_PROVIDER: 'Waiting on KRA / provider',
};

/** The app's onboarding steps (risips backend `nextStep`) → the dashboard's journey stages. */
const StepStage: Record<string, JourneyStage> = {
  mobile: 'SIGNED_UP',
  pin: 'SIGNED_UP',
  pan: 'KYC',
  'pan-confirm': 'KYC',
  aadhaar: 'KYC',
  'selfie-intro': 'KYC',
  occupation: 'PROFILE',
  income: 'PROFILE',
  marital: 'PROFILE',
  father: 'PROFILE',
  address: 'PROFILE',
  bank: 'ACCOUNT_SETUP',
  'signature-consent': 'ACCOUNT_SETUP',
  nominee: 'ACCOUNT_SETUP',
  esign: 'ACCOUNT_SETUP',
  // A HUF, added from the karta's login: HUF PAN and KRA check, details, bank, NSE registration (UCC, FATCA, eLog),
  // then the karta's authorisation link.
  'huf-pan': 'KYC',
  'huf-details': 'PROFILE',
  'huf-bank': 'ACCOUNT_SETUP',
  'huf-nse': 'ACCOUNT_SETUP',
  'huf-authorise': 'ACCOUNT_SETUP',
};

export const KycStalledHours = 72;
const HourMs = 3_600_000;
export const IstOffsetMs = 5.5 * HourMs;

export const humanise = (value: string): string => {
  const text = value.toLowerCase().replaceAll('_', ' ').replaceAll('-', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

// --- primitives ------------------------------------------------------------------------------------

/** The Admin API mixes "2026-10-21 04:34:20" (UTC, no zone) with full ISO strings. */
export function iso(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const normalised = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const time = Date.parse(normalised);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

export const ms = (value: unknown): number => {
  const text = iso(value);
  return text ? Date.parse(text) : 0;
};

const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
export const money = (value: unknown): string | null => {
  const n = num(value);
  return n === null ? null : n.toFixed(2);
};
export const money0 = (value: unknown): string => money(value) ?? '0.00';
export const unitsOf = (value: unknown): string | null => {
  const n = num(value);
  return n === null ? null : n.toFixed(4);
};
const navOf = (value: unknown): string | null => {
  const n = num(value);
  return n === null ? null : n.toFixed(4);
};
const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** yyyy-mm-dd in India for an instant. */
export function istDate(instantMs: number): string {
  return new Date(instantMs + IstOffsetMs).toISOString().slice(0, 10);
}

// --- orders and plans -------------------------------------------------------------------------------

export const PlanKinds = { sip: 'SIP', stp: 'STP', swp: 'SWP' } as const;
export const OrderKinds = { purchase: 'PURCHASE', redemption: 'REDEMPTION', switch: 'SWITCH' } as const;
export type PlanKind = (typeof PlanKinds)[keyof typeof PlanKinds];
export type OrderKind = (typeof OrderKinds)[keyof typeof OrderKinds];

export const isPlan = (o: UpOrder): boolean => o.kind in PlanKinds;
export const isOrder = (o: UpOrder): boolean => o.kind in OrderKinds;
const ActivePlanStates = new Set(['active', 'confirmed', 'awaiting_payment']);
export const planActive = (p: UpOrder): boolean => ActivePlanStates.has(p.state);

/**
 * A SIP FP calls `active` whose first instalment has not been paid yet. FP marks a SIP active as soon as the investor
 * consents, before any money moves, so staff read "Active" as running when nothing has been debited. Until an
 * instalment is paid it is Scheduled; it is still a registered SIP, so it counts wherever live SIPs are counted.
 */
export const sipScheduled = (p: UpOrder): boolean =>
  p.kind === 'sip' && p.state === 'active' && p['allotment_pending'] !== true && !(Number(p['paid_count'] ?? 0) > 0) &&
  !installmentOrders(p).some((i) => i['state'] === 'successful' || i['state'] === 'reversed');

/** How many times a year each frequency debits, to put every SIP on a monthly footing. */
const PerYear: Record<string, number> = { daily: 250, calendar_day_daily: 365, weekly: 52, fortnightly: 26, monthly: 12, quarterly: 4, half_yearly: 2, yearly: 1 };
/**
 * A plan's amount per month: a daily ₹500 SIP is ₹500 × 365 / 12 a month, not ₹500. Every page that shows "SIP per
 * month" uses this, so the Dashboard, the Investors list and Active SIPs agree (PROD-ADM-001).
 */
export const monthlyAmount = (p: UpOrder): number => (Number(p.amount ?? 0) * (PerYear[p.frequency ?? 'monthly'] ?? 12)) / 12;

/**
 * A SIP that is skipping instalments now. A pause the investor has set up but that hasn't begun (FP's skip window opens
 * 2 days before the first skipped instalment) is not yet a pause: the SIP still debits (PROD-ADM-002). The app backend
 * says which in `pause.started`; an older one doesn't, so it's worked out from the first skipped date.
 */
export function pausedNow(p: UpOrder, now = Date.now()): boolean {
  const pause = p['pause'] as { started?: boolean; from?: string } | null | undefined;
  if (!pause) return false;
  if (typeof pause.started === 'boolean') return pause.started;
  return !pause.from || istDate(now) >= istDate(Date.parse(`${pause.from}T00:00:00+05:30`) - 2 * 24 * HourMs);
}
const TerminalStates = new Set(['successful', 'failed', 'cancelled', 'reversed']);
export const inFlight = (o: UpOrder): boolean => !TerminalStates.has(o.state);

const FailureLabels: Record<string, string> = {
  fp_payment_url_unused: 'The investor never used the payment link',
  payment_failed_by_user: 'The investor did not complete the payment',
  pg_payment_expired: 'The payment expired',
  order_failure_at_gateway: 'Rejected by the fund house',
  order_processing_error: 'Processing error at the exchange (ONDC)',
  pan_kyc_incomplete: "The investor's KYC is not complete",
  amount_not_available: 'Cancelled after the first payment failed',
};
export const failureReason = (o: UpOrder): string | null => {
  const code = o.failure_code ?? textOf(o.reason);
  if (!code) return null;
  return FailureLabels[code] ?? humanise(code);
};

const schemeName = (fund: UpFund | null | undefined, isin: string): string => fund?.name ?? isin;

/** Plan instalments as orders, when the Admin API includes them on a plan. */
function installmentOrders(plan: UpOrder): Record<string, unknown>[] {
  return Array.isArray(plan.installments) ? plan.installments : [];
}

export function toOrder(o: UpOrder) {
  const kind = OrderKinds[o.kind as keyof typeof OrderKinds] ?? 'PURCHASE';
  const done = o.state === 'successful';
  return {
    id: uuidFor('order', o.id),
    kind,
    source: 'ONE_TIME' as const,
    scheme: schemeName(o.fund, o.isin),
    toScheme: o.fund_to ? o.fund_to.name : null,
    amount: money(o.amount),
    units: null,
    allUnits: o.all_units === true,
    estimatedAmount: money(o.estimated_amount),
    // processed_* is what the fund house actually did; older payloads without it fall back to the requested figures.
    processedAmount: money(o.processed_amount) ?? (done ? money(o.amount) : null),
    processedUnits: unitsOf(o.processed_units) ?? unitsOf(o.units),
    price: navOf(o.nav),
    folioNumber: o.folio ?? null,
    state: o.state,
    failureReason: failureReason(o),
    placedAt: iso(o.created_at)!,
    completedAt: done ? iso(o.succeeded_at) ?? iso(o.updated_at) : null,
  };
}

/** One instalment of a plan, as an order row. */
export function installmentToOrder(plan: UpOrder, i: Record<string, unknown>, index: number) {
  const kind: OrderKind = plan.kind === 'swp' ? 'REDEMPTION' : plan.kind === 'stp' ? 'SWITCH' : 'PURCHASE';
  const state = textOf(i['state']) ?? 'pending';
  const id = textOf(i['id']) ?? `${plan.id}#${index}`;
  return {
    id: uuidFor('order', id),
    kind,
    source: PlanKinds[plan.kind as keyof typeof PlanKinds],
    scheme: schemeName(plan.fund, plan.isin),
    toScheme: plan.fund_to ? plan.fund_to.name : null,
    amount: money(i['amount'] ?? plan.amount),
    units: null,
    processedAmount: state === 'successful' ? money(i['amount'] ?? plan.amount) : null,
    processedUnits: unitsOf(i['units'] ?? i['units_out']),
    price: navOf(i['nav']),
    folioNumber: textOf(i['folio']) ?? plan.folio ?? null,
    state,
    failureReason: textOf(i['failure_code']) ? FailureLabels[i['failure_code'] as string] ?? humanise(i['failure_code'] as string) : null,
    placedAt: iso(i['created_at']) ?? iso(i['scheduled_on']) ?? iso(plan.created_at)!,
    completedAt: state === 'successful' ? iso(i['traded_on']) ?? iso(i['scheduled_on']) : null,
  };
}

/** The investor's AutoPay mandate as a SIP shows it; null when the app sent none (or is too old to send it). */
const sipMandate = (m: UpMandate | null | undefined) => (m ? { type: m.type ?? 'unknown', status: m.status ?? 'UNKNOWN' } : null);

/** A plan. A SIP debits through the investor's one AutoPay mandate, so it carries that mandate when it's known. */
export function toPlan(p: UpOrder, mandate: UpMandate | null = null) {
  const installments = installmentOrders(p);
  const succeeded = installments.filter((i) => i['state'] === 'successful').length;
  // only instalments that really failed: one still in progress (submitted, pending) is not a failure
  const failed = installments.filter((i) => i['state'] === 'failed').length;
  const pause = (p['pause'] ?? null) as Record<string, unknown> | null;
  const cancelled = p.state === 'cancelled';
  return {
    id: uuidFor('plan', p.id),
    kind: PlanKinds[p.kind as keyof typeof PlanKinds],
    scheme: schemeName(p.fund, p.isin),
    toScheme: p.fund_to ? p.fund_to.name : null,
    amount: money(p.amount),
    units: unitsOf(p['plan_units']),
    frequency: p.frequency ?? 'monthly',
    installmentDay: num(p.installment_day),
    // paid, units not allotted yet (settledPlan): "Payment received", as the app says; active at FP with no instalment
    // paid yet: "Scheduled" (sipScheduled)
    state: p['allotment_pending'] === true ? 'payment_received' : sipScheduled(p) ? 'scheduled' : p.state,
    startDate: iso(p.start_date),
    endDate: iso(p['end_date']),
    nextInstallmentDate: iso(p.next_debit ?? p.next_installment_date),
    previousInstallmentDate: iso(p.previous_installment_date),
    totalInstallments: num(p.number_of_installments) ?? 0,
    remainingInstallments: num(p.remaining_installments),
    installmentsPlaced: installments.length,
    installmentsSucceeded: num(p['paid_count']) ?? succeeded,
    installmentsFailed: failed,
    pause: pause ? { state: 'PAUSED', from: iso(pause['from']), to: iso(pause['to']) } : null,
    mandate: p.kind === 'sip' ? sipMandate(mandate) : null,
    folioNumber: p.folio ?? null,
    createdAt: iso(p.created_at)!,
    cancelledAt: cancelled ? iso(p.updated_at) : null,
    reason: failureReason(p),
    // A modified SIP: the app's Modify registers a new plan and cancels this one. Both ends link to each other.
    modified: cancelled && !!p.replaced_by,
    replacedById: p.replaced_by ? uuidFor('plan', p.replaced_by) : null,
    replacesId: p.replaces ? uuidFor('plan', p.replaces) : null,
    cancellationReason: cancelled ? cancelReasonOf(p) : null,
  };
}

/** FP's cancellation codes, in words. A modified SIP is cancelled with invest_later, so that one says "Modified". */
const CancelReasonLabels: Record<string, string> = {
  amount_not_available: 'Amount not available', investment_returns_not_as_expected: 'Returns not as expected',
  amc_support_not_satisfactory: 'Fund house support not satisfactory', exit_load_not_as_expected: 'Exit load not as expected',
  switch_to_other_scheme: 'Switching to another scheme', fund_manager_changed: 'Fund manager changed',
  investment_goal_complete: 'Investment goal complete', mandate_not_ready: 'AutoPay not ready', invest_later: 'Will invest later',
  customer_support_not_satisfactory: 'Customer support not satisfactory',
};
export function cancelReasonOf(p: UpOrder): string | null {
  if (p.replaced_by) return 'Modified (replaced by a new SIP)';
  const code = p.cancellation_code;
  return code ? CancelReasonLabels[code] ?? humanise(code) : null;
}

export function planInstallments(p: UpOrder) {
  return installmentOrders(p).map((i, index) => installmentToOrder(p, i, index));
}

// --- investor facts (derived once per list fetch) ---------------------------------------------------

export type Facts = {
  up: UpInvestor;
  id: string;
  accountType: AccountType;
  stage: JourneyStage;
  status: string;
  kycStatus: KycStatus;
  kycCompletedVia: 'KRA' | 'KYC_FORM' | null;
  kycNextStep: KycNextStep | null;
  kycStalled: boolean;
  invested: boolean;
  investedAmount: number;
  currentValue: number;
  activeSips: number;
  sipMonthlyAmount: number;
  nextSipDate: string | null;
  lastActivityAt: string;
  orders: UpOrder[];
  plans: UpOrder[];
};

export function kycStatusOf(up: UpInvestor, checks?: Record<string, unknown>): KycStatus {
  if (up.kyc_compliant) return 'COMPLETED';
  if (up.stage === 'mobile' || up.stage === 'pin') return 'NOT_STARTED';
  const readiness = checks?.['pan_readiness'];
  if (typeof readiness === 'string' && readiness !== 'verified') return 'PAN_CHECK_FAILED';
  return 'IN_PROGRESS';
}

function stageOf(up: UpInvestor, invested: boolean): JourneyStage {
  if (up.onboarded_at || up.stage === 'active') return invested ? 'INVESTED' : 'READY_TO_INVEST';
  return StepStage[up.stage] ?? (up.kyc_compliant ? 'PROFILE' : 'SIGNED_UP');
}

export const accountTypeOf = (up: UpInvestor): AccountType => (up.account_type === 'huf' ? 'HUF' : 'INDIVIDUAL');

const statusOf = (up: UpInvestor): string =>
  up.stage === 'deletion_requested' ? 'DELETION_REQUESTED' : up.stage === 'deleted' ? 'DELETED' : 'ACTIVE';

/** Net amount bought: successful purchases (lumpsum and SIP instalments) less successful redemptions. */
function investedAmountOf(orders: UpOrder[], plans: UpOrder[]): number {
  let total = 0;
  for (const o of orders) {
    if (o.state !== 'successful') continue;
    if (o.kind === 'purchase') total += Number(o.amount ?? 0);
    if (o.kind === 'redemption') total -= Number(o.amount ?? 0);
  }
  for (const p of plans) {
    if (p.kind !== 'sip') continue;
    for (const i of installmentOrders(p)) if (i['state'] === 'successful') total += Number(i['amount'] ?? p.amount ?? 0);
  }
  return Math.max(0, total);
}

export function factsFor(up: UpInvestor, all: UpOrder[], values: Map<number, number>, checks?: Record<string, unknown>): Facts {
  const orders = all.filter(isOrder);
  const plans = all.filter(isPlan);
  const invested = orders.some((o) => o.kind === 'purchase' && o.state === 'successful') ||
    plans.some((p) => installmentOrders(p).some((i) => i['state'] === 'successful'));
  const kycStatus = kycStatusOf(up, checks);
  const activeSips = plans.filter((p) => p.kind === 'sip' && planActive(p));
  const nextDates = activeSips.map((p) => iso(p.next_debit ?? p.next_installment_date)).filter((d): d is string => !!d).sort();
  const investedAmount = investedAmountOf(orders, plans);
  const activity = [up.signed_up_at, up.onboarded_at, ...all.map((o) => o.updated_at)].map(ms).filter(Boolean);
  const stalled = (kycStatus === 'IN_PROGRESS' || kycStatus === 'NOT_STARTED') && Date.now() - ms(up.signed_up_at) > KycStalledHours * HourMs;
  return {
    up,
    id: uuidFor('investor', up.id),
    accountType: accountTypeOf(up),
    stage: stageOf(up, invested),
    status: statusOf(up),
    kycStatus,
    kycCompletedVia: kycStatus === 'COMPLETED' ? 'KRA' : null,
    kycNextStep: kycStatus === 'IN_PROGRESS' ? (up.stage === 'aadhaar' ? 'FETCH_PROOF' : 'PROVIDE_DETAILS') : null,
    kycStalled: stalled,
    invested,
    investedAmount,
    currentValue: values.get(up.id) ?? investedAmount,
    activeSips: activeSips.length,
    sipMonthlyAmount: activeSips.reduce((sum, p) => sum + monthlyAmount(p), 0),
    nextSipDate: nextDates[0] ?? null,
    lastActivityAt: new Date(Math.max(...activity)).toISOString(),
    orders,
    plans,
  };
}

export function allFacts(lists: Lists, values: Map<number, number>): Facts[] {
  const byUser = new Map<number, UpOrder[]>();
  for (const o of lists.orders) {
    const list = byUser.get(o.user_id) ?? [];
    list.push(o);
    byUser.set(o.user_id, list);
  }
  return lists.investors
    .map((up) => factsFor(up, byUser.get(up.id) ?? [], values))
    .sort((a, b) => ms(b.up.signed_up_at) - ms(a.up.signed_up_at));
}

export function listItem(f: Facts) {
  return {
    id: f.id,
    name: f.up.name,
    email: f.up.email,
    phone: f.up.mobile ?? '',
    accountType: f.accountType,
    status: f.status,
    pan: f.up.pan_masked,
    stage: f.stage,
    kycStatus: f.kycStatus,
    kycCompletedVia: f.kycCompletedVia,
    kycNextStep: f.kycNextStep,
    investedAmount: money0(f.investedAmount),
    currentValue: money0(f.currentValue),
    activeSips: f.activeSips,
    sipMonthlyAmount: money0(f.sipMonthlyAmount),
    nextSipDate: f.nextSipDate,
    signedUpAt: iso(f.up.signed_up_at)!,
    lastLoginAt: null,
    lastActivityAt: f.lastActivityAt,
  };
}

export const supportInvestor = (f: Facts | undefined, extId: string) => ({
  id: uuidFor('investor', extId),
  name: f?.up.name ?? null,
  phone: f?.up.mobile ?? null,
  email: f?.up.email ?? null,
  pan: f?.up.pan_masked ?? null,
});

// --- transaction monitoring ------------------------------------------------------------------------

export type OrderFlag = 'FAILED' | 'PAID_NOT_CONFIRMED' | 'NOT_SUBMITTED' | 'STUCK_AT_RTA' | 'AWAITING_INVESTOR';
export const OrderFlags: OrderFlag[] = ['FAILED', 'PAID_NOT_CONFIRMED', 'NOT_SUBMITTED', 'STUCK_AT_RTA', 'AWAITING_INVESTOR'];
export const FlagLabels: Record<OrderFlag, string> = {
  FAILED: 'Failed',
  PAID_NOT_CONFIRMED: 'Paid, not confirmed',
  NOT_SUBMITTED: 'Confirmed, not submitted',
  STUCK_AT_RTA: 'Stuck at RTA',
  AWAITING_INVESTOR: 'Waiting on investor',
};

type FlagInput = {
  kind: string;
  state: string;
  paymentStatus: string | null;
  updatedMs: number;
  placedMs: number;
  /** False for mandate and scheduled instalments: nobody waits on the investor to consent or pay for those. */
  investorActs: boolean;
};

function flagFor(x: FlagInput, now: number): OrderFlag | null {
  const since = now - x.updatedMs;
  const placed = now - x.placedMs;
  if (x.state === 'failed' || x.state === 'reversed') return 'FAILED';
  if (x.kind === 'purchase' && (x.state === 'pending' || x.state === 'under_review') && x.paymentStatus === 'SUCCESS' && since > HourMs) {
    return 'PAID_NOT_CONFIRMED';
  }
  if (x.state === 'confirmed' && since > 24 * HourMs) return 'NOT_SUBMITTED';
  if (x.state === 'submitted' && since > 72 * HourMs) return 'STUCK_AT_RTA';
  if (x.investorActs && (x.state === 'pending' || x.state === 'under_review') && placed > 24 * HourMs) return 'AWAITING_INVESTOR';
  return null;
}

/** The same rules as the original API, timed from `updated_at` (the Admin API has no per-state timestamps). */
export function flagOf(o: UpOrder, now = Date.now()): OrderFlag | null {
  return flagFor(
    { kind: o.kind, state: o.state, paymentStatus: o.payment?.status ?? null, updatedMs: ms(o.updated_at), placedMs: ms(o.created_at), investorActs: true },
    now,
  );
}

export const MonitorStates = ['UNDER_REVIEW', 'PENDING', 'CONFIRMED', 'SUBMITTED', 'SUCCESSFUL', 'FAILED', 'CANCELLED', 'REVERSED'] as const;
export const OrderTypes = ['PURCHASE', 'SIP_INSTALLMENT', 'REDEMPTION', 'SWP_INSTALLMENT', 'SWITCH', 'STP_INSTALLMENT'] as const;

export function toMonitored(o: UpOrder, f: Facts | undefined) {
  const flag = flagOf(o);
  return {
    id: uuidFor('order', o.id),
    kind: o.kind as 'purchase' | 'redemption' | 'switch',
    type: OrderKinds[o.kind as keyof typeof OrderKinds] as (typeof OrderTypes)[number],
    investor: { id: uuidFor('investor', o.user_id), name: f?.up.name ?? null, pan: f?.up.pan_masked ?? null },
    scheme: schemeName(o.fund, o.isin),
    toScheme: o.fund_to ? o.fund_to.name : null,
    folio: o.folio ?? null,
    amount: money(o.amount),
    units: unitsOf(o.units),
    allUnits: o.all_units === true,
    estimatedAmount: money(o.estimated_amount),
    processedAmount: money(o.processed_amount),
    processedUnits: unitsOf(o.processed_units),
    state: o.state.toUpperCase() as (typeof MonitorStates)[number],
    gateway: config.orderGateway,
    // The app backend keeps no time for the payment itself; the order's last update is not it (PROD-ADM-018: "Payment
    // received 26 Nov" on an order paid 20 Nov), so none is shown rather than a wrong one.
    payment: o.payment ? { status: o.payment.status, at: null } : null,
    flag,
    failureReason: failureReason(o),
    placedAt: iso(o.created_at)!,
    updatedAt: iso(o.updated_at)!,
    completedAt: o.state === 'successful' ? iso(o.succeeded_at) ?? iso(o.updated_at) : null,
  };
}

export type Monitored = ReturnType<typeof toMonitored>;

/** A transactions row: the view the dashboard gets, plus what the list's filters, search and summary work from. */
export type MonitorRow = {
  view: Monitored;
  /** The app backend's id for the order, or for the plan an instalment belongs to (what "refresh" re-reads). */
  refreshId: string;
  placedMs: number;
  updatedMs: number;
  /** Real payments only, which one-time orders carry; the summary's payment figures count these. */
  payment: UpOrder['payment'] | null;
  amount: number;
  search: string;
  /** FP's order reference (#MF…) or id, as staff quote it. */
  reference: string;
  /** How it was paid: UPI (the ONDC checkout is UPI only), AutoPay (a SIP instalment debit), or null (a sale). */
  paymentMode: 'UPI' | 'AutoPay' | null;
};

export function monitorOrder(o: UpOrder, f: Facts | undefined): MonitorRow {
  const view = toMonitored(o, f);
  return {
    view,
    refreshId: o.id,
    placedMs: ms(o.created_at),
    updatedMs: ms(o.updated_at),
    payment: o.payment ?? null,
    amount: Number(o.amount ?? 0),
    reference: o.ref ?? o.id,
    paymentMode: o.kind === 'purchase' ? 'UPI' : null,
    search: [o.ref, o.id, o.isin, o.folio, view.scheme, view.investor.name, view.investor.pan].filter(Boolean).join(' ').toLowerCase(),
  };
}

const InstallmentKinds = { sip: 'purchase', swp: 'redemption', stp: 'switch' } as const;
const InstallmentTypes = { sip: 'SIP_INSTALLMENT', swp: 'SWP_INSTALLMENT', stp: 'STP_INSTALLMENT' } as const;

/**
 * Every instalment of a SIP, SWP or STP as a transactions row. Instalments carry no created_at or updated_at, so they
 * are timed from FP's timestamps when the app passes them on, else from the plan's set-up (the up-front SIP payment)
 * or the scheduled date. Only a SIP's up-front instalment has a payment, recorded on the plan.
 */
export function monitorInstallments(plan: UpOrder, f: Facts | undefined, now = Date.now()): MonitorRow[] {
  const planKind = plan.kind as keyof typeof InstallmentKinds;
  if (!(planKind in InstallmentKinds)) return [];
  return installmentOrders(plan).map((i, index) => {
    const extId = textOf(i['id']) ?? `${plan.id}#${index}`;
    const state = (textOf(i['state']) ?? 'pending').toLowerCase();
    const upfront = i['upfront'] === true;
    const scheduled = textOf(i['scheduled_on']);
    const realPlaced = ms(i['created_at']) || (upfront ? ms(plan.created_at) : 0);
    const placedMs = realPlaced || (scheduled ? Date.parse(`${scheduled}T00:00:00+05:30`) : ms(plan.created_at));
    // An instalment FP raised by itself has only its date: send that bare date, not a made-up midnight time.
    const placedAt = !realPlaced && scheduled && /^\d{4}-\d{2}-\d{2}$/.test(scheduled) ? scheduled : new Date(placedMs).toISOString();
    const updatedMs = Math.max(placedMs, ...['submitted_at', 'confirmed_at', 'succeeded_at', 'failed_at', 'traded_on'].map((k) => ms(i[k])));
    const paymentStatus = upfront ? firstPayment(plan) : null;
    const kind = InstallmentKinds[planKind];
    const amount = money(i['amount'] ?? plan.amount);
    const done = state === 'successful';
    const view: Monitored = {
      id: uuidFor('order', extId),
      kind,
      type: InstallmentTypes[planKind],
      investor: { id: uuidFor('investor', plan.user_id), name: f?.up.name ?? null, pan: f?.up.pan_masked ?? null },
      scheme: schemeName(plan.fund, plan.isin),
      toScheme: plan.fund_to ? plan.fund_to.name : null,
      folio: textOf(i['folio']) ?? plan.folio ?? null,
      amount,
      units: null,
      allUnits: false,
      estimatedAmount: null,
      processedAmount: money(i['purchased_amount']) ?? (done ? amount : null),
      processedUnits: unitsOf(i['units'] ?? i['units_out']),
      state: state.toUpperCase() as (typeof MonitorStates)[number],
      gateway: config.orderGateway,
      payment: paymentStatus ? { status: paymentStatus, at: null } : null,
      flag: flagFor({ kind, state, paymentStatus, updatedMs, placedMs, investorActs: upfront }, now),
      failureReason: textOf(i['failure_code']) ? FailureLabels[i['failure_code'] as string] ?? humanise(i['failure_code'] as string) : null,
      placedAt,
      updatedAt: new Date(updatedMs).toISOString(),
      completedAt: done ? iso(i['succeeded_at']) ?? iso(i['traded_on']) : null,
    };
    return {
      view,
      refreshId: plan.id,
      placedMs,
      updatedMs,
      payment: null,
      amount: Number(amount ?? 0),
      reference: extId,
      paymentMode: planKind === 'sip' ? (upfront ? 'UPI' : 'AutoPay') : null,
      search: [extId, plan.id, plan.ref, plan.isin, view.folio, view.scheme, view.investor.name, view.investor.pan].filter(Boolean).join(' ').toLowerCase(),
    };
  });
}

/** An instalment of one of these plans, found by its dashboard id. */
export function findInstallment(plans: UpOrder[], uuid: string): { plan: UpOrder; installment: Record<string, unknown>; index: number } | null {
  for (const plan of plans) {
    const list = installmentOrders(plan);
    const index = list.findIndex((i, n) => uuidFor('order', textOf(i['id']) ?? `${plan.id}#${n}`) === uuid);
    if (index >= 0) return { plan, installment: list[index]!, index };
  }
  return null;
}

// --- holdings, payments, an investor's money -----------------------------------------------------

export function schemeFacts(fund: UpFund | null | undefined, isin: string) {
  const name = fund?.name ?? isin;
  return {
    isin,
    name,
    amc: fund?.amc ?? '',
    category: fund?.category ?? '',
    subCategory: fund?.sub_category ?? null,
    planType: /direct/i.test(name) ? 'DIRECT' : 'REGULAR',
    option: /idcw|dividend/i.test(name) ? 'IDCW' : 'GROWTH',
    latestNav: navOf(fund?.nav),
    latestNavDate: iso(fund?.nav_date),
    expenseRatio: null,
    exitLoadPercent: null,
    lockInDays: null,
  };
}

export const holdingKey = (userId: number | string, h: { isin: string; folio: string }) => `${userId}:${h.isin}:${h.folio}`;

export function toHolding(userId: number | string, h: UpHolding) {
  return {
    id: uuidFor('holding', holdingKey(userId, h)),
    scheme: schemeName(h.fund, h.isin),
    isin: h.isin,
    folioNumber: h.folio,
    units: unitsOf(h.units) ?? '0.0000',
    redeemableUnits: null,
    nav: navOf(h.nav),
    navAsOn: iso(h.nav_date),
    currentValue: money(h.current),
    investedValue: money(h.invested),
    gain: money(h.gain),
  };
}

type PaymentGroup = { up: NonNullable<UpOrder['payment']>; orders: UpOrder[] };

export function paymentGroups(orders: UpOrder[]): PaymentGroup[] {
  const groups = new Map<number, PaymentGroup>();
  for (const o of orders) {
    if (!o.payment) continue;
    const group = groups.get(o.payment.id) ?? { up: o.payment, orders: [] };
    group.orders.push(o);
    groups.set(o.payment.id, group);
  }
  return [...groups.values()];
}

export function toPayment(g: PaymentGroup) {
  const first = g.orders.reduce((a, b) => (ms(a.created_at) <= ms(b.created_at) ? a : b));
  const last = g.orders.reduce((a, b) => (ms(a.updated_at) >= ms(b.updated_at) ? a : b));
  return {
    id: uuidFor('payment', g.up.id),
    type: 'LUMPSUM',
    method: null,
    status: g.up.status,
    amount: money0(g.orders.reduce((sum, o) => sum + Number(o.amount ?? 0), 0)),
    failureReason: g.up.status === 'FAILED' ? failureReason(first) : null,
    createdAt: iso(first.created_at)!,
    settledAt: g.up.status === 'SUCCESS' ? iso(last.updated_at) : null,
  };
}

export function investments(userId: number, orders: UpOrder[], plans: UpOrder[], port: UpPortfolio | null, mandate?: UpMandate | null) {
  const asPlan = (x: UpOrder) => toPlan(x, mandate ?? null);
  const holdings = (port?.holdings ?? []).map((h) => toHolding(userId, h));
  const folios = new Map<string, { number: string; amcCode: string | null; holdingPattern: string | null; isins: Set<string> }>();
  for (const item of [...(port?.holdings ?? []), ...orders.filter((o) => o.folio)]) {
    const number = (item as { folio: string }).folio;
    const fund = (item as { fund?: UpFund | null }).fund;
    const entry = folios.get(number) ?? { number, amcCode: fund?.amc_short ?? null, holdingPattern: null, isins: new Set<string>() };
    entry.isins.add(item.isin);
    folios.set(number, entry);
  }
  const sips = plans.filter((p) => p.kind === 'sip');
  const active = sips.filter(planActive);
  const nextDates = active.map((p) => iso(p.next_debit ?? p.next_installment_date)).filter((d): d is string => !!d).sort();
  const nextDate = nextDates[0] ?? null;
  const onNext = active.filter((p) => iso(p.next_debit ?? p.next_installment_date) === nextDate);
  const rows = [...orders.map(toOrder), ...plans.flatMap(planInstallments)].sort((a, b) => b.placedAt.localeCompare(a.placedAt));
  const rowSum = (kind: OrderKind) =>
    rows.filter((r) => r.kind === kind && r.state === 'successful').reduce((s, r) => s + Number(r.processedAmount ?? r.amount ?? 0), 0);
  const current = port?.summary?.current ?? 0;
  const investedValue = port?.summary?.invested ?? 0;
  const asOf = (port?.holdings ?? []).map((h) => h.nav_date).filter((d): d is string => !!d).sort().at(-1) ?? null;
  return {
    portfolio: {
      currentValue: money0(current),
      investedValue: money0(investedValue),
      gain: money0(current - investedValue),
      gainPercent: investedValue ? ((current - investedValue) / investedValue * 100).toFixed(2) : null,
      asOf: iso(asOf),
      holdings,
    },
    folios: [...folios.values()].map((f) => ({ number: f.number, amcCode: f.amcCode, holdingPattern: f.holdingPattern, schemes: f.isins.size })),
    plans: {
      sips: sips.map(asPlan),
      swps: plans.filter((p) => p.kind === 'swp').map(asPlan),
      stps: plans.filter((p) => p.kind === 'stp').map(asPlan),
    },
    summary: {
      activeSips: active.length,
      sipMonthlyAmount: money0(active.reduce((s, p) => s + monthlyAmount(p), 0)),
      activeSwps: plans.filter((p) => p.kind === 'swp' && planActive(p)).length,
      activeStps: plans.filter((p) => p.kind === 'stp' && planActive(p)).length,
      nextSip: nextDate ? { date: nextDate, amount: money0(onNext.reduce((s, p) => s + Number(p.amount ?? 0), 0)), count: onNext.length } : null,
    },
    upcoming: plans
      .filter(planActive)
      .map((p) => ({ p, date: iso(p.next_debit ?? p.next_installment_date) }))
      .filter((x): x is { p: UpOrder; date: string } => !!x.date)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(({ p, date }) => ({
        planId: uuidFor('plan', p.id),
        kind: PlanKinds[p.kind as keyof typeof PlanKinds],
        scheme: schemeName(p.fund, p.isin),
        toScheme: p.fund_to ? p.fund_to.name : null,
        date,
        amount: money(p.amount),
        units: null,
        // A SIP instalment debits through AutoPay: ready once the mandate is approved. Unknown without mandate data.
        mandateReady: p.kind === 'sip' && mandate !== undefined ? mandate?.status === 'APPROVED' : null,
        paused: pausedNow(p),
      })),
    orders: rows,
    // One-time orders and plan instalments, as the "Order outcomes" and "Money in and out" charts count them
    // (PROD-ADM-006: the tiles counted one-time orders only, so "In progress" read 1 against the chart's 7).
    orderTotals: {
      purchased: money0(rowSum('PURCHASE')),
      redeemed: money0(rowSum('REDEMPTION')),
      switched: money0(rowSum('SWITCH')),
      inFlight: rows.filter((r) => !TerminalStates.has(r.state)).length,
      failed: rows.filter((r) => r.state === 'failed').length,
    },
    payments: paymentGroups(orders).map(toPayment).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}

export function timeline(up: UpInvestorDetail, orders: UpOrder[], plans: UpOrder[]) {
  const events: { at: string; event: string }[] = [{ at: iso(up.signed_up_at)!, event: accountTypeOf(up) === 'HUF' ? 'HUF added by the karta' : 'Signed up' }];
  const registered = iso(up.nse?.registered_at);
  if (registered) events.push({ at: registered, event: `Registered on NSE as ${up.nse!.client_code ?? 'a client'}` });
  if (up.onboarded_at) events.push({ at: iso(up.onboarded_at)!, event: 'Finished onboarding (e-sign consent)' });
  for (const o of orders) {
    const what = `${humanise(o.kind)} ${o.ref ?? ''} · ₹${money0(o.amount)} in ${schemeName(o.fund, o.isin)}`.replace('  ', ' ');
    events.push({ at: iso(o.created_at)!, event: `${what} placed` });
    if (o.state === 'successful') events.push({ at: iso(o.succeeded_at) ?? iso(o.updated_at)!, event: `${what} allotted` });
    if (o.state === 'failed') events.push({ at: iso(o.updated_at)!, event: `${what} failed: ${failureReason(o) ?? 'no reason given'}` });
  }
  for (const p of plans) {
    events.push({ at: iso(p.created_at)!, event: `${PlanKinds[p.kind as keyof typeof PlanKinds]} of ₹${money0(p.amount)} in ${schemeName(p.fund, p.isin)} registered` });
    if (p.state === 'cancelled') events.push({ at: iso(p.updated_at)!, event: `${PlanKinds[p.kind as keyof typeof PlanKinds]} cancelled` });
  }
  return events.sort((a, b) => b.at.localeCompare(a.at));
}

/** HUF only: the family entity, with the karta as a link to their own record. */
function hufOf(up: UpInvestorDetail) {
  if (accountTypeOf(up) !== 'HUF') return null;
  const huf = up.huf;
  const kartaId = huf?.karta?.id ?? up.karta_id ?? null;
  return {
    formedOn: iso(huf?.formed_on ?? up.dob),
    natureOfBusiness: huf?.nature_of_business ?? null,
    karta: kartaId === null ? null : { id: uuidFor('investor', kartaId), name: huf?.karta?.name ?? null, pan: huf?.karta?.pan_masked ?? null },
    coparceners: (huf?.coparceners ?? []).map((c) => ({ name: c.name, relationship: c.relationship, dateOfBirth: iso(c.dob) })),
  };
}

const fatcaOf = (s: UpFatcaStatus | undefined) => ({ status: s?.status ?? 'NOT_SENT', remark: s?.remark ?? null });

/** The investor's NSE registration, when the app backend sends it. */
function nseOf(up: UpInvestorDetail) {
  const nse = up.nse;
  if (!nse) return null;
  return {
    clientCode: nse.client_code,
    registeredAt: iso(nse.registered_at),
    bankStatus: nse.bank_status,
    bankRemark: nse.bank_remark ?? null,
    fatca: nse.fatca ? { cams: fatcaOf(nse.fatca.cams), kfin: fatcaOf(nse.fatca.kfin) } : null,
    authorised: nse.authorised,
  };
}

/** A registrar that rejected the FATCA upload, with its remark; null when none has. */
export function fatcaRejection(up: UpInvestorDetail): { registrar: 'CAMS' | 'KFin'; remark: string | null } | null {
  const fatca = up.nse?.fatca;
  if (fatca?.kfin?.status === 'REJECTED') return { registrar: 'KFin', remark: fatca.kfin.remark ?? null };
  if (fatca?.cams?.status === 'REJECTED') return { registrar: 'CAMS', remark: fatca.cams.remark ?? null };
  return null;
}

/**
 * The investor's bank accounts: every one still linked (removed ones left out), the primary first. The primary is
 * where new folios pay out. An older app backend sends only the onboarding account (`bank`).
 */
function bankAccountsOf(up: UpInvestorDetail) {
  const linked = (up.banks ?? []).filter((b) => !b.removed_at).sort((a, b) => Number(b.primary) - Number(a.primary));
  if (!linked.length) {
    return up.bank
      ? [{
          id: uuidFor('bank', up.id), bankName: up.bank.bank_name, accountNumber: up.bank.account_masked, ifscCode: up.bank.ifsc,
          type: 'unknown', isPayout: true, verificationStatus: up.bank.verified ? 'verified' : 'pending',
          verificationConfidence: null, verifiedAt: null,
        }]
      : [];
  }
  return linked.map((b, i) => ({
    // the first keeps the id the single account had, so links to it still work
    id: i === 0 ? uuidFor('bank', up.id) : uuidFor('bank', `${up.id}:${b.id ?? `${b.account_masked}:${b.ifsc}`}`),
    bankName: b.bank_name, accountNumber: b.account_masked ?? '', ifscCode: b.ifsc ?? '',
    type: 'unknown', isPayout: b.primary, verificationStatus: b.verified ? 'verified' : 'pending',
    verificationConfidence: null, verifiedAt: null,
  }));
}

export function investorDetail(resp: UpDetailResponse, port: UpPortfolio | null, values: Map<number, number>) {
  const up = resp.investor;
  const checks = up.checks ?? {};
  const plans = [...(resp.sips ?? []), ...(resp.stps ?? []), ...(resp.swps ?? [])];
  const facts = factsFor(up, [...resp.orders, ...plans], port?.summary ? new Map([[up.id, port.summary.current]]) : values, checks);
  const nominee = up.nominee;
  const huf = facts.accountType === 'HUF';
  return {
    summary: listItem(facts),
    user: {
      emailVerifiedAt: checks['email_verified'] ? iso(up.signed_up_at) : null,
      phoneVerifiedAt: checks['mobile_verified'] ? iso(up.signed_up_at) : null,
      createdAt: iso(up.signed_up_at)!,
    },
    kyc: {
      panCheck: up.pan_masked
        ? {
            at: iso(up.signed_up_at)!,
            readinessStatus: textOf(checks['pan_readiness']),
            readinessCode: null,
            readinessReason: null,
            pan: { status: checks['pan_verified'] ? 'verified' : 'failed', code: null },
            // The PAN check confirms the name and date of birth against the KRA record; a verified PAN (or a KYC-compliant
            // investor) passed both. Before that they are pending (PROD-ADM-007: both read "Pending" for everyone).
            name: { status: checks['pan_verified'] || up.kyc_compliant ? 'verified' : null, code: null },
            dateOfBirth: { status: checks['pan_verified'] || up.kyc_compliant ? 'verified' : null, code: null },
          }
        : null,
      // A fresh KYC (a PAN the KRA had no KYC for), as the app last read it from Cybrilla POA.
      forms: up.kyc?.fresh && up.kyc.form_status
        ? [{
            id: `fresh-kyc-${up.id}`, type: 'fresh_kyc', status: up.kyc.form_status, reason: up.kyc.form_reason,
            nextStep: null, proofStatus: null, esignStatus: null, signatureProvided: false, outstandingFields: [],
            createdAt: iso(up.kyc.submitted_at) ?? iso(up.signed_up_at)!, submittedAt: iso(up.kyc.submitted_at),
            failedAt: null, expiresAt: iso(up.kyc.expires_at),
          }]
        : [],
    },
    profile: {
      id: uuidFor('profile', up.id),
      name: up.name,
      // For a HUF, NSE's date of birth is the date the HUF was formed, and there is no gender.
      dateOfBirth: huf ? null : up.dob ?? null,
      gender: huf ? null : up.gender ?? null,
      occupation: up.occupation ?? null,
      taxStatus: huf ? 'HUF' : 'INDIVIDUAL',
      incomeSlab: up.income_slab ?? null,
      addresses: up.address
        ? [{ city: up.address.city ?? null, state: up.address.state ?? null, postalCode: up.address.pincode ?? '', country: 'IN' }]
        : [],
    },
    bankAccounts: bankAccountsOf(up),
    nomination: {
      // A HUF can't nominate (NSE nomination_opt N).
      notApplicable: huf,
      optedOut: Boolean(up.nominee_opted_out),
      nominees: nominee
        ? [{
            name: String(nominee['name'] ?? ''),
            relationship: String(nominee['relationship'] ?? nominee['relation'] ?? ''),
            allocationPercentage: String(nominee['allocation_percentage'] ?? nominee['allocation'] ?? '100'),
          }]
        : [],
    },
    // every AutoPay on every account (an older app backend sends only the one in use)
    mandates: (up.mandates?.length ? up.mandates : up.mandate ? [up.mandate] : []).map((m) => ({
      id: m.id, type: m.type ?? 'unknown', status: m.status ?? 'UNKNOWN', limit: money(m.limit) ?? '0', approvedAt: null, createdAt: iso(m.created_at) ?? '',
    })),
    huf: hufOf(up),
    nse: nseOf(up),
    investments: investments(up.id, resp.orders, plans, port, 'mandate' in up ? up.mandate ?? null : undefined),
    timeline: timeline(up, resp.orders, plans),
  };
}

export const orderEvents = (o: UpOrder) => {
  const events = [{ at: iso(o.created_at)!, label: 'Placed' }];
  if (o.payment) events.push({ at: iso(o.updated_at)!, label: `Payment ${o.payment.status.toLowerCase()}` });
  if (o.traded_on) events.push({ at: iso(o.traded_on)!, label: 'Traded' });
  if (o.state === 'successful') events.push({ at: iso(o.succeeded_at) ?? iso(o.updated_at)!, label: 'Units allotted' });
  else events.push({ at: iso(o.updated_at)!, label: o.status ?? humanise(o.state) });
  return events.sort((a, b) => a.at.localeCompare(b.at));
};
