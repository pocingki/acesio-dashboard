// Konfirmasi jadwal + penilaian lewat chat (WA-AMN) untuk Calon Customer (dari WhatsApp, sudah bayar DP + setuju S&K):
// dikirim sekali saat jadwalnya dibuat, sebagai pesan biasa (kind scheduleConfirm, vars.ref = id jadwal). Lewat 24 jam -> WA-AMN menolak
// WINDOW_CLOSED, status gagal + peringatan "hubungi manual", tidak dicoba ulang. Jadwal biasa tidak dikirimi apa pun.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, createVisit } from './helpers.mjs';

const KEY = 'amk_ab12cd34.' + 'y'.repeat(43);
const fake = { messages: [], scopes: ['leads:write', 'events:write', 'messages:send'], reject: null };
const amnan = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'API key salah' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/v1/ping') return send(200, { ok: true, brand: 'Klinik Uji', app: { id: 'ab12cd34', name: 'Acesio', scopes: fake.scopes }, wa: { status: 'connected' } });
    const body = raw ? JSON.parse(raw) : null;
    if (url.pathname === '/api/v1/messages') {
      if (fake.reject) { const r = fake.reject; fake.reject = null; return send(r.status, r.body); }
      fake.messages.push({ body, idem: req.headers['idempotency-key'] });
      return send(200, { ok: true, waId: 'w1', via: 'text' });
    }
    return send(200, { ok: true });
  });
});
await new Promise((r) => amnan.listen(0, '127.0.0.1', r));
const code = 'AMN1.' + Buffer.from(JSON.stringify({ u: `http://127.0.0.1:${amnan.address().port}`, k: KEY })).toString('base64url');

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));
let srv; let sv; let therapistId; let botKey;
const call = (p, body, who = sv, method = body === undefined ? 'GET' : 'POST') => srv.call(p, { method, body, cookie: who.cookie });
const bot = (p, body) => srv.call(p, { method: 'POST', body, headers: { 'x-api-key': botKey } });
const waitFor = async (fn, ms = 8000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error('waktu habis menunggu kondisi');
    await new Promise((r) => setTimeout(r, 100));
  }
};
const detail = async (id) => (await call(`/api/staff/schedules/${id}`)).json.schedule;
let n = 0;
// Calon Customer dari WA-AMN ("Selesaikan percakapan" -> Sudah bayar DP).
const candidate = async (phone, lastAgoMs = 60_000) => {
  n += 1;
  const r = await bot('/api/bot/incoming-leads', {
    name: `Dewi Lestari ${n}`, phone, wa_lead_id: `L${n}`,
    data: {
      booking_id: `bk-${n}`, dp_paid_at: new Date().toISOString(), last_customer_at: new Date(Date.now() - lastAgoMs).toISOString(),
      terms_version: 2, terms_at: new Date().toISOString(), terms_text: 'DP tidak dapat dikembalikan.', terms_summary: 'Nama: Dewi',
    },
  });
  assert.equal(r.status, 200, r.text);
  return r.json.id;
};
const schedule = (leadId, startTime = '09:00') => call(`/api/staff/incoming-leads/${leadId}/accept`, { user_id: therapistId, day: TOMORROW, start_time: startTime, service_ids: [1] });

before(async () => {
  srv = await startServer();
  sv = await srv.login();
  therapistId = (await call('/api/sv/accounts', { username: 'terapis1', name: 'Terapis Satu', password: 'Password-Terapis-1', role: 'user' })).json.id;
  botKey = (await call('/api/sv/integration/bot-key', {})).json.new_bot_key;
});
after(async () => { await srv.stop(); amnan.close(); });

test('antrean Calon Customer: DP, S&K, sisa waktu kirim gratis; booking_id yang sama tidak dobel', async () => {
  const id = await candidate('081234567010', 2 * 3_600_000);
  const again = await bot('/api/bot/incoming-leads', { name: 'Dewi', phone: '081234567010', wa_lead_id: 'Lx', data: { booking_id: `bk-${n}` } });
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.id, id);
  const lead = (await call('/api/staff/incoming-leads')).json.leads.find((l) => l.id === id);
  assert.ok(lead.wa.dp_paid_at);
  assert.equal(lead.wa.terms.version, 2);
  assert.ok(lead.wa.free_left_ms > 21 * 3_600_000 && lead.wa.free_left_ms < 22 * 3_600_000, String(lead.wa.free_left_ms));
  assert.equal((await call(`/api/staff/incoming-leads/${id}/reject`, {})).status, 200);
});

test('belum tersambung: jadwal dibuat, konfirmasi tidak dikirim dan alasannya terlihat', async () => {
  const id = await candidate('081234567001');
  const r = await schedule(id);
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.confirm.skipped, /belum tersambung/);
  const d = await detail(r.json.schedule.id);
  assert.equal(d.forms.feedback, null);
  assert.equal(d.forms.candidate, true);
  const s = await call(`/api/staff/schedules/${r.json.schedule.id}/confirm`, {});
  assert.equal(s.status, 409);
  assert.equal(s.json.code, 'SEND_NOT_READY');
});

test('tersambung: jadwal Calon Customer -> konfirmasi jadwal terkirim sekali; jadwal biasa tidak dikirimi', async () => {
  assert.equal((await call('/api/sv/integration/connect', { code })).status, 200);
  assert.equal((await call('/api/sv/integration', { enabled: true }, sv, 'PUT')).status, 200);
  const st = (await call('/api/sv/integration')).json;
  assert.equal(st.send_forms, true);
  assert.equal(st.can_send_forms, true);

  const id = await candidate('081234567002');
  const r = await schedule(id, '10:00');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.confirm.queued, true);
  const sid = r.json.schedule.id;
  const msg = await waitFor(() => fake.messages.find((m) => m.body.phone === '6281234567002'));
  assert.equal(msg.body.kind, 'scheduleConfirm');
  assert.equal(msg.body.text, undefined, 'teks disusun WA-AMN dari Pengaturan');
  assert.equal(msg.body.vars.nama, 'Dewi');
  assert.equal(msg.body.vars.tanggal, TOMORROW);
  assert.equal(msg.body.vars.jam, '10:00');
  assert.ok(msg.body.vars.layanan.length > 0);
  assert.equal(msg.body.vars.ref, String(sid));
  assert.equal(msg.body.vars.link, undefined, 'tanpa link');
  assert.ok(!JSON.stringify(msg.body).includes('Terapis Satu'), 'tanpa nama terapis');
  const sent = await waitFor(async () => { const d = await detail(sid); return d.forms.feedback?.send_status === 'terkirim' && d; });
  assert.equal(sent.forms.feedback.auto, true);

  // Jadwal biasa (bukan dari WA) tidak dikirimi apa pun.
  const before2 = fake.messages.length;
  const c = (await call('/api/staff/customers', { rm_no: 'RM-B1', name: 'Biasa Saja', phone: '081234567099' })).json.id;
  await createVisit(srv, sv.cookie, { userId: therapistId, customerId: c });
  await new Promise((res) => setTimeout(res, 800));
  assert.equal(fake.messages.length, before2);

  // Penilaian hanya di WA-AMN: Acesio tidak menerima penilaian dan tidak punya menu Status Pesan / Kritik & Saran.
  const fb = await srv.call('/api/bot/feedback', { method: 'POST', body: { schedule_id: sid, phone: '081234567002', rating: 5 }, headers: { 'x-api-key': botKey } });
  assert.equal(fb.status, 404);
  assert.equal((await detail(sid)).forms.feedback.stage, 'terkirim');
  assert.equal((await detail(sid)).feedback, undefined);
  assert.equal((await call('/api/staff/form-links')).status, 404);
  assert.equal((await call('/api/staff/feedback')).status, 404);
});

test('diterima tanpa jadwal: konfirmasi dikirim saat jadwal pertamanya dibuat', async () => {
  const id = await candidate('081234567005');
  const r = await call(`/api/staff/incoming-leads/${id}/accept`, {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.confirm, null);
  const s = await createVisit(srv, sv.cookie, { userId: therapistId, customerId: r.json.customer_id });
  const msg = await waitFor(() => fake.messages.find((m) => m.body.phone === '6281234567005'));
  assert.equal(msg.body.kind, 'scheduleConfirm');
  assert.equal((await detail(s.id)).forms.candidate, true);
  // Jadwal berikutnya untuk customer yang sama tidak dikirimi lagi.
  const before2 = fake.messages.length;
  await createVisit(srv, sv.cookie, { userId: therapistId, customerId: r.json.customer_id, startTime: '13:00', endTime: '14:00' });
  await new Promise((res) => setTimeout(res, 800));
  assert.equal(fake.messages.length, before2);
});

test('lewat 24 jam (WINDOW_CLOSED): tidak dikirim, gagal tetap, staf diminta hubungi manual', async () => {
  fake.reject = { status: 409, body: { error: 'Customer belum chat dalam 24 jam terakhir.', code: 'WINDOW_CLOSED' } };
  const id = await candidate('081234567003', 30 * 3_600_000);
  const r = await schedule(id, '11:00');
  assert.equal(r.status, 200, r.text);
  const sid = r.json.schedule.id;
  const failed = await waitFor(async () => { const d = await detail(sid); return d.forms.feedback?.send_status === 'gagal' && d; });
  assert.match(failed.forms.feedback.send_error, /Hubungi customer manual/);
  const st = (await call('/api/sv/integration', undefined, sv)).json;
  assert.equal(st.status, 'on', 'lewat 24 jam bukan gangguan integrasi');
  assert.equal(st.stats.failed, 0);
  const notif = (await call('/api/my/notifications')).json;
  assert.ok((notif.notifications || notif.items || []).some((x) => /hubungi customer manual/.test(x.title)));
  const lead = (await call('/api/staff/incoming-leads')).json.leads.find((l) => l.id === id);
  assert.equal(lead, undefined, 'sudah dijadwalkan, keluar dari antrean');
});

test('kirim bisa dimatikan dari menu Integrasi', async () => {
  assert.equal((await call('/api/sv/integration', { send_forms: false }, sv, 'PUT')).status, 200);
  const before = fake.messages.length;
  const id = await candidate('081234567004');
  const r = await schedule(id, '15:00');
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.confirm.skipped, /dimatikan/);
  await new Promise((res) => setTimeout(res, 800));
  assert.equal(fake.messages.length, before);
});
