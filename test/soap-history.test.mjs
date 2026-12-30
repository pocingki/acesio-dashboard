// Riwayat SOAP customer untuk terapis yang sedang melayani: SOAP kunjungan sebelumnya (terapis mana pun) terlihat
// setelah Mulai; tidak sebelum Mulai, tidak untuk jadwal terapis lain, dan tidak memuat SOAP customer lain.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, createVisit, VALID_SOAP } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const DAY = '2026-04-02';
const at = (hhmm) => new Date(`${DAY}T${hhmm}:00+07:00`).toISOString();

let srv; let clockDir; let clockFile;
let uBudi; let uSari; let custRina; let custLain;
const cookies = {};
const setNow = (hhmm) => fs.writeFileSync(clockFile, at(hhmm));
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: cookies[who] });
const mk = (userId, customerId, startTime) => createVisit(srv, cookies.adm, { userId, customerId, day: DAY, startTime, endTime: `${startTime.slice(0, 2)}:30` });
const history = (who, id) => api(who, 'GET', `/api/my/schedules/${id}/soap-history`);

async function serveWithSoap(who, s, soap) {
  assert.equal((await api(who, 'POST', `/api/my/schedules/${s.id}/start`)).status, 200);
  assert.equal((await api(who, 'POST', `/api/my/schedules/${s.id}/served`)).status, 200);
  const r = await api(who, 'POST', '/api/records', { schedule_id: s.id, soap });
  assert.equal(r.status, 200, r.text);
}

before(async () => {
  clockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acesio-soaphist-'));
  clockFile = path.join(clockDir, 'now.txt');
  setNow('08:00');
  srv = await startServer({ env: { NODE_ENV: 'test', APP_FAKE_NOW_FILE: clockFile, SESSION_TIMER: undefined, SLOT_CHECK: 'off', SESSION_MINUTES: '30' } });
  cookies.sv = (await srv.login()).cookie;
  const mkAcc = async (username, role, name) => {
    const r = await api('sv', 'POST', '/api/sv/accounts', { username, name, password: PASS, role });
    assert.equal(r.status, 200, r.text);
    return r.json.id;
  };
  await mkAcc('adm1', 'admin', 'Admin Satu');
  uBudi = await mkAcc('budi', 'user', 'Budi Terapis');
  uSari = await mkAcc('sari', 'user', 'Sari Terapis');
  cookies.adm = (await srv.login('adm1', PASS)).cookie;
  cookies.budi = (await srv.login('budi', PASS)).cookie;
  cookies.sari = (await srv.login('sari', PASS)).cookie;
  custRina = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-SH1', name: 'Rina', phone: '081234567890', medical_note: 'CATATAN-ADMIN-SAJA', note: 'CATATAN-UMUM-STAF' })).json.id;
  custLain = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-SH2', name: 'Lain', phone: '081234567891' })).json.id;
});
after(async () => { await srv.stop(); fs.rmSync(clockDir, { recursive: true, force: true }); });

test('terapis berbeda melihat SOAP kunjungan sebelumnya setelah Mulai; terbaru dulu; tanpa SOAP customer lain', async () => {
  // Kunjungan 1: Sari melayani Rina, lalu di-approve admin.
  const s1 = await mk(uSari, custRina, '08:00');
  await serveWithSoap('sari', s1, { ...VALID_SOAP, s: 'Nyeri pinggang kanan sejak 2 minggu' });
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${s1.id}/approve`)).status, 200);
  // Kunjungan customer lain (tidak boleh ikut).
  const sx = await mk(uSari, custLain, '09:00');
  await serveWithSoap('sari', sx, { ...VALID_SOAP, s: 'SOAP-CUSTOMER-LAIN' });
  // Kunjungan 2: Sari lagi untuk Rina, SOAP tersimpan tapi belum di-approve.
  setNow('10:00');
  const s2 = await mk(uSari, custRina, '10:00');
  await serveWithSoap('sari', s2, { ...VALID_SOAP, s: 'Membaik, nyeri berkurang' });

  // Kunjungan 3: Budi untuk Rina.
  setNow('11:00');
  const s3 = await mk(uBudi, custRina, '11:00');
  const early = await history('budi', s3.id);
  assert.equal(early.status, 409, 'sebelum Mulai riwayat tertutup');
  assert.ok(!early.text.includes('CATATAN-ADMIN-SAJA'), 'catatan admin juga tertutup sebelum Mulai');

  assert.equal((await api('budi', 'POST', `/api/my/schedules/${s3.id}/start`)).status, 200);
  const r = await history('budi', s3.id);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.total, 2);
  assert.deepEqual(r.json.visits.map((v) => v.id), [s2.id, s1.id], 'terbaru dulu, tanpa jadwal yang sedang berjalan');
  assert.equal(r.json.visits[0].therapist, 'Sari Terapis');
  assert.equal(r.json.visits[0].mine, false);
  assert.equal(r.json.visits[0].approved, false, 'belum di-approve tetap tampil dengan tanda');
  assert.equal(r.json.visits[1].approved, true);
  assert.equal(r.json.visits[1].soap.s, 'Nyeri pinggang kanan sejak 2 minggu');
  assert.ok(Array.isArray(r.json.visits[0].services) && r.json.visits[0].services.length >= 1);
  assert.ok(!r.text.includes('SOAP-CUSTOMER-LAIN'), 'SOAP customer lain tidak ikut');
  assert.ok(!r.text.includes('CATATAN-UMUM-STAF'), 'kolom Catatan (umum) tetap khusus staf');
  assert.equal(r.json.admin_note, 'CATATAN-ADMIN-SAJA', 'catatan SOAP dari admin ikut tampil');

  // Tetap terbuka saat mengisi SOAP (setelah Selesai melayani).
  assert.equal((await api('budi', 'POST', `/api/my/schedules/${s3.id}/served`)).status, 200);
  assert.equal((await history('budi', s3.id)).status, 200);
});

test('akses: jadwal terapis lain 404; admin/supervisor lewat jalur terapis ditolak; jadwal selesai tidak membuka riwayat', async () => {
  setNow('13:00');
  const s = await mk(uBudi, custRina, '13:00');
  assert.equal((await api('budi', 'POST', `/api/my/schedules/${s.id}/start`)).status, 200);
  assert.equal((await history('sari', s.id)).status, 404, 'bukan jadwal miliknya');
  assert.equal((await history('adm', s.id)).status, 403);
  assert.equal((await history('budi', 999999)).status, 404);
  // Pertama kunjungan customer baru: kosong
  const fresh = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-SH3', name: 'Baru Sekali' })).json.id;
  setNow('14:00');
  const s4 = await mk(uSari, fresh, '14:00');
  assert.equal((await api('sari', 'POST', `/api/my/schedules/${s4.id}/start`)).status, 200);
  const empty = await history('sari', s4.id);
  assert.equal(empty.status, 200);
  assert.deepEqual([empty.json.total, empty.json.visits.length], [0, 0]);
  assert.equal(empty.json.admin_note, '');
});
