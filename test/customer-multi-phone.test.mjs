// No WA customer lebih dari satu: form/API, impor (satu sel dipisah koma atau kolom No WA 2), ekspor, pencarian,
// pencocokan nomor dari WhatsApp (bot + pengajuan), dan klien lama tidak menghapus nomor tambahan.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

let srv; let sv; let key;
const staff = (url, body, method = 'POST') => srv.call(url, { method, body: body || {}, cookie: sv.cookie });
const get = (url) => srv.call(url, { cookie: sv.cookie });
const bot = (url, opt = {}) => srv.call(url, { ...opt, headers: { 'x-api-key': key } });
const byRm = async (rm) => (await get(`/api/staff/customers?q=${encodeURIComponent(rm)}`)).json.customers.find((c) => c.rm_no === rm);

before(async () => {
  srv = await startServer({});
  sv = await srv.login();
  key = (await staff('/api/sv/integration/bot-key')).json.new_bot_key;
});
after(() => srv.stop());

test('form: beberapa nomor dipisah koma -> pertama utama, sisanya tambahan; ganda dibuang; nomor tidak valid ditolak', async () => {
  const r = await staff('/api/staff/customers', { rm_no: 'MP-1', name: 'Sinta Multi', phone: '0812 3456 7890, 0857-1111-2222 / +62 813 0000 9999, 081234567890' });
  assert.equal(r.status, 200, r.text);
  const c = await byRm('MP-1');
  assert.equal(c.phone, '6281234567890');
  assert.equal(c.phone_alt, '6285711112222,6281300009999');

  const bad = await staff('/api/staff/customers', { rm_no: 'MP-2', name: 'Nomor Salah', phone: '0812 3456 7891, 12' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /No WA .*12.* tidak valid/);

  const many = await staff('/api/staff/customers', { rm_no: 'MP-3', name: 'Banyak Nomor', phone: '0811000001,0811000002,0811000003,0811000004,0811000005,0811000006' });
  assert.equal(many.status, 400, 'lebih dari 5 nomor ditolak di form');
  assert.match(many.json.error, /maksimal 5/);
});

test('ubah: daftar baru menggantikan utuh; klien lama (satu nomor, tanpa phone_alt) tidak menghapus nomor tambahan', async () => {
  const c = await byRm('MP-1');
  const base = { rm_no: 'MP-1', name: 'Sinta Multi' };
  // klien lama: hanya phone satu nomor -> tambahan dipertahankan
  assert.equal((await staff(`/api/staff/customers/${c.id}`, { ...base, phone: '081234567890' }, 'PATCH')).status, 200);
  assert.equal((await byRm('MP-1')).phone_alt, '6285711112222,6281300009999');
  // klien lama menjadikan nomor tambahan sebagai utama -> nomor itu tidak dobel di tambahan
  assert.equal((await staff(`/api/staff/customers/${c.id}`, { ...base, phone: '085711112222' }, 'PATCH')).status, 200);
  let now = await byRm('MP-1');
  assert.equal(now.phone, '6285711112222');
  assert.equal(now.phone_alt, '6281300009999');
  // form baru: phone_alt dikirim kosong + satu nomor -> tambahan dihapus
  assert.equal((await staff(`/api/staff/customers/${c.id}`, { ...base, phone: '081234567890, 085711112222', phone_alt: '' }, 'PATCH')).status, 200);
  now = await byRm('MP-1');
  assert.equal(now.phone, '6281234567890');
  assert.equal(now.phone_alt, '6285711112222');
});

test('pencarian staf menemukan customer lewat nomor tambahan', async () => {
  const found = (await get('/api/staff/customers?q=0857%201111')).json.customers.map((c) => c.rm_no);
  assert.ok(found.includes('MP-1'), JSON.stringify(found));
});

test('impor: satu sel dipisah koma/garis miring atau kolom No WA 2; ekspor menulis semua nomor di kolom No WA', async () => {
  const csv = [
    'No RM,Nama,No WA,No WA 2',
    'MP-10,Ani Impor,"0812 1000 0001 / 0812 1000 0002",',
    'MP-11,Budi Impor,0812 1000 0011,0812 1000 0012',
    'MP-12,Cici Impor,"0812 1000 0021 atau 0812 1000 0022",',
  ].join('\n');
  const r = await staff('/api/staff/customers/import', { format: 'csv', content: csv });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.result.added, 3, JSON.stringify(r.json.result));
  assert.deepEqual([(await byRm('MP-10')).phone_alt, (await byRm('MP-11')).phone_alt, (await byRm('MP-12')).phone_alt],
    ['6281210000002', '6281210000012', '6281210000022']);

  // impor ulang dengan satu nomor: daftar nomor diganti utuh
  const again = await staff('/api/staff/customers/import', { format: 'csv', content: 'No RM,Nama,No WA\nMP-10,Ani Impor,0812 1000 0009\n' });
  assert.equal(again.status, 200, again.text);
  const ani = await byRm('MP-10');
  assert.equal(ani.phone, '6281210000009');
  assert.equal(ani.phone_alt, '');

  const exp = await get('/api/staff/customers/export?format=csv');
  assert.match(exp.text, /6281210000011, 6281210000012/, 'ekspor: semua nomor di satu kolom, utama dulu');
});

test('WhatsApp: nomor tambahan dikenali bot (cari customer, formulir) dan pengajuan tertaut ke customer yang sama', async () => {
  const c = await byRm('MP-11');
  const look = await bot('/api/bot/customers?phone=081210000012');
  assert.equal(look.status, 200, look.text);
  assert.deepEqual(look.json.customers.map((x) => x.rm_no), ['MP-11']);
  const form = await bot('/api/bot/customer-form?phone=6281210000012');
  assert.equal(form.json.exists, true);
  assert.equal(form.json.customer_id, c.id);

  const TERMS = { terms_version: 1, terms_at: '2026-01-01T03:00:00.000Z', terms_text: 'DP tidak dapat dikembalikan.' };
  const lead = await bot('/api/bot/incoming-leads', { method: 'POST', body: { name: 'Budi dari WA', phone: '081210000012', wa_lead_id: 'MP-L1', data: TERMS } });
  assert.equal(lead.status, 200, lead.text);
  const p = (await get('/api/staff/incoming-leads')).json.leads.find((x) => x.wa_lead_id === 'MP-L1');
  const acc = await staff(`/api/staff/incoming-leads/${p.id}/accept`, {});
  assert.equal(acc.status, 200, acc.text);
  assert.equal(acc.json.customer_id, c.id, 'nomor tambahan -> customer lama, bukan customer baru');
  assert.equal(acc.json.linked, true);
});
