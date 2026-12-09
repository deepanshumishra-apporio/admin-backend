// What a registered HUF or company has on NSE, from NSE's reports, against a fake NSE. No database.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env['NSE_BASE_URL'] = 'https://nseinvestuat.nseindia.com';
process.env['NSE_MEMBER_CODE'] = '1003364';
process.env['NSE_API_KEY_MEMBER'] = 'test-member-key';
process.env['NSE_API_SECRET_USER'] = 'test-secret';

const { setNseTransport } = await import('../src/nse/client.ts');
const { readStatus } = await import('../src/nse/huf.ts');

const calls: { path: string; body: any }[] = [];
/** CLIENT_DETAIL_REPORT's row; null makes the fake refuse the call, as an older NSE might. */
let detailRow: Record<string, string> | null = null;
let aofRow: Record<string, string> | null = null;

setNseTransport(((path: string, body: any) => {
  calls.push({ path, body });
  const reply = (b: unknown) => Promise.resolve({ status: 200, body: b });
  const none = { response_status: 'F', error_remark: 'No record(s) found.' };
  switch (path) {
    case 'reports/client_master_report': return reply({ response_status: 'S', report_data: [{ client_code: 'RSPH000009', bank_1_status: 'ACTIVE', bank_1_status_remarks: ' ' }] });
    case 'reports/CLIENT_AUTHORIZATION': case 'reports/CLIENT_KYC_REPORT': return reply(none);
    case 'reports/FATCA_REPORT': return reply({ response_status: 'S', report_data: [{ pan_rp: 'AAAHA1234A', createddatetime: '03/12/2026 04:58:02 PM',
      camsuploadstatus: 'NOT UPLOADED', camsresponsestatus: 'PENDING', camsremarks: ' ', kfinuploadstatus: 'NOT UPLOADED', kfinresponsestatus: 'PENDING', kfinremarks: ' ' }] });
    // What production NSE answered for RSPH000001 in Dec 2026, though its AOF is on file.
    case 'reports/AOF_IMAGE_UPLOAD_REPORT': return reply(aofRow
      ? { response_status: 'S', report_data: [aofRow] }
      : { response_status: 'F', report_data_total: '0', report_data: [], error_remark: 'We are not able to process AOF Image Upload report.' });
    case 'reports/CLIENT_DETAIL_REPORT': return detailRow ? reply({ response_status: 'S', report_data: [detailRow] }) : Promise.reject(new Error('unexpected NSE call'));
    default: return Promise.reject(new Error(`unexpected NSE call ${path}`));
  }
}) as never);

/** RSPH000001 as production NSE held it on 9 Dec 2026: AOF accepted by KFin, pending at CAMS; FATCA form on file, pending at both. */
const pankaj = {
  client_code: 'RSPH000009 ', first_holder_fatca_exists: 'Y', first_holder_fatca_image_exists: 'Y',
  first_holder_fatca_cams_upload_status: 'PENDING', first_holder_fatca_cams_response_status: ' ', first_holder_fatca_cams_remarks: ' ',
  first_holder_fatca_kfin_upload_status: 'PENDING', first_holder_fatca_kfin_response_status: ' ', first_holder_fatca_kfin_remarks: ' ',
  first_holder_normal_aof_exists: 'Y',
  first_holder_normal_aof_cams_upload_status: 'PENDING', first_holder_normal_aof_cams_response_status: ' ', first_holder_normal_aof_cams_remarks: ' ',
  first_holder_normal_aof_kfin_upload_status: 'UPLOADED', first_holder_normal_aof_kfin_response_status: 'ACCEPTED', first_holder_normal_aof_kfin_remarks: ' ',
  bank1_status: 'ACTIVE',
};

test("the AOF and FATCA form on NSE come from its client detail report, even when the AOF report won't answer", async () => {
  detailRow = pankaj;
  const s = await readStatus('RSPH000009', 'AAAHA1234A');
  assert.deepEqual(s.aof, { cams: { status: 'PENDING', remark: null }, kfin: { status: 'ACCEPTED', remark: null }, uploadedAt: null });
  assert.deepEqual(s.fatcaImage, { onFile: true, cams: { status: 'PENDING', remark: null }, kfin: { status: 'PENDING', remark: null } });
  // The FATCA declaration itself is still as FATCA_REPORT has it: NSE hasn't sent it on to either registrar.
  assert.equal(s.fatca!.cams.status, 'NOT_SENT');
  const asked = calls.filter((c) => c.path === 'reports/CLIENT_DETAIL_REPORT').at(-1)!.body;
  assert.equal(asked.client_code, 'RSPH000009');
  assert.match(asked.from_date, /^\d{2}-\d{2}-\d{4}$/);
});

test('a registrar rejection in the client detail report comes through with its remark', async () => {
  detailRow = { ...pankaj, first_holder_normal_aof_cams_upload_status: 'UPLOADED', first_holder_normal_aof_cams_response_status: 'REJECTED', first_holder_normal_aof_cams_remarks: 'SIGNATURE MISMATCH' };
  const s = await readStatus('RSPH000009', 'AAAHA1234A');
  assert.deepEqual(s.aof!.cams, { status: 'REJECTED', remark: 'SIGNATURE MISMATCH' });
});

test('nothing is made up: no AOF on NSE means none, and a FATCA form NSE lacks shows as not on file', async () => {
  detailRow = { ...pankaj, first_holder_normal_aof_exists: 'N', first_holder_fatca_image_exists: 'N' };
  const s = await readStatus('RSPH000009', 'AAAHA1234A');
  assert.equal(s.aof, null);
  assert.equal(s.fatcaImage!.onFile, false);
});

test('without the client detail report, the AOF upload report still counts, and nothing else breaks', async () => {
  detailRow = null;
  aofRow = { client_code: 'RSPH000009', created_at: '03/11/2026 11:58 AM', cams_status: 'Uploaded - Ready to invest', cams_reason: ' ', kfin_status: 'Under review', kfin_reason: ' ' };
  const s = await readStatus('RSPH000009', 'AAAHA1234A');
  assert.equal(s.aof!.cams.status, 'ACCEPTED');
  assert.equal(s.aof!.kfin.status, 'PENDING');
  assert.equal(s.fatcaImage, null);
  assert.equal(s.bankStatus, 'ACTIVE');
  aofRow = null;
  assert.equal((await readStatus('RSPH000009', 'AAAHA1234A')).aof, null);
});
