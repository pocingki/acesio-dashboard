// Surat Persetujuan S&K: wajib untuk booking WhatsApp, dicatat permanen, diunduh sebagai PDF dari rincian customer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.mjs';

const PASS = 'Rahasia-Tes-123';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' });
const TOMORROW = dayFmt.format(new Date(Date.now() + 86400000));
const TERMS = '1. DP Rp50.000 tidak dapat dikembalikan bila customer membatalkan.\n2. Reschedule paling lambat H-1.';

let srv; const ck = {}; let botKey; let budi;
const api = (who, method, url, body) => srv.call(url, { method, body: body === undefined && method !== 'GET' ? {} : body, cookie: who ? ck[who] : undefined });
const bot = (body) => srv.call('/api/bot/incoming-leads', { method: 'POST', body, headers: { 'x-api-key': botKey } });
const raw = async (who, url) => {
  const res = await fetch(`${srv.base}${url}`, { headers: { cookie: ck[who] } });
  return { status: res.status, type: res.headers.get('content-type'), disp: res.headers.get('content-disposition'), buf: Buffer.from(await res.arrayBuffer()) };
};
// Teks yang tampil di PDF (isi stream dibuka dari Flate).
const pdfText = (buf) => [...buf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)]
  .map((m) => { try { return zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; } })
  .join('\n').match(/\((?:\\.|[^\\)])*\) Tj/g)?.map((t) => t.slice(1, -4).replace(/\\(.)/g, '$1')).join('\n') || '';

const booking = (n, extra = {}) => ({
  name: `Siti Rahma ${n}`, phone: `08123400${String(n).padStart(4, '0')}`, wa_lead_id: `L${n}`,
  data: {
    booking_id: `bk-${n}`, birth_date: '1992-04-17', gender: 'P', occupation: 'Guru', domicile: 'Depok', Keluhan: 'Nyeri leher',
    booking_day: TOMORROW, booking_time: '10:00', booking_services: 'Layanan 1', dp_paid_at: new Date().toISOString(),
    terms_version: 3, terms_at: '2026-12-24T11:00:00.000Z', terms_text: TERMS, terms_summary: 'Nama: Siti',
    terms_via: 'tombol', terms_answer: 'Saya Setuju', terms_wa_id: `wamid.TES${n}`, ...extra,
  },
});

before(async () => {
  srv = await startServer();
  ck.sv = (await srv.login()).cookie;
  budi = (await api('sv', 'POST', '/api/sv/accounts', { username: 'budi', name: 'Budi Terapis', password: PASS, role: 'user' })).json.id;
  await api('sv', 'POST', '/api/sv/accounts', { username: 'adm1', name: 'Admin Satu', password: PASS, role: 'admin' });
  ck.adm = (await srv.login('adm1', PASS)).cookie;
  ck.budi = (await srv.login('budi', PASS)).cookie;
  botKey = (await api('sv', 'POST', '/api/sv/integration/bot-key')).json.new_bot_key;
});
after(() => srv.stop());

test('booking tanpa persetujuan S&K ditolak (TERMS_REQUIRED)', async () => {
  const r = await bot({ name: 'Tanpa SK', phone: '081299990000', data: { booking_id: 'bk-x', booking_day: TOMORROW } });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'TERMS_REQUIRED');
});

test('pengajuan tanpa S&K tidak bisa dijadwalkan; tetap bisa diterima sebagai customer', async () => {
  const r = await bot({ name: 'Lead Lama', phone: '081299990001', wa_lead_id: 'OLD1', data: {} });
  assert.equal(r.status, 200, r.text);
  const lead = (await api('adm', 'GET', '/api/staff/incoming-leads')).json.leads.find((l) => l.id === r.json.id);
  assert.equal(lead.wa.consent, null);
  const s = await api('adm', 'POST', `/api/staff/incoming-leads/${r.json.id}/accept`, { user_id: budi, day: TOMORROW, start_time: '13:00', service_ids: [1] });
  assert.equal(s.status, 409);
  assert.equal(s.json.code, 'TERMS_REQUIRED');
  assert.equal((await api('adm', 'POST', `/api/staff/incoming-leads/${r.json.id}/accept`)).status, 200);
});

test('booking dengan S&K: bukti tercatat, tampil di rincian customer, PDF bisa diunduh', async () => {
  const r = await bot(booking(1));
  assert.equal(r.status, 200, r.text);
  const lead = (await api('adm', 'GET', '/api/staff/incoming-leads')).json.leads.find((l) => l.id === r.json.id);
  assert.match(lead.wa.consent.doc_no, /^SK\/\d{8}\/\d{5}$/);
  const acc = await api('adm', 'POST', `/api/staff/incoming-leads/${r.json.id}/accept`, { user_id: budi, day: TOMORROW, start_time: '10:00', service_ids: [1] });
  assert.equal(acc.status, 200, acc.text);

  const { consents } = (await api('adm', 'GET', `/api/staff/customers/${acc.json.customer_id}/consents`)).json;
  assert.equal(consents.length, 1);
  const c = consents[0];
  assert.equal(c.terms_version, 3); assert.equal(c.booking_id, 'bk-1'); assert.equal(c.valid, true);
  assert.match(c.auth_code, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
  assert.equal(c.booking.day, TOMORROW);

  const pdf = await raw('adm', `/api/staff/consents/${c.id}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.type, 'application/pdf');
  assert.match(pdf.disp, /attachment; filename="Persetujuan-SK-Siti-Rahma-1-SK-\d{8}-\d{5}\.pdf"/);
  assert.equal(pdf.buf.subarray(0, 5).toString(), '%PDF-');
  assert.match(pdf.buf.toString('latin1'), /%%EOF\n$/);
  const text = pdfText(pdf.buf);
  for (const s of ['SURAT PERSETUJUAN SYARAT & KETENTUAN LAYANAN', 'Siti Rahma 1', '+628123400', '17 April 1992', 'Perempuan', 'Nyeri leher',
    'bk-1', 'C. Syarat & Ketentuan yang Disetujui', '1. DP Rp50.000 tidak dapat dikembalikan bila customer membatalkan.', '2. Reschedule paling lambat H-1.',
    'Menekan tombol "Saya Setuju" di WhatsApp', 'wamid.TES1', 'Kamis, 24 Desember 2026 pukul 18.00.00 WIB', c.auth_code, 'Informasi dan Transaksi Elektronik']) {
    assert.ok(text.includes(s), `PDF memuat: ${s}`);
  }
  assert.ok(!text.includes('TIDAK VALID'));
  assert.ok(!/versi \d/.test(text), 'versi S&K tidak ditampilkan di surat');
  assert.ok(pdf.buf.includes('/Subtype /Image'), 'kop surat terpasang');

  assert.equal((await raw('budi', `/api/staff/consents/${c.id}/pdf`)).status, 403, 'terapis tidak boleh');
  assert.equal((await raw('adm', '/api/staff/consents/99999/pdf')).status, 404);
  const audit = (await api('sv', 'GET', '/api/sv/audit?action=consent.download')).json;
  assert.ok(JSON.stringify(audit).includes('consent.download'), 'unduhan tercatat di log audit');
});

test('bukti tidak bisa diubah atau dihapus; perubahan paksa terdeteksi TIDAK VALID', async () => {
  const db = new DatabaseSync(path.join(srv.dataDir, 'acesio.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const row = db.prepare('SELECT id FROM terms_consents ORDER BY id DESC LIMIT 1').get();
  assert.throws(() => db.prepare('UPDATE terms_consents SET terms_text = ? WHERE id = ?').run('diubah', row.id), /tidak boleh diubah/);
  assert.throws(() => db.prepare('DELETE FROM terms_consents WHERE id = ?').run(row.id), /tidak boleh dihapus/);
  // Penjaga dilewati (mis. edit langsung file DB): kode keaslian tidak cocok lagi.
  db.exec('DROP TRIGGER terms_consents_no_edit');
  db.prepare("UPDATE terms_consents SET terms_text = 'DP selalu dikembalikan.' WHERE id = ?").run(row.id);
  const pdf = await raw('adm', `/api/staff/consents/${row.id}/pdf`);
  assert.ok(pdfText(pdf.buf).includes('TIDAK VALID'));
  const cust = db.prepare('SELECT customer_id FROM terms_consents WHERE id = ?').get(row.id).customer_id;
  assert.equal((await api('adm', 'GET', `/api/staff/customers/${cust}/consents`)).json.consents[0].valid, false);
  db.close();
});

test('kop surat: supervisor unggah PNG atau Word (.docx), validasi ukuran, kembali ke bawaan', async () => {
  const png = fs.readFileSync(new URL('../server/assets/letterhead.png', import.meta.url));
  assert.equal((await api('sv', 'GET', '/api/sv/letterhead')).json.source, 'default');
  assert.equal((await api('adm', 'GET', '/api/sv/letterhead')).status, 403, 'hanya supervisor');
  const up = await api('sv', 'PUT', '/api/sv/letterhead', { file: png.toString('base64') });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.source, 'upload'); assert.equal(up.json.w, 2482); assert.equal(up.json.h, 367);
  const img = await raw('sv', '/api/sv/letterhead/image');
  assert.equal(img.type, 'image/png'); assert.ok(img.buf.equals(png));

  // File Word: gambar di header diambil sebagai kop (docx = ZIP; dibuat dengan entri tersimpan tanpa kompresi).
  const docx = zipStore([['word/document.xml', Buffer.from('<w:document/>')], ['word/_rels/header1.xml.rels', Buffer.from('<Relationships><Relationship Target="media/image1.png"/></Relationships>')], ['word/media/image1.png', png]]);
  const w = await api('sv', 'PUT', '/api/sv/letterhead', { file: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docx.toString('base64')}` });
  assert.equal(w.status, 200, w.text); assert.equal(w.json.w, 2482);
  const noImg = zipStore([['word/document.xml', Buffer.from('<w:document/>')]]);
  const bad = await api('sv', 'PUT', '/api/sv/letterhead', { file: noImg.toString('base64') });
  assert.equal(bad.status, 400); assert.match(bad.json.error, /tidak berisi gambar kop/);
  assert.equal((await api('sv', 'PUT', '/api/sv/letterhead', { file: Buffer.from('bukan gambar').toString('base64') })).status, 400);

  const del = await api('sv', 'DELETE', '/api/sv/letterhead');
  assert.equal(del.json.source, 'default');
});

// ZIP minimal (metode simpan) untuk tes .docx.
function zipStore(entries) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = []; const centrals = []; let off = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name); const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt32LE(crc(data), 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc(data), 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, n, data); centrals.push(c, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

test('Keluhan & catatan dari WhatsApp: tampil di antrean dan masuk kolom Catatan customer (catatan lama tidak ditimpa)', async () => {
  const r = await bot({ ...booking(7), note: '[Follow-up] minta terapis perempuan' });
  assert.equal(r.status, 200, r.text);
  const lead = (await api('adm', 'GET', '/api/staff/incoming-leads')).json.leads.find((l) => l.id === r.json.id);
  assert.equal(lead.wa_note, 'Keluhan: Nyeri leher\n[Follow-up] minta terapis perempuan');
  const acc = await api('adm', 'POST', `/api/staff/incoming-leads/${r.json.id}/accept`);
  assert.equal(acc.status, 200, acc.text);
  const c = (await api('adm', 'GET', '/api/staff/customers?q=Siti%20Rahma%207')).json.customers[0];
  assert.equal(c.note, 'Keluhan: Nyeri leher\n[Follow-up] minta terapis perempuan');
  assert.ok(!/terms|booking|wamid|0812/i.test(c.note), 'data S&K, booking, dan nomor tidak masuk catatan');

  // customer lama (nomor sama) booking lagi: catatan baru ditambahkan di bawah catatan lama, bertanggal
  await api('adm', 'PATCH', `/api/staff/customers/${c.id}`, { ...c, note: 'Alergi minyak zaitun' });
  const r2 = await bot({ ...booking(7, { booking_id: 'bk-7b', Keluhan: 'Bahu kaku' }), wa_lead_id: 'L7b' });
  assert.equal((await api('adm', 'POST', `/api/staff/incoming-leads/${r2.json.id}/accept`)).status, 200);
  const c2 = (await api('adm', 'GET', '/api/staff/customers?q=Siti%20Rahma%207')).json.customers[0];
  assert.match(c2.note, /^Alergi minyak zaitun\n\n\[WhatsApp \d{2}\/\d{2}\/\d{4}\]\nKeluhan: Bahu kaku$/);
});
