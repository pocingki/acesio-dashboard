// Form untuk customer (tanpa login), diisi lewat link unik /f/<token> yang dibuat admin/supervisor dari detail jadwal:
//  - consent  : Form Pernyataan sebelum terapi (kondisi kesehatan + persetujuan + tanda tangan).
//               Cukup sekali per customer; wajib diisi ulang bila supervisor mengganti teks pernyataan (versi baru).
//  - feedback : Kritik & Saran setelah terapi (nilai kepuasan + teks), ditindaklanjuti admin di menu Kritik & Saran.
// Token hanya disimpan sebagai hash SHA-256; link berlaku terbatas dan hanya bisa dikirim sekali.
// Modul ini tidak mengimpor schedules.js (schedules.js yang memakai status dari sini), jadi tidak ada impor melingkar.
import crypto from 'node:crypto';
import { db, tx } from './db.js';
import { HttpError } from './util.js';
import { logAudit } from './audit.js';
import { notifyStaff, NOTIFICATION_TYPES as NT } from './notifications.js';
import { formSendReady, enqueueFormMessage } from './integration.js';

export const FORM_KINDS = Object.freeze(['consent', 'feedback']);
export const LINK_DAYS = Object.freeze({ consent: 14, feedback: 7 });
export const FEEDBACK_STATUSES = Object.freeze(['baru', 'ditindaklanjuti', 'selesai']);
export const FEEDBACK_PAGE_SIZE = 50;
export const TEXT_MAX = 2000;
export const CONSENT_BODY_MIN = 50;
export const CONSENT_BODY_MAX = 8000;
const SIGNATURE_MAX = 300 * 1024; // data URL PNG

// Daftar kondisi kesehatan yang ditanyakan (id tetap; label boleh diperbaiki tanpa merusak data lama,
// karena yang disimpan di pernyataan adalah salinan labelnya).
export const HEALTH_ITEMS = Object.freeze([
  { id: 'hamil', label: 'Sedang hamil atau kemungkinan hamil' },
  { id: 'hipertensi', label: 'Tekanan darah tinggi (hipertensi)' },
  { id: 'jantung', label: 'Penyakit jantung atau memakai alat pacu jantung' },
  { id: 'diabetes', label: 'Diabetes (kencing manis)' },
  { id: 'operasi', label: 'Operasi dalam 6 bulan terakhir' },
  { id: 'cedera', label: 'Patah tulang, dislokasi, atau cedera baru (kurang dari 2 minggu)' },
  { id: 'darah', label: 'Gangguan pembekuan darah atau minum obat pengencer darah' },
  { id: 'osteoporosis', label: 'Osteoporosis (tulang keropos)' },
  { id: 'kanker', label: 'Kanker atau tumor' },
  { id: 'epilepsi', label: 'Epilepsi (ayan) atau riwayat kejang' },
  { id: 'kulit', label: 'Luka, infeksi, atau penyakit kulit di area yang akan diterapi' },
  { id: 'alergi', label: 'Alergi (obat, minyak, plester, atau bahan lain)' },
]);

export const DEFAULT_CONSENT_TEXT = [
  'Dengan menandatangani form ini, saya menyatakan bahwa:',
  '1. Terapis telah menjelaskan layanan fisioterapi yang akan saya terima, tujuan, serta cara pelaksanaannya, dan saya diberi kesempatan untuk bertanya.',
  '2. Saya memahami bahwa setelah terapi dapat timbul reaksi wajar yang bersifat sementara, seperti pegal, nyeri otot, kemerahan, atau memar ringan.',
  '3. Saya memahami bahwa hasil terapi berbeda pada setiap orang dan dipengaruhi kondisi tubuh, kedisiplinan latihan, serta anjuran yang saya jalankan, sehingga tidak ada jaminan kesembuhan dalam jumlah sesi tertentu.',
  '4. Informasi kondisi kesehatan yang saya isi di form ini benar dan lengkap. Saya akan memberi tahu terapis bila ada perubahan kondisi atau bila saya merasa tidak nyaman selama terapi.',
  '5. Saya bersedia mengikuti anjuran terapis, termasuk latihan di rumah, dan memahami bahwa mengabaikan anjuran dapat memengaruhi hasil terapi.',
  '6. Bila ada keluhan atas layanan, saya akan menyampaikannya lebih dulu kepada pihak klinik agar dapat ditangani dengan baik.',
  '7. Saya mengikuti terapi ini atas kemauan sendiri (atau sebagai wali yang sah dari customer) tanpa paksaan dari pihak mana pun.',
].join('\n');

// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const cleanText = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(CTRL, '')
  .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
export const TOKEN_RX = /^[A-Za-z0-9_-]{32,64}$/;
const nowIso = () => new Date().toISOString();

function textField(v, label, max = TEXT_MAX) {
  const s = cleanText(v);
  if (s.length > max) throw new HttpError(400, `${label} maksimal ${max} karakter`, 'FORM_INVALID');
  return s;
}

function rating(v, label, { optional = false } = {}) {
  if (optional && (v === undefined || v === null || v === '')) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new HttpError(400, `${label}: pilih nilai 1 sampai 5`, 'FORM_INVALID');
  return n;
}

// ---------- teks pernyataan ----------
export function currentConsentText() {
  let row = db.prepare('SELECT version, body, created_at FROM consent_texts ORDER BY version DESC LIMIT 1').get();
  if (!row) {
    db.prepare('INSERT INTO consent_texts (body, created_at) VALUES (?, ?)').run(DEFAULT_CONSENT_TEXT, nowIso());
    row = db.prepare('SELECT version, body, created_at FROM consent_texts ORDER BY version DESC LIMIT 1').get();
  }
  return { version: row.version, body: row.body, created_at: row.created_at };
}

export function setConsentText(body, actor, ip = '') {
  const text = cleanText(body);
  if (text.length < CONSENT_BODY_MIN || text.length > CONSENT_BODY_MAX) {
    throw new HttpError(400, `Teks pernyataan harus ${CONSENT_BODY_MIN}-${CONSENT_BODY_MAX} karakter`, 'FORM_INVALID');
  }
  return tx(() => {
    const cur = currentConsentText();
    if (cur.body === text) return { ...cur, changed: false };
    const info = db.prepare('INSERT INTO consent_texts (body, created_by, created_at) VALUES (?, ?, ?)').run(text, actor?.id ?? null, nowIso());
    const version = Number(info.lastInsertRowid);
    logAudit({ actor, action: 'consent.text_update', targetType: 'consent_text', targetId: version, detail: { from: cur.version, to: version }, ip });
    return { ...currentConsentText(), changed: true };
  });
}

// ---------- status untuk jadwal (dipakai schedules.js) ----------
// Map customer_id -> waktu tanda tangan pernyataan versi terbaru (customer tanpa pernyataan valid tidak ada di map).
export function consentMap(customerIds) {
  const ids = [...new Set(customerIds.map(Number))].filter((n) => n > 0);
  const out = new Map();
  if (!ids.length) return out;
  const { version } = currentConsentText();
  const rows = db.prepare(`SELECT customer_id, MAX(signed_at) AS at FROM consents
    WHERE version = ? AND customer_id IN (${ids.map(() => '?').join(',')}) GROUP BY customer_id`).all(version, ...ids);
  for (const r of rows) out.set(r.customer_id, r.at);
  return out;
}

// Map schedule_id -> waktu kritik & saran masuk.
export function feedbackMap(scheduleIds) {
  const ids = [...new Set(scheduleIds.map(Number))].filter((n) => n > 0);
  const out = new Map();
  if (!ids.length) return out;
  const rows = db.prepare(`SELECT schedule_id, MAX(created_at) AS at FROM feedback
    WHERE schedule_id IN (${ids.map(() => '?').join(',')}) GROUP BY schedule_id`).all(...ids);
  for (const r of rows) out.set(r.schedule_id, r.at);
  return out;
}

// ---------- link ----------
function scheduleBasics(id) {
  return db.prepare(`SELECT s.id, s.day, s.start_time, s.status, s.user_id, s.customer_id, c.name AS customer_name, c.phone AS customer_phone
    FROM schedules s JOIN customers c ON c.id = s.customer_id WHERE s.id = ?`).get(Number(id));
}

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const longDay = (ymd) => {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
};

export function formMessage(kind, { name, day, startTime, url }) {
  const nama = firstName(name) || 'Bapak/Ibu';
  if (kind === 'consent') {
    return `Halo ${nama}, sebelum terapi di Acesio pada ${longDay(day)} pukul ${String(startTime).replace(':', '.')} WIB, mohon isi Form Pernyataan berikut (sekitar 2 menit):\n${url}\n\nTerima kasih.`;
  }
  return `Halo ${nama}, terima kasih sudah terapi di Acesio. Bantu kami melayani lebih baik dengan mengisi Kritik & Saran berikut (sekitar 1 menit):\n${url}\n\nTerima kasih.`;
}

// ---------- kirim otomatis lewat WhatsApp ----------
const TEMPLATE_OF = { consent: 'consentForm', feedback: 'feedbackForm' };
const tz = () => process.env.APP_TZ || 'Asia/Jakarta';
// Jam tenang kirim Kritik & Saran (zona APP_TZ): FORM_QUIET_HOURS="21-8" (bawaan), atau "off".
function quietHours() {
  const raw = String(process.env.FORM_QUIET_HOURS ?? '21-8').trim().toLowerCase();
  if (raw === 'off') return null;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(raw);
  const [start, end] = m ? [Number(m[1]), Number(m[2])] : [21, 8];
  return start <= 23 && end <= 23 && start !== end ? { start, end } : { start: 21, end: 8 };
}

// Waktu paling awal pesan boleh dikirim (ms): 0 = sekarang, atau awal jam selesai-tenang berikutnya.
export function notBeforeQuiet(at = Date.now()) {
  const QUIET = quietHours();
  if (!QUIET) return 0;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz(), hour: '2-digit', hourCycle: 'h23' }).format(new Date(at)));
  const quiet = QUIET.start > QUIET.end ? (hour >= QUIET.start || hour < QUIET.end) : (hour >= QUIET.start && hour < QUIET.end);
  if (!quiet) return 0;
  const hoursUntil = (QUIET.end - hour + 24) % 24 || 24;
  const d = new Date(at + hoursUntil * 3_600_000);
  d.setUTCMinutes(0, 0, 0);
  return d.getTime();
}

/** Alamat internet Acesio untuk link (PUBLIC_URL), atau '' bila belum diisi. */
export function publicUrl() {
  const env = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s/]+/i.test(env) ? env : '';
}

/** Status kirim otomatis untuk dashboard: { ready, reason }. */
export function autoSendInfo() {
  if (!publicUrl()) return { ready: false, reason: 'Alamat internet Acesio (PUBLIC_URL di .env) belum diisi, jadi link belum bisa dibuka customer dari HP.' };
  return formSendReady();
}

function insertLink({ s, kind, actor, auto }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const created = new Date();
  const expires = new Date(created.getTime() + LINK_DAYS[kind] * 86_400_000);
  db.prepare("DELETE FROM customer_form_links WHERE schedule_id = ? AND kind = ? AND used_at = ''").run(s.id, kind);
  const info = db.prepare(`INSERT INTO customer_form_links (token_hash, kind, schedule_id, customer_id, created_by, created_at, expires_at, auto)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(hashToken(token), kind, s.id, s.customer_id, actor?.id ?? null, created.toISOString(), expires.toISOString(), auto ? 1 : 0);
  return { id: Number(info.lastInsertRowid), token, expires };
}

function queueSend({ s, kind, link, url, notBefore = 0 }) {
  const text = formMessage(kind, { name: s.customer_name, day: s.day, startTime: s.start_time, url });
  const vars = { nama: firstName(s.customer_name) || 'Bapak/Ibu', tanggal: longDay(s.day), jam: String(s.start_time).replace(':', '.'), link: url };
  return enqueueFormMessage({ linkId: link.id, customerId: s.customer_id, name: s.customer_name, phone: s.customer_phone, day: s.day, text, template: TEMPLATE_OF[kind], vars, notBefore });
}

// Membuat link baru untuk satu jadwal. Link lama yang belum dipakai (jenis sama, jadwal sama) dicabut.
// send = true: link langsung dikirim ke WhatsApp customer lewat WA-AMN (bila integrasi siap).
// Token mentah hanya dikembalikan di sini dan tidak disimpan.
export function createFormLink({ scheduleId, kind, actor, ip = '', baseUrl, send = false }) {
  if (!FORM_KINDS.includes(kind)) throw new HttpError(400, 'Jenis form harus consent atau feedback');
  return tx(() => {
    const s = scheduleBasics(scheduleId);
    if (!s) throw new HttpError(404, 'Jadwal tidak ditemukan');
    if (s.status === 'batal') throw new HttpError(409, 'Jadwal ini sudah dibatalkan', 'SCHEDULE_STATE');
    if (kind === 'feedback' && db.prepare('SELECT 1 FROM feedback WHERE schedule_id = ?').get(s.id)) {
      throw new HttpError(409, 'Customer sudah mengisi kritik & saran untuk jadwal ini', 'FORM_DONE');
    }
    if (send) {
      const info = autoSendInfo();
      if (!info.ready) throw new HttpError(409, info.reason, 'SEND_NOT_READY');
    }
    const base = send ? publicUrl() : String(baseUrl || '').replace(/\/+$/, '');
    const link = insertLink({ s, kind, actor, auto: false });
    const url = `${base}/f/${link.token}`;
    if (send) queueSend({ s, kind, link, url });
    logAudit({ actor, action: 'form.link_create', targetType: 'schedule', targetId: s.id, detail: { kind, send }, ip });
    return {
      kind, url, expires_at: link.expires.toISOString(), sent: send,
      phone: s.customer_phone || '',
      message: formMessage(kind, { name: s.customer_name, day: s.day, startTime: s.start_time, url }),
    };
  });
}

// Dipanggil DI DALAM transaksi jadwal (dibuat / di-approve). Tidak pernah melempar: gagal mengirim form
// tidak boleh menggagalkan jadwal. consent: hanya bila customer belum punya pernyataan versi terbaru dan belum
// ada link pernyataan yang masih berlaku. feedback: sekali per jadwal, ditunda bila jam tenang.
export function autoSendForm(scheduleId, kind) {
  try {
    if (!autoSendInfo().ready) return null;
    const s = scheduleBasics(scheduleId);
    if (!s || s.status === 'batal' || !s.customer_phone) return null;
    const nowIso2 = new Date().toISOString();
    if (kind === 'consent') {
      if (consentMap([s.customer_id]).has(s.customer_id)) return null;
      const pending = db.prepare(`SELECT 1 FROM customer_form_links WHERE customer_id = ? AND kind = 'consent' AND used_at = ''
        AND expires_at > ? AND send_status IN ('antre', 'terkirim')`).get(s.customer_id, nowIso2);
      if (pending) return null;
    } else {
      if (db.prepare('SELECT 1 FROM feedback WHERE schedule_id = ?').get(s.id)) return null;
      if (db.prepare("SELECT 1 FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' AND send_status != ''").get(s.id)) return null;
    }
    const link = insertLink({ s, kind, actor: null, auto: true });
    const url = `${publicUrl()}/f/${link.token}`;
    return queueSend({ s, kind, link, url, notBefore: kind === 'feedback' ? notBeforeQuiet() : 0 });
  } catch (err) {
    console.error(`[${new Date().toISOString()}] form: gagal mengantre kirim otomatis`, err);
    return null;
  }
}

// Status link terbaru per jenis untuk satu jadwal (pernyataan: link terbaru customer itu). Untuk detail jadwal.
export const SEND_LABEL = { antre: 'Antre kirim', terkirim: 'Terkirim', gagal: 'Gagal kirim', dilewati: 'Tidak dikirim' };
function linkStatus(row) {
  if (!row) return null;
  const expired = !row.used_at && Date.parse(row.expires_at) <= Date.now();
  const stage = row.used_at ? 'diisi' : expired ? 'kedaluwarsa' : row.opened_at ? 'dibuka' : (row.send_status || 'manual');
  return {
    id: row.id, stage, auto: !!row.auto, created_at: row.created_at, expires_at: row.expires_at,
    send_status: row.send_status, send_via: row.send_via, send_error: row.send_error, sent_at: row.sent_at,
    opened_at: row.opened_at, used_at: row.used_at,
  };
}

export function formLinksFor(scheduleId, customerId) {
  const consent = db.prepare("SELECT * FROM customer_form_links WHERE customer_id = ? AND kind = 'consent' ORDER BY id DESC LIMIT 1").get(Number(customerId));
  const feedback = db.prepare("SELECT * FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' ORDER BY id DESC LIMIT 1").get(Number(scheduleId));
  return { consent: linkStatus(consent), feedback: linkStatus(feedback), auto: autoSendInfo() };
}

// Daftar link form (menu Status Form). stage: antre | terkirim | gagal | dibuka | diisi | kedaluwarsa
export function listFormLinks({ kind, stage, page = 1 } = {}) {
  const where = [];
  const args = [];
  const now = new Date().toISOString();
  if (kind) { where.push('l.kind = ?'); args.push(kind); }
  if (stage === 'diisi') where.push("l.used_at != ''");
  else if (stage === 'kedaluwarsa') { where.push("l.used_at = '' AND l.expires_at <= ?"); args.push(now); }
  else if (stage === 'dibuka') { where.push("l.used_at = '' AND l.opened_at != '' AND l.expires_at > ?"); args.push(now); }
  else if (stage) { where.push("l.used_at = '' AND l.opened_at = '' AND l.expires_at > ? AND l.send_status = ?"); args.push(now, stage); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM customer_form_links l ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT l.*, c.name AS customer_name, c.rm_no AS customer_rm, c.phone AS customer_phone, s.day, s.start_time
    FROM customer_form_links l JOIN customers c ON c.id = l.customer_id LEFT JOIN schedules s ON s.id = l.schedule_id
    ${w} ORDER BY l.id DESC LIMIT ? OFFSET ?`).all(...args, FEEDBACK_PAGE_SIZE, (page - 1) * FEEDBACK_PAGE_SIZE);
  return {
    items: rows.map((r) => ({
      ...linkStatus(r), kind: r.kind, schedule: { id: r.schedule_id, day: r.day, start_time: r.start_time },
      customer: { id: r.customer_id, name: r.customer_name, rm_no: r.customer_rm, phone: r.customer_phone },
    })),
    total, page, pageSize: FEEDBACK_PAGE_SIZE, auto: autoSendInfo(),
  };
}

// Link yang masih berlaku. Melempar 404 (tidak ada/dicabut), 410 FORM_USED, 410 FORM_EXPIRED.
function liveLink(token) {
  if (!TOKEN_RX.test(String(token || ''))) throw new HttpError(404, 'Link tidak ditemukan atau sudah diganti. Minta link baru ke klinik.', 'FORM_NOT_FOUND');
  const link = db.prepare('SELECT * FROM customer_form_links WHERE token_hash = ?').get(hashToken(token));
  if (!link) throw new HttpError(404, 'Link tidak ditemukan atau sudah diganti. Minta link baru ke klinik.', 'FORM_NOT_FOUND');
  if (link.used_at) throw new HttpError(410, 'Form ini sudah diisi. Terima kasih.', 'FORM_USED');
  if (Date.parse(link.expires_at) <= Date.now()) throw new HttpError(410, 'Link sudah kedaluwarsa. Minta link baru ke klinik.', 'FORM_EXPIRED');
  const s = scheduleBasics(link.schedule_id);
  if (!s || s.status === 'batal') throw new HttpError(404, 'Jadwal untuk form ini sudah tidak berlaku. Hubungi klinik.', 'FORM_NOT_FOUND');
  return { link, s };
}

// Data yang boleh dilihat customer: hanya nama depan dan waktu jadwal. Tanpa No RM, nomor WA, atau SOAP.
export function publicForm(token) {
  const { link, s } = liveLink(token);
  if (!link.opened_at) db.prepare('UPDATE customer_form_links SET opened_at = ? WHERE id = ?').run(nowIso(), link.id);
  const out = {
    kind: link.kind,
    first_name: firstName(s.customer_name),
    day: s.day,
    day_label: longDay(s.day),
    start_time: s.start_time,
    expires_at: link.expires_at,
  };
  if (link.kind === 'consent') {
    const t = currentConsentText();
    out.consent = { version: t.version, body: t.body, health_items: HEALTH_ITEMS };
  }
  return out;
}

function readSignature(v) {
  const s = String(v || '');
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (!m || s.length > SIGNATURE_MAX) throw new HttpError(400, 'Tanda tangan belum diisi atau tidak valid', 'FORM_INVALID');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 200 || !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    throw new HttpError(400, 'Tanda tangan belum diisi atau tidak valid', 'FORM_INVALID');
  }
  return s;
}

export function submitForm(token, body, { ip = '', userAgent = '' } = {}) {
  return tx(() => {
    const { link, s } = liveLink(token);
    const at = nowIso();
    let result;
    if (link.kind === 'consent') {
      const t = currentConsentText();
      if (Number(body.version) !== t.version) {
        throw new HttpError(409, 'Teks pernyataan baru saja diperbarui klinik. Muat ulang halaman lalu baca kembali.', 'CONSENT_CHANGED');
      }
      if (body.agree !== true) throw new HttpError(400, 'Centang persetujuan terlebih dahulu', 'FORM_INVALID');
      const signer = cleanText(body.signer_name).replace(/\n/g, ' ');
      if (signer.length < 2 || signer.length > 100) throw new HttpError(400, 'Isi nama lengkap yang menandatangani (2-100 karakter)', 'FORM_INVALID');
      const relation = body.signer_relation === 'wali' ? 'wali' : 'sendiri';
      const picked = new Set(Array.isArray(body.health) ? body.health.map(String) : []);
      const health = HEALTH_ITEMS.filter((it) => picked.has(it.id)).map((it) => ({ id: it.id, label: it.label }));
      const note = textField(body.health_note, 'Keterangan kondisi kesehatan', 500);
      const signature = readSignature(body.signature);
      const info = db.prepare(`INSERT INTO consents (customer_id, schedule_id, version, body, health, health_note, signer_name, signer_relation, signature, signed_at, ip, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        s.customer_id, s.id, t.version, t.body, JSON.stringify(health), note, signer, relation, signature, at,
        String(ip).slice(0, 100), String(userAgent).slice(0, 300),
      );
      result = { kind: 'consent', id: Number(info.lastInsertRowid) };
      logAudit({ actor: { id: null, name: 'Customer (form)' }, action: 'consent.sign', targetType: 'customer', targetId: s.customer_id, detail: { schedule_id: s.id, version: t.version, health: health.length }, ip });
    } else {
      if (db.prepare('SELECT 1 FROM feedback WHERE schedule_id = ?').get(s.id)) throw new HttpError(410, 'Form ini sudah diisi. Terima kasih.', 'FORM_USED');
      const r = rating(body.rating, 'Kepuasan keseluruhan');
      const tr = rating(body.therapist_rating, 'Penilaian terapis', { optional: true });
      const kritik = textField(body.kritik, 'Kritik');
      const saran = textField(body.saran, 'Saran');
      const info = db.prepare(`INSERT INTO feedback (customer_id, schedule_id, user_id, rating, therapist_rating, kritik, saran, contact_ok, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.customer_id, s.id, s.user_id, r, tr, kritik, saran, body.contact_ok === true ? 1 : 0, at);
      result = { kind: 'feedback', id: Number(info.lastInsertRowid) };
      const low = r <= 2 || (tr != null && tr <= 2);
      notifyStaff({
        type: NT.kritik_baru,
        title: low ? 'Kritik & saran: nilai rendah, segera tindak lanjuti' : 'Kritik & saran baru',
        body: `${s.customer_name} · kepuasan ${r}/5${kritik ? ' · ada kritik' : ''}`,
      });
    }
    db.prepare('UPDATE customer_form_links SET used_at = ? WHERE id = ?').run(at, link.id);
    return { ok: true, ...result };
  });
}

// ---------- pernyataan (staf) ----------
function consentToApi(row, current) {
  if (!row) return null;
  let health = [];
  try { health = JSON.parse(row.health); } catch { /* data rusak: tampil kosong */ }
  return {
    id: row.id, customer_id: row.customer_id, schedule_id: row.schedule_id, version: row.version, current: row.version === current,
    body: row.body, health, health_note: row.health_note, signer_name: row.signer_name, signer_relation: row.signer_relation,
    signature: row.signature, signed_at: row.signed_at,
  };
}

export function latestConsent(customerId) {
  const c = db.prepare('SELECT id, name, rm_no FROM customers WHERE id = ?').get(Number(customerId));
  if (!c) throw new HttpError(404, 'Customer tidak ditemukan');
  const row = db.prepare('SELECT * FROM consents WHERE customer_id = ? ORDER BY signed_at DESC, id DESC LIMIT 1').get(c.id);
  return { customer: c, consent: consentToApi(row, currentConsentText().version) };
}

// ---------- kritik & saran (staf) ----------
const FEEDBACK_SELECT = `SELECT f.*, c.name AS customer_name, c.rm_no AS customer_rm, c.phone AS customer_phone,
  u.name AS therapist_name, s.day AS schedule_day, s.start_time AS schedule_time, hb.name AS handled_by_name
  FROM feedback f
  JOIN customers c ON c.id = f.customer_id
  LEFT JOIN users u ON u.id = f.user_id
  LEFT JOIN schedules s ON s.id = f.schedule_id
  LEFT JOIN users hb ON hb.id = f.handled_by`;

const feedbackToApi = (r) => ({
  id: r.id, created_at: r.created_at, rating: r.rating, therapist_rating: r.therapist_rating,
  kritik: r.kritik, saran: r.saran, contact_ok: !!r.contact_ok, status: r.status, follow_note: r.follow_note,
  handled_by_name: r.handled_by_name || '', handled_at: r.handled_at,
  customer: { id: r.customer_id, name: r.customer_name, rm_no: r.customer_rm, phone: r.customer_phone },
  therapist: r.user_id ? { id: r.user_id, name: r.therapist_name } : null,
  schedule: r.schedule_id ? { id: r.schedule_id, day: r.schedule_day, start_time: r.schedule_time } : null,
});

export function listFeedback({ status, page = 1, low = false } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('f.status = ?'); args.push(status); }
  if (low) where.push('(f.rating <= 2 OR f.therapist_rating <= 2)');
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM feedback f ${w}`).get(...args).n;
  const rows = db.prepare(`${FEEDBACK_SELECT} ${w} ORDER BY f.id DESC LIMIT ? OFFSET ?`).all(...args, FEEDBACK_PAGE_SIZE, (page - 1) * FEEDBACK_PAGE_SIZE);
  const counts = { baru: 0, ditindaklanjuti: 0, selesai: 0 };
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM feedback GROUP BY status').all()) counts[r.status] = r.n;
  const avg = db.prepare('SELECT ROUND(AVG(rating), 2) AS a, COUNT(*) AS n FROM feedback').get();
  return { items: rows.map(feedbackToApi), total, page, pageSize: FEEDBACK_PAGE_SIZE, counts, average: avg.a ?? null, count_all: avg.n };
}

export function updateFeedback(id, body, actor, ip = '') {
  return tx(() => {
    const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, 'Kritik & saran tidak ditemukan');
    const status = body.status === undefined ? row.status : String(body.status);
    if (!FEEDBACK_STATUSES.includes(status)) throw new HttpError(400, 'Status harus baru, ditindaklanjuti, atau selesai');
    const note = body.follow_note === undefined ? row.follow_note : textField(body.follow_note, 'Catatan tindak lanjut');
    if (status === 'selesai' && !note) throw new HttpError(400, 'Isi catatan tindak lanjut sebelum menandai selesai', 'FORM_INVALID');
    db.prepare('UPDATE feedback SET status = ?, follow_note = ?, handled_by = ?, handled_at = ? WHERE id = ?').run(status, note, actor?.id ?? null, nowIso(), row.id);
    logAudit({ actor, action: 'feedback.update', targetType: 'feedback', targetId: row.id, detail: { from: row.status, to: status }, ip });
    return feedbackToApi(db.prepare(`${FEEDBACK_SELECT} WHERE f.id = ?`).get(row.id));
  });
}
