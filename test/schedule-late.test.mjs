// SOP jadwal setelah DP: pengajuan yang sudah bayar DP > 1 jam tanpa jadwal -> tanda di antrean + notifikasi staf (sekali).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const TERMS = '1. DP Rp50.000 tidak dapat dikembalikan bila customer membatalkan.';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));
let srv; const ck = {}; let botKey;
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: who ? ck[who] : undefined });
const bot = (body) => srv.call('/api/bot/incoming-leads', { method: 'POST', body, headers: { 'x-api-key': botKey } });
const lead = (n, paidMsAgo) => ({
  name: `Telat ${n}`, phone: `08123500${String(n).padStart(4, '0')}`, wa_lead_id: `LT${n}`,
  data: {
    booking_id: `bt-${n}`, booking_day: TOMORROW, booking_time: '10:00', dp_paid_at: new Date(Date.now() - paidMsAgo).toISOString(),
    last_customer_at: new Date(Date.now() - paidMsAgo).toISOString(), terms_version: 1, terms_at: new Date().toISOString(), terms_text: TERMS, terms_via: 'tombol',
  },
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const lateNotifs = async (who) => ((await api(who, 'GET', '/api/my/notifications')).json.notifications || []).filter((n) => n.type === 'jadwal_terlambat');

before(async () => {
  srv = await startServer({ env: { LATE_CHECK_MS: '150' } });
  ck.sv = (await srv.login()).cookie;
  await api('sv', 'POST', '/api/sv/accounts', { username: 'adm1', name: 'Admin Satu', password: PASS, role: 'admin' });
  ck.adm = (await srv.login('adm1', PASS)).cookie;
  botKey = (await api('sv', 'POST', '/api/sv/integration/bot-key')).json.new_bot_key;
});
after(() => srv.stop());

test('DP > 1 jam tanpa jadwal: tanda merah di antrean + satu notifikasi per staf; DP baru tidak', async () => {
  assert.equal((await bot(lead(1, 2 * 3_600_000))).status, 200);
  assert.equal((await bot(lead(2, 10 * 60_000))).status, 200);
  const q = (await api('adm', 'GET', '/api/staff/incoming-leads')).json.leads;
  const late = q.find((l) => l.wa_lead_id === 'LT1'), fresh = q.find((l) => l.wa_lead_id === 'LT2');
  assert.ok(late.wa.schedule_late_ms >= 2 * 3_600_000 - 60_000);
  assert.equal(fresh.wa.schedule_late_ms, 0);
  await wait(600);
  for (const who of ['adm', 'sv']) {
    const n = await lateNotifs(who);
    assert.equal(n.length, 1, `${who}: satu notifikasi`);
    assert.match(n[0].body, /^Telat 1 sudah bayar DP 2 jam lalu, jadwal belum dibuat · pesan konfirmasi gratis tersisa \d+ jam$/);
  }
  await wait(400);
  assert.equal((await lateNotifs('adm')).length, 1, 'tidak diulang');
});
