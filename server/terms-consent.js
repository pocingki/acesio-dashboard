// Surat Persetujuan S&K: bukti bahwa customer menyetujui Syarat & Ketentuan booking lewat WhatsApp (WA-AMN).
// - Bukti dicatat SEKALI saat pengajuan masuk (receiveIncoming) ke tabel terms_consents. Isinya tidak bisa diubah
//   dan barisnya tidak bisa dihapus (trigger di db.js). doc_hash = SHA-256 isi bukti; dihitung ulang setiap kali
//   PDF dibuat, jadi perubahan langsung di database terlihat sebagai "TIDAK VALID".
// - PDF dibuat saat diunduh (kop surat terbaru + isi bukti yang tetap), lewat server/pdf.js tanpa dependensi.
// - Kop surat: gambar yang diunggah supervisor (PNG/JPG, atau file Word berisi gambar kop) di DATA_DIR,
//   cadangan: server/assets/letterhead.png (kop bawaan klinik).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, dataDir } from './db.js';
import { HttpError } from './util.js';
import { createPdf, wrap, textWidth, imageKind, imageSize, decodePng, letterheadFromDocx, A4 } from './pdf.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LETTERHEAD = path.join(here, 'assets', 'letterhead.png');
const LH_BASE = path.join(dataDir, 'letterhead');
export const LETTERHEAD_MAX = 5 * 1024 * 1024;
export const TERMS_TEXT_MAX = 8000;

const clip = (v, max) => String(v ?? '').trim().slice(0, max);
const isoOr = (v, fb = '') => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : fb);
const GENDER = { L: 'Laki-laki', P: 'Perempuan', l: 'Laki-laki', p: 'Perempuan' };
// Kolom identitas & booking dari formulir WhatsApp (urutan tampil di surat).
const IDENTITY = [['birth_date', 'Tanggal lahir'], ['gender', 'Jenis kelamin'], ['occupation', 'Pekerjaan'], ['domicile', 'Domisili']];
const SKIP = new Set(['name', 'phone', 'booking_id', 'booking_day', 'booking_time', 'booking_services', 'dp_paid_at', 'last_customer_at',
  'terms_version', 'terms_at', 'terms_text', 'terms_summary', 'terms_via', 'terms_answer', 'terms_wa_id', 'month', 'reference']);

/** Ada persetujuan S&K yang sah di data pengajuan? */
export const hasTerms = (d) => !!(d && clip(d.terms_text, 10) && isoOr(d.terms_at));

/** Isi bukti dalam urutan tetap: dasar doc_hash. */
function canonical(r) {
  return JSON.stringify([r.doc_no, r.incoming_lead_id, r.booking_id, r.name, r.phone, r.identity, r.booking, r.terms_version,
    r.terms_text, r.terms_summary, r.agreed_at, r.via, r.answer, r.wa_message_id, r.dp_paid_at, r.received_at]);
}
const hashOf = (r) => crypto.createHash('sha256').update(canonical(r), 'utf8').digest('hex');
/** Kode keaslian yang mudah dibaca: 16 huruf pertama hash, per 4. */
export const authCode = (hash) => String(hash).slice(0, 16).toUpperCase().match(/.{4}/g).join('-');

/**
 * Mencatat bukti S&K untuk satu pengajuan (dipanggil di dalam transaksi receiveIncoming).
 * d = data pengajuan dari WA-AMN; base = { name, phone }.
 */
export function recordConsent(leadId, d, base) {
  const received = new Date().toISOString();
  const identity = {};
  for (const [k] of IDENTITY) { const v = clip(d[k], 150); if (v) identity[k] = v; }
  const other = {};
  for (const [k, v] of Object.entries(d)) {
    if (SKIP.has(k) || IDENTITY.some(([x]) => x === k) || /whats ?app|telepon|phone|no\.? ?hp/i.test(k)) continue;
    if (typeof v === 'string' && v.trim() && Object.keys(other).length < 8) other[clip(k, 40)] = clip(v, 300);
  }
  if (Object.keys(other).length) identity.other = other;
  const services = Array.isArray(d.booking_services) ? d.booking_services.map((x) => clip(x, 80)).filter(Boolean).slice(0, 10).join(', ') : clip(d.booking_services, 300);
  const booking = { day: clip(d.booking_day, 10), time: clip(d.booking_time, 5), services };
  const day = received.slice(0, 10).replace(/-/g, '');
  const r = {
    doc_no: `SK/${day}/${String(leadId).padStart(5, '0')}`,
    incoming_lead_id: Number(leadId), booking_id: clip(d.booking_id, 100), name: clip(base.name, 100), phone: clip(base.phone, 30),
    identity: JSON.stringify(identity), booking: JSON.stringify(booking),
    terms_version: Number(d.terms_version) > 0 ? Math.floor(Number(d.terms_version)) : 1,
    terms_text: clip(d.terms_text, TERMS_TEXT_MAX), terms_summary: clip(d.terms_summary, 1500),
    agreed_at: isoOr(d.terms_at), via: clip(d.terms_via, 20), answer: clip(d.terms_answer, 60), wa_message_id: clip(d.terms_wa_id, 120),
    dp_paid_at: isoOr(d.dp_paid_at), received_at: received,
  };
  r.doc_hash = hashOf(r);
  db.prepare(`INSERT INTO terms_consents (incoming_lead_id, booking_id, name, phone, identity, booking, terms_version, terms_text,
    terms_summary, agreed_at, via, answer, wa_message_id, dp_paid_at, received_at, doc_no, doc_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.incoming_lead_id, r.booking_id, r.name, r.phone, r.identity, r.booking,
    r.terms_version, r.terms_text, r.terms_summary, r.agreed_at, r.via, r.answer, r.wa_message_id, r.dp_paid_at, r.received_at, r.doc_no, r.doc_hash);
  return r.doc_no;
}

/** Menghubungkan bukti ke customer saat pengajuan diterima (sekali). */
export function linkConsent(leadId, customerId) {
  db.prepare('UPDATE terms_consents SET customer_id = ? WHERE incoming_lead_id = ? AND customer_id IS NULL').run(Number(customerId), Number(leadId));
}
export const consentForLead = (leadId) => db.prepare('SELECT id, doc_no FROM terms_consents WHERE incoming_lead_id = ?').get(Number(leadId)) || null;

const toApi = (r) => ({
  id: r.id, doc_no: r.doc_no, booking_id: r.booking_id, terms_version: r.terms_version, agreed_at: r.agreed_at,
  booking: JSON.parse(r.booking || '{}'), auth_code: authCode(r.doc_hash), valid: hashOf(r) === r.doc_hash,
});
/** Daftar surat persetujuan seorang customer (terbaru dulu). */
export function listConsents(customerId) {
  return db.prepare('SELECT * FROM terms_consents WHERE customer_id = ? ORDER BY id DESC').all(Number(customerId)).map(toApi);
}

// ---------------------------------------------------------------- kop surat
function letterheadFile() {
  for (const ext of ['png', 'jpg']) if (fs.existsSync(`${LH_BASE}.${ext}`)) return `${LH_BASE}.${ext}`;
  return fs.existsSync(DEFAULT_LETTERHEAD) ? DEFAULT_LETTERHEAD : '';
}
/** Gambar kop yang dipakai: Buffer | null. */
export function letterhead() {
  const f = letterheadFile();
  try { return f ? fs.readFileSync(f) : null; } catch { return null; }
}
export function letterheadInfo() {
  const f = letterheadFile();
  if (!f) return { source: 'none' };
  const st = fs.statSync(f);
  return { source: f === DEFAULT_LETTERHEAD ? 'default' : 'upload', updated_at: st.mtime.toISOString(), ...imageSize(fs.readFileSync(f)) };
}
/**
 * Menyimpan kop surat baru dari unggahan (base64 / data URL). Menerima PNG, JPG, atau Word (.docx) yang berisi
 * gambar kop. Gambar harus memanjang (lebar >= 2x tinggi) dan cukup tajam (lebar >= 800 px).
 */
export function saveLetterhead(dataUrl) {
  const b64 = String(dataUrl || '').replace(/^data:[^,]*,/, '');
  let buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new HttpError(400, 'File kop surat kosong');
  if (buf.length > LETTERHEAD_MAX) throw new HttpError(413, 'File kop surat maksimal 5 MB');
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    try { buf = letterheadFromDocx(buf); } catch (e) { throw new HttpError(400, e.message); }
  }
  const kind = imageKind(buf);
  if (!kind) throw new HttpError(400, 'Kop surat harus berupa gambar PNG/JPG atau file Word (.docx) yang berisi gambar kop');
  let size;
  try {
    size = imageSize(buf);
    if (kind === 'png') decodePng(buf); // pastikan bisa dipasang di PDF
  } catch (e) {
    throw new HttpError(400, `Gambar kop tidak bisa dipakai: ${e.message}. Simpan ulang sebagai PNG/JPG biasa.`);
  }
  if (size.w < 800) throw new HttpError(400, 'Gambar kop terlalu kecil: lebar minimal 800 piksel agar tajam saat dicetak');
  if (size.w < size.h * 2) throw new HttpError(400, 'Gambar kop harus memanjang (lebar minimal 2 kali tinggi), seperti kop surat');
  for (const ext of ['png', 'jpg']) fs.rmSync(`${LH_BASE}.${ext}`, { force: true });
  fs.writeFileSync(`${LH_BASE}.${kind === 'png' ? 'png' : 'jpg'}`, buf);
  return letterheadInfo();
}
/** Kembali ke kop bawaan. */
export function resetLetterhead() {
  for (const ext of ['png', 'jpg']) fs.rmSync(`${LH_BASE}.${ext}`, { force: true });
  return letterheadInfo();
}

// ---------------------------------------------------------------- PDF
const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const DAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
/** "Kamis, 24 Desember 2026 pukul 19.22.05 WIB" (WIB = UTC+7). */
export function fmtWib(iso, { time = true, weekday = true } = {}) {
  if (!iso || Number.isNaN(Date.parse(iso))) return '-';
  const d = new Date(Date.parse(iso) + 7 * 3_600_000);
  const p = (n) => String(n).padStart(2, '0');
  const date = `${weekday ? `${DAYS[d.getUTCDay()]}, ` : ''}${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return time ? `${date} pukul ${p(d.getUTCHours())}.${p(d.getUTCMinutes())}.${p(d.getUTCSeconds())} WIB` : date;
}
function fmtDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) return day || '-';
  return fmtWib(`${day}T00:00:00+07:00`, { time: false });
}
const fmtBirth = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? fmtWib(`${v}T00:00:00+07:00`, { time: false, weekday: false }) : v || '-');
const fmtPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d ? `+${d}` : '-'; };

/** PDF Surat Persetujuan S&K -> { buffer, filename }. */
export function consentPdf(id) {
  const r = db.prepare(`SELECT t.*, c.rm_no AS customer_rm, c.name AS customer_name FROM terms_consents t
    LEFT JOIN customers c ON c.id = t.customer_id WHERE t.id = ?`).get(Number(id));
  if (!r) throw new HttpError(404, 'Surat persetujuan tidak ditemukan');
  const valid = hashOf(r) === r.doc_hash;
  const identity = JSON.parse(r.identity || '{}');
  const booking = JSON.parse(r.booking || '{}');

  const doc = createPdf({ title: `Surat Persetujuan S&K ${r.doc_no}`, author: 'Acesio' });
  const M = 48, W = A4.w - M * 2, BOTTOM = A4.h - 52;
  const NAVY = [0, 51, 153], GREY = [90, 90, 90], LINE = [200, 205, 215];
  let y = 0, page = 0;
  const lh = letterhead();
  const footer = () => {
    doc.line(M, A4.h - 44, A4.w - M, A4.h - 44, { color: LINE, width: 0.6 });
    doc.text(M, A4.h - 32, `No. dokumen ${r.doc_no}  |  Kode keaslian ${authCode(r.doc_hash)}`, { size: 7.5, color: GREY });
    const pg = `Halaman ${page}`;
    doc.text(A4.w - M - textWidth(pg, 7.5), A4.h - 32, pg, { size: 7.5, color: GREY });
  };
  const newPage = () => {
    if (page) footer();
    doc.addPage(); page += 1;
    if (lh) {
      const { w, h } = imageSize(lh);
      const hh = (A4.w * h) / w;
      doc.image(lh, 0, 0, A4.w, hh);
      y = hh + 20;
    } else {
      doc.text(M, 50, 'ACESIO', { size: 20, bold: true, color: NAVY });
      doc.line(M, 62, A4.w - M, 62, { color: NAVY, width: 1.5 });
      y = 90;
    }
    if (page > 1) { doc.text(M, y, `Surat Persetujuan S&K ${r.doc_no} (lanjutan)`, { size: 8.5, color: GREY }); y += 18; }
  };
  const need = (h) => { if (y + h > BOTTOM) newPage(); };
  const para = (text, { size = 10, bold = false, color = null, indent = 0, gap = 4, lineH = 1.42 } = {}) => {
    for (const line of wrap(text, size, W - indent, bold)) {
      need(size * lineH);
      doc.text(M + indent, y + size, line, { size, bold, color });
      y += size * lineH;
    }
    y += gap;
  };
  const heading = (t) => {
    need(44); y += 4;
    doc.rect(M, y, W, 17, { fill: [235, 240, 250] });
    doc.text(M + 8, y + 12, t, { size: 9.8, bold: true, color: NAVY });
    y += 23;
  };
  const rows = (pairs) => {
    const LW = 150;
    for (const [k, v] of pairs) {
      const lines = wrap(v || '-', 9.8, W - LW - 12);
      need(lines.length * 13 + 2);
      doc.text(M + 8, y + 10, k, { size: 9.8, color: GREY });
      doc.text(M + LW - 4, y + 10, ':', { size: 9.8, color: GREY });
      lines.forEach((ln, i) => doc.text(M + LW + 6, y + 10 + i * 13, ln, { size: 9.8 }));
      y += lines.length * 13 + 2;
    }
    y += 3;
  };

  newPage();
  const title = 'SURAT PERSETUJUAN SYARAT & KETENTUAN LAYANAN';
  doc.text((A4.w - textWidth(title, 13, true)) / 2, y + 12, title, { size: 13, bold: true });
  y += 18;
  const sub = `Nomor: ${r.doc_no}`;
  doc.text((A4.w - textWidth(sub, 9.5)) / 2, y + 10, sub, { size: 9.5, color: GREY });
  y += 22;
  if (!valid) {
    doc.rect(M, y, W, 30, { fill: [253, 232, 232], stroke: [200, 40, 40] });
    doc.text(M + 10, y + 19, 'PERINGATAN: isi bukti di database tidak cocok dengan kode keaslian. Dokumen ini TIDAK VALID.', { size: 9.5, bold: true, color: [180, 20, 20] });
    y += 42;
  }
  para('Yang bertanda persetujuan di bawah ini, selaku customer, menyatakan telah membaca, memahami, dan menyetujui Syarat & Ketentuan layanan sebagaimana tercantum dalam surat ini, sebagai syarat booking layanan.', { size: 9.8, gap: 4, lineH: 1.38 });

  heading('A. Identitas Customer');
  rows([
    ['Nama lengkap', r.name],
    ...(r.customer_rm ? [['No. Rekam Medis', r.customer_rm]] : []),
    ['No. WhatsApp', fmtPhone(r.phone)],
    ['Tanggal lahir', fmtBirth(identity.birth_date)],
    ['Jenis kelamin', GENDER[identity.gender] || identity.gender || '-'],
    ['Pekerjaan', identity.occupation || '-'],
    ['Domisili', identity.domicile || '-'],
    ...Object.entries(identity.other || {}).map(([k, v]) => [k, v]),
  ]);

  heading('B. Data Booking');
  rows([
    ['ID booking', r.booking_id || '-'],
    ['Tanggal layanan (diminta)', fmtDay(booking.day)],
    ['Jam layanan (diminta)', booking.time ? `${booking.time} WIB` : '-'],
    ['Layanan', booking.services || '-'],
    ['Pembayaran DP', r.dp_paid_at ? `Dikonfirmasi admin ${fmtWib(r.dp_paid_at)}` : 'Belum tercatat'],
  ]);

  heading('C. Syarat & Ketentuan yang Disetujui');
  para(r.terms_text, { size: 9.5, indent: 8, gap: 4, lineH: 1.38 });

  heading('D. Bukti Persetujuan Elektronik');
  rows([
    ['Disetujui pada', fmtWib(r.agreed_at)],
    ['Cara menyetujui', r.via === 'tombol' ? 'Menekan tombol "Saya Setuju" di WhatsApp' : 'Membalas pesan S&K di WhatsApp'],
    ...(r.answer && r.via !== 'tombol' ? [['Isi balasan customer', `"${r.answer}"`]] : []),
    ['Dari nomor', `${fmtPhone(r.phone)} (WhatsApp customer)`],
    ...(r.wa_message_id ? [['ID pesan WhatsApp', r.wa_message_id]] : []),
    ['Diterima sistem Acesio', fmtWib(r.received_at)],
  ]);
  // Penutup: teks dasar hukum + sidik digital (kiri) dan kotak tanda persetujuan (kanan), selalu satu halaman.
  const LEGAL = 'Persetujuan ini dibuat dan disetujui secara elektronik melalui WhatsApp dan dicatat sistem tanpa dapat diubah. Sesuai UU No. 11 Tahun 2008 tentang Informasi dan Transaksi Elektronik beserta perubahannya, informasi elektronik dan hasil cetaknya merupakan alat bukti hukum yang sah. Dokumen dibuat otomatis oleh sistem Acesio dan tidak memerlukan tanda tangan basah.';
  const BOXW = 220, LW2 = W - BOXW - 18;
  const legal = wrap(LEGAL, 8, LW2);
  const blockH = Math.max(100, legal.length * 10.5 + 44);
  need(blockH + 6);
  y += 4;
  legal.forEach((ln, i) => doc.text(M, y + 9 + i * 10.5, ln, { size: 8, color: GREY }));
  let ly = y + 9 + legal.length * 10.5 + 6;
  doc.text(M, ly, `Sidik digital SHA-256: ${r.doc_hash.slice(0, 32)}`, { size: 7, color: GREY });
  doc.text(M + textWidth('Sidik digital SHA-256: ', 7), ly + 9, r.doc_hash.slice(32), { size: 7, color: GREY });
  doc.text(M, ly + 22, `Dicetak ${fmtWib(new Date().toISOString(), { weekday: false })}`, { size: 7.5, color: GREY });
  const bx = A4.w - M - BOXW;
  doc.rect(bx, y, BOXW, 100, { stroke: LINE });
  doc.text(bx + 12, y + 16, 'Disetujui secara elektronik oleh', { size: 8.5, color: GREY });
  doc.text(bx + 12, y + 36, wrap(r.name, 12.5, BOXW - 24, true)[0], { size: 12.5, bold: true, color: NAVY });
  doc.text(bx + 12, y + 52, fmtWib(r.agreed_at, { weekday: false }), { size: 8.5 });
  doc.text(bx + 12, y + 70, 'Kode keaslian', { size: 8, color: GREY });
  doc.text(bx + 12, y + 88, authCode(r.doc_hash), { size: 12, bold: true });
  y += blockH;
  footer();

  const safe = String(r.name).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'customer';
  return { buffer: doc.toBuffer(), filename: `Persetujuan-SK-${safe}-${r.doc_no.replace(/\//g, '-')}.pdf` };
}
