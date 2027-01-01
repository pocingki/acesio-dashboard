import { db, tx, activeServiceCount } from './db.js';
import { HttpError, isYmd, likePattern } from './util.js';
import { ymd, now, slotPassed, SLOT_PASSED_MESSAGE, soapDeadlinePassed, soapDeadlineHm, approveUntilHm, approvalOpen, approvalClosedMessage, dotTime } from './clock.js';
import { logAudit } from './audit.js';
import { createNotification, NOTIFICATION_TYPES as NT } from './notifications.js';
import { resolveCustomer, ints } from './routes/helpers.js';
import { createRecords } from './records.js';
import { requestFingerprint, withIdempotency } from './idempotency.js';
import { confirmSchedule, formLinksFor } from './customer-forms.js';
import { assertNotOnLeave } from './leaves.js';

// Logika bisnis jadwal (tanpa HTTP). Dipakai rute staff (Fase 3) dan alur user (Fase 4).
// Isi catatan (note) dan SOAP tidak pernah masuk log audit.

export const SCHEDULE_STATUSES = Object.freeze(['baru', 'berjalan', 'selesai', 'batal']);
export const NOTE_MAX = 500;
export const PAGE_SIZE = 50;
const TIME_RX = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------- validasi ----------
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

function realYmd(v) {
  if (!isYmd(v)) return false;
  const [y, m, d] = String(v).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function readDay(v) {
  const day = String(v ?? '').trim();
  if (!realYmd(day)) throw new HttpError(400, 'Tanggal tidak valid (format TTTT-BB-HH)');
  return day;
}

function readStart(v) {
  const t = String(v ?? '').trim();
  if (!TIME_RX.test(t)) throw new HttpError(400, 'Jam mulai tidak valid (format JJ:MM, 24 jam)');
  return t;
}

function readEnd(v) {
  if (blank(v)) return '';
  const t = String(v).trim();
  if (!TIME_RX.test(t)) throw new HttpError(400, 'Jam selesai tidak valid (format JJ:MM, 24 jam)');
  return t;
}

function readNote(v) {
  const n = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (n.length > NOTE_MAX) throw new HttpError(400, `Catatan maksimal ${NOTE_MAX} karakter`);
  return n;
}

function readServiceIds(v) {
  const max = activeServiceCount();
  const bad = () => new HttpError(400, `Pilih 1–${max} layanan yang berbeda dan valid`);
  if (!Array.isArray(v) || v.length === 0 || v.length > max) throw bad();
  // Hanya angka atau teks angka; true/null/'' dan duplikat ditolak.
  if (!v.every((x) => (typeof x === 'number' && Number.isInteger(x)) || (typeof x === 'string' && /^\d{1,15}$/.test(x.trim())))) throw bad();
  const list = ints(v, max);
  if (!list || list.length !== v.length) throw bad();
  const found = db.prepare(`SELECT COUNT(*) AS n FROM services WHERE active = 1 AND id IN (${list.map(() => '?').join(',')})`).get(...list).n;
  if (found !== list.length) throw bad();
  return list;
}

function readWorker(v) {
  const id = Number(v);
  const u = Number.isInteger(id) && id > 0 && typeof v !== 'boolean'
    ? db.prepare('SELECT id, name, role, active FROM users WHERE id = ?').get(id) : null;
  if (!u || u.role !== 'user' || !u.active) throw new HttpError(400, 'User harus akun aktif dengan peran user');
  return u;
}

const hasCustomerRef = (b) => !blank(b.customer_id) || !blank(b.customer_rm);

// ---------- alur SOAP dan approve ----------
// Alur: Baru --Mulai--> Sedang dijalani (fase melayani: user melayani customer, TANPA hitung mundur)
//       --Selesai melayani (served_at)--> fase soap: user mengisi SOAP (paling lambat jam SOAP_DEADLINE, default 23.00 WIB, pada tanggal jadwal)-->
//       Menunggu approve --admin/supervisor approve (hari itu, atau besoknya sampai APPROVE_UNTIL, default 10.00 WIB)-->
//       Selesai (layanan dan komisi tercatat).
// Bila SOAP tidak diisi sampai batas, jadwal berfase 'lewat': user tidak bisa mengisi lagi dan komisi tidak berlaku,
// kecuali admin/supervisor mengisi atau mengubah SOAP-nya (staffSetSoap).
// "phase" tidak disimpan: dihitung dari status, flow, due_at (= waktu SOAP disimpan) dan jam sekarang, sehingga tidak perlu
// tugas latar belakang dan tetap benar setelah server dimulai ulang. Jadwal berjalan dengan flow = 0 (dimulai sebelum alur ini
// ada, atau SESSION_TIMER=off) memakai alur lama: SOAP disimpan = langsung Selesai (phase null).
export function timerEnabled() {
  return String(process.env.SESSION_TIMER ?? '').trim().toLowerCase() !== 'off';
}

// null bila bukan jadwal berjalan beralur baru; selain itu:
// 'melayani' (sedang melayani, belum menekan Selesai melayani) | 'soap' (sudah selesai melayani, SOAP belum diisi) |
// 'lewat' (belum ada SOAP, batas waktu lewat) | 'menunggu' (SOAP ada, menunggu approve).
export function phaseOf(row, at = now()) {
  if (row.status !== 'berjalan' || !row.flow) return null;
  if (row.due_at) return 'menunggu';
  if (soapDeadlinePassed(row.day, at)) return 'lewat';
  return row.served_at ? 'soap' : 'melayani';
}

// ---------- bentuk API ----------
// Dasar SELECT (dipakai ulang Fase 4): kolom jadwal + nama user, data customer, dan nama pembuat.
export const SCHEDULE_SELECT = `SELECT s.*, u.name AS user_name,
  c.rm_no AS customer_rm, c.name AS customer_name, c.phone AS customer_phone, cb.name AS created_by_name,
  ab.name AS approved_by_name
  FROM schedules s
  JOIN users u ON u.id = s.user_id
  JOIN customers c ON c.id = s.customer_id
  LEFT JOIN users cb ON cb.id = s.created_by
  LEFT JOIN users ab ON ab.id = s.approved_by`;

function servicesOf(ids) {
  const map = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return map;
  const rows = db.prepare(`SELECT ss.schedule_id, sv.id, sv.name FROM schedule_services ss
    JOIN services sv ON sv.id = ss.service_id
    WHERE ss.schedule_id IN (${ids.map(() => '?').join(',')}) ORDER BY sv.position`).all(...ids);
  for (const r of rows) map.get(r.schedule_id).push({ id: r.id, name: r.name });
  return map;
}

// row = baris dari SCHEDULE_SELECT. services boleh diberikan (hasil servicesOf) agar daftar tidak N+1.
export function toApi(row, { detail = false, staff = false, services } = {}) {
  const svc = services ?? servicesOf([row.id]).get(row.id);
  const hasSoap = !!(row.soap_s || row.soap_o || row.soap_a || row.soap_p);
  const out = {
    id: row.id,
    day: row.day,
    start_time: row.start_time,
    end_time: row.end_time,
    note: row.note,
    status: row.status,
    overdue: (row.status === 'baru' || row.status === 'berjalan') && row.day < ymd(),
    user: { id: row.user_id, name: row.user_name },
    customer: { id: row.customer_id, rm_no: row.customer_rm, name: row.customer_name, phone: row.customer_phone },
    has_soap: hasSoap,
    started_at: row.started_at,
    served_at: row.served_at || '', // waktu terapis menekan Selesai melayani
    completed_at: row.completed_at,
    created_at: row.created_at,
    phase: phaseOf(row), // null = jadwal lama / timer mati: SOAP langsung menyelesaikan jadwal
    soap_at: row.due_at || '', // waktu SOAP disimpan
    soap_deadline: soapDeadlineHm(), // batas isi SOAP pada tanggal jadwal (JJ:MM)
    approve_until: approveUntilHm(), // batas approve besoknya (JJ:MM)
    can_approve: row.status === 'berjalan' && !!row.flow && !!row.due_at && approvalOpen(row.day),
    approved_at: row.approved_at || '',
    approved_by_name: row.approved_by_name || '',
    services: svc,
  };
  if (detail) out.soap = hasSoap ? { s: row.soap_s, o: row.soap_o, a: row.soap_a, p: row.soap_p } : null;
  if (staff) out.created_by_name = row.created_by_name || '';
  if (staff && detail) out.forms = formLinksFor(row.id, row.customer_id); // status kirim konfirmasi jadwal
  return out;
}

export function toApiList(rows, opts = {}) {
  const map = servicesOf(rows.map((r) => r.id));
  return rows.map((r) => toApi(r, { ...opts, services: map.get(r.id) }));
}

export const notifBody = (customerName, day, startTime) => `${customerName} · ${day} ${startTime}`;

export function getScheduleRow(id) {
  return db.prepare(`${SCHEDULE_SELECT} WHERE s.id = ?`).get(Number(id));
}

// Detail untuk staff (dengan SOAP); 404 bila tidak ada.
export function getSchedule(id) {
  const row = getScheduleRow(id);
  if (!row) throw new HttpError(404, 'Jadwal tidak ditemukan');
  return toApi(row, { detail: true, staff: true });
}

// ---------- daftar ----------
// filter: { from, to, userId, status, q, page } (from/to/status sudah divalidasi oleh rute).
export function listSchedules({ from, to, userId, status, q, page = 1 } = {}) {
  const where = [];
  const args = [];
  if (from) { where.push('s.day >= ?'); args.push(from); }
  if (to) { where.push('s.day <= ?'); args.push(to); }
  if (userId) { where.push('s.user_id = ?'); args.push(Number(userId)); }
  if (status === 'menunggu') {
    // Pseudo-status: berjalan, SOAP sudah disimpan, belum di-approve.
    where.push("s.status = 'berjalan' AND s.flow = 1 AND s.due_at <> ''");
  } else if (status) { where.push('s.status = ?'); args.push(status); }
  if (q) {
    where.push("(c.name LIKE ? ESCAPE '\\' OR c.rm_no LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')");
    const p = likePattern(q);
    args.push(p, p, p);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const join = 'FROM schedules s JOIN users u ON u.id = s.user_id JOIN customers c ON c.id = s.customer_id';
  const total = db.prepare(`SELECT COUNT(*) AS n ${join} ${w}`).get(...args).n;
  const rows = db.prepare(`${SCHEDULE_SELECT} ${w} ORDER BY s.day, s.start_time, s.id LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const pending = db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE status = 'berjalan' AND flow = 1 AND due_at <> ''").get().n;
  return { schedules: toApiList(rows, { staff: true }), total, page, pageSize: PAGE_SIZE, pending_approval: pending };
}

export function listWorkers() {
  return db.prepare("SELECT id, name, username FROM users WHERE role = 'user' AND active = 1 ORDER BY name COLLATE NOCASE, id").all();
}

// ---------- tulis ----------
const audit = (actor, ip, action, id, detail) => logAudit({
  actor: { id: actor.id, name: actor.name }, action, targetType: 'schedule', targetId: id, detail, ip,
});

function setServices(scheduleId, ids) {
  db.prepare('DELETE FROM schedule_services WHERE schedule_id = ?').run(scheduleId);
  const ins = db.prepare('INSERT INTO schedule_services (schedule_id, service_id) VALUES (?, ?)');
  for (const sid of ids) ins.run(scheduleId, sid);
}

export function createSchedule(body, actor, ip = '') {
  const worker = readWorker(body.user_id);
  const day = readDay(body.day);
  if (day < ymd()) throw new HttpError(400, 'Tanggal jadwal tidak boleh sudah lewat');
  assertNotOnLeave(worker, day);
  const start = readStart(body.start_time);
  if (slotPassed(day, start)) throw new HttpError(400, SLOT_PASSED_MESSAGE, 'SLOT_PASSED');
  const end = readEnd(body.end_time);
  if (end && end < start) throw new HttpError(400, 'Jam selesai tidak boleh sebelum jam mulai');
  const note = readNote(body.note);
  const serviceIds = readServiceIds(body.service_ids);
  const customer = resolveCustomer(body);
  return tx(() => {
    const info = db.prepare(`INSERT INTO schedules (user_id, customer_id, day, start_time, end_time, note, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'baru', ?, ?, '')`).run(worker.id, customer.id, day, start, end, note, actor.id, new Date().toISOString());
    const id = Number(info.lastInsertRowid);
    setServices(id, serviceIds);
    audit(actor, ip, 'schedule.create', id, { user_id: worker.id, customer_id: customer.id, day, start_time: start, services: serviceIds.length });
    createNotification({ userId: worker.id, type: NT.tugas_baru, scheduleId: id, body: notifBody(customer.name, day, start) });
    confirmSchedule(id); // Calon Customer dari WhatsApp: pesan konfirmasi jadwal (sekali per pengajuan)
    return getSchedule(id);
  });
}

export function updateSchedule(id, body, actor, ip = '') {
  const cur = getScheduleRow(id);
  if (!cur) throw new HttpError(404, 'Jadwal tidak ditemukan');
  if (cur.status !== 'baru') throw new HttpError(409, 'Jadwal hanya bisa diubah selama statusnya Baru', 'SCHEDULE_STATE');

  const next = { user_id: cur.user_id, customer_id: cur.customer_id, day: cur.day, start_time: cur.start_time, end_time: cur.end_time, note: cur.note };
  let customerName = cur.customer_name;
  let serviceIds = null;
  let worker = { id: cur.user_id, name: cur.user_name };
  if (body.user_id !== undefined) { worker = readWorker(body.user_id); next.user_id = worker.id; }
  if (hasCustomerRef(body)) {
    const c = resolveCustomer(body);
    next.customer_id = c.id;
    customerName = c.name;
  }
  if (body.day !== undefined) {
    next.day = readDay(body.day);
    if (next.day !== cur.day && next.day < ymd()) throw new HttpError(400, 'Tanggal jadwal tidak boleh sudah lewat');
  }
  if (body.start_time !== undefined) next.start_time = readStart(body.start_time);
  if (body.end_time !== undefined) next.end_time = readEnd(body.end_time);
  if (body.note !== undefined) next.note = readNote(body.note);
  if (next.end_time && next.end_time < next.start_time) throw new HttpError(400, 'Jam selesai tidak boleh sebelum jam mulai');
  // Mengubah tanggal atau jam mulai ke waktu yang sudah lewat ditolak; mengubah catatan/layanan/user pada jadwal lama tetap boleh.
  if ((next.day !== cur.day || next.start_time !== cur.start_time) && slotPassed(next.day, next.start_time)) throw new HttpError(400, SLOT_PASSED_MESSAGE, 'SLOT_PASSED');
  if (body.service_ids !== undefined) serviceIds = readServiceIds(body.service_ids);
  // Pindah ke user lain atau tanggal lain: user itu tidak boleh sedang libur.
  if (next.user_id !== cur.user_id || next.day !== cur.day) assertNotOnLeave(worker, next.day);

  return tx(() => {
    const changed = Object.keys(next).filter((k) => next[k] !== cur[k]);
    if (serviceIds) {
      const old = db.prepare('SELECT service_id FROM schedule_services WHERE schedule_id = ? ORDER BY service_id').all(cur.id).map((r) => r.service_id);
      const sorted = [...serviceIds].sort((a, b) => a - b);
      if (old.length !== sorted.length || old.some((v, i) => v !== sorted[i])) changed.push('service_ids');
    }
    if (!changed.length) return getSchedule(cur.id); // tidak ada perubahan: tanpa audit dan notifikasi

    db.prepare(`UPDATE schedules SET user_id = ?, customer_id = ?, day = ?, start_time = ?, end_time = ?, note = ?, updated_at = ? WHERE id = ?`)
      .run(next.user_id, next.customer_id, next.day, next.start_time, next.end_time, next.note, new Date().toISOString(), cur.id);
    if (changed.includes('service_ids')) setServices(cur.id, serviceIds);
    audit(actor, ip, 'schedule.update', cur.id, { fields: changed });

    const text = notifBody(customerName, next.day, next.start_time);
    if (next.user_id !== cur.user_id) {
      createNotification({ userId: cur.user_id, type: NT.tugas_dibatalkan, scheduleId: cur.id, body: notifBody(cur.customer_name, cur.day, cur.start_time) });
      createNotification({ userId: next.user_id, type: NT.tugas_baru, scheduleId: cur.id, body: text });
    } else {
      createNotification({ userId: cur.user_id, type: NT.tugas_diubah, scheduleId: cur.id, body: text });
    }
    return getSchedule(cur.id);
  });
}

// Admin hanya dari baru; supervisor dari baru atau berjalan.
export function cancelSchedule(id, actor, ip = '') {
  return tx(() => {
    const cur = getScheduleRow(id);
    if (!cur) throw new HttpError(404, 'Jadwal tidak ditemukan');
    const allowed = actor.role === 'supervisor' ? ['baru', 'berjalan'] : ['baru'];
    if (!allowed.includes(cur.status)) {
      throw new HttpError(409, cur.status === 'berjalan'
        ? 'Jadwal yang sedang dijalani hanya bisa dibatalkan supervisor'
        : 'Jadwal ini tidak bisa dibatalkan', 'SCHEDULE_STATE');
    }
    db.prepare("UPDATE schedules SET status = 'batal', updated_at = ? WHERE id = ?").run(new Date().toISOString(), cur.id);
    audit(actor, ip, 'schedule.cancel', cur.id, { user_id: cur.user_id, customer_id: cur.customer_id, day: cur.day, from: cur.status });
    createNotification({ userId: cur.user_id, type: NT.tugas_dibatalkan, scheduleId: cur.id, body: notifBody(cur.customer_name, cur.day, cur.start_time) });
    return getSchedule(cur.id);
  });
}

// Admin dan supervisor menyatakan pekerjaan terapis selesai setelah SOAP terisi.
// Approve = jadwal Selesai: layanan dan komisi dicatat saat ini (satu transaksi), pada tanggal jadwal. Hanya sekali.
// Bisa pada tanggal jadwal, atau besoknya sampai APPROVE_UNTIL (10.00 WIB); setelah itu komisi tidak berlaku.
export function approveSchedule(id, actor, ip = '') {
  return tx(() => {
    const cur = getScheduleRow(id);
    if (!cur) throw new HttpError(404, 'Jadwal tidak ditemukan');
    if (cur.status !== 'berjalan' || !cur.flow) throw new HttpError(409, 'Hanya jadwal yang sedang dijalani dan sudah mengisi SOAP yang bisa di-approve', 'SCHEDULE_STATE');
    const phase = phaseOf(cur);
    if (phase === 'melayani') throw new HttpError(409, 'Terapis belum menekan Selesai melayani dan belum mengisi SOAP, jadi belum bisa di-approve.', 'SOAP_PENDING');
    if (phase === 'soap') throw new HttpError(409, 'Terapis belum mengisi SOAP, jadi belum bisa di-approve.', 'SOAP_PENDING');
    if (phase === 'lewat') throw new HttpError(409, 'Terapis tidak mengisi SOAP sampai batas waktu. Isi atau ubah SOAP lebih dulu lewat Ubah SOAP, lalu approve.', 'SOAP_PENDING');
    if (!approvalOpen(cur.day)) throw new HttpError(409, approvalClosedMessage(), 'APPROVE_CLOSED');
    const { count } = finishSchedule(cur, { approvedBy: actor.id });
    audit(actor, ip, 'schedule.approve', cur.id, { user_id: cur.user_id, customer_id: cur.customer_id, day: cur.day, services: count });
    createNotification({ userId: cur.user_id, type: NT.tugas_selesai, scheduleId: cur.id, body: notifBody(cur.customer_name, cur.day, cur.start_time) });
    return getSchedule(cur.id);
  });
}

// Admin/supervisor mengisi atau mengubah SOAP: untuk user yang terlambat mengisi (fase soap/lewat) atau memperbaiki SOAP
// yang sudah ada (menunggu approve atau sudah Selesai). Mengisi SOAP yang kosong membuat jadwal siap di-approve.
// Isi SOAP tidak masuk audit.
export function staffSetSoap(id, soapInput, actor, ip = '') {
  return tx(() => {
    const cur = getScheduleRow(id);
    if (!cur) throw new HttpError(404, 'Jadwal tidak ditemukan');
    const editable = cur.status === 'selesai' || (cur.status === 'berjalan' && cur.flow);
    if (!editable) throw new HttpError(409, 'SOAP hanya bisa diisi atau diubah pada jadwal yang sedang dijalani atau sudah selesai', 'SCHEDULE_STATE');
    const clean = validateSoap(soapInput);
    const stamp = now().toISOString();
    const hadSoap = !!(cur.soap_s || cur.soap_o || cur.soap_a || cur.soap_p);
    const late = cur.status === 'berjalan' && !cur.due_at;
    db.prepare(`UPDATE schedules SET soap_s = ?, soap_o = ?, soap_a = ?, soap_p = ?,
      due_at = CASE WHEN status = 'berjalan' AND due_at = '' THEN ? ELSE due_at END,
      served_at = CASE WHEN status = 'berjalan' AND served_at = '' THEN ? ELSE served_at END, updated_at = ? WHERE id = ?`)
      .run(clean.s, clean.o, clean.a, clean.p, stamp, stamp, stamp, cur.id);
    audit(actor, ip, 'schedule.soap_staff', cur.id, {
      user_id: cur.user_id, customer_id: cur.customer_id, day: cur.day, from: cur.status,
      first_fill: !hadSoap, late_fill: late && soapDeadlinePassed(cur.day),
    });
    return getSchedule(cur.id);
  });
}

// Admin/supervisor mengubah daftar layanan pada jadwal yang sedang dijalani atau sudah Selesai (customer sering meminta
// layanan tambahan saat dilayani). Jadwal yang sedang dijalani: hanya daftar layanan (komisi dicatat saat approve).
// Jadwal Selesai: layanan yang bertambah dicatat (komisi sesuai pengaturan user), yang dikurangi dihapus, pada batch yang sama
// dan tanggal jadwal. Notifikasi kunjungan WhatsApp tidak dikirim ulang untuk perubahan ini.
export function staffSetServices(id, body, actor, ip = '') {
  const ids = readServiceIds(body?.service_ids);
  return tx(() => {
    const cur = getScheduleRow(id);
    if (!cur) throw new HttpError(404, 'Jadwal tidak ditemukan');
    if (cur.status !== 'berjalan' && cur.status !== 'selesai') {
      throw new HttpError(409, 'Layanan hanya bisa diubah di sini pada jadwal yang sedang dijalani atau sudah selesai. Jadwal Baru diubah lewat Ubah jadwal.', 'SCHEDULE_STATE');
    }
    const old = scheduleServiceIds(cur.id);
    const sameSet = old.length === ids.length && [...old].sort((a, b) => a - b).every((v, i) => v === [...ids].sort((a, b) => a - b)[i]);
    if (sameSet) return getSchedule(cur.id);
    let added = 0;
    let removed = 0;
    if (cur.status === 'selesai') {
      if (!cur.batch) throw new HttpError(409, 'Jadwal ini tidak punya catatan layanan untuk diubah. Hubungi supervisor.', 'SCHEDULE_STATE');
      const recs = db.prepare('SELECT id, service_id FROM records WHERE batch = ? AND user_id = ?').all(cur.batch, cur.user_id);
      const have = new Set(recs.map((r) => r.service_id));
      const want = new Set(ids);
      const toAdd = ids.filter((x) => !have.has(x));
      const toRemove = recs.filter((r) => !want.has(r.service_id));
      if (toAdd.length) {
        createRecords({
          userId: cur.user_id,
          customer: { id: cur.customer_id, rm_no: cur.customer_rm, name: cur.customer_name, phone: cur.customer_phone },
          serviceIds: toAdd, source: 'web', note: '', batch: cur.batch, fromSchedule: true, day: cur.day, queue: false,
        });
      }
      for (const r of toRemove) db.prepare('DELETE FROM records WHERE id = ?').run(r.id);
      added = toAdd.length; removed = toRemove.length;
    }
    setServices(cur.id, ids);
    db.prepare('UPDATE schedules SET updated_at = ? WHERE id = ?').run(now().toISOString(), cur.id);
    audit(actor, ip, 'schedule.services_staff', cur.id, {
      user_id: cur.user_id, customer_id: cur.customer_id, day: cur.day, status: cur.status, services: ids.length, added, removed,
    });
    return getSchedule(cur.id);
  });
}

export function scheduleClaimKey(scheduleId) {
  return `schedule-${Number(scheduleId)}`;
}

function scheduleServiceIds(scheduleId) {
  return db.prepare(`SELECT ss.service_id FROM schedule_services ss JOIN services sv ON sv.id = ss.service_id
    WHERE ss.schedule_id = ? ORDER BY sv.position`).all(scheduleId).map((r) => r.service_id);
}

// Satu komisi per jadwal, baik yang mencatat bot maupun penyelesaian tugas.
// Pengiriman ulang memakai kunci yang sama dan mengembalikan id record yang sudah ada.
function claimScheduleRecords(row, source) {
  const serviceIds = scheduleServiceIds(row.id);
  if (!serviceIds.length) throw new HttpError(409, 'Jadwal ini tidak punya layanan. Hubungi admin.', 'SCHEDULE_STATE');
  const customer = { id: row.customer_id, rm_no: row.customer_rm, name: row.customer_name, phone: row.customer_phone };
  const fingerprint = requestFingerprint({
    schedule_id: row.id,
    customer_id: row.customer_id,
    service_ids: [...serviceIds].sort((a, b) => a - b),
  });
  const claimed = withIdempotency(row.user_id, scheduleClaimKey(row.id), () => {
    const { count, batch, ids } = createRecords({
      userId: row.user_id, customer, serviceIds, source, note: '', fromSchedule: true, day: row.day,
    });
    return { status: 200, body: { count, batch, record_ids: ids } };
  }, fingerprint);
  return { ...claimed.body, customer, replayed: claimed.replayed };
}

// Mencatat layanan (komisi dari pengaturan user) dan menandai jadwal Selesai. Dipakai approve dan alur lama.
// soap (opsional): bila diberikan, ditulis bersama; bila tidak, SOAP yang sudah tersimpan dipakai apa adanya.
// Approve ulang untuk jadwal yang sama tidak membuat komisi lagi (kunci idempotensi per jadwal); status tetap Selesai.
function finishSchedule(row, { approvedBy = null, soap = null } = {}) {
  const { count, batch, customer } = claimScheduleRecords(row, 'web');
  const stamp = now().toISOString();
  db.prepare(`UPDATE schedules SET status = 'selesai', completed_at = ?, started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END,
    batch = ?, soap_s = COALESCE(?, soap_s), soap_o = COALESCE(?, soap_o), soap_a = COALESCE(?, soap_a), soap_p = COALESCE(?, soap_p),
    approved_at = ?, approved_by = ?, updated_at = ? WHERE id = ?`)
    .run(stamp, stamp, batch, soap?.s ?? null, soap?.o ?? null, soap?.a ?? null, soap?.p ?? null,
      approvedBy ? stamp : '', approvedBy, stamp, row.id);
  return { count, customer };
}

// =====================================================================
// Bagian user (Fase 4): daftar milik sendiri, mulai, dan selesai dengan SOAP.
// =====================================================================
export const MINE_LIMIT = 500;
export const SOAP_MAX = 2000;
export const SOAP_MIN = 3;
const SOAP_PARTS = [['s', 'Subjective'], ['o', 'Objective'], ['a', 'Assessment'], ['p', 'Planning']];

// from/to sudah divalidasi rute (YYYY-MM-DD); all=true berarti tanpa batas tanggal.
// Tanpa from/to/all = hari ini saja. summary dihitung untuk seluruh hasil filter (bukan hanya 500 baris).
export function listMine(userId, { from, to, all = false } = {}) {
  const today = ymd();
  if (!all && from && to && from > to) throw new HttpError(400, 'Tanggal awal tidak boleh setelah tanggal akhir');
  const where = ['s.user_id = ?'];
  const args = [Number(userId)];
  if (!all) {
    if (!from && !to) { where.push('s.day = ?'); args.push(today); }
    if (from) { where.push('s.day >= ?'); args.push(from); }
    if (to) { where.push('s.day <= ?'); args.push(to); }
  }
  const w = `WHERE ${where.join(' AND ')}`;
  const summary = { total: 0, baru: 0, berjalan: 0, selesai: 0, batal: 0 };
  for (const r of db.prepare(`SELECT s.status, COUNT(*) AS n FROM schedules s ${w} GROUP BY s.status`).all(...args)) {
    if (r.status in summary) { summary[r.status] = r.n; summary.total += r.n; }
  }
  const rows = db.prepare(`${SCHEDULE_SELECT} ${w} ORDER BY s.day, s.start_time, s.id LIMIT ?`).all(...args, MINE_LIMIT);
  return { schedules: toApiList(rows), summary, today, truncated: summary.total > rows.length };
}

// Detail milik sendiri (dengan SOAP). Milik orang lain atau tidak ada: 404 yang sama.
export function getMine(userId, id) {
  const row = getScheduleRow(id);
  if (!row || row.user_id !== Number(userId)) throw new HttpError(404, 'Jadwal tidak ditemukan');
  return toApi(row, { detail: true });
}

// Riwayat SOAP customer untuk terapis yang sedang melayani: SOAP kunjungan lain customer yang sama (oleh terapis mana pun),
// terbaru dulu, plus catatan SOAP dari admin di data customer (medical_note). Hanya untuk jadwal milik user yang sudah
// dimulai (berjalan), jadi terapis tidak bisa membuka SOAP customer lain. Kolom Catatan (umum) customer tetap khusus staf.
export const SOAP_HISTORY_MAX = 30;
export function soapHistoryMine(userId, id) {
  const row = getScheduleRow(id);
  if (!row || row.user_id !== Number(userId)) throw new HttpError(404, 'Jadwal tidak ditemukan');
  if (row.status !== 'berjalan') throw new HttpError(409, 'Riwayat SOAP customer terbuka setelah tugas dimulai (tekan Mulai).', 'SCHEDULE_STATE');
  const hasSoap = "(s.soap_s <> '' OR s.soap_o <> '' OR s.soap_a <> '' OR s.soap_p <> '')";
  const where = `s.customer_id = ? AND s.id <> ? AND s.status IN ('selesai','berjalan') AND ${hasSoap}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM schedules s WHERE ${where}`).get(row.customer_id, row.id).n;
  const rows = db.prepare(`SELECT s.id, s.day, s.start_time, s.end_time, s.status, s.user_id, s.soap_s, s.soap_o, s.soap_a, s.soap_p, u.name AS therapist
    FROM schedules s JOIN users u ON u.id = s.user_id
    WHERE ${where} ORDER BY s.day DESC, s.start_time DESC, s.id DESC LIMIT ?`).all(row.customer_id, row.id, SOAP_HISTORY_MAX);
  const svc = servicesOf(rows.map((r) => r.id));
  const adminNote = db.prepare('SELECT medical_note FROM customers WHERE id = ?').get(row.customer_id)?.medical_note || '';
  return {
    admin_note: adminNote,
    total,
    visits: rows.map((r) => ({
      id: r.id, day: r.day, start_time: r.start_time, end_time: r.end_time,
      therapist: r.therapist, mine: r.user_id === Number(userId), approved: r.status === 'selesai',
      services: (svc.get(r.id) || []).map((x) => x.name),
      soap: { s: r.soap_s, o: r.soap_o, a: r.soap_a, p: r.soap_p },
    })),
  };
}

// Pemeriksaan bersama mulai/selesai: milik user (404), hari ini, status baru/berjalan.
function loadRunnable(user, id) {
  const row = getScheduleRow(id);
  if (!row || row.user_id !== user.id) throw new HttpError(404, 'Jadwal tidak ditemukan');
  if (row.day !== ymd()) {
    throw new HttpError(409, row.status === 'berjalan' && !row.due_at
      ? `Batas mengisi SOAP (pukul ${dotTime(soapDeadlineHm())} WIB pada tanggal jadwal) sudah lewat. Hubungi admin atau supervisor.`
      : 'Jadwal hanya bisa dijalankan pada tanggalnya', row.status === 'berjalan' && !row.due_at ? 'SOAP_DEADLINE' : 'SCHEDULE_NOT_TODAY');
  }
  if (row.status !== 'baru' && row.status !== 'berjalan') {
    throw new HttpError(409, row.status === 'selesai' ? 'Jadwal ini sudah selesai' : 'Jadwal ini sudah dibatalkan', 'SCHEDULE_STATE');
  }
  return row;
}

// baru -> berjalan (notifikasi + audit). berjalan -> tidak ada perubahan (tanpa notifikasi/audit).
export function startSchedule({ user, id, ip = '' }) {
  return tx(() => {
    const row = loadRunnable(user, id);
    if (row.status === 'baru') {
      if (soapDeadlinePassed(row.day)) throw new HttpError(409, `Jadwal tidak bisa dimulai lagi: sudah lewat pukul ${dotTime(soapDeadlineHm())} WIB.`, 'SOAP_DEADLINE');
      const at = now();
      const stamp = at.toISOString();
      // Alur baru: tanpa hitung mundur; due_at diisi saat SOAP disimpan (menandai SOAP sudah ada).
      db.prepare("UPDATE schedules SET status = 'berjalan', started_at = ?, flow = ?, due_at = '', served_at = '', updated_at = ? WHERE id = ?").run(stamp, timerEnabled() ? 1 : 0, stamp, row.id);
      audit(user, ip, 'schedule.start', row.id, { customer_id: row.customer_id, day: row.day });
      createNotification({ userId: row.user_id, type: NT.tugas_berjalan, scheduleId: row.id, body: notifBody(row.customer_name, row.day, row.start_time) });
    }
    return toApi(getScheduleRow(row.id), { detail: true });
  });
}

// Fase melayani -> soap: terapis menyatakan pelayanan ke customer selesai, lalu form SOAP terbuka.
// Diulang (sudah selesai melayani) aman: tidak mengubah apa pun. Jadwal alur lama (flow = 0) tidak memakai langkah ini.
export function serveSchedule({ user, id, ip = '' }) {
  return tx(() => {
    const row = loadRunnable(user, id);
    if (row.status === 'baru') throw new HttpError(409, 'Tekan Mulai dulu sebelum menyelesaikan pelayanan.', 'SCHEDULE_STATE');
    const phase = phaseOf(row);
    if (phase === 'lewat') {
      throw new HttpError(409, `Batas mengisi SOAP (pukul ${dotTime(soapDeadlineHm())} WIB) sudah lewat. Hubungi admin atau supervisor.`, 'SOAP_DEADLINE');
    }
    if (phase === 'melayani') {
      const stamp = now().toISOString();
      db.prepare("UPDATE schedules SET served_at = ?, updated_at = ? WHERE id = ? AND served_at = ''").run(stamp, stamp, row.id);
      audit(user, ip, 'schedule.served', row.id, { customer_id: row.customer_id, day: row.day });
    }
    return toApi(getScheduleRow(row.id), { detail: true });
  });
}

// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// Sama dengan cleanNote di server/customers.js, tetapi tanpa memotong diam-diam (batas diperiksa terpisah).
const cleanText = (v) => String(v).replace(/\r\n?/g, '\n').replace(CTRL, '')
  .replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// Mengembalikan {s,o,a,p} yang sudah dirapikan, atau melempar 400 SOAP_REQUIRED (bagian pertama yang bermasalah).
export function validateSoap(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const [key, label] of SOAP_PARTS) {
    const raw = src[key];
    const text = typeof raw === 'string' ? cleanText(raw) : '';
    if (text.length < SOAP_MIN) throw new HttpError(400, `SOAP bagian ${label} wajib diisi (minimal ${SOAP_MIN} karakter)`, 'SOAP_REQUIRED');
    if (text.length > SOAP_MAX) throw new HttpError(400, `SOAP bagian ${label} terlalu panjang (maksimal ${SOAP_MAX} karakter)`, 'SOAP_REQUIRED');
    out[key] = text;
  }
  return out;
}

// Dipakai POST /api/records. Seluruh langkah satu transaksi (ikut transaksi withIdempotency).
// Alur baru (flow = 1): jadwal harus sudah Dimulai; SOAP disimpan dan hitung mundur dimulai (due_at). Jadwal tetap
// Sedang dijalani; layanan dicatat dan jadwal Selesai baru saat admin/supervisor approve (approveSchedule).
// Alur lama (jadwal flow = 0, atau SESSION_TIMER=off): SOAP disimpan = layanan dicatat + Selesai.
// Isi SOAP tidak pernah masuk audit. customer dan layanan SELALU dari jadwal; apa pun dari klien diabaikan pemanggil.
export function completeSchedule({ user, scheduleId, soap, ip = '' }) {
  return tx(() => {
    const row = loadRunnable(user, scheduleId);
    // Tanpa Mulai tidak ada alur SOAP -> hitung mundur -> approve, jadi Baru harus ditolak (kecuali timer dimatikan).
    if (row.status === 'baru' && timerEnabled()) throw new HttpError(409, 'Tekan Mulai dulu sebelum mengisi SOAP.', 'SCHEDULE_STATE');
    const phase = phaseOf(row);
    if (phase === 'melayani') throw new HttpError(409, 'Tekan Selesai melayani dulu setelah pelayanan ke customer selesai, lalu isi SOAP.', 'SERVICE_PENDING');
    if (phase === 'menunggu') {
      throw new HttpError(409, 'SOAP sudah disimpan. Tugas menunggu approve admin atau supervisor.', 'SOAP_ALREADY_SAVED');
    }
    if (phase === 'lewat') {
      throw new HttpError(409, `Batas mengisi SOAP (pukul ${dotTime(soapDeadlineHm())} WIB) sudah lewat, jadi komisi tugas ini tidak berlaku. Hubungi admin atau supervisor bila perlu diperbaiki.`, 'SOAP_DEADLINE');
    }
    const clean = validateSoap(soap);
    const customer = { id: row.customer_id, rm_no: row.customer_rm, name: row.customer_name, phone: row.customer_phone };

    if (phase === 'soap') {
      const at = now();
      const stamp = at.toISOString();
      // due_at = waktu SOAP disimpan; sejak itu jadwal menunggu approve (tidak ada hitung mundur).
      db.prepare('UPDATE schedules SET soap_s = ?, soap_o = ?, soap_a = ?, soap_p = ?, due_at = ?, updated_at = ? WHERE id = ?')
        .run(clean.s, clean.o, clean.a, clean.p, stamp, stamp, row.id);
      audit(user, ip, 'schedule.soap', row.id, { customer_id: row.customer_id, day: row.day, soap_parts: SOAP_PARTS.map(([k]) => k) });
      return { count: 0, customer, schedule: toApi(getScheduleRow(row.id), { detail: true }) };
    }

    const { count } = finishSchedule(row, { soap: clean });
    audit(user, ip, 'schedule.complete', row.id, { customer_id: row.customer_id, day: row.day, services: count, soap_parts: SOAP_PARTS.map(([k]) => k) });
    createNotification({ userId: row.user_id, type: NT.tugas_selesai, scheduleId: row.id, body: notifBody(row.customer_name, row.day, row.start_time) });
    return { count, customer, schedule: toApi(getScheduleRow(row.id), { detail: true }) };
  });
}
