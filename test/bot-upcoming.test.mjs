// GET /api/bot/upcoming-schedules: jadwal mendatang (status baru, >= hari ini) per nomor WA, tanpa nama terapis.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'acesio-upc-'));
const BOT_KEY = 'kunci-bot-rahasia-456';
process.env.DATA_DIR = DATA;
process.env.BOT_API_KEY = BOT_KEY;
process.env.NODE_ENV = 'test';

const { db } = await import('../server/db.js');
const { ymd } = await import('../server/clock.js');
const { routes } = await import('../server/routes/index.js');
await import('../server/routes/bot.js');
after(() => { try { db.close(); } catch { /* */ } fs.rmSync(DATA, { recursive: true, force: true }); });

async function call(url, key = BOT_KEY) {
  const u = new URL(url, 'http://x');
  const route = routes.find((r) => r.method === 'GET' && r.rx.test(u.pathname));
  const req = { headers: { 'x-api-key': key }, socket: { remoteAddress: '127.0.0.9' } };
  try {
    return { status: 200, body: await route.handler({ req, res: { setHeader() {} }, user: null, body: {}, query: Object.fromEntries(u.searchParams), params: {} }) };
  } catch (e) { if (typeof e?.status === 'number') return { status: e.status, body: { error: e.message } }; throw e; }
}

const now = new Date().toISOString();
const uid = Number(db.prepare("INSERT INTO users (username, name, password_hash, role, employment, active, created_at) VALUES ('t1', 'Terapis Rahasia', 'x', 'user', 'tetap', 1, ?)").run(now).lastInsertRowid);
const cust = (name, phone, alt = '') => Number(db.prepare('INSERT INTO customers (rm_no, name, phone, phone_alt, created_at) VALUES (?, ?, ?, ?, ?)').run('RM-' + name, name, phone, alt, now).lastInsertRowid);
const sv = (name, pos) => Number(db.prepare('INSERT INTO services (position, name) VALUES (?, ?)').run(pos, name).lastInsertRowid);
const sch = (cid, day, time, status = 'baru', services = []) => {
  const id = Number(db.prepare('INSERT INTO schedules (user_id, customer_id, day, start_time, end_time, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uid, cid, day, time, '', status, uid, now).lastInsertRowid);
  for (const s of services) db.prepare('INSERT INTO schedule_services (schedule_id, service_id) VALUES (?, ?)').run(id, s);
  return id;
};
const addDays = (n) => { const d = new Date(`${ymd()}T12:00:00+07:00`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test('hanya jadwal baru mulai hari ini, nomor utama & tambahan; tanpa nama terapis', async () => {
  const a = sv('Fisioterapi Uji', 901), b = sv('Pijat Uji', 902);
  const c1 = cust('Tono', '6281277770001', '6281277770009');
  const future = sch(c1, addDays(2), '10:00:00', 'baru', [b, a]);
  const today = sch(c1, ymd(), '08:00', 'baru', [a]);
  sch(c1, addDays(-1), '10:00', 'baru'); // sudah lewat
  sch(c1, addDays(3), '10:00', 'batal'); // batal
  sch(c1, addDays(4), '10:00', 'selesai');
  sch(cust('Lain', '6281277770002'), addDays(1), '09:00', 'baru'); // customer lain
  const r = await call('/api/bot/upcoming-schedules?phone=081277770001');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.schedules.map((s) => s.id), [today, future]);
  assert.deepEqual(r.body.schedules[1], { id: future, day: addDays(2), start_time: '10:00', end_time: '', customer: 'Tono', services: 'Fisioterapi Uji, Pijat Uji' });
  assert.ok(!JSON.stringify(r.body).includes('Terapis Rahasia'));
  assert.deepEqual((await call('/api/bot/upcoming-schedules?phone=6281277770009')).body.schedules.map((s) => s.id), [today, future], 'nomor tambahan');
  assert.deepEqual((await call('/api/bot/upcoming-schedules?phone=6281299999999')).body.schedules, []);
});

test('validasi nomor dan kunci', async () => {
  assert.equal((await call('/api/bot/upcoming-schedules?phone=12')).status, 400);
  assert.equal((await call('/api/bot/upcoming-schedules?phone=081277770001', 'salah')).status, 401);
});
