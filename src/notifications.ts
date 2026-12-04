// The staff inbox: what happened that someone should look at, each with a link to the record. Sources call
// `notify()` with a key that names the event, so the same event is never sent twice (a re-scan, a re-read of NSE).
// A notification goes to everyone holding its permission, or to one person (a ticket assigned to them).
import { audit, authenticate, staffNames } from './auth.ts';
import { all, nowIso, one, run } from './db.ts';
import { HttpError, uuidParam, type Router } from './http.ts';
import { iso } from './map.ts';
import { nseBackend, nseBackendConfigured } from './nse-backend.ts';
import { newId } from './security.ts';
import { lists } from './upstream.ts';

export const NotificationKinds = ['HUF', 'Compliance', 'Support', 'Investor', 'Mandate', 'Portfolio'] as const;
export type NotificationKind = (typeof NotificationKinds)[number];
export type NotificationSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export type Notice = {
  /** Names the event, e.g. `huf:<id>:consent`. A second notice with the same key is dropped. */
  key: string;
  kind: NotificationKind;
  severity: NotificationSeverity;
  title: string;
  detail: string;
  href: string;
  /** Who sees it: holders of this permission. Null with `staffId` set means that person only. */
  permission: string | null;
  staffId?: string | null;
};

/** Records a notice once. Never throws: a notification must not break what raised it. */
export async function notify(n: Notice): Promise<void> {
  try {
    await run(
      `INSERT INTO notifications (id, key, kind, severity, title, detail, href, permission, staff_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`,
      newId(), n.key.slice(0, 300), n.kind, n.severity, n.title.slice(0, 200), n.detail.slice(0, 1000), n.href, n.permission, n.staffId ?? null, nowIso(),
    );
  } catch (error) {
    console.error('[notifications] could not record', n.key, (error as Error).message);
  }
}

// --- NSE clients -----------------------------------------------------------------------------------------------
// The NSE backend raises its own notices (a client active, NSE refusing something, units allotted, a mandate decided,
// a karta waiting) in its outbox; this feed files them here, in order, once each (same keys as before the move).

type NseNotice = { seq: number; key: string; kind: NotificationKind; severity: NotificationSeverity; title: string; detail: string; href: string; permission: string | null };

/** Reads the NSE backend's notices after the last one filed. Returns how many were new. */
export async function pullNseNotices(): Promise<number> {
  if (!nseBackendConfigured()) return 0;
  const last = Number((await one<{ last_result: string }>("SELECT last_result FROM jobs WHERE name = 'nse-notices'"))?.last_result ?? 0) || 0;
  let after = last;
  let filed = 0;
  for (;;) {
    const page = await nseBackend<{ items: NseNotice[]; next: number }>(`/notices?after=${after}&limit=200`);
    for (const n of page.items) {
      await notify({ key: n.key, kind: (NotificationKinds as readonly string[]).includes(n.kind) ? n.kind : 'HUF', severity: n.severity, title: n.title, detail: n.detail, href: n.href, permission: n.permission ?? 'hufs.manage' });
      filed++;
    }
    after = page.next;
    if (page.items.length < 200) break;
  }
  if (after !== last) {
    await run("INSERT INTO jobs (name, last_run_at, last_result) VALUES ('nse-notices', ?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at, last_result = excluded.last_result",
      nowIso(), String(after));
  }
  return filed;
}

/** Every minute: the NSE backend's new notices. Nothing is read when it isn't configured. */
export function startNoticeFeed(): void {
  if (!nseBackendConfigured()) return;
  const go = () => void pullNseNotices().catch((error) => console.error('[notifications] NSE notices:', (error as Error).message));
  setTimeout(go, 30_000).unref();
  setInterval(go, 60_000).unref();
}

// --- checks that run on a clock --------------------------------------------------------------------------------

const DayMs = 86_400_000;
const SystemActor = 'system:notifications';
const istDate = (at = Date.now()) => new Date(at + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** Tickets due within two hours, for the person they're assigned to. */
async function ticketsDueSoon(): Promise<void> {
  const now = Date.now();
  const due = await all<{ id: string; seq: number; subject: string; assignee_id: string; sla_due_at: string }>(
    "SELECT id, seq, subject, assignee_id, sla_due_at FROM tickets WHERE status NOT IN ('RESOLVED', 'CLOSED') AND assignee_id IS NOT NULL AND sla_due_at > ? AND sla_due_at <= ?",
    new Date(now).toISOString(), new Date(now + 2 * 3_600_000).toISOString(),
  );
  for (const t of due) {
    const minutes = Math.max(1, Math.round((Date.parse(t.sla_due_at) - now) / 60_000));
    await notify({
      key: `ticket:${t.id}:due:${t.sla_due_at}`, kind: 'Support', severity: 'MEDIUM', permission: null, staffId: t.assignee_id, href: `/support/${t.id}`,
      title: `Ticket #${t.seq} is due in ${minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} h`}`, detail: t.subject,
    });
  }
}

/** Once a day: yesterday's sign-ups, and investors ready to invest who haven't for a week. */
async function dailyDigest(): Promise<void> {
  const today = istDate();
  if (await one('SELECT 1 FROM notifications WHERE key = ?', `digest:${today}:signups`)) return;
  // After 9 AM IST, so it lands at the start of the working day.
  if (new Date(Date.now() + 5.5 * 3_600_000).getUTCHours() < 9) return;
  const { investors } = await lists(SystemActor);
  const yesterday = istDate(Date.now() - DayMs);
  const at = (v: unknown) => Date.parse(iso(v) ?? '');
  const signedUp = investors.filter((i) => istDate(at(i.signed_up_at)) === yesterday);
  const weekAgo = Date.now() - 7 * DayMs;
  const idle = investors.filter((i) => i.onboarded_at && at(i.onboarded_at) < weekAgo && !i.orders);
  await notify({
    key: `digest:${today}:signups`, kind: 'Investor', severity: 'LOW', permission: 'investors.read', href: '/investors',
    title: `${signedUp.length} new sign-up${signedUp.length === 1 ? '' : 's'} yesterday`,
    detail: signedUp.length ? `${signedUp.slice(0, 3).map((i) => i.name || 'Unnamed').join(', ')}${signedUp.length > 3 ? ` and ${signedUp.length - 3} more` : ''}.` : 'No one signed up yesterday.',
  });
  if (idle.length) {
    await notify({
      key: `digest:${today}:idle`, kind: 'Investor', severity: 'MEDIUM', permission: 'investors.read', href: '/investors?stage=READY_TO_INVEST',
      title: `${idle.length} investor${idle.length === 1 ? ' is' : 's are'} ready but haven't invested`,
      detail: 'Onboarded more than a week ago with no order yet. A nudge or a call may help.',
    });
  }
}

/** Every 10 minutes: tickets coming due; the daily digest once a day after 9 AM IST. (NSE clients: startNoticeFeed.) */
export function startNotificationLoop(): void {
  const tick = async () => {
    for (const [name, check] of [['tickets', ticketsDueSoon], ['digest', dailyDigest]] as const) {
      await check().catch((error) => console.error(`[notifications] ${name} check failed:`, (error as Error).message));
    }
  };
  setTimeout(() => void tick(), 60_000).unref();
  setInterval(() => void tick(), 10 * 60_000).unref();
}

// --- the feed ------------------------------------------------------------------------------------------------

type NotificationRow = {
  id: string; kind: string; severity: string; title: string; detail: string; href: string; created_at: string; staff_id: string | null; read_at: string | null;
};

const Limit = 100;

export function notificationRoutes(router: Router): void {
  const full = authenticate('full');

  /** The signed-in person's notifications, newest first: those for their permissions and those for them. */
  router.get('/notifications', full, async (ctx) => {
    const me = ctx.staff!;
    const perms = [...me.permissions];
    const visible = `(n.staff_id = ? OR (n.staff_id IS NULL AND n.permission IS NOT NULL AND n.permission = ANY(?::text[])))`;
    const rows = await all<NotificationRow>(
      `SELECT n.id, n.kind, n.severity, n.title, n.detail, n.href, n.created_at, n.staff_id, r.read_at
         FROM notifications n LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.staff_id = ?
        WHERE ${visible} ORDER BY n.created_at DESC LIMIT ${Limit}`,
      me.id, me.id, perms,
    );
    const unread = await one<{ n: string }>(
      `SELECT COUNT(*) AS n FROM notifications n WHERE ${visible} AND NOT EXISTS (SELECT 1 FROM notification_reads r WHERE r.notification_id = n.id AND r.staff_id = ?)`,
      me.id, perms, me.id,
    );
    const names = await staffNames();
    return {
      items: rows.map((r) => ({
        id: r.id, kind: r.kind, severity: r.severity, title: r.title, detail: r.detail, href: r.href, createdAt: r.created_at,
        read: r.read_at !== null, forYou: r.staff_id === me.id, assignee: r.staff_id ? names.get(r.staff_id) ?? null : null,
      })),
      unread: Number(unread?.n ?? 0),
    };
  });

  /** Marks one read (or unread again, with `{ read: false }`). */
  router.post('/notifications/:id/read', full, async (ctx) => {
    const id = uuidParam(ctx, 'id');
    if (!(await one('SELECT 1 FROM notifications WHERE id = ?', id))) throw HttpError.notFound('That notification could not be found.');
    if (ctx.body?.read === false) await run('DELETE FROM notification_reads WHERE notification_id = ? AND staff_id = ?', id, ctx.staff!.id);
    else await run('INSERT INTO notification_reads (notification_id, staff_id, read_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', id, ctx.staff!.id, nowIso());
    return { ok: true };
  });

  /** Marks everything the person can see as read. */
  router.post('/notifications/read-all', full, async (ctx) => {
    const me = ctx.staff!;
    await run(
      `INSERT INTO notification_reads (notification_id, staff_id, read_at)
       SELECT n.id, ?, ? FROM notifications n
        WHERE (n.staff_id = ? OR (n.staff_id IS NULL AND n.permission IS NOT NULL AND n.permission = ANY(?::text[])))
       ON CONFLICT DO NOTHING`,
      me.id, nowIso(), me.id, [...me.permissions],
    );
    await audit(ctx, 'notifications.read_all', me.id);
    return { ok: true };
  });
}
