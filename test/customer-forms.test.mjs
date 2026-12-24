// Kritik & Saran: link dari jadwal, halaman publik, status di jadwal, dan menu staf. Form Pernyataan sudah dihapus.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));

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

test('jadwal baru: kritik belum ada; field pernyataan sudah dihapus', () => {
  assert.equal(schedule.consent, undefined);
  assert.equal(schedule.feedback.done, false);
});

test('membuat link manual: alamat PUBLIC_URL, pesan konfirmasi jadwal, dan hanya untuk staf', async () => {
  const r = await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.link.url, /^https:\/\/acesio\.contoh\.id\/f\/[A-Za-z0-9_-]{32}$/);
  assert.match(r.json.link.message, /Halo Kak Rina, jadwal terapi Kakak sudah dibuat/);
  assert.match(r.json.link.message, /lebih awal/);
  assert.ok(!r.json.link.message.includes('Budi'), 'tanpa nama terapis');
  assert.equal(r.json.link.phone, '6281234567890');
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, {})).status, 200, 'jenis bawaan feedback');
  assert.equal((await api('budi', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).status, 403);
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'consent' })).status, 400, 'Form Pernyataan tidak ada lagi');
});

test('rute Form Pernyataan sudah tidak ada', async () => {
  assert.equal((await api('sv', 'GET', '/api/sv/consent-text')).status, 404);
  assert.equal((await api('adm', 'GET', `/api/staff/customers/${cust}/consent`)).status, 404);
});

test('halaman /f/<token> tersaji; data publik tidak membocorkan No RM atau nomor WA', async () => {
  const { link } = (await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).json;
  const t = tokenOf(link.url);
  const page = await srv.call(`/f/${t}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /form\.js/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  const g = await srv.call(`/api/public/forms/${t}`);
  assert.equal(g.status, 200, g.text);
  assert.equal(g.json.form.kind, 'feedback');
  assert.equal(g.json.form.first_name, 'Rina');
  assert.equal(g.json.form.start_time, '09:00');
  assert.ok(!g.text.includes('RM-F1') && !g.text.includes('81234567890') && !g.text.includes('Budi'));
  assert.equal((await srv.call('/api/public/forms/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status, 404);
});

test('link lama dicabut saat link baru dibuat', async () => {
  const a = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).json.link.url);
  const b = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).json.link.url);
  assert.equal((await srv.call(`/api/public/forms/${a}`)).status, 404);
  assert.equal((await srv.call(`/api/public/forms/${b}`)).status, 200);
});

test('kritik & saran langsung bisa diisi sebelum terapi: nilai admin, notifikasi, sekali per jadwal, ditindaklanjuti', async () => {
  const t = tokenOf((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).json.link.url);
  assert.equal((await srv.call(`/api/public/forms/${t}`)).json.form.kind, 'feedback');
  assert.equal((await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { rating: 9 } })).status, 400);
  assert.equal((await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { rating: 4, admin_rating: 7 } })).status, 400);
  const ok = await srv.call(`/api/public/forms/${t}`, { method: 'POST', body: { rating: 2, admin_rating: 4, kritik: 'Admin lambat membalas', saran: 'Balas lebih cepat', contact_ok: true } });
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
  assert.equal(item.kritik, 'Admin lambat membalas');
  assert.equal(item.admin_rating, 4);
  assert.equal(item.therapist_rating, null);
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
