// Form Pernyataan dan Kritik & Saran: link dari jadwal, halaman publik, pengiriman, status di jadwal, dan menu staf.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));
// PNG 1x1 valid, ditambah chunk teks supaya melewati batas ukuran minimal tanda tangan.
const PNG = (() => {
  const base = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  return `data:image/png;base64,${Buffer.concat([base, Buffer.alloc(300)]).toString('base64')}`;
})();

let srv; const ck = {};
let budi; let cust; let schedule;
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: who ? ck[who] : undefined });
const tokenOf = (url) => url.split('/f/')[1];

before(async () => {
  srv = await startServer({ env: { PUBLIC_URL: 'https://acesio.contoh.id' } });
  ck.sv = (await srv.login()).cookie;
  budi = (await api('sv', 'POST', '/api/sv/accounts', { username: 'budi', name: 'Budi Terapis', password: PASS, role: 'user' })).json.id;
  await api('sv', 'POST', '/api/sv/accounts', { username: 'adm1', name: 'Admin Satu', password: PASS, role: 'admin' });
  ck.adm = (await srv.login('adm1', PASS)).cookie;
  ck.budi = (await srv.login('budi', PASS)).cookie;
  cust = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-F1', name: 'Rina Kartika Sari', phone: '081234567890' })).json.id;
  const r = await api('adm', 'POST', '/api/staff/schedules', { user_id: budi, customer_id: cust, service_ids: [1], day: TOMORROW, start_time: '09:00' });
  assert.equal(r.status, 200, r.text);
  schedule = r.json.schedule;
});
after(() => srv.stop());

test('jadwal baru: pernyataan dan kritik belum ada', () => {
  assert.deepEqual(schedule.consent, { signed: false, signed_at: '' });
  assert.equal(schedule.feedback.done, false);
});

test('membuat link pernyataan: alamat PUBLIC_URL, pesan WA, dan hanya untuk staf', async () => {
  const r = await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.link.url, /^https:\/\/acesio\.contoh\.id\/f\/[A-Za-z0-9_-]{32}$/);
  assert.match(r.json.link.message, /Halo Rina/);
  assert.equal(r.json.link.phone, '6281234567890');
  assert.equal((await api('budi', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' })).status, 403);
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'lain' })).status, 400);
});

test('halaman /f/<token> tersaji; data publik tidak membocorkan No RM atau nomor WA', async () => {
  const { link } = (await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' })).json;
  const t = tokenOf(link.url);
  const page = await srv.call(`/f/${t}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /form\.js/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  const g = await srv.call(`/api/public/forms/${t}`);
  assert.equal(g.status, 200, g.text);
  assert.equal(g.json.form.kind, 'consent');
  assert.equal(g.json.form.first_name, 'Rina');
  assert.ok(g.json.form.consent.body.length > 50);
  assert.ok(!g.text.includes('RM-F1') && !g.text.includes('81234567890'));
  assert.equal((await srv.call('/api/public/forms/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status, 404);
});

test('link lama dicabut saat link baru dibuat', async () => {
  const a = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' })).json.link.url);
  const b = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' })).json.link.url);
  assert.equal((await srv.call(`/api/public/forms/${a}`)).status, 404);
  assert.equal((await srv.call(`/api/public/forms/${b}`)).status, 200);
});

test('mengisi pernyataan: validasi, tersimpan, link tidak bisa dipakai lagi, status jadwal berubah', async () => {
  const t = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' })).json.link.url);
  const version = (await srv.call(`/api/public/forms/${t}`)).json.form.consent.version;
  const good = { version, agree: true, signer_name: 'Rina Kartika Sari', signer_relation: 'sendiri', health: ['hipertensi', 'palsu'], health_note: 'Minum obat amlodipin', signature: PNG };
  assert.equal((await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { ...good, agree: false } })).status, 400);
  assert.equal((await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { ...good, signature: 'data:image/png;base64,AAAA' } })).status, 400);
  assert.equal((await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { ...good, version: version + 9 } })).json.code, 'CONSENT_CHANGED');
  const ok = await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: good });
  assert.equal(ok.status, 200, ok.text);
  const again = await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: good });
  assert.equal(again.status, 410);
  assert.equal(again.json.code, 'FORM_USED');

  const d = (await api('adm', 'GET', `/api/staff/schedules/${schedule.id}`)).json.schedule;
  assert.equal(d.consent.signed, true);
  const mine = (await api('budi', 'GET', `/api/my/schedules/${schedule.id}`)).json.schedule;
  assert.equal(mine.consent.signed, true, 'terapis melihat status pernyataan');

  const c = (await api('adm', 'GET', `/api/staff/customers/${cust}/consent`)).json.consent;
  assert.equal(c.signer_name, 'Rina Kartika Sari');
  assert.equal(c.current, true);
  assert.deepEqual(c.health.map((x) => x.id), ['hipertensi'], 'id tak dikenal dibuang');
  assert.equal(c.health_note, 'Minum obat amlodipin');
  assert.match(c.signature, /^data:image\/png;base64,/);
  assert.equal((await api('budi', 'GET', `/api/staff/customers/${cust}/consent`)).status, 403);
});

test('teks pernyataan diganti supervisor: pernyataan lama tidak berlaku lagi, salinan teks lama tetap', async () => {
  const before = (await api('sv', 'GET', '/api/sv/consent-text')).json.text;
  assert.equal((await api('adm', 'GET', '/api/sv/consent-text')).status, 403);
  assert.equal((await api('sv', 'PUT', '/api/sv/consent-text', { body: 'pendek' })).status, 400);
  const body = `${before.body}\n8. Saya mengizinkan dokumentasi foto untuk catatan perkembangan terapi.`;
  const r = await api('sv', 'PUT', '/api/sv/consent-text', { body });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.text.version, before.version + 1);
  const d = (await api('adm', 'GET', `/api/staff/schedules/${schedule.id}`)).json.schedule;
  assert.equal(d.consent.signed, false, 'wajib tanda tangan ulang');
  const c = (await api('adm', 'GET', `/api/staff/customers/${cust}/consent`)).json.consent;
  assert.equal(c.current, false);
  assert.equal(c.body, before.body);
});

test('kritik & saran: kirim, notifikasi staf, sekali per jadwal, lalu ditindaklanjuti', async () => {
  const t = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).json.link.url);
  assert.equal((await srv.call(`/api/public/forms/${t}`)).json.form.kind, 'feedback');
  assert.equal((await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { rating: 9 } })).status, 400);
  const ok = await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { rating: 2, therapist_rating: 4, kritik: 'Ruang tunggu panas', saran: 'Tambah kipas', contact_ok: true } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).json.code, 'FORM_DONE');

  const notif = (await api('adm', 'GET', '/api/my/notifications')).json;
  const n = (notif.notifications || notif.items || []).find((x) => x.type === 'kritik_baru');
  assert.ok(n, 'admin mendapat notifikasi');
  assert.match(n.title, /nilai rendah/);

  const list = (await api('adm', 'GET', '/api/staff/feedback')).json;
  assert.equal(list.total, 1);
  assert.equal(list.counts.baru, 1);
  const item = list.items[0];
  assert.equal(item.kritik, 'Ruang tunggu panas');
  assert.equal(item.therapist.name, 'Budi Terapis');
  assert.equal((await api('adm', 'GET', '/api/staff/feedback?low=1')).json.total, 1);
  assert.equal((await api('budi', 'GET', '/api/staff/feedback')).status, 403);

  assert.equal((await api('adm', 'PATCH', `/api/staff/feedback/${item.id}`, { status: 'selesai' })).status, 400, 'selesai wajib catatan');
  const up = await api('adm', 'PATCH', `/api/staff/feedback/${item.id}`, { status: 'selesai', follow_note: 'Sudah ditelepon, kipas dipasang' });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.item.status, 'selesai');
  assert.equal(up.json.item.handled_by_name, 'Admin Satu');
  const d = (await api('adm', 'GET', `/api/staff/schedules/${schedule.id}`)).json.schedule;
  assert.equal(d.feedback.done, true);
});
