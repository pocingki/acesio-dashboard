// Penilaian customer hanya di WA-AMN: Acesio tidak punya menu Kritik & Saran / Status Pesan dan tidak menerima nilai.
// Link/halaman form (/f/<token>) dan Form Pernyataan tanda tangan sudah dihapus.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));

let srv; const ck = {};
let budi; let cust; let schedule; let botKey;
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: who ? ck[who] : undefined });

before(async () => {
  srv = await startServer();
  ck.sv = (await srv.login()).cookie;
  budi = (await api('sv', 'POST', '/api/sv/accounts', { username: 'budi', name: 'Budi Terapis', password: PASS, role: 'user' })).json.id;
  await api('sv', 'POST', '/api/sv/accounts', { username: 'adm1', name: 'Admin Satu', password: PASS, role: 'admin' });
  ck.adm = (await srv.login('adm1', PASS)).cookie;
  botKey = (await api('sv', 'POST', '/api/sv/integration/bot-key')).json.new_bot_key;
  cust = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-F1', name: 'Rina Kartika Sari', phone: '081234567890' })).json.id;
  const r = await api('adm', 'POST', '/api/staff/schedules', { user_id: budi, customer_id: cust, service_ids: [1], day: TOMORROW, start_time: '09:00' });
  assert.equal(r.status, 200, r.text);
  schedule = r.json.schedule;
});
after(() => srv.stop());

test('jadwal tanpa data penilaian; field pernyataan sudah dihapus', () => {
  assert.equal(schedule.consent, undefined);
  assert.equal(schedule.feedback, undefined);
});

test('penilaian, Kritik & Saran, Status Pesan, link form, dan Form Pernyataan sudah tidak ada', async () => {
  const fb = await srv.call('/api/bot/feedback', { method: 'POST', body: { schedule_id: schedule.id, phone: '081234567890', rating: 4 }, headers: { 'x-api-key': botKey } });
  assert.equal(fb.status, 404);
  assert.equal((await api('adm', 'GET', '/api/staff/feedback')).status, 404);
  assert.equal((await api('adm', 'GET', '/api/staff/form-links')).status, 404);
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${schedule.id}/form-link`, { kind: 'feedback' })).status, 404);
  assert.equal((await srv.call('/api/public/forms/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status, 404);
  assert.equal((await srv.call('/f/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).status, 404);
  assert.equal((await api('sv', 'GET', '/api/sv/consent-text')).status, 404);
  assert.equal((await api('adm', 'GET', `/api/staff/customers/${cust}/consent`)).status, 404);
});

test('tabel penilaian & pernyataan lama dihapus dari database', async () => {
  const db = new DatabaseSync(path.join(srv.dataDir, 'acesio.db'));
  const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  assert.equal(has('feedback'), false);
  assert.equal(has('consents'), false);
  assert.equal(has('consent_texts'), false);
  assert.equal(has('terms_consents'), true);
  db.close();
});
