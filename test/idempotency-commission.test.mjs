// Idempotensi pencatatan layanan lewat web; jalur bot untuk mencatat layanan sudah dihapus.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, createVisit, VALID_SOAP } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const BOT_KEY = 'kunci-uji-bot-idem-01';
const DAY = '2026-05-04';
const at = (hhmm) => new Date(`${DAY}T${hhmm}:00+07:00`).toISOString();

let srv; let sdb; let uBudi; let cust;
const cookies = {};
const api = (who, method, url, body, headers) => srv.call(url, {
  method, body: body === undefined && method !== 'GET' ? {} : body, cookie: who ? cookies[who] : undefined, headers,
});
const one = (q, ...a) => sdb.prepare(q).get(...a);
const stats = () => one('SELECT COUNT(*) AS rows, COALESCE(SUM(commission), 0) AS commission FROM records WHERE user_id = ?', uBudi);
describe('idempotensi komisi bot dan jadwal', { concurrency: 1 }, () => {
before(async () => {
  srv = await startServer({ env: { BOT_API_KEY: BOT_KEY } });
  cookies.sv = (await srv.login()).cookie;
  const acc = await api('sv', 'POST', '/api/sv/accounts', { username: 'budi', name: 'Budi', password: PASS, role: 'user' });
  assert.equal(acc.status, 200, acc.text);
  uBudi = acc.json.id;
  cookies.budi = (await srv.login('budi', PASS)).cookie;
  const c = await api('sv', 'POST', '/api/staff/customers', { rm_no: 'RM-IDEM', name: 'Rina', phone: '081234567890' });
  assert.equal(c.status, 200, c.text);
  cust = c.json.id;
  sdb = new DatabaseSync(path.join(srv.dataDir, 'acesio.db'));
  sdb.prepare('INSERT INTO user_commissions (user_id, service_id, amount) VALUES (?, 1, 25000), (?, 2, 30000)').run(uBudi, uBudi);
});

after(async () => { sdb?.close(); await srv?.stop(); });

test('jalur bot untuk mencatat layanan sudah dihapus (komisi hanya lewat jadwal)', async () => {
  const r = await api(null, 'POST', '/api/bot/records', { username: 'budi', customer_rm: 'RM-IDEM', service_ids: [1], request_id: 'bot-dihapus-01' }, { 'X-API-Key': BOT_KEY });
  assert.equal(r.status, 404, r.text);
  assert.equal(stats().rows, 0);
});

test('Idempotency-Key web yang sama dengan SOAP berbeda ditolak', async () => {
  const visit = await createVisit(srv, cookies.sv, { userId: uBudi, customerId: cust, serviceIds: [1] });
  const before = stats();
  const headers = { 'Idempotency-Key': 'soap-kunci-0001' };
  const ok = await api('budi', 'POST', '/api/records', { schedule_id: visit.id, soap: VALID_SOAP }, headers);
  assert.equal(ok.status, 200, ok.text);
  const clash = await api('budi', 'POST', '/api/records', {
    schedule_id: visit.id, soap: { ...VALID_SOAP, p: 'Rencana berbeda' },
  }, headers);
  assert.equal(clash.status, 409, clash.text);
  assert.equal(clash.json.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(stats().rows, before.rows + 1);
});

});
