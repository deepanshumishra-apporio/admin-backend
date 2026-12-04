// The app backend's read-only Admin API: the only source of investor, order and plan data.
// Every call carries the staff member it is for (`x-admin-actor`), which the app backend writes to its audit log.
import { config } from './config.ts';
import { HttpError } from './http.ts';

// --- the Admin API's shapes (snake_case, as it sends them) ------------------------------------

export type UpFund = {
  isin: string;
  name: string;
  short_name?: string;
  amc?: string;
  amc_short?: string;
  amc_id?: number;
  category?: string;
  sub_category?: string;
  nav?: number | null;
  nav_date?: string | null;
};

/** A fund the app sells (`GET /funds`): on production, every fund FP sells on ONDC. Public scheme data. */
export type UpCatalogFund = {
  isin: string;
  amfi_code?: string | null;
  name: string;
  amc?: string;
  amc_short?: string;
  category?: string;
  sub_category?: string;
  plan?: string;
  option?: string;
  nav?: number | null;
  nav_date?: string | null;
  /** The first NAV the app has for the fund. */
  since?: string | null;
  lumpsum_allowed?: boolean;
  sip_allowed?: boolean;
};

export type UpInvestor = {
  id: number;
  name: string | null;
  email: string | null;
  mobile: string | null;
  stage: string;
  kyc_compliant: boolean;
  pan_masked: string | null;
  signed_up_at: string;
  onboarded_at: string | null;
  orders: number;
  plans: number;
  /** Absent means an individual. A HUF is its own investor, onboarded on NSE under the karta's login. */
  account_type?: 'individual' | 'huf';
  /** HUF only: the karta's own investor id. */
  karta_id?: number | null;
};

/** One registrar's copy of a FATCA upload, as the app backend reads it from NSE's FATCA_REPORT. */
export type UpFatcaStatus = { status: 'NOT_SENT' | 'PENDING' | 'ACCEPTED' | 'REJECTED'; remark?: string | null };

/** HUF only: the family entity behind the HUF PAN. */
export type UpHuf = {
  formed_on: string | null;
  nature_of_business?: string | null;
  karta: { id: number; name: string | null; pan_masked: string | null } | null;
  coparceners: { name: string; relationship: string; dob?: string | null }[];
};

/** The investor's registration on NSE Invest (NMF II): UCC, FATCA, bank check and the karta's authorisation. */
export type UpNse = {
  client_code: string | null;
  registered_at?: string | null;
  bank_status: string | null;
  bank_remark?: string | null;
  fatca: { cams: UpFatcaStatus; kfin: UpFatcaStatus } | null;
  /** True once the investor has opened the CL_ACT link; null when unknown (NSE's report is empty for HUFs). */
  authorised: boolean | null;
};

export type UpInvestorDetail = UpInvestor & {
  dob?: string | null;
  gender?: string | null;
  occupation?: string | null;
  income_slab?: string | null;
  marital_status?: string | null;
  father_name?: string | null;
  address?: { line1?: string; line2?: string; pincode?: string; city?: string; state?: string } | null;
  aadhaar_masked?: string | null;
  bank?: { account_masked: string; ifsc: string; bank_name: string | null; branch?: string | null; verified: boolean } | null;
  /** Every account on the investor's FP profile (`bank` is the onboarding one); removed ones carry removed_at. */
  banks?: UpBank[];
  nominee?: Record<string, unknown> | null;
  nominee_opted_out?: boolean;
  checks?: Record<string, unknown>;
  deletion?: Record<string, unknown> | null;
  huf?: UpHuf | null;
  nse?: UpNse | null;
  /** The AutoPay mandate as the app last read it from FP. Absent from an older app backend. */
  mandate?: UpMandate | null;
  /** Every AutoPay on every account, read from FP. Absent from an older app backend (then `mandate` alone). */
  mandates?: UpMandate[];
  /** A fresh KYC (a PAN the KRA had no KYC for). Absent from an older app backend. */
  kyc?: UpKyc;
};

export type UpBank = {
  /** FP's old_id: a mandate's bank_account_id. Absent from an older app backend. */
  id?: number | null;
  account_masked: string | null; ifsc: string | null; bank_name: string | null; branch: string | null;
  verified: boolean; primary: boolean; added_at: string | null; removed_at: string | null;
};

export type UpMandate = {
  id: string; status: string | null; type: string | null; limit: number | null; umrn_masked: string | null;
  valid_from: string | null; valid_to: string | null; created_at: string | null;
  /** In `mandates` only: the account it debits (UpBank.id). */
  bank_account_id?: number | null;
};

export type UpKyc = {
  fresh: boolean; form_status: string | null; form_reason: string | null; submitted_at: string | null; expires_at: string | null;
  kra_checked_at: string | null; kra_approved_at: string | null;
};

/** GET /summary's freshness: when the app's data last moved. Webhook and job times are since its process started. */
export type UpFreshness = {
  last_order_update_at: string | null; last_webhook_at: string | null; started_at: string | null;
  jobs: { name: string; every_ms: number; last_ok_at: string | null; last_error_at: string | null }[];
};

/** An order or a plan (the Admin API lists both under /orders; `kind` tells them apart). */
export type UpOrder = {
  id: string;
  ref?: string | null;
  kind: string;
  isin: string;
  fund?: UpFund | null;
  fund_to?: UpFund | null;
  amount: number | null;
  units: number | null;
  units_in?: number | null;
  /** True when the investor redeemed or switched their whole holding; amount is null then. */
  all_units?: boolean;
  /** Open all-units orders only: units held × latest NAV. */
  estimated_amount?: number | null;
  /** What the fund house actually processed (a purchase is net of stamp duty). Null until allotted. */
  processed_amount?: number | null;
  processed_units?: number | null;
  nav: number | null;
  state: string;
  status?: string | null;
  failure_code?: string | null;
  folio?: string | null;
  payment?: { id: number; status: string; reference?: string | null } | null;
  created_at: string;
  updated_at: string;
  succeeded_at?: string | null;
  traded_on?: string | null;
  fp_id?: string | null;
  fp_old_id?: number | null;
  user_id: number;
  // plan fields (sip/stp/swp), when present
  frequency?: string | null;
  installment_day?: number | null;
  start_date?: string | null;
  next_installment_date?: string | null;
  next_debit?: string | null;
  previous_installment_date?: string | null;
  number_of_installments?: number | null;
  remaining_installments?: number | null;
  installments?: Record<string, unknown>[];
  reason?: string | null;
  mandate_id?: string | number | null;
  /** A SIP's change history (the app's Modify registers a new plan and cancels the old one): the new plan's id on the
   *  old one, the old plan's id on the new one. */
  replaced_by?: string | null;
  replaces?: string | null;
  /** Why a stopped plan was cancelled: FP's cancellation code (amount_not_available, invest_later, ...). */
  cancellation_code?: string | null;
  /** The investor's 2FA OTP for this order: when and how. Null when none was recorded; absent from an older app backend. */
  consent?: { at: string; via: string } | null;
  [key: string]: unknown;
};

export type UpDetailResponse = { investor: UpInvestorDetail; orders: UpOrder[]; sips: UpOrder[]; stps: UpOrder[]; swps: UpOrder[] };

export type UpHolding = {
  isin: string;
  folio: string;
  fund?: UpFund | null;
  units: number;
  nav: number | null;
  nav_date: string | null;
  current: number | null;
  invested: number | null;
  redeemable?: number | null;
  gain: number | null;
  gain_pct?: number | null;
};

export type UpPortfolio = {
  /** Missing for an investor who has never invested (a new sign-up). */
  summary?: { current: number; invested: number; gain: number; gain_pct: number | null; xirr?: number | null };
  holdings?: UpHolding[];
};

type UpList<T> = { total: number; limit: number; offset: number; data: T[] };

// --- the client -----------------------------------------------------------------------------------

const TimeoutMs = 20_000;
const PortfolioTimeoutMs = 45_000;

export async function upstream<T>(path: string, actor: string, timeoutMs = TimeoutMs): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${config.upstreamUrl}${path}`, {
      headers: { accept: 'application/json', 'x-admin-key': config.upstreamKey, 'x-admin-actor': actor },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    console.error('[upstream] unreachable', path, (cause as Error).message);
    throw new HttpError(503, 'UPSTREAM_UNREACHABLE', "Can't reach the RiSips app backend right now. Try again in a moment.");
  }
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (response.ok && payload) return payload;
  if (response.status === 404) throw HttpError.notFound();
  if (response.status === 401 || response.status === 403) {
    console.error('[upstream] refused', response.status, path, payload?.error);
    throw new HttpError(502, 'UPSTREAM_REFUSED', 'The app backend refused this admin server (its key or address is not allowed).');
  }
  console.error('[upstream] error', response.status, path, payload?.error);
  throw new HttpError(502, 'UPSTREAM_ERROR', 'The app backend could not answer. Try again in a moment.');
}

/** Errors that mean the connection was never made, so the request never reached the app backend. */
const ConnectErrors = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export function connectFailed(error: unknown): boolean {
  const code = (error as { cause?: { code?: string } } | null)?.cause?.code;
  return typeof code === 'string' && ConnectErrors.has(code);
}

/**
 * An action for an investor (the app backend's ADMIN_API_ACTIONS). The app backend's own answer comes back when it
 * refuses (a wrong OTP, a SIP that has already stopped, an amount over the limit), with its reason, so staff see why.
 */
export async function upstreamPost<T>(path: string, actor: string, body: unknown, timeoutMs = 60_000): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${config.upstreamUrl}${path}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'x-admin-key': config.upstreamKey, 'x-admin-actor': actor },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    console.error('[upstream] no answer', path, (cause as Error).message);
    // Only a failure to connect proves the request never left. A timeout or a dropped connection can come after the
    // app backend acted (a redemption placed, a SIP cancelled), so staff must check before trying again.
    if (connectFailed(cause)) {
      throw new HttpError(503, 'UPSTREAM_UNREACHABLE', "Can't reach the RiSips app backend right now. Nothing was changed. Try again in a moment.");
    }
    throw new HttpError(504, 'UPSTREAM_NO_ANSWER',
      "The app backend didn't answer in time, so this may or may not have gone through. Check the investor's orders and SIPs before trying again.");
  }
  const payload = (await response.json().catch(() => null)) as (T & { error?: string; reason?: string; attempts_left?: number }) | null;
  if (response.ok && payload) return payload;
  if (response.status === 405) throw new HttpError(409, 'ACTIONS_OFF', 'Actions for investors are switched off on the app backend (ADMIN_API_ACTIONS).');
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(502, 'UPSTREAM_REFUSED', 'The app backend refused this admin server (its key or address is not allowed).');
  }
  if (response.status >= 400 && response.status < 500 && payload?.error) {
    const reason = typeof payload.reason === 'string' ? payload.reason : null;
    throw new HttpError(response.status === 404 ? 404 : response.status === 429 ? 429 : 400, reason ? `OTP_${reason.toUpperCase()}` : 'REFUSED', payload.error,
      payload.attempts_left !== undefined ? { attemptsLeft: payload.attempts_left } : {});
  }
  console.error('[upstream] action error', response.status, path, payload?.error);
  throw new HttpError(502, 'UPSTREAM_ERROR', payload?.error || 'The fund platform did not confirm it. Check the SIP before trying again.');
}

/** Every row of a list endpoint, 200 at a time. */
async function listAll<T>(path: string, actor: string): Promise<T[]> {
  const rows: T[] = [];
  const join = path.includes('?') ? '&' : '?';
  for (let offset = 0; ; offset += 200) {
    const page = await upstream<UpList<T>>(`${path}${join}limit=200&offset=${offset}`, actor);
    rows.push(...page.data);
    if (page.data.length < 200 || rows.length >= page.total) return rows;
  }
}

// --- short per-actor caches: one page render makes several calls that need the same lists ------------

type Entry<T> = { at: number; value: Promise<T> };
const cache = new Map<string, Entry<unknown>>();

function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key) as Entry<T> | undefined;
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = load();
  cache.set(key, { at: Date.now(), value });
  value.catch(() => cache.delete(key));
  return value;
}

/**
 * FP purchase states an up-front SIP instalment only reaches once its money is in. Not `confirmed` or `submitted`: FP
 * raises the up-front instalment already `submitted`, before the investor has paid, and it stays there until the
 * checkout is paid (then allotted) or expires as fp_payment_url_unused.
 */
const PaidStates = new Set(['successful', 'reversed']);

/**
 * Whether a SIP's up-front first payment came through, or null when the SIP had none. An allotted (or reversed)
 * instalment was paid. Before that, only the app's first_payment_received says so: it comes from FP's payment status.
 * The app clears that flag again once the instalment is allotted, which the instalment's state then covers.
 */
export function firstPayment(plan: UpOrder): 'SUCCESS' | 'FAILED' | 'PENDING' | null {
  const received = plan['first_payment_received'] === true;
  const failed = plan['first_payment_failed'] === true;
  const upfront = plan.installments?.find((i) => i['upfront'] === true);
  if (!upfront) return received ? 'SUCCESS' : failed ? 'FAILED' : null;
  const state = String(upfront['state'] ?? '').toLowerCase();
  if (PaidStates.has(state) || received) return 'SUCCESS';
  if (failed || state === 'failed' || state === 'cancelled') return 'FAILED';
  return 'PENDING';
}

/**
 * The app keeps a SIP at `awaiting_payment` until its up-front instalment is allotted, a day or two after the investor
 * paid. Once the money is in, the SIP is running: it counts as active, and `allotment_pending` marks it so the pages
 * say "Payment received" until the units are allotted, the same words as the app.
 */
export function settledPlan(o: UpOrder): UpOrder {
  return o.state === 'awaiting_payment' && firstPayment(o) === 'SUCCESS' ? { ...o, state: 'active', allotment_pending: true } : o;
}

export type Lists = { investors: UpInvestor[]; orders: UpOrder[]; fetchedAt: string };

/** All investors and all orders and plans, as one staff member (or system job) sees them now. */
export function lists(actor: string, { fresh = false } = {}): Promise<Lists> {
  return cached(`lists:${actor}`, fresh ? 0 : config.listCacheMs, async () => {
    const [investors, orders] = await Promise.all([listAll<UpInvestor>('/investors', actor), listAll<UpOrder>('/orders', actor)]);
    return { investors, orders: orders.map(settledPlan), fetchedAt: new Date().toISOString() };
  });
}

export const investorDetail = (id: string | number, actor: string) =>
  cached(`investor:${id}:${actor}`, config.listCacheMs, async () => {
    const resp = await upstream<UpDetailResponse>(`/investors/${encodeURIComponent(String(id))}`, actor);
    return { ...resp, sips: (resp.sips ?? []).map(settledPlan) };
  });

export const portfolio = (id: string | number, actor: string) =>
  cached(`portfolio:${id}:${actor}`, 5 * 60_000, () =>
    upstream<UpPortfolio>(`/investors/${encodeURIComponent(String(id))}/portfolio`, actor, PortfolioTimeoutMs),
  );

/** One order or plan. `fresh`: the app backend re-reads it from FP first (Refresh); an older backend ignores the flag. */
export const orderById = async (id: string, actor: string, { fresh = false } = {}) =>
  settledPlan(await upstream<UpOrder>(`/orders/${encodeURIComponent(id)}${fresh ? '?refresh=1' : ''}`, actor, fresh ? 45_000 : TimeoutMs));

/** Runs `fn` over `items`, at most `limit` at a time. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}
