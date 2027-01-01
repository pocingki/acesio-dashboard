// Jadwal Bulanan Terapis (libur/cuti): tabel bulanan (staff), jadwal ditolak saat libur/cuti, slot booking WA tidak
// menghitung terapis libur, bentrok dengan jadwal yang sudah ada, tanggal lewat tidak berubah, hak akses, audit, "Jadwal Saya".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

const MONTH = '2099-06';
const D15 = '2099-06-15';
const D16 = '2099-06-16';
const PASS = 'Password-Terapis-1';
let srv; let sv; let key; let budi; let sari; let rina; let terapis; let staff;
const bot = (url) => srv.call(url, { headers: { 'x-api-key': key } });
const as = (cookie) => (url, body, method = body === undefined ? 'GET' : 'POST') => srv.call(url, { method, body, cookie });
const month = (m = MONTH) => staff(`/api/staff/leave-month?month=${m}`);
const saveMonth = (cells, m = MONTH) => staff('/api/staff/leave-month', { month: m, cells }, 'PUT');

before(async () => {
  srv = await startServer({ env: { SLOT_CHECK: undefined } });
  sv = await srv.login();
  staff = as(sv.cookie);
  key = (await staff('/api/sv/integration/bot-key', {})).json.new_bot_key;
  for (const [username, name] of [['budi', 'Budi'], ['sari', 'Sari']]) {
    const r = await staff('/api/sv/accounts', { username, name, password: PASS, role: 'user' });
    assert.equal(r.status, 200, r.text);
  }
  const ws = (await staff('/api/staff/schedule-workers')).json.workers;
  budi = ws.find((w) => w.name === 'Budi').id;
  sari = ws.find((w) => w.name === 'Sari').id;
  const c = await staff('/api/staff/customers', { rm_no: 'RM-LV-1', name: 'Rina', phone: '081234567890' });
  assert.equal(c.status, 200, c.text);
  rina = c.json.id;
  terapis = as((await srv.login('budi', PASS)).cookie);
});
after(async () => { await srv.stop(); });

const schedule = (over = {}) => staff('/api/staff/schedules', {
  user_id: budi, customer_id: rina, service_ids: [1], day: D15, start_time: '09:00', end_time: '10:00', ...over,
});

test('tabel bulan kosong: semua terapis aktif, 30 hari, tanpa libur', async () => {
  const r = await month();
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.days, 30);
  assert.deepEqual(r.json.workers.map((w) => w.name), ['Budi', 'Sari']);
  assert.deepEqual(r.json.cells[budi], {});
  assert.equal((await month('2099-13')).status, 400);
  assert.equal((await month('2099-02')).json.days, 28);
});

test('simpan libur + cuti; slot WA berkurang satu terapis; ulang simpan tanpa perubahan', async () => {
  assert.equal((await bot(`/api/bot/slots?date=${D15}`)).json.slots[0].free, 2);
  const r = await saveMonth({ [budi]: { [D15]: 'libur', [D16]: 'cuti' }, [sari]: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.changed, 2);
  assert.deepEqual(r.json.cells[budi], { [D15]: 'libur', [D16]: 'cuti' });
  const s = (await bot(`/api/bot/slots?date=${D15}`)).json.slots;
  assert.ok(s.every((x) => x.free === 1 && x.available), 'Sari masih tersedia');
  assert.equal((await saveMonth({ [budi]: { [D15]: 'libur', [D16]: 'cuti' } })).json.changed, 0);
});

test('jadwal untuk terapis libur/cuti ditolak; terapis lain boleh; pindah ke terapis libur ditolak', async () => {
  const bad = await schedule();
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'USER_ON_LEAVE');
  assert.match(bad.json.error || bad.text, /Budi libur pada Senin, 15 Juni 2099/);
  const cuti = await schedule({ day: D16 });
  assert.match(cuti.json.error || cuti.text, /Budi cuti pada Selasa, 16 Juni 2099/);
  const ok = await schedule({ user_id: sari });
  assert.equal(ok.status, 200, ok.text);
  const id = ok.json.schedule.id;
  const move = await staff(`/api/staff/schedules/${id}`, { user_id: budi }, 'PATCH');
  assert.equal(move.json.code, 'USER_ON_LEAVE');
  assert.equal((await staff(`/api/staff/schedules/${id}`, { note: 'ubah catatan saja' }, 'PATCH')).status, 200);
  const slot = (await bot(`/api/bot/slots?date=${D15}`)).json.slots.find((x) => x.time === '09:00');
  assert.equal(slot.free, 0);
  assert.equal(slot.available, false);
});

test('tabel menandai tanggal yang sudah ada jadwal; libur di tanggal itu ditolak tanpa menyimpan sebagian', async () => {
  const r = await month();
  assert.deepEqual(r.json.busy[sari], [D15]);
  const bad = await saveMonth({ [budi]: { [D15]: 'libur', '2099-06-20': 'libur' }, [sari]: { [D15]: 'libur' } });
  assert.equal(bad.status, 409);
  assert.equal(bad.json.code, 'LEAVE_SCHEDULE_CLASH');
  assert.match(bad.json.error || bad.text, /Sari \(Senin, 15 Juni 2099\)/);
  assert.deepEqual((await month()).json.cells[budi], { [D15]: 'libur', [D16]: 'cuti' }, 'tidak ada yang tersimpan');
});

test('mengosongkan sel = masuk lagi; baris terapis lain tidak tersentuh', async () => {
  await saveMonth({ [sari]: { '2099-06-20': 'libur' } });
  const r = await saveMonth({ [budi]: { [D15]: 'libur' } }); // D16 dihapus
  assert.equal(r.json.changed, 1);
  assert.deepEqual(r.json.cells[budi], { [D15]: 'libur' });
  assert.deepEqual(r.json.cells[sari], { '2099-06-20': 'libur' });
  assert.equal((await schedule({ day: D16, start_time: '11:00', end_time: '12:00' })).status, 200);
});

test('validasi: tanggal di luar bulan, jenis salah, terapis bukan user; tanggal lewat diabaikan', async () => {
  assert.equal((await saveMonth({ [budi]: { '2099-07-01': 'libur' } })).status, 400);
  assert.equal((await saveMonth({ [budi]: { '2099-06-31': 'libur' } })).status, 400);
  assert.equal((await saveMonth({ [budi]: { [D15]: 'sakit' } })).status, 400);
  assert.equal((await saveMonth({ 999: {} })).status, 400);
  assert.equal((await saveMonth([])).status, 400);
  const past = await saveMonth({ [budi]: { '2000-01-05': 'libur' } }, '2000-01');
  assert.equal(past.status, 200, past.text);
  assert.equal(past.json.changed, 0, 'tanggal lewat tidak diubah');
});

test('terapis melihat libur/cuti sendiri tetapi tidak bisa membuka/mengubah tabel', async () => {
  const mine = await terapis('/api/my/leaves');
  assert.equal(mine.status, 200, mine.text);
  assert.deepEqual(mine.json.leaves, [{ day: D15, kind: 'libur' }]);
  assert.equal((await terapis(`/api/staff/leave-month?month=${MONTH}`)).status, 403);
  assert.equal((await terapis('/api/staff/leave-month', { month: MONTH, cells: {} }, 'PUT')).status, 403);
});

test('perubahan tercatat di log audit', async () => {
  const audit = (await staff('/api/sv/audit')).json;
  const list = audit.entries || audit.rows || audit.logs || audit.items || [];
  assert.ok(list.some((e) => e.action === 'leave.month'), JSON.stringify(Object.keys(audit)));
});
