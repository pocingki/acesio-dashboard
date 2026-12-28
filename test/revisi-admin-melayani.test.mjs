// Revisi: (1) admin bisa mengelola Layanan (kotak + komisi) dan Akun User (bukan admin/supervisor), dan melihat komisi;
// (2) terapis menekan "Selesai melayani" dulu, baru bisa mengisi SOAP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, createVisit, VALID_SOAP } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const DAY = '2026-03-10';
let srv; let clockDir; let clockFile;
let uBudi; let uAdm2; let cust; let svId;
const cookies = {};
const setNow = (hhmm) => fs.writeFileSync(clockFile, new Date(`${DAY}T${hhmm}:00+07:00`).toISOString());
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: cookies[who] });

before(async () => {
  clockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acesio-revisi-'));
  clockFile = path.join(clockDir, 'now.txt');
  setNow('09:00');
  srv = await startServer({ env: { NODE_ENV: 'test', APP_FAKE_NOW_FILE: clockFile, SESSION_TIMER: undefined, SLOT_CHECK: 'off' } });
  cookies.sv = (await srv.login()).cookie;
  const mkAcc = async (username, role, name) => {
    const r = await api('sv', 'POST', '/api/sv/accounts', { username, name, password: PASS, role });
    assert.equal(r.status, 200, r.text);
    return r.json.id;
  };
  await mkAcc('adm1', 'admin', 'Admin Satu');
  uAdm2 = await mkAcc('adm2', 'admin', 'Admin Dua');
  uBudi = await mkAcc('budi', 'user', 'Budi');
  svId = (await api('sv', 'GET', '/api/sv/accounts')).json.accounts.find((a) => a.role === 'supervisor').id;
  cookies.adm = (await srv.login('adm1', PASS)).cookie;
  cookies.budi = (await srv.login('budi', PASS)).cookie;
  cust = (await api('adm', 'POST', '/api/staff/customers', { rm_no: 'RM-R1', name: 'Rina' })).json.id;
});
after(async () => { await srv.stop(); fs.rmSync(clockDir, { recursive: true, force: true }); });

// ---------- 1. akses admin ----------
test('admin: kelola kotak layanan dan komisi terapis', async () => {
  assert.equal((await api('adm', 'PATCH', '/api/sv/services/1', { name: 'Layanan Satu Baru' })).status, 200);
  assert.equal((await api('adm', 'GET', '/api/sv/commissions')).status, 200);
  const put = await api('adm', 'PUT', `/api/sv/commissions/${uBudi}`, { amounts: { 1: 25000 } });
  assert.equal(put.status, 200, put.text);
  assert.equal((await api('adm', 'GET', `/api/sv/commissions/${uBudi}`)).json.items.find((i) => i.service_id === 1 || i.id === 1).amount, 25000);
  assert.equal((await srv.call('/api/sv/commission-template?format=csv', { cookie: cookies.adm })).status, 200);
  // Log audit dan integrasi tetap khusus supervisor.
  assert.equal((await api('adm', 'GET', '/api/sv/audit')).status, 403);
  assert.equal((await api('adm', 'GET', '/api/sv/integration')).status, 403);
  // Terapis tetap tidak bisa.
  assert.equal((await api('budi', 'GET', '/api/sv/commissions')).status, 403);
});

test('admin: tambah, ubah, reset password, nonaktifkan, dan hapus akun User', async () => {
  const c = await api('adm', 'POST', '/api/sv/accounts', { username: 'dewi', name: 'Dewi', password: PASS, role: 'user', employment: 'part_time' });
  assert.equal(c.status, 200, c.text);
  const id = c.json.id;
  assert.equal((await api('adm', 'PATCH', `/api/sv/accounts/${id}`, { name: 'Dewi Ayu', password: 'Sandi-Baru-123', job_title: 'Terapis' })).status, 200);
  assert.ok((await srv.login('dewi', 'Sandi-Baru-123')).cookie, 'password baru berlaku'); // login() melempar bila gagal
  assert.equal((await api('adm', 'PATCH', `/api/sv/accounts/${id}`, { active: false })).status, 200);
  const list = (await api('adm', 'GET', '/api/sv/accounts')).json.accounts;
  assert.equal(list.find((a) => a.id === id).active, 0);
  assert.equal((await api('adm', 'DELETE', `/api/sv/accounts/${id}`)).status, 200);
});

test('admin: tidak bisa membuat, mengubah, atau menghapus akun Admin/Supervisor, dan tidak bisa menaikkan peran User', async () => {
  for (const role of ['admin', 'supervisor']) {
    const r = await api('adm', 'POST', '/api/sv/accounts', { username: `x${role}`, name: 'Nama X', password: PASS, role });
    assert.equal(r.status, 403, `${role}: ${r.text}`);
  }
  assert.equal((await api('adm', 'PATCH', `/api/sv/accounts/${uBudi}`, { role: 'supervisor' })).status, 403);
  assert.equal((await api('adm', 'PATCH', `/api/sv/accounts/${uBudi}`, { role: 'admin' })).status, 403);
  assert.equal((await api('adm', 'PATCH', `/api/sv/accounts/${uAdm2}`, { password: 'Sandi-Baru-123' })).status, 403);
  assert.equal((await api('adm', 'PATCH', `/api/sv/accounts/${svId}`, { active: false })).status, 403);
  assert.equal((await api('adm', 'DELETE', `/api/sv/accounts/${uAdm2}`)).status, 403);
  assert.equal((await api('adm', 'DELETE', `/api/sv/accounts/${svId}`)).status, 403);
  // Supervisor tetap bisa semuanya.
  assert.equal((await api('sv', 'PATCH', `/api/sv/accounts/${uAdm2}`, { name: 'Admin Dua Baru' })).status, 200);
});

test('admin: angka komisi tampil di laporan', async () => {
  const s = await api('adm', 'GET', '/api/staff/summary');
  assert.equal(s.status, 200);
  assert.equal(typeof s.json.summary.commission, 'number');
  const u = await api('adm', 'GET', '/api/staff/users');
  assert.ok(u.json.users.every((x) => 'total_commission' in x));
});

// ---------- 2. Selesai melayani ----------
test('Mulai -> fase melayani; SOAP ditolak sebelum Selesai melayani; sesudahnya SOAP diterima', async () => {
  setNow('09:00');
  const s = await createVisit(srv, cookies.adm, { userId: uBudi, customerId: cust, day: DAY, startTime: '09:00', endTime: '10:00' });
  const st = await api('budi', 'POST', `/api/my/schedules/${s.id}/start`);
  assert.equal(st.status, 200, st.text);
  assert.equal(st.json.schedule.phase, 'melayani');
  assert.equal(st.json.schedule.served_at, '');

  const early = await api('budi', 'POST', '/api/records', { schedule_id: s.id, soap: VALID_SOAP });
  assert.equal(early.status, 409);
  assert.equal(early.json.code, 'SERVICE_PENDING');
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${s.id}/approve`)).status, 409, 'belum bisa di-approve');

  setNow('09:50');
  const done = await api('budi', 'POST', `/api/my/schedules/${s.id}/served`);
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.schedule.phase, 'soap');
  assert.ok(done.json.schedule.served_at);
  const again = await api('budi', 'POST', `/api/my/schedules/${s.id}/served`);
  assert.equal(again.status, 200, 'menekan lagi aman');
  assert.equal(again.json.schedule.served_at, done.json.schedule.served_at, 'waktu selesai melayani tidak berubah');

  const ok = await api('budi', 'POST', '/api/records', { schedule_id: s.id, soap: VALID_SOAP });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.schedule.phase, 'menunggu');
  assert.equal((await api('adm', 'POST', `/api/staff/schedules/${s.id}/approve`)).status, 200);
});

test('Selesai melayani: hanya pemilik jadwal yang sedang dijalani; admin tetap bisa mengisi SOAP lewat Ubah SOAP', async () => {
  setNow('11:00');
  const s = await createVisit(srv, cookies.adm, { userId: uBudi, customerId: cust, day: DAY, startTime: '11:00', endTime: '12:00' });
  assert.equal((await api('budi', 'POST', `/api/my/schedules/${s.id}/served`)).status, 409, 'jadwal Baru belum Mulai');
  await api('budi', 'POST', `/api/my/schedules/${s.id}/start`);
  assert.equal((await api('adm', 'POST', `/api/my/schedules/${s.id}/served`)).status, 403, 'bukan akun user');
  const staff = await api('adm', 'PATCH', `/api/staff/schedules/${s.id}/soap`, { soap: VALID_SOAP });
  assert.equal(staff.status, 200, staff.text);
  assert.equal(staff.json.schedule?.phase ?? (await api('adm', 'GET', `/api/staff/schedules/${s.id}`)).json.schedule.phase, 'menunggu');
});

test('Melewati 23.00 tanpa Selesai melayani: fase lewat (sama seperti SOAP terlambat)', async () => {
  setNow('13:00');
  const s = await createVisit(srv, cookies.adm, { userId: uBudi, customerId: cust, day: DAY, startTime: '13:00', endTime: '14:00' });
  await api('budi', 'POST', `/api/my/schedules/${s.id}/start`);
  setNow('23:01');
  assert.equal((await api('budi', 'GET', `/api/my/schedules/${s.id}`)).json.schedule.phase, 'lewat');
  assert.equal((await api('budi', 'POST', `/api/my/schedules/${s.id}/served`)).status, 409);
});
