// The admin API the admin-risips dashboard calls: http://HOST:PORT/api/v1/admin/...
// App investors (Fintech Primitives) come from the app backend's Admin API (upstream.ts); everything on NSE Invest is the
// NSE backend's (repo NSE-BACKEND), which this API passes the NSE screens on to (nse-backend.ts).
import { createServer } from 'node:http';

import { seedRoles } from './auth.ts';
import { config } from './config.ts';
import { closeDb, migrate } from './db.ts';
import { handle, Router } from './http.ts';
import { announcementRoutes } from './routes/announcements.ts';
import { complianceRoutes, startComplianceLoop } from './routes/compliance.ts';
import { investorRoutes } from './routes/investors.ts';
import { investorBookRoutes } from './routes/investor-book.ts';
import { notificationRoutes, startNoticeFeed, startNotificationLoop } from './notifications.ts';
import { meetingRoutes } from './routes/meetings.ts';
import { nseBackendConfigured, nseRoutes } from './nse-backend.ts';
import { startFundReturnsLoop } from './fund-returns.ts';
import { fundReturnsReportRoutes } from './routes/fund-returns-report.ts';
import { reportRoutes } from './routes/reports.ts';
import { sessionRoutes } from './routes/sessions.ts';
import { staffRoutes } from './routes/staff.ts';
import { supportRoutes } from './routes/support.ts';
import { transactionRoutes } from './routes/transactions.ts';
import { sipRoutes } from './routes/sips.ts';
import { aumRoutes } from './routes/aum.ts';
import { flushIds } from './security.ts';
import { startValuationLoop } from './valuation.ts';

// Fail fast on missing settings rather than on the first request.
void config.upstreamUrl;
void config.upstreamKey;
await migrate();
await seedRoles();

const router = new Router();
sessionRoutes(router);
staffRoutes(router);
// Before investorRoutes: its /investors/:userId would otherwise take /investors/book.
investorBookRoutes(router);
investorRoutes(router);
transactionRoutes(router);
sipRoutes(router);
aumRoutes(router);
// Before reportRoutes: its /reports/:key would otherwise take /reports/fund-returns.
fundReturnsReportRoutes(router);
reportRoutes(router);
complianceRoutes(router);
supportRoutes(router);
announcementRoutes(router);
meetingRoutes(router);
notificationRoutes(router);
// /hufs/..., /individuals/..., /public/huf-consent/...: passed on to the NSE backend.
nseRoutes(router);

const server = createServer((req, res) => void handle(router, '/api/v1/admin', req, res));
server.listen(config.port, config.host, () => {
  console.log(`[admin-api] listening on http://${config.host}:${config.port}/api/v1/admin (Admin API: ${config.upstreamUrl}, schema: ${config.dbSchema})`);
  console.log(`[admin-api] NSE backend: ${nseBackendConfigured() ? config.nseBackend.url : 'not configured (NSE_BACKEND_KEY)'}`);
  if (!config.mfaEnabled) console.log('[admin-api] staff MFA is off (STAFF_MFA_ENABLED=false)');
});

startValuationLoop();
startComplianceLoop();
startNotificationLoop();
startNoticeFeed();
startFundReturnsLoop();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    void flushIds().finally(() => closeDb().finally(() => process.exit(0)));
  });
}
