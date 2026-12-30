// Permohonan customer dari WA-AMN. Bot hanya menaruh baris pending.
// Customer baru dibuat saat staf menerima, atau dihubungkan ke customer yang nomornya sudah ada.
import { db, tx } from './db.js';
import { HttpError, normalizePhone, cleanName } from './util.js';
import { cleanCustomer, insertCustomer, findByRm, nextRmNo, parseGender, parseBirthDate, MEDICAL_NOTE_MAX, PHONE_MATCH, phoneMatchArgs } from './customers.js';
import { createSchedule } from './schedules.js';
import { notifyStaff } from './notifications.js';
import { bookingOf, workerBusy, bookingConfig } from './booking.js';
import { confirmSchedule, waInfo } from './customer-forms.js';
import { hasTerms, recordConsent, linkConsent, consentForLead } from './terms-consent.js';

const nowIso = () => new Date().toISOString();
const clip = (v, max) => String(v ?? '').trim().slice(0, max);


// Data rinci dari formulir WhatsApp. Nilai yang tidak valid dibuang satu per satu (tidak menggagalkan terima).
const FORM_TEXT = { occupation: 100, domicile: 150, month: 40 };
function formExtras(rawJson) {
  let d = {};
  try { d = JSON.parse(rawJson || '{}') || {}; } catch { d = {}; }
  const out = {};
  const g = parseGender(d.gender);
  if (g) out.gender = g;
  const b = parseBirthDate(d.birth_date);
  if (b) out.birth_date = b;
  for (const [k, max] of Object.entries(FORM_TEXT)) {
    const v = clip(d[k], max);
    if (v) out[k] = v;
  }
  return out;
}

export function receiveIncoming(body) {
  const name = cleanName(body?.name);
  if (!name) throw new HttpError(400, 'Nama customer wajib diisi');
  const phoneRaw = String(body?.phone ?? '').trim();
  const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
  if (phoneRaw && !phone) throw new HttpError(400, 'Nomor WhatsApp tidak valid');
  const waLeadId = clip(body?.wa_lead_id, 100);
  // Satu lead WhatsApp bisa booking berkali-kali: tiap booking punya booking_id sendiri (S&K disetujui per booking).
  const bookingId = clip(body?.data?.booking_id, 100);
  const data = body?.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : {};
  if (bookingId) {
    const existing = db.prepare(`SELECT id FROM incoming_leads WHERE json_extract(raw_data, '$.booking_id') = ?
      AND status IN ('pending', 'accepted') ORDER BY id DESC LIMIT 1`).get(bookingId);
    if (existing) return { ok: true, id: Number(existing.id), replayed: true, message: 'Booking ini sudah ada di Acesio' };
  } else if (waLeadId) {
    const existing = db.prepare(`
      SELECT id FROM incoming_leads
      WHERE wa_lead_id = ? AND status IN ('pending', 'accepted')
      ORDER BY id DESC LIMIT 1`).get(waLeadId);
    if (existing) {
      return { ok: true, id: Number(existing.id), replayed: true, message: 'Permohonan ini sudah ada di Acesio' };
    }
  }
  // Booking layanan wajib disertai persetujuan S&K customer (dicatat sebagai bukti, lihat terms-consent.js).
  if (bookingId && !hasTerms(data)) throw new HttpError(400, 'Booking wajib disertai persetujuan S&K customer (terms_text dan terms_at)', 'TERMS_REQUIRED');
  return tx(() => insertIncoming({ body, name, phone, waLeadId, bookingId, data }));
}

function insertIncoming({ body, name, phone, waLeadId, bookingId, data }) {
  const info = db.prepare(`
    INSERT INTO incoming_leads (wa_lead_id, name, phone, platform, keyword, note, raw_data, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`).run(
    waLeadId,
    name,
    phone || '',
    clip(body?.platform || 'WhatsApp', 50) || 'WhatsApp',
    clip(body?.keyword, 100),
    clip(body?.note, 1000),
    JSON.stringify(data),
    nowIso(),
  );
  const leadId = Number(info.lastInsertRowid);
  if (hasTerms(data)) recordConsent(leadId, data, { name, phone });
  const bk = bookingOf(JSON.stringify(data));
  notifyStaff({
    type: 'pengajuan_baru',
    title: bookingId ? 'Calon Customer baru: sudah bayar DP, perlu dijadwalkan' : undefined,
    body: [name, phone || null, bk.day ? `${bk.day}${bk.time ? ` ${bk.time}` : ''}` : null].filter(Boolean).join(' · '),
  });
  return { ok: true, id: leadId, replayed: false, message: 'Permohonan customer baru berhasil diterima di Acesio' };
}

// Catatan dari WhatsApp untuk kolom Catatan customer: kolom tambahan formulir booking (mis. Keluhan)
// + catatan WA-AMN (keluhan, follow-up, pesan awal). Nomor yang diketik di formulir diabaikan (nomor chat dipakai).
const KNOWN = new Set(['name', 'phone', 'gender', 'birth_date', 'occupation', 'domicile', 'month', 'reference', 'referensi', 'platform', 'keyword']);
export function waNote(row) {
  let d = {};
  try { d = JSON.parse(row?.raw_data || '{}') || {}; } catch { d = {}; }
  const extra = Object.entries(d)
    .filter(([k, v]) => typeof v === 'string' && v.trim() && !KNOWN.has(k) && !/^(terms_|booking_)|_at$|whats ?app|telepon|phone|no\.? ?hp/i.test(k))
    .slice(0, 8)
    .map(([k, v]) => `${k.charAt(0).toUpperCase()}${k.slice(1).replace(/_/g, ' ')}: ${clip(v, 300)}`);
  return [...extra, clip(row?.note, 1000)].filter(Boolean).join('\n').slice(0, 1500);
}

// SOP: jadwal dibuat setelah DP. Lewat batas ini tanpa jadwal -> tanda merah di antrean + notifikasi staf (sekali).
export const SCHEDULE_LATE_MS = 60 * 60_000;
const lateOf = (wa, at) => {
  const paid = wa.dp_paid_at ? Date.parse(wa.dp_paid_at) : NaN;
  return Number.isFinite(paid) && at - paid >= SCHEDULE_LATE_MS ? at - paid : 0;
};

export function listPending(limit = 50, at = Date.now()) {
  return db.prepare(`
    SELECT id, wa_lead_id, name, phone, platform, keyword, note, created_at, raw_data
    FROM incoming_leads WHERE status = 'pending' ORDER BY id LIMIT ?`).all(limit)
    .map(({ raw_data, ...r }) => {
      const wa = { ...waInfo(raw_data, at), consent: consentForLead(r.id) };
      return { ...r, wa_note: waNote({ raw_data, note: r.note }), booking: bookingOf(raw_data), wa: { ...wa, schedule_late_ms: lateOf(wa, at) } };
    });
}

/**
 * Pengajuan yang sudah bayar DP lebih dari SCHEDULE_LATE_MS tetapi belum punya jadwal (masih di antrean, atau diterima
 * tanpa jadwal): notifikasi ke admin & supervisor, sekali per pengajuan. Dipanggil berkala. Mengembalikan jumlah.
 */
export function checkLateSchedules(at = Date.now()) {
  let n = 0;
  const rows = db.prepare(`SELECT id, name, raw_data FROM incoming_leads
    WHERE late_notified_at = '' AND (status = 'pending' OR (status = 'accepted' AND schedule_id IS NULL)) ORDER BY id LIMIT 200`).all();
  for (const r of rows) {
    const wa = waInfo(r.raw_data, at);
    const late = lateOf(wa, at);
    if (!late) continue;
    const hours = Math.floor(late / 3_600_000);
    const free = wa.free_left_ms > 0 ? `pesan konfirmasi gratis tersisa ${Math.max(1, Math.round(wa.free_left_ms / 3_600_000))} jam` : 'lewat 24 jam: konfirmasi harus manual';
    db.prepare("UPDATE incoming_leads SET late_notified_at = ? WHERE id = ? AND late_notified_at = ''").run(new Date(at).toISOString(), r.id);
    notifyStaff({ type: 'jadwal_terlambat', body: `${r.name || 'Customer'} sudah bayar DP ${hours >= 1 ? `${hours} jam` : '1 jam'} lalu, jadwal belum dibuat · ${free}` });
    n += 1;
  }
  return n;
}

let lateTimer = null;
export function startLateCheck(ms = Number(process.env.LATE_CHECK_MS) || 60_000) {
  if (lateTimer) return;
  const run = () => { try { checkLateSchedules(); } catch (err) { console.error('[jadwal-terlambat] gagal memeriksa', err?.message || err); } };
  lateTimer = setInterval(run, ms);
  lateTimer.unref();
  setTimeout(run, Math.min(ms, 5000)).unref();
}
export function stopLateCheck() { clearInterval(lateTimer); lateTimer = null; }

function takePending(id) {
  const row = db.prepare('SELECT * FROM incoming_leads WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Permohonan tidak ditemukan');
  if (row.status !== 'pending') throw new HttpError(409, 'Permohonan ini sudah diproses');
  return row;
}

export function acceptIncoming(id, user, rawRm = '', sched = null, ip = '') {
  return tx(() => {
    const row = takePending(id);
    let customerId = null;
    let rm = '';
    let linked = false;
    if (row.phone) {
      // Cocokkan ke nomor utama atau nomor tambahan; nomor utama didahulukan.
      const found = db.prepare(`SELECT id, rm_no FROM customers WHERE ${PHONE_MATCH} ORDER BY (phone = ?) DESC, id LIMIT 1`).get(...phoneMatchArgs(row.phone), row.phone);
      if (found) {
        customerId = found.id;
        rm = found.rm_no || '';
        linked = true;
        // Customer lama: hanya kolom yang masih kosong yang diisi; data yang sudah ada tidak ditimpa.
        const have = db.prepare('SELECT gender, birth_date, occupation, domicile, month, note FROM customers WHERE id = ?').get(found.id) || {};
        const extra = formExtras(row.raw_data);
        for (const [k, v] of Object.entries(extra)) {
          if (!String(have[k] ?? '').trim()) db.prepare(`UPDATE customers SET ${k} = ? WHERE id = ?`).run(v, found.id);
        }
        // Catatan lama tidak ditimpa: catatan booking WhatsApp ditambahkan di bawahnya (bertanggal).
        const wn = waNote(row);
        const oldNote = String(have.note || '').trim();
        if (wn && !oldNote.includes(wn)) {
          const stamp = `[WhatsApp ${new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10).split('-').reverse().join('/')}]`; // tanggal WIB
          const next = oldNote ? `${oldNote}\n\n${stamp}\n${wn}` : wn;
          db.prepare('UPDATE customers SET note = ? WHERE id = ?').run(next.slice(0, MEDICAL_NOTE_MAX), found.id);
        }
      }
    }
    if (!customerId) {
      const wanted = clip(rawRm, 40);
      const { value, warnings } = cleanCustomer({
        rm_no: wanted || nextRmNo(),
        name: row.name,
        phone: row.phone,
        reference: row.platform || 'WhatsApp',
        note: waNote(row),
        ...formExtras(row.raw_data),
      });
      if (warnings.length) throw new HttpError(400, warnings[0]);
      if (findByRm(value.rm_no)) throw new HttpError(409, 'No RM sudah terdaftar');
      customerId = insertCustomer(value, 'baru');
      rm = value.rm_no;
    }
    // Jadwal: bila petugas/tanggal/jam/layanan diisi, semuanya wajib dan jadwal dibuat dalam transaksi yang sama.
    // Gagal (mis. jam sudah lewat) -> customer juga tidak dibuat dan pengajuan tetap pending.
    let scheduleId = null;
    let schedule = null;
    // Booking layanan (jadwal) dari WhatsApp hanya boleh dibuat bila customer sudah menyetujui S&K.
    if (sched && !consentForLead(id)) throw new HttpError(409, 'Customer belum menyetujui S&K, jadi jadwal belum bisa dibuat. Minta customer menyetujui S&K lewat WhatsApp dulu.', 'TERMS_REQUIRED');
    if (sched) {
      const s = createScheduleFor(customerId, sched, user, ip);
      scheduleId = s.id;
      schedule = { id: s.id, day: s.day, start_time: s.start_time, worker: s.user?.name || '' };
    }
    const changed = db.prepare(`
      UPDATE incoming_leads
      SET status = 'accepted', rm_no = ?, customer_id = ?, schedule_id = ?, processed_at = ?, processed_by = ?
      WHERE id = ? AND status = 'pending'`).run(rm, customerId, scheduleId, nowIso(), user.id, id);
    if (!changed.changes) throw new HttpError(409, 'Permohonan ini sudah diproses');
    linkConsent(id, customerId);
    // Calon Customer langsung dijadwalkan: kirim konfirmasi jadwal (gratis bila masih 24 jam).
    const confirm = scheduleId ? confirmSchedule(scheduleId) : null;
    return { ok: true, id, customer_id: customerId, rm_no: rm, linked, schedule, confirm, wa: waInfo(row.raw_data) };
  });
}

function createScheduleFor(customerId, sched, user, ip) {
  const cfg = bookingConfig();
  const start = String(sched.start_time ?? '').slice(0, 5);
  if (/^\d{2}:\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(String(sched.day ?? '')) && sched.user_id
    && workerBusy(sched.user_id, sched.day, start, sched.end_time || '', cfg.step)) {
    throw new HttpError(409, 'Petugas itu sudah punya jadwal pada jam tersebut. Pilih petugas atau jam lain.');
  }
  return createSchedule({
    user_id: sched.user_id, day: sched.day, start_time: start, end_time: sched.end_time || '',
    note: clip(sched.note || 'Dari pengajuan WhatsApp', 500), service_ids: sched.service_ids, customer_id: customerId,
  }, user, ip);
}

/** Dari isi permintaan terima: null bila tidak ada satu pun kolom jadwal; selain itu objek (validasi di createSchedule). */
export function scheduleFromBody(body) {
  if (!body || typeof body !== 'object') return null;
  const has = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
  if (!['user_id', 'day', 'start_time', 'service_ids'].some((k) => has(body[k]))) return null;
  return { user_id: body.user_id, day: body.day, start_time: body.start_time, end_time: body.end_time, service_ids: body.service_ids, note: body.note };
}

export function rejectIncoming(id, user, reason = '') {
  return tx(() => {
    takePending(id);
    const text = clip(reason, 300);
    const changed = db.prepare(`
      UPDATE incoming_leads
      SET status = 'rejected', rejection_reason = ?, processed_at = ?, processed_by = ?
      WHERE id = ? AND status = 'pending'`).run(text, nowIso(), user.id, id);
    if (!changed.changes) throw new HttpError(409, 'Permohonan ini sudah diproses');
    return { ok: true, id };
  });
}
