// Kirim otomatis link Form Pernyataan (saat jadwal dibuat) dan Kritik & Saran (saat jadwal selesai) lewat WA-AMN,
// beserta status di dashboard: antre -> terkirim (teks/template) -> dibuka -> diisi, dan gagal + kirim ulang.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, createVisit, VALID_SOAP } from './helpers.mjs';

const KEY = 'amk_ab12cd34.' + 'y'.repeat(43);
const fake = { messages: [], scopes: ['leads:write', 'events:write', 'messages:send'], reject: null, via: 'template' };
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
      return send(200, { ok: true, waId: 'w1', via: fake.via });
    }
    return send(200, { ok: true });
  });
});
await new Promise((r) => amnan.listen(0, '127.0.0.1', r));
const code = 'AMN1.' + Buffer.from(JSON.stringify({ u: `http://127.0.0.1:${amnan.address().port}`, k: KEY })).toString('base64url');

let srv; let sv; let therapist; let therapistId;
const call = (p, body, who = sv, method = body === undefined ? 'GET' : 'POST') => srv.call(p, { method, body, cookie: who.cookie });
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
const newCustomer = async (phone = '081234567001') => {
  const r = await call('/api/staff/customers', { rm_no: `RM-A${++n}`, name: `Dewi Lestari ${n}`, phone });
  assert.equal(r.status, 200, r.text);
  return r.json.id;
};

before(async () => {
  srv = await startServer({ env: { PUBLIC_URL: 'https://acesio.contoh.id', FORM_QUIET_HOURS: 'off' } });
  sv = await srv.login();
  therapistId = (await call('/api/sv/accounts', { username: 'terapis1', name: 'Terapis Satu', password: 'Password-Terapis-1', role: 'user' })).json.id;
  therapist = await srv.login('terapis1', 'Password-Terapis-1');
});
after(async () => { await srv.stop(); amnan.close(); });

test('belum tersambung: tidak ada kiriman, dashboard memberi alasannya', async () => {
  const cid = await newCustomer();
  const s = await createVisit(srv, sv.cookie, { userId: therapistId, customerId: cid });
  const d = await detail(s.id);
  assert.equal(d.forms.consent, null);
  assert.equal(d.forms.auto.ready, false);
  assert.match(d.forms.auto.reason, /belum tersambung/);
  const r = await call(`/api/staff/schedules/${s.id}/form-link`, { kind: 'consent', send: true });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'SEND_NOT_READY');
});

test('tersambung + menyala: pernyataan dikirim saat jadwal dibuat, kritik & saran saat selesai, status lengkap', async () => {
  assert.equal((await call('/api/sv/integration/connect', { code })).status, 200);
  assert.equal((await call('/api/sv/integration', { enabled: true }, sv, 'PUT')).status, 200);
  const st = (await call('/api/sv/integration')).json;
  assert.equal(st.send_forms, true);
  assert.equal(st.can_send_forms, true);

  const cid = await newCustomer('081234567002');
  const s = await createVisit(srv, sv.cookie, { userId: therapistId, customerId: cid });
  const msg = await waitFor(() => fake.messages.find((m) => m.body.template === 'consentForm' && m.body.phone === '6281234567002'));
  assert.match(msg.body.text, /Form Pernyataan/);
  assert.match(msg.body.vars.link, /^https:\/\/acesio\.contoh\.id\/f\//);
  assert.equal(msg.body.vars.nama, 'Dewi');
  const sent = await waitFor(async () => { const d = await detail(s.id); return d.forms.consent?.send_status === 'terkirim' && d; });
  assert.equal(sent.forms.consent.send_via, 'template');
  assert.equal(sent.forms.consent.stage, 'terkirim');
  assert.equal(sent.forms.consent.auto, true);

  // Jadwal kedua untuk customer yang sama: link pernyataan masih berlaku, jadi tidak dikirim lagi.
  const before2 = fake.messages.length;
  await createVisit(srv, sv.cookie, { userId: therapistId, customerId: cid, startTime: '13:00', endTime: '14:00' });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(fake.messages.length, before2, 'tidak mengirim ulang pernyataan');

  // Customer membuka lalu mengisi -> stage dibuka -> diisi.
  const token = msg.body.vars.link.split('/f/')[1];
  const form = await srv.call(`/api/public/forms/${token}`);
  assert.equal(form.status, 200);
  assert.equal((await detail(s.id)).forms.consent.stage, 'dibuka');

  // Terapi selesai -> Kritik & Saran terkirim otomatis.
  const done = await call('/api/records', { schedule_id: s.id, soap: VALID_SOAP }, therapist);
  assert.equal(done.status, 200, done.text);
  const fb = await waitFor(() => fake.messages.find((m) => m.body.template === 'feedbackForm' && m.body.phone === '6281234567002'));
  assert.match(fb.body.text, /Kritik & Saran/);
  await waitFor(async () => (await detail(s.id)).forms.feedback?.send_status === 'terkirim');
  const ft = fb.body.vars.link.split('/f/')[1];
  assert.equal((await srv.call(`/api/public/forms/${ft}`, { method: 'POST', body: { rating: 5, saran: 'Mantap' } })).status, 200);
  assert.equal((await detail(s.id)).forms.feedback.stage, 'diisi');

  const list = (await call('/api/staff/form-links?stage=diisi')).json;
  assert.ok(list.items.some((x) => x.kind === 'feedback' && x.schedule.id === s.id));
  assert.equal((await call('/api/staff/form-links?stage=salah')).status, 400);
  assert.equal((await call('/api/staff/form-links', undefined, therapist)).status, 403);
});

test('gagal di WA-AMN (template belum diatur): status gagal + alasan, lalu kirim ulang manual berhasil', async () => {
  fake.reject = { status: 409, body: { error: 'Customer belum chat dalam 24 jam terakhir, dan template WhatsApp untuk pesan ini belum diatur di WA-AMN.', code: 'TEMPLATE_REQUIRED' } };
  const cid = await newCustomer('081234567003');
  const s = await createVisit(srv, sv.cookie, { userId: therapistId, customerId: cid });
  const failed = await waitFor(async () => { const d = await detail(s.id); return d.forms.consent?.send_status === 'gagal' && d; });
  assert.match(failed.forms.consent.send_error, /template WhatsApp/);
  assert.equal(failed.forms.consent.stage, 'gagal');

  fake.via = 'text';
  const r = await call(`/api/staff/schedules/${s.id}/form-link`, { kind: 'consent', send: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.link.sent, true);
  const ok = await waitFor(async () => { const d = await detail(s.id); return d.forms.consent?.send_status === 'terkirim' && d; });
  assert.equal(ok.forms.consent.send_via, 'text');
});

test('kirim form bisa dimatikan dari menu Integrasi', async () => {
  assert.equal((await call('/api/sv/integration', { send_forms: false }, sv, 'PUT')).status, 200);
  const before = fake.messages.length;
  const cid = await newCustomer('081234567004');
  const s = await createVisit(srv, sv.cookie, { userId: therapistId, customerId: cid });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(fake.messages.length, before);
  const d = await detail(s.id);
  assert.equal(d.forms.auto.ready, false);
  assert.match(d.forms.auto.reason, /dimatikan/);
});
