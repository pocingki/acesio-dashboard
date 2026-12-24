// Penilaian lewat chat: WA-AMN mengirim nilai 1-5 + kritik/saran ke POST /api/bot/feedback; masuk menu Kritik & Saran.
// Link/halaman form (/f/<token>) dan Form Pernyataan sudah dihapus.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));

let srv; const ck = {};
let budi; let cust; let schedule; let botKey;
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: who ? ck[who] : undefined });
const bot = (body, key = botKey) => srv.call('/api/bot/feedback', { method: 'POST', body, headers: { 'x-api-key': key } });

before(async () => {
  srv = await startServer();
  ck.sv = (await srv.login()).cookie;
  budi = (await api('sv', 'POST', '/api/sv/accounts', { username: 'budi', name: 'Budi Terapis', password: PASS, role: 'user' })).json.id;
  await api('sv', 'POST', '/api/sv/accounts', { username: 'adm1', name: 'Admin Satu', password: PASS, role: 'admin' });
  ck.adm = (await srv.login('adm1', PASS)).cookie;
  ck.budi = (await srv.login('budi', PASS)).cookie;
  botKey = (await api('sv', 'POST', '/api/sv/integration/bot-key')).json.new_bot_key;
  cust = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-F1', name: 'Rina Kartika Sari', phone: '081234567890' })).json.id;
  const r = await api('adm', 'POST', '/api/staff/schedules', { user_id: budi, customer_id: cust, service_ids: [1], day: TOMORROW, start_time: '09:00' });
  assert.equal(r.status, 200, r.text);
  schedule = r.json.schedule;
});
after(() => srv.stop());

test('jadwal baru: belum dinilai; field pernyataan sudah dihapus', () => {
  assert.equal(schedule.consent, undefined);
  assert.equal(schedule.feedback.done, false);
});

test('link, halaman form, dan Form Pernyataan sudah tidak ada', async () => {
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).status, 404);
  assert.equal((await srv.call('/api/public/forms/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status, 404);
  assert.equal((await srv.call('/f/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status, 404);
  assert.equal((await api('sv', 'GET', '/api/sv/consent-text')).status, 404);
  assert.equal((await api('adm', 'GET', `/api/staff/customers/${cust}/consent`)).status, 404);
});

test('penilaian dari bot: validasi, nomor harus cocok, wajib kunci bot', async () => {
  assert.equal((await bot({ schedule_id: schedule.id, phone: '081234567890', rating: 4 }, 'salah')).status, 401);
  assert.equal((await bot({ schedule_id: schedule.id, phone: '081234567890', rating: 9 })).status, 400);
  assert.equal((await bot({ schedule_id: 'x', phone: '081234567890', rating: 4 })).status, 400);
  assert.equal((await bot({ schedule_id: 999999, phone: '081234567890', rating: 4 })).status, 404);
  const wrong = await bot({ schedule_id: schedule.id, phone: '081299999999', rating: 4 });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.code, 'PHONE_MISMATCH');
});

test('nilai rendah: masuk Kritik & Saran, notifikasi staf, sekali per jadwal, lalu ditindaklanjuti', async () => {
  const ok = await bot({ schedule_id: schedule.id, phone: '6281234567890', rating: 2, text: 'Admin lambat membalas' });
  assert.equal(ok.status, 200, ok.text);
  const again = await bot({ schedule_id: schedule.id, phone: '081234567890', rating: 5 });
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true, 'kiriman ulang tidak menggandakan');

  const notif = (await api('adm', 'GET', '/api/my/notifications')).json;
  const n = (notif.notifications || notif.items || []).find((x) => x.type === 'kritik_baru');
  assert.ok(n, 'admin mendapat notifikasi');
  assert.match(n.title, /rendah/);

  const list = (await api('adm', 'GET', '/api/staff/feedback')).json;
  assert.equal(list.total, 1);
  assert.equal(list.counts.baru, 1);
  const item = list.items[0];
  assert.equal(item.rating, 2);
  assert.equal(item.kritik, 'Admin lambat membalas');
  assert.equal(item.contact_ok, false);
  assert.equal((await api('adm', 'GET', '/api/staff/feedback?low=1')).json.total, 1);
  assert.equal((await api('budi', 'GET', '/api/staff/feedback')).status, 403);

  assert.equal((await api('adm', 'PATCH', `/api/staff/feedback/${item.id}`, { status: 'selesai' })).status, 400, 'selesai wajib catatan');
  const up = await api('adm', 'PATCH', `/api/staff/feedback/${item.id}`, { status: 'selesai', follow_note: 'Sudah ditelepon dan minta maaf' });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.item.handled_by_name, 'Admin Satu');
  const d = (await api('adm', 'GET', `/api/staff/schedules/${schedule.id}`)).json.schedule;
  assert.equal(d.feedback.done, true);
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/confirm`)).json.code, 'FORM_DONE');
});
