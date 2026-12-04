// Server configuration, read from the environment (.env is loaded by `node --env-file-if-exists`).

function env(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  return value;
}

export const config = {
  port: Number(env('PORT', '3005')),
  host: env('HOST', '127.0.0.1'),
  production: env('NODE_ENV', 'development') === 'production',

  /** PostgreSQL (Neon). The pooled endpoint works: queries name their schema, so no session settings are needed. */
  get databaseUrl(): string {
    return required('DATABASE_URL');
  },
  dbSchema: env('DB_SCHEMA', 'admin'),
  dbPoolMax: Number(env('DB_POOL_MAX', '5')),

  /** The app backend's Admin API, e.g. https://api.15-252-244-218.sslip.io/admin/v1. No trailing slash. */
  get upstreamUrl(): string {
    return required('ADMIN_API_BASE_URL').replace(/\/+$/, '');
  },
  get upstreamKey(): string {
    return required('ADMIN_API_KEY');
  },

  /** Authenticator-app step at sign-in. Off by default, like the original API. */
  // Two-factor sign-in for staff: on unless switched off (local development, the demo).
  mfaEnabled: env('STAFF_MFA_ENABLED', 'true') !== 'false',
  /**
   * Who may set X-Forwarded-For, comma-separated: "loopback" (the dashboard on the same machine), IP addresses of the
   * dashboard's server (e.g. "3.110.2.48"), or "none". The dashboard passes the staff member's own IP so lockouts and
   * login history see it.
   */
  trustProxy: env('TRUST_PROXY', 'loopback'),
  /**
   * Shared with the dashboard (its ADMIN_API_PROXY_KEY). When the dashboard reaches this API through Caddy, Caddy
   * replaces X-Forwarded-For with the dashboard server's own address; the dashboard then also sends the visitor's IP
   * in X-RiSips-Client-IP with this key, and only then is that IP believed. A HUF consent needs it in production.
   */
  dashboardProxyKey: env('DASHBOARD_PROXY_KEY', ''),

  sessionHours: Number(env('STAFF_SESSION_HOURS', '24')),
  sessionIdleMinutes: Number(env('STAFF_SESSION_IDLE_MINUTES', '240')),
  mfaPendingMinutes: 10,

  /** How long one staff member's investor/order lists are reused between calls (keeps page renders to one fetch). */
  listCacheMs: Number(env('UPSTREAM_LIST_CACHE_MS', '30000')),
  /**
   * Every 30 min by default. A scan whose findings haven't changed doesn't touch the database, so Neon's compute can
   * go to sleep between staff visits (free-tier compute hours run out if something queries it every few minutes).
   */
  complianceIntervalMs: Number(env('COMPLIANCE_SCAN_INTERVAL_MS', String(30 * 60_000))),
  valuationIntervalMs: Number(env('VALUATION_INTERVAL_MS', String(15 * 60_000))),
  /** All orders on this FP tenant go through ONDC; the Admin API doesn't say per order. */
  orderGateway: env('ORDER_GATEWAY', 'ondc'),

  /**
   * The NSE backend (repo NSE-BACKEND): everything with NSE Invest lives there, in its own service and database. This
   * API passes the NSE screens on to it (nse-backend.ts). The key is the NSE backend's NSE_SERVICE_KEY; unset, the
   * NSE screens answer "not configured".
   */
  nseBackend: {
    url: env('NSE_BACKEND_URL', 'http://127.0.0.1:3006/nse/v1').replace(/\/+$/, ''),
    key: env('NSE_BACKEND_KEY', ''),
  },
  /**
   * 32 bytes, base64: encrypts staff authenticator secrets at rest. (Before the NSE backend existed it also sealed the
   * HUFs' registration details; NSE-BACKEND's scripts/import-from-admin.ts reads those once, with this key, to move them.)
   * Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   */
  get dataKey(): Buffer {
    const key = Buffer.from(required('ADMIN_DATA_KEY'), 'base64');
    if (key.length !== 32) throw new Error('ADMIN_DATA_KEY must be 32 bytes, base64.');
    return key;
  },
};
