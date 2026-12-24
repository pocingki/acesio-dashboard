// Kritik & Saran customer (tanpa login), diisi lewat link unik /f/<token>.
// Link dikirim bersama PESAN KONFIRMASI JADWAL ke WhatsApp customer (lewat WA-AMN) saat jadwal untuk Calon Customer
// dibuat: Calon Customer = pengajuan dari WhatsApp yang sudah bayar DP dan setuju S&K. Pesan hanya dikirim gratis,
// dalam 24 jam sejak pesan terakhir customer; lewat dari itu WA-AMN menolak (WINDOW_CLOSED) dan admin diminta
// menghubungi customer manual. Teks pesan diatur di Pengaturan WA-AMN (Agen CRM).
// Form bisa langsung diisi dan menilai pelayanan booking/admin (nama terapis tidak disebut).
// Token hanya disimpan sebagai hash SHA-256; link berlaku terbatas dan hanya bisa diisi sekali.
// Modul ini tidak mengimpor schedules.js (schedules.js yang memakai status dari sini), jadi tidak ada impor melingkar.
import crypto from 'node:crypto';
import { db, tx } from './db.js';
import { HttpError } from './util.js';
import { logAudit } from './audit.js';
import { notifyStaff, NOTIFICATION_TYPES as NT } from './notifications.js';
import { formSendReady, enqueueFormMessage } from './integration.js';

export const FORM_KINDS = Object.freeze(['feedback']);
export const LINK_DAYS = Object.freeze({ feedback: 30 });
export const FEEDBACK_STATUSES = Object.freeze(['baru', 'ditindaklanjuti', 'selesai']);
export const FEEDBACK_PAGE_SIZE = 50;
export const TEXT_MAX = 2000;
export const FREE_WINDOW_MS = 23.5 * 3_600_000; // sama dengan WA-AMN: margin 30 menit dari batas 24 jam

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

// ---------- status untuk jadwal (dipakai schedules.js) ----------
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
const serviceNames = (scheduleId) => db.prepare(`SELECT sv.name FROM schedule_services ss JOIN services sv ON sv.id = ss.service_id
  WHERE ss.schedule_id = ? ORDER BY sv.position`).all(Number(scheduleId)).map((r) => r.name);

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const longDay = (ymd) => {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(y, m - 1, d)));
};

/** Contoh teks konfirmasi untuk link manual (teks asli yang dikirim otomatis diatur di Pengaturan WA-AMN). */
export function formMessage({ name, day, startTime, url }) {
  const nama = firstName(name) || 'Kak';
  return `Halo Kak ${nama}, jadwal terapi Kakak sudah dibuat: ${longDay(day)} pukul ${String(startTime).replace(':', '.')} WIB.\n`
    + `Mohon datang 10 menit lebih awal agar durasi terapi tidak berkurang.\n\nKami juga ingin mendengar kritik & saran Kakak: ${url}\n\nTerima kasih.`;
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

function insertLink({ s, actor, auto }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const created = new Date();
  const expires = new Date(created.getTime() + LINK_DAYS.feedback * 86_400_000);
  db.prepare("DELETE FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' AND used_at = ''").run(s.id);
  const info = db.prepare(`INSERT INTO customer_form_links (token_hash, kind, schedule_id, customer_id, created_by, created_at, expires_at, auto)
    VALUES (?, 'feedback', ?, ?, ?, ?, ?, ?)`).run(hashToken(token), s.id, s.customer_id, actor?.id ?? null, created.toISOString(), expires.toISOString(), auto ? 1 : 0);
  return { id: Number(info.lastInsertRowid), token, expires };
}

// Pesan konfirmasi jadwal + link Kritik & Saran. Teks disusun WA-AMN dari Pengaturan (kind scheduleConfirm).
function queueConfirm({ s, link, url }) {
  const vars = { nama: firstName(s.customer_name) || '', tanggal: s.day, jam: s.start_time, layanan: serviceNames(s.id).join(', '), link: url };
  return enqueueFormMessage({ linkId: link.id, customerId: s.customer_id, name: s.customer_name, phone: s.customer_phone, day: s.day, kind: 'scheduleConfirm', vars });
}

// Link baru untuk satu jadwal (link lama yang belum dipakai dicabut). send = true: dikirim ulang ke WhatsApp
// sebagai pesan konfirmasi jadwal (hanya berhasil bila customer masih dalam jendela 24 jam). Token mentah
// hanya dikembalikan di sini dan tidak disimpan.
export function createFormLink({ scheduleId, kind = 'feedback', actor, ip = '', baseUrl, send = false }) {
  if (!FORM_KINDS.includes(kind)) throw new HttpError(400, 'Jenis form harus feedback');
  return tx(() => {
    const s = scheduleBasics(scheduleId);
    if (!s) throw new HttpError(404, 'Jadwal tidak ditemukan');
    if (s.status === 'batal') throw new HttpError(409, 'Jadwal ini sudah dibatalkan', 'SCHEDULE_STATE');
    if (db.prepare('SELECT 1 FROM feedback WHERE schedule_id = ?').get(s.id)) {
      throw new HttpError(409, 'Customer sudah mengisi kritik & saran untuk jadwal ini', 'FORM_DONE');
    }
    if (send) {
      const info = autoSendInfo();
      if (!info.ready) throw new HttpError(409, info.reason, 'SEND_NOT_READY');
    }
    const base = send ? publicUrl() : String(baseUrl || '').replace(/\/+$/, '');
    const link = insertLink({ s, actor, auto: false });
    const url = `${base}/f/${link.token}`;
    if (send) queueConfirm({ s, link, url });
    logAudit({ actor, action: 'form.link_create', targetType: 'schedule', targetId: s.id, detail: { kind: 'feedback', send }, ip });
    return {
      kind: 'feedback', url, expires_at: link.expires.toISOString(), sent: send,
      phone: s.customer_phone || '',
      message: formMessage({ name: s.customer_name, day: s.day, startTime: s.start_time, url }),
    };
  });
}

// Pengajuan WA (Calon Customer) yang dijadwalkan lewat jadwal ini, atau null.
function candidateFor(s) {
  return db.prepare(`SELECT id, schedule_id, raw_data FROM incoming_leads
    WHERE customer_id = ? AND status = 'accepted' AND (schedule_id = ? OR schedule_id IS NULL) ORDER BY id DESC LIMIT 1`).get(s.customer_id, s.id);
}

/**
 * Konfirmasi jadwal untuk Calon Customer. Dipanggil DI DALAM transaksi (jadwal dibuat / pengajuan diterima dengan
 * jadwal). Tidak pernah melempar: gagal mengirim tidak boleh menggagalkan jadwal. Sekali per pengajuan.
 * Pengajuan yang diterima tanpa jadwal dihubungkan ke jadwal pertama customer itu.
 * -> { queued } | { skipped: alasan } | null (bukan Calon Customer)
 */
export function confirmSchedule(scheduleId) {
  try {
    const s = scheduleBasics(scheduleId);
    if (!s || s.status === 'batal') return null;
    const lead = candidateFor(s);
    if (!lead) return null;
    if (lead.schedule_id == null) db.prepare('UPDATE incoming_leads SET schedule_id = ? WHERE id = ? AND schedule_id IS NULL').run(s.id, lead.id);
    if (db.prepare("SELECT 1 FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' AND (send_status != '' OR used_at != '')").get(s.id)) return { skipped: 'sudah' };
    if (!s.customer_phone) return { skipped: 'Customer belum punya nomor WhatsApp' };
    const ready = autoSendInfo();
    if (!ready.ready) return { skipped: ready.reason };
    const link = insertLink({ s, actor: null, auto: true });
    const id = queueConfirm({ s, link, url: `${publicUrl()}/f/${link.token}` });
    return id ? { queued: true } : { skipped: 'Gagal mengantre pesan' };
  } catch (err) {
    console.error(`[${new Date().toISOString()}] form: gagal mengantre konfirmasi jadwal`, err);
    return null;
  }
}

/** Data WhatsApp dari pengajuan (raw_data): DP, S&K, dan sisa jendela kirim gratis. */
export function waInfo(rawJson, at = Date.now()) {
  let d = {};
  try { d = JSON.parse(rawJson || '{}') || {}; } catch { d = {}; }
  const iso = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : '');
  const last = iso(d.last_customer_at);
  const freeUntil = last ? new Date(Date.parse(last) + FREE_WINDOW_MS).toISOString() : '';
  return {
    booking_id: typeof d.booking_id === 'string' ? d.booking_id.slice(0, 100) : '',
    dp_paid_at: iso(d.dp_paid_at),
    terms: d.terms_text ? {
      version: Number(d.terms_version) || 1, at: iso(d.terms_at),
      text: String(d.terms_text).slice(0, 1000), summary: String(d.terms_summary || '').slice(0, 500),
    } : null,
    last_customer_at: last,
    free_until: freeUntil,
    free_left_ms: freeUntil ? Math.max(0, Date.parse(freeUntil) - at) : 0,
  };
}

// Status link terbaru untuk satu jadwal (detail jadwal).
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
  const feedback = db.prepare("SELECT * FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' ORDER BY id DESC LIMIT 1").get(Number(scheduleId));
  const lead = db.prepare("SELECT id FROM incoming_leads WHERE customer_id = ? AND schedule_id = ? AND status = 'accepted' LIMIT 1").get(Number(customerId), Number(scheduleId));
  return { feedback: linkStatus(feedback), candidate: !!lead, auto: autoSendInfo() };
}

// Daftar pesan konfirmasi + link (menu Status Pesan). stage: antre | terkirim | gagal | dibuka | diisi | kedaluwarsa
export function listFormLinks({ stage, page = 1 } = {}) {
  const where = ["l.kind = 'feedback'"];
  const args = [];
  const now = new Date().toISOString();
  if (stage === 'diisi') where.push("l.used_at != ''");
  else if (stage === 'kedaluwarsa') { where.push("l.used_at = '' AND l.expires_at <= ?"); args.push(now); }
  else if (stage === 'dibuka') { where.push("l.used_at = '' AND l.opened_at != '' AND l.expires_at > ?"); args.push(now); }
  else if (stage) { where.push("l.used_at = '' AND l.opened_at = '' AND l.expires_at > ? AND l.send_status = ?"); args.push(now, stage); }
  const w = `WHERE ${where.join(' AND ')}`;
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
  const link = db.prepare("SELECT * FROM customer_form_links WHERE token_hash = ? AND kind = 'feedback'").get(hashToken(token));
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
  return {
    kind: 'feedback',
    first_name: firstName(s.customer_name),
    day: s.day,
    day_label: longDay(s.day),
    start_time: s.start_time,
    expires_at: link.expires_at,
  };
}

export function submitForm(token, body) {
  return tx(() => {
    const { link, s } = liveLink(token);
    const at = nowIso();
    if (db.prepare('SELECT 1 FROM feedback WHERE schedule_id = ?').get(s.id)) throw new HttpError(410, 'Form ini sudah diisi. Terima kasih.', 'FORM_USED');
    const r = rating(body.rating, 'Kepuasan keseluruhan');
    const ar = rating(body.admin_rating, 'Pelayanan admin', { optional: true });
    const kritik = textField(body.kritik, 'Kritik');
    const saran = textField(body.saran, 'Saran');
    const info = db.prepare(`INSERT INTO feedback (customer_id, schedule_id, user_id, rating, admin_rating, kritik, saran, contact_ok, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.customer_id, s.id, s.user_id, r, ar, kritik, saran, body.contact_ok === true ? 1 : 0, at);
    const low = r <= 2 || (ar != null && ar <= 2);
    notifyStaff({
      type: NT.kritik_baru,
      title: low ? 'Kritik & saran: nilai rendah, segera tindak lanjuti' : 'Kritik & saran baru',
      body: `${s.customer_name} · kepuasan ${r}/5${kritik ? ' · ada kritik' : ''}`,
    });
    db.prepare('UPDATE customer_form_links SET used_at = ? WHERE id = ?').run(at, link.id);
    return { ok: true, kind: 'feedback', id: Number(info.lastInsertRowid) };
  });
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
  id: r.id, created_at: r.created_at, rating: r.rating, admin_rating: r.admin_rating ?? null, therapist_rating: r.therapist_rating,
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
  if (low) where.push('(f.rating <= 2 OR f.admin_rating <= 2 OR f.therapist_rating <= 2)');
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
