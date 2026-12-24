// Konfirmasi jadwal untuk Calon Customer (pengajuan WhatsApp yang sudah bayar DP dan setuju S&K).
// Saat jadwalnya dibuat, Acesio mengantre pesan ke WA-AMN (kind scheduleConfirm, vars.ref = id jadwal) dan WA-AMN
// mengirim konfirmasi jadwal. Penilaian customer ditanyakan dan disimpan di WA-AMN saja (tidak ada di Acesio).
// Pesan hanya dikirim gratis, dalam 24 jam sejak pesan terakhir customer; lewat dari itu WA-AMN menolak
// (WINDOW_CLOSED) dan staf diminta menghubungi customer manual. Teks diatur di Pengaturan WA-AMN (Agen CRM).
// Status pesan per jadwal disimpan di customer_form_links (kind 'feedback' = nama lama kolom; isinya konfirmasi jadwal).
// Modul ini tidak mengimpor schedules.js (schedules.js yang memakai status dari sini), jadi tidak ada impor melingkar.
import crypto from 'node:crypto';
import { db, tx } from './db.js';
import { HttpError } from './util.js';
import { logAudit } from './audit.js';
import { formSendReady, enqueueFormMessage } from './integration.js';

export const FREE_WINDOW_MS = 23.5 * 3_600_000; // sama dengan WA-AMN: margin 30 menit dari batas 24 jam
export const MESSAGE_STAGES = Object.freeze(['antre', 'terkirim', 'gagal', 'dilewati']);

// ---------- konfirmasi jadwal ----------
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

// Catatan pesan untuk satu jadwal (pesan lama yang belum terkirim diganti).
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

/** Kirim ulang konfirmasi jadwal (tombol di detail jadwal). Berhasil hanya bila customer masih dalam 24 jam. */
export function resendConfirm({ scheduleId, actor, ip = '' }) {
  return tx(() => {
    const s = scheduleBasics(scheduleId);
    if (!s) throw new HttpError(404, 'Jadwal tidak ditemukan');
    if (s.status === 'batal') throw new HttpError(409, 'Jadwal ini sudah dibatalkan', 'SCHEDULE_STATE');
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
      text: String(d.terms_text).slice(0, 8000), summary: String(d.terms_summary || '').slice(0, 1500),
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
    id: row.id, stage: row.send_status || 'antre', auto: !!row.auto, created_at: row.created_at,
    send_status: row.send_status, send_via: row.send_via, send_error: row.send_error, sent_at: row.sent_at,
  };
}

export function formLinksFor(scheduleId, customerId) {
  const feedback = db.prepare("SELECT * FROM customer_form_links WHERE schedule_id = ? AND kind = 'feedback' ORDER BY id DESC LIMIT 1").get(Number(scheduleId));
  const lead = db.prepare("SELECT id FROM incoming_leads WHERE customer_id = ? AND schedule_id = ? AND status = 'accepted' LIMIT 1").get(Number(customerId), Number(scheduleId));
  return { feedback: msgStatus(feedback), candidate: !!lead, auto: autoSendInfo() };
}
