// Konfirmasi jadwal + penilaian lewat chat untuk Calon Customer (pengajuan WhatsApp yang sudah bayar DP dan setuju S&K).
// Saat jadwalnya dibuat, Acesio mengantre pesan ke WA-AMN (kind scheduleConfirm, vars.ref = id jadwal). WA-AMN
// mengirim konfirmasi + daftar pilihan "Beri nilai" (1-5), lalu menanyakan kritik & saran, dan mengirim hasilnya
// kembali ke POST /api/bot/feedback (receiveChatFeedback). Tidak ada link/halaman form lagi.
// Pesan hanya dikirim gratis, dalam 24 jam sejak pesan terakhir customer; lewat dari itu WA-AMN menolak
// (WINDOW_CLOSED) dan staf diminta menghubungi customer manual. Teks diatur di Pengaturan WA-AMN (Agen CRM).
// Status pesan per jadwal disimpan di customer_form_links (kind 'feedback'); token_hash hanya pengenal acak.
// Modul ini tidak mengimpor schedules.js (schedules.js yang memakai status dari sini), jadi tidak ada impor melingkar.
import crypto from 'node:crypto';
import { db, tx } from './db.js';
import { HttpError, normalizePhone } from './util.js';
import { logAudit } from './audit.js';
import { notifyStaff, NOTIFICATION_TYPES as NT } from './notifications.js';
import { formSendReady, enqueueFormMessage } from './integration.js';

export const FEEDBACK_STATUSES = Object.freeze(['baru', 'ditindaklanjuti', 'selesai']);
export const FEEDBACK_PAGE_SIZE = 50;
export const TEXT_MAX = 2000;
export const FREE_WINDOW_MS = 23.5 * 3_600_000; // sama dengan WA-AMN: margin 30 menit dari batas 24 jam
export const MESSAGE_STAGES = Object.freeze(['antre', 'terkirim', 'gagal', 'dilewati', 'dinilai']);

// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const cleanText = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(CTRL, '')
  .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const nowIso = () => new Date().toISOString();

function textField(v, label, max = TEXT_MAX) {
  const s = cleanText(v);
  if (s.length > max) throw new HttpError(400, `${label} maksimal ${max} karakter`, 'FORM_INVALID');
  return s;
}

// ---------- status untuk jadwal (dipakai schedules.js) ----------
// Map schedule_id -> waktu penilaian masuk.
export function feedbackMap(scheduleIds) {
  const ids = [...new Set(scheduleIds.map(Number))].filter((n) => n > 0);
  const out = new Map();
  if (!ids.length) return out;
  const rows = db.prepare(`SELECT schedule_id, MAX(created_at) AS at FROM feedback
    WHERE schedule_id IN (${ids.map(() => '?').join(',')}) GROUP BY schedule_id`).all(...ids);
  for (const r of rows) out.set(r.schedule_id, r.at);
  return out;
}

function scheduleBasics(id) {
  return db.prepare(`SELECT s.id, s.day, s.start_time, s.status, s.user_id, s.customer_id, c.name AS customer_name, c.phone AS customer_phone
    FROM schedules s JOIN customers c ON c.id = s.customer_id WHERE s.id = ?`).get(Number(id));
}
const serviceNames = (scheduleId) => db.prepare(`SELECT sv.name FROM schedule_services ss JOIN services sv ON sv.id = ss.service_id
  WHERE ss.schedule_id = ? ORDER BY sv.position`).all(Number(scheduleId)).map((r) => r.name);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

/** Status kirim otomatis untuk dashboard: { ready, reason }. */
export function autoSendInfo() {
  return formSendReady();
}

// Catatan pesan untuk satu jadwal (pesan lama yang belum dinilai diganti).
function insertRecord({ s, actor, auto }) {
  const created = new Date();
  db.prepare("DELETE FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' AND used_at = ''").run(s.id);
  const info = db.prepare(`INSERT INTO customer_form_links (token_hash, kind, schedule_id, customer_id, created_by, created_at, expires_at, auto)
    VALUES (?, 'feedback', ?, ?, ?, ?, ?, ?)`).run(crypto.randomBytes(24).toString('hex'), s.id, s.customer_id, actor?.id ?? null,
    created.toISOString(), new Date(created.getTime() + 30 * 86_400_000).toISOString(), auto ? 1 : 0);
  return { id: Number(info.lastInsertRowid) };
}

function queueConfirm({ s, rec }) {
  const vars = { nama: firstName(s.customer_name) || '', tanggal: s.day, jam: s.start_time, layanan: serviceNames(s.id).join(', '), ref: String(s.id) };
  return enqueueFormMessage({ linkId: rec.id, customerId: s.customer_id, name: s.customer_name, phone: s.customer_phone, day: s.day, kind: 'scheduleConfirm', vars });
}

/** Kirim ulang konfirmasi jadwal + penilaian (tombol di detail jadwal). Berhasil hanya bila customer masih dalam 24 jam. */
export function resendConfirm({ scheduleId, actor, ip = '' }) {
  return tx(() => {
    const s = scheduleBasics(scheduleId);
    if (!s) throw new HttpError(404, 'Jadwal tidak ditemukan');
    if (s.status === 'batal') throw new HttpError(409, 'Jadwal ini sudah dibatalkan', 'SCHEDULE_STATE');
    if (db.prepare('SELECT 1 FROM feedback WHERE schedule_id = ?').get(s.id)) throw new HttpError(409, 'Customer sudah memberi nilai untuk jadwal ini', 'FORM_DONE');
    if (!s.customer_phone) throw new HttpError(409, 'Customer belum punya nomor WhatsApp', 'SEND_NOT_READY');
    const info = autoSendInfo();
    if (!info.ready) throw new HttpError(409, info.reason, 'SEND_NOT_READY');
    const rec = insertRecord({ s, actor, auto: false });
    queueConfirm({ s, rec });
    logAudit({ actor, action: 'form.confirm_resend', targetType: 'schedule', targetId: s.id, detail: {}, ip });
    return { ok: true, sent: true };
  });
}

// Pengajuan WA (Calon Customer) yang dijadwalkan lewat jadwal ini, atau null.
function candidateFor(s) {
  return db.prepare(`SELECT id, schedule_id FROM incoming_leads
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
    const rec = insertRecord({ s, actor: null, auto: true });
    const id = queueConfirm({ s, rec });
    return id ? { queued: true } : { skipped: 'Gagal mengantre pesan' };
  } catch (err) {
    console.error(`[${new Date().toISOString()}] form: gagal mengantre konfirmasi jadwal`, err);
    return null;
  }
}

/**
 * Penilaian lewat chat dari WA-AMN: { schedule_id, phone, rating 1-5, text?, at? }.
 * Nomor wajib sama dengan nomor customer jadwal itu. Sekali per jadwal; kiriman ulang -> replayed.
 */
export function receiveChatFeedback(body) {
  const b = body && typeof body === 'object' ? body : {};
  const sid = Number(b.schedule_id);
  if (!Number.isInteger(sid) || sid < 1) throw new HttpError(400, 'schedule_id wajib berupa angka', 'FORM_INVALID');
  const rating = Number(b.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, 'rating harus 1 sampai 5', 'FORM_INVALID');
  const text = textField(b.text, 'Kritik & saran');
  return tx(() => {
    const s = scheduleBasics(sid);
    if (!s) throw new HttpError(404, 'Jadwal tidak ditemukan');
    const phone = normalizePhone(b.phone);
    if (!phone || phone !== normalizePhone(s.customer_phone)) throw new HttpError(403, 'Nomor tidak cocok dengan customer jadwal ini', 'PHONE_MISMATCH');
    const prev = db.prepare('SELECT id FROM feedback WHERE schedule_id = ?').get(s.id);
    if (prev) return { ok: true, id: prev.id, replayed: true };
    const at = Number.isNaN(Date.parse(b.at)) ? nowIso() : new Date(b.at).toISOString();
    const info = db.prepare(`INSERT INTO feedback (customer_id, schedule_id, user_id, rating, kritik, saran, contact_ok, created_at)
      VALUES (?, ?, ?, ?, ?, '', 0, ?)`).run(s.customer_id, s.id, s.user_id, rating, text, at);
    db.prepare("UPDATE customer_form_links SET used_at = ? WHERE schedule_id = ? AND kind = 'feedback' AND used_at = ''").run(at, s.id);
    notifyStaff({
      type: NT.kritik_baru,
      title: rating <= 2 ? 'Penilaian rendah dari customer' : 'Penilaian baru dari customer',
      body: `${s.customer_name} · nilai ${rating}/5${text ? ' · ada kritik/saran' : ''}`,
    });
    return { ok: true, id: Number(info.lastInsertRowid) };
  });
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

// Status pesan terbaru untuk satu jadwal (detail jadwal).
function msgStatus(row) {
  if (!row) return null;
  return {
    id: row.id, stage: row.used_at ? 'dinilai' : (row.send_status || 'antre'), auto: !!row.auto, created_at: row.created_at,
    send_status: row.send_status, send_via: row.send_via, send_error: row.send_error, sent_at: row.sent_at, used_at: row.used_at,
  };
}

export function formLinksFor(scheduleId, customerId) {
  const feedback = db.prepare("SELECT * FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' ORDER BY id DESC LIMIT 1").get(Number(scheduleId));
  const lead = db.prepare("SELECT id FROM incoming_leads WHERE customer_id = ? AND schedule_id = ? AND status = 'accepted' LIMIT 1").get(Number(customerId), Number(scheduleId));
  return { feedback: msgStatus(feedback), candidate: !!lead, auto: autoSendInfo() };
}

// Daftar pesan konfirmasi (menu Status Pesan). stage: antre | terkirim | gagal | dilewati | dinilai
export function listFormLinks({ stage, page = 1 } = {}) {
  const where = ["l.kind = 'feedback'"];
  const args = [];
  if (stage === 'dinilai') where.push("l.used_at != ''");
  else if (stage) { where.push("l.used_at = '' AND l.send_status = ?"); args.push(stage); }
  const w = `WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM customer_form_links l ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT l.*, c.name AS customer_name, c.rm_no AS customer_rm, c.phone AS customer_phone, s.day, s.start_time
    FROM customer_form_links l JOIN customers c ON c.id = l.customer_id LEFT JOIN schedules s ON s.id = l.schedule_id
    ${w} ORDER BY l.id DESC LIMIT ? OFFSET ?`).all(...args, FEEDBACK_PAGE_SIZE, (page - 1) * FEEDBACK_PAGE_SIZE);
  return {
    items: rows.map((r) => ({
      ...msgStatus(r), schedule: { id: r.schedule_id, day: r.day, start_time: r.start_time },
      customer: { id: r.customer_id, name: r.customer_name, rm_no: r.customer_rm, phone: r.customer_phone },
    })),
    total, page, pageSize: FEEDBACK_PAGE_SIZE, auto: autoSendInfo(),
  };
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
  if (low) where.push('f.rating <= 2');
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
