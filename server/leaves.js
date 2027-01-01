// Jadwal bulanan terapis (pengganti spreadsheet): libur atau cuti sehari penuh per user per tanggal.
// Diatur admin dan supervisor lewat tabel bulanan. Efek: jadwal tidak bisa dibuat/dipindah ke user yang libur/cuti,
// dan slot booking WhatsApp menghitung user itu tidak tersedia. Tanpa baris = masuk.
import { db, tx } from './db.js';
import { HttpError } from './util.js';
import { ymd } from './clock.js';
import { logAudit } from './audit.js';

export const LEAVE_KINDS = Object.freeze(['libur', 'cuti']);
export const ON_LEAVE_CODE = 'USER_ON_LEAVE';

db.exec(`
CREATE TABLE IF NOT EXISTS user_leaves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'libur' CHECK (kind IN ('libur','cuti')),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_user_leaves_day ON user_leaves(day);
`);

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const pad = (n) => String(n).padStart(2, '0');
const DAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
export const leaveDayText = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  return `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

function readMonth(v) {
  const m = MONTH_RE.exec(String(v ?? '').trim());
  if (!m) throw new HttpError(400, 'Pilih bulan (format TTTT-BB)');
  const y = Number(m[1]); const mo = Number(m[2]);
  if (y < 2000 || y > 2100) throw new HttpError(400, 'Tahun tidak valid');
  return { month: `${m[1]}-${m[2]}`, days: new Date(Date.UTC(y, mo, 0)).getUTCDate() };
}

const workers = () => db.prepare("SELECT id, name FROM users WHERE role = 'user' AND active = 1 ORDER BY name COLLATE NOCASE, id").all();

/** Jenis libur user pada hari itu ('libur' | 'cuti'), atau '' bila masuk. */
export function leaveKind(userId, day) {
  return db.prepare('SELECT kind FROM user_leaves WHERE user_id = ? AND day = ?').get(Number(userId), String(day))?.kind || '';
}

/** Tolak jadwal untuk user yang sedang libur/cuti (400 USER_ON_LEAVE). */
export function assertNotOnLeave(user, day) {
  const kind = leaveKind(user.id, day);
  if (kind) {
    throw new HttpError(400, `${user.name} ${kind} pada ${leaveDayText(day)}. Pilih terapis lain atau ubah Jadwal Bulanan Terapis.`, ON_LEAVE_CODE);
  }
}

/** ID user yang libur/cuti pada hari itu. */
export const leaveUserIdsOn = (day) => new Set(db.prepare('SELECT user_id FROM user_leaves WHERE day = ?').all(String(day)).map((r) => r.user_id));

/** Libur/cuti satu user mulai hari ini (untuk "Jadwal Saya"). */
export function myLeaves(userId) {
  return {
    leaves: db.prepare('SELECT day, kind FROM user_leaves WHERE user_id = ? AND day >= ? ORDER BY day LIMIT 400').all(Number(userId), ymd()),
  };
}

/**
 * Tabel satu bulan: terapis aktif, isi sel (libur/cuti), dan tanggal yang sudah punya jadwal aktif per terapis.
 * cells: { [userId]: { [YYYY-MM-DD]: 'libur'|'cuti' } }, busy: { [userId]: [YYYY-MM-DD, ...] }
 */
export function getLeaveMonth(monthArg) {
  const { month, days } = readMonth(monthArg);
  const first = `${month}-01`; const last = `${month}-${pad(days)}`;
  const ws = workers();
  const cells = {}; const busy = {};
  for (const w of ws) { cells[w.id] = {}; busy[w.id] = []; }
  for (const r of db.prepare('SELECT user_id, day, kind FROM user_leaves WHERE day >= ? AND day <= ?').all(first, last)) {
    if (cells[r.user_id]) cells[r.user_id][r.day] = r.kind;
  }
  for (const r of db.prepare("SELECT DISTINCT user_id, day FROM schedules WHERE day >= ? AND day <= ? AND status != 'batal' ORDER BY day").all(first, last)) {
    if (busy[r.user_id]) busy[r.user_id].push(r.day);
  }
  return { month, days, today: ymd(), workers: ws, cells, busy };
}

/**
 * Simpan tabel satu bulan untuk terapis yang dikirim (isi baris terapis itu diganti). Hanya tanggal mulai hari ini
 * yang diubah; tanggal yang sudah lewat tetap. Libur/cuti pada tanggal yang sudah ada jadwal aktif terapis itu
 * ditolak (409) supaya tidak ada jadwal yang tertinggal.
 */
export function saveLeaveMonth(body, actor, ip = '') {
  const { month, days } = readMonth(body?.month);
  const input = body?.cells;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Isi tabel tidak valid');
  const today = ymd();
  const first = `${month}-01`; const last = `${month}-${pad(days)}`;
  const from = first > today ? first : today;
  const active = new Map(workers().map((w) => [w.id, w]));

  const plan = [];
  for (const [uid, row] of Object.entries(input)) {
    const w = active.get(Number(uid));
    if (!w) throw new HttpError(400, 'Terapis tidak ditemukan atau sudah nonaktif. Muat ulang tabel.');
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new HttpError(400, `Isi tabel ${w.name} tidak valid`);
    const want = new Map();
    for (const [day, kind] of Object.entries(row)) {
      const d = Number(day.slice(8));
      if (day.length !== 10 || !day.startsWith(`${month}-`) || !Number.isInteger(d) || d < 1 || d > days) {
        throw new HttpError(400, `Tanggal ${day} bukan bagian dari bulan ${month}`);
      }
      if (kind === '' || kind === null) continue;
      if (!LEAVE_KINDS.includes(kind)) throw new HttpError(400, 'Isi sel harus libur, cuti, atau kosong (masuk)');
      if (day >= from) want.set(day, kind);
    }
    plan.push({ w, want });
  }

  return tx(() => {
    const clashes = [];
    const busyQ = db.prepare("SELECT DISTINCT day FROM schedules WHERE user_id = ? AND day >= ? AND day <= ? AND status != 'batal' ORDER BY day");
    for (const { w, want } of plan) {
      if (!want.size) continue;
      for (const b of busyQ.all(w.id, from, last)) if (want.has(b.day)) clashes.push(`${w.name} (${leaveDayText(b.day)})`);
    }
    if (clashes.length) {
      throw new HttpError(409, `Sudah ada jadwal untuk ${clashes.slice(0, 5).join(', ')}${clashes.length > 5 ? ' dan lainnya' : ''}. Pindahkan atau batalkan jadwalnya dulu.`, 'LEAVE_SCHEDULE_CLASH');
    }
    const cur = db.prepare('SELECT day, kind FROM user_leaves WHERE user_id = ? AND day >= ? AND day <= ?');
    const del = db.prepare('DELETE FROM user_leaves WHERE user_id = ? AND day = ?');
    const put = db.prepare(`INSERT INTO user_leaves (user_id, day, kind, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, day) DO UPDATE SET kind = excluded.kind, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    const at = new Date().toISOString();
    let changed = 0; let users = 0;
    for (const { w, want } of plan) {
      const have = new Map(cur.all(w.id, from, last).map((r) => [r.day, r.kind]));
      let n = 0;
      for (const [day] of have) if (!want.has(day)) { del.run(w.id, day); n++; }
      for (const [day, kind] of want) if (have.get(day) !== kind) { put.run(w.id, day, kind, actor.id, at); n++; }
      if (n) users++;
      changed += n;
    }
    if (changed) {
      logAudit({ actor: { id: actor.id, name: actor.name }, action: 'leave.month', targetType: 'leave_month', targetId: month, detail: { month, users, changed }, ip });
    }
    return { ...getLeaveMonth(month), changed };
  });
}
