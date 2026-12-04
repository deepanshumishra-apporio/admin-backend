// The Investors page's one list (GET /investors/book): every investor whatever the route they came by, in the same
// columns, with the type tabs' counts and the summary card.
// - App investors (the RiSips app, on FP): individuals and the HUFs a karta added in the app.
// - NSE clients (individuals, HUFs and companies, still being onboarded or active), from the NSE backend's GET /book:
//   their AUM, folios and SIPs are what it last read from NSE.
// Minors aren't onboarded anywhere yet, so their tab counts 0; the guardian line is there for when they are.
import { authenticate, need } from '../auth.ts';
import { listParam, page, pageParams, type Ctx, type Router } from '../http.ts';
import { snapshot } from '../investors.ts';
import { iso, money0, ms } from '../map.ts';
import { nseBackend, nseBackendConfigured } from '../nse-backend.ts';
import { currentBreakdowns, valuationAsOf } from '../valuation.ts';

export const BookTypes = ['ADULT', 'MINOR', 'HUF', 'CORPORATE'] as const;
type BookType = (typeof BookTypes)[number];
const KycStates = ['VERIFIED', 'PENDING', 'REJECTED'] as const;
type Kyc = (typeof KycStates)[number];
/** Where a pending KYC stands (Pending KYC page). */
export const KycStages = ['IDENTITY_CHECK', 'BANK_VERIFICATION', 'UNDER_REVIEW'] as const;
type KycStage = (typeof KycStages)[number];
/** The KYC Rejections page's Reason groups. */
export const RejectionCategories = ['NAME_MISMATCH', 'PAN', 'AADHAAR', 'BANK', 'SELFIE', 'KRA', 'NSE_KYC', 'OTHER'] as const;
type RejectionCategory = (typeof RejectionCategories)[number];
export type KycRejection = {
  reason: string;
  category: RejectionCategory;
  /** Who refused it: Digio's check or the KRA (NSE, before registering), NSE's KYC report, or the app's PAN check. */
  source: 'DIGIO' | 'KRA' | 'NSE' | 'APP';
  at: string | null;
  /** Checks run so far (Digio); 0 when none was. */
  attempts: number;
  /** Staff can correct the details and check again from this admin (NSE individuals not yet registered). */
  fixable: boolean;
};

export type BookRow = {
  id: string;
  /** Where the investor's own page is. */
  href: string;
  name: string;
  /** A minor's guardian, shown under the name. */
  guardianName: string | null;
  type: BookType;
  /** APP: signed up in the RiSips app (FP). NSE: onboarded on NSE from this admin. */
  source: 'APP' | 'NSE';
  pan: string | null;
  /** The family (HUF) the investor belongs to, when known. */
  family: string | null;
  folios: number;
  aum: string;
  activeSips: number;
  kyc: Kyc;
  /** Pending KYC only: where it stands. */
  kycStage: KycStage | null;
  /** Rejected KYC only: why, and whether it can be fixed here. */
  kycRejection: KycRejection | null;
  /** Checked again after a rejection, and not rejected now. */
  kycResubmitted: boolean;
  /** The staff member who added the investor, or how they came ("Investor (app)"). */
  addedBy: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  /** Holds an ELSS (tax saver) fund: app investors only (NSE holdings carry no asset class yet). */
  elss: boolean;
  /** Still being onboarded (an NSE client not active yet, or an app investor before their account opened). */
  onboarding: boolean;
  onboardedAt: string | null;
};

const DayMs = 86_400_000;
const istMonth = (at: number) => new Date(at + 5.5 * 3_600_000).toISOString().slice(0, 7);

/**
 * Every client on NSE, as the NSE backend lists them (already in this list's columns). When it can't be reached the
 * list shows the app's investors only, and says so (`nseUnavailable`), rather than failing the whole page.
 */
async function nseRows(): Promise<{ rows: BookRow[]; unavailable: boolean }> {
  if (!nseBackendConfigured()) return { rows: [], unavailable: false };
  try {
    const rows = await nseBackend<BookRow[]>('/book');
    return { rows: rows.map((r) => ({ ...r, kycStage: r.kycStage ?? null, kycRejection: r.kycRejection ?? null, kycResubmitted: r.kycResubmitted ?? false, addedBy: r.addedBy ?? null })), unavailable: false };
  } catch (error) {
    console.error('[investor-book] NSE backend:', (error as Error).message);
    return { rows: [], unavailable: true };
  }
}

async function appRows(ctx: Ctx): Promise<BookRow[]> {
  const breakdowns = currentBreakdowns();
  return (await snapshot(ctx)).facts.filter((f) => f.status !== 'DELETED').map((f) => {
    const kyc: Kyc = f.kycStatus === 'COMPLETED' ? 'VERIFIED'
      : ['FAILED', 'EXPIRED', 'PAN_CHECK_FAILED'].includes(f.kycStatus) ? 'REJECTED' : 'PENDING';
    const huf = f.accountType === 'HUF';
    const rejection: KycRejection | null = kyc === 'REJECTED' ? {
      reason: f.kycStatus === 'PAN_CHECK_FAILED' ? 'The PAN check failed in the app (the PAN isn’t ready for mutual funds).' : 'KYC failed in the app.',
      category: f.kycStatus === 'PAN_CHECK_FAILED' ? 'PAN' : 'OTHER', source: 'APP', at: null, attempts: 0, fixable: false,
    } : null;
    return {
      id: f.id,
      href: `/investors/${f.id}`,
      name: f.up.name || f.up.email || 'No name yet',
      guardianName: null,
      type: huf ? 'HUF' as const : 'ADULT' as const,
      source: 'APP' as const,
      pan: f.up.pan_masked,
      family: huf ? f.up.name : null,
      folios: breakdowns.get(f.up.id)?.folios.length ?? 0,
      // An active investor with nothing invested yet shows ₹0, not a blank.
      aum: money0(f.currentValue),
      activeSips: f.activeSips,
      kyc,
      // the app's onboarding: the bank step is its bank check; everything before it is the identity (KYC) check
      kycStage: kyc === 'PENDING' ? (f.up.stage === 'bank' ? 'BANK_VERIFICATION' as const : 'IDENTITY_CHECK' as const) : null,
      kycRejection: rejection,
      kycResubmitted: false,
      addedBy: 'Investor (app)',
      status: f.currentValue > 0 || f.activeSips > 0 ? 'ACTIVE' as const : 'INACTIVE' as const,
      elss: Boolean(breakdowns.get(f.up.id)?.elss),
      onboarding: !f.up.onboarded_at,
      onboardedAt: iso(f.up.onboarded_at ?? f.up.signed_up_at),
    };
  });
}

/** Pending: how many, added today (IST), the longest wait. Rejected: how many, this week, and those checked again. */
export function kycSummary(everyone: BookRow[]) {
  const today = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const pending = everyone.filter((r) => r.kyc === 'PENDING');
  const rejected = everyone.filter((r) => r.kyc === 'REJECTED');
  const oldest = pending.map((r) => ms(r.onboardedAt)).filter(Boolean).sort((a, b) => a - b)[0];
  return {
    pending: pending.length,
    pendingAddedToday: pending.filter((r) => r.onboardedAt && new Date(ms(r.onboardedAt) + 5.5 * 3_600_000).toISOString().slice(0, 10) === today).length,
    oldestPendingSince: oldest ? new Date(oldest).toISOString() : null,
    rejected: rejected.length,
    rejectedThisWeek: rejected.filter((r) => r.kycRejection?.at && Date.now() - ms(r.kycRejection.at) < WeekMs).length,
    resubmitted: everyone.filter((r) => r.kycResubmitted).length,
  };
}

const WeekMs = 7 * DayMs;
/** latest / oldest: by when they joined (oldest first = waiting longest); rejected: the latest rejection first. */
const Sorts = ['latest', 'oldest', 'name', 'aum', 'rejected'] as const;

export function investorBookRoutes(router: Router): void {
  router.get('/investors/book', authenticate('full'), need('investors.read'), async (ctx) => {
    // HUFs and companies on NSE are read by anyone who can see investors; their own pages need hufs.manage.
    const [app, nse] = await Promise.all([appRows(ctx), nseRows()]);
    const everyone = [...app, ...nse.rows];
    const q = ctx.query;
    const types = listParam(q, 'type', BookTypes);
    const kyc = listParam(q, 'kyc', KycStates);
    const stages = listParam(q, 'stage', KycStages);
    const reasons = listParam(q, 'reason', RejectionCategories);
    // active=true|false and joined=month are the dashboard cards' links
    const activity = q.get('activity') ?? (q.get('active') === 'true' ? 'active' : q.get('active') === 'false' ? 'inactive' : null);
    const joinedMonth = q.get('joined') === 'month';
    const elssOnly = q.get('elss') === 'true';
    const thisMonthNow = istMonth(Date.now());
    const aum = q.get('aum');
    const search = q.get('search')?.trim().toLowerCase();
    const sortKey = (Sorts as readonly string[]).includes(q.get('sort') ?? '') ? q.get('sort') : 'latest';
    const rows = everyone
      .filter((r) => !types.length || types.includes(r.type))
      .filter((r) => !kyc.length || kyc.includes(r.kyc))
      .filter((r) => !stages.length || (r.kycStage !== null && stages.includes(r.kycStage)))
      .filter((r) => !reasons.length || (r.kycRejection !== null && reasons.includes(r.kycRejection.category)))
      .filter((r) => (activity === 'active' ? r.status === 'ACTIVE' : activity === 'inactive' ? r.status === 'INACTIVE' : true))
      .filter((r) => !joinedMonth || (r.onboardedAt !== null && istMonth(ms(r.onboardedAt)) === thisMonthNow))
      .filter((r) => !elssOnly || r.elss)
      .filter((r) => (aum === 'with' ? Number(r.aum) > 0 : aum === 'none' ? Number(r.aum) <= 0 : true))
      .filter((r) => !search || [r.name, r.pan, r.family].filter(Boolean).join(' ').toLowerCase().includes(search))
      .sort((a, b) => (sortKey === 'name' ? a.name.localeCompare(b.name)
        : sortKey === 'aum' ? Number(b.aum) - Number(a.aum)
          : sortKey === 'oldest' ? ms(a.onboardedAt) - ms(b.onboardedAt)
            : sortKey === 'rejected' ? ms(b.kycRejection?.at) - ms(a.kycRejection?.at)
              : ms(b.onboardedAt) - ms(a.onboardedAt)));
    const { offset, limit } = pageParams(q, 10, 100);
    const thisMonth = istMonth(Date.now());
    const breakdowns = currentBreakdowns();
    return {
      ...page(rows, offset, limit),
      total: rows.length,
      /** The NSE backend didn't answer: NSE clients are missing from this page. */
      nseUnavailable: nse.unavailable,
      counts: {
        ALL: everyone.length,
        INDIVIDUAL: everyone.filter((r) => r.type === 'ADULT' || r.type === 'MINOR').length,
        ADULT: everyone.filter((r) => r.type === 'ADULT').length,
        MINOR: everyone.filter((r) => r.type === 'MINOR').length,
        NON_INDIVIDUAL: everyone.filter((r) => r.type === 'HUF' || r.type === 'CORPORATE').length,
        HUF: everyone.filter((r) => r.type === 'HUF').length,
        CORPORATE: everyone.filter((r) => r.type === 'CORPORATE').length,
      },
      /** The Pending KYC and KYC Rejections pages' cards (over everyone, whatever the filters). */
      kycSummary: kycSummary(everyone),
      summary: {
        total: everyone.length,
        // a family: a HUF, app or NSE (as the dashboard counts them)
        families: everyone.filter((r) => r.type === 'HUF').length,
        elssInvestors: [...breakdowns.values()].filter((b) => b.elss).length,
        active: everyone.filter((r) => r.status === 'ACTIVE').length,
        inactive: everyone.filter((r) => r.status === 'INACTIVE').length,
        newThisMonth: everyone.filter((r) => r.onboardedAt && istMonth(ms(r.onboardedAt)) === thisMonth).length,
        asOf: valuationAsOf() ?? new Date(Date.now() - (Date.now() % DayMs)).toISOString(),
      },
    };
  });
}
