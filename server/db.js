import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ymd } from './clock.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');
export const uploadDir = path.join(dataDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

export const db = new DatabaseSync(path.join(dataDir, 'acesio.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

// Data customer berasal dari upload/input admin. No RM unik dan dipakai user untuk mencocokkan customer.
// origin: 'awal' = data awal (hasil upload admin/supervisor), 'baru' = customer yang ditambahkan lewat "Tambah customer" setelah data awal masuk.
const customersDdl = (target) => `CREATE TABLE ${target} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rm_no TEXT COLLATE NOCASE,
  reimburse TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL COLLATE NOCASE,
  gender TEXT NOT NULL DEFAULT '' CHECK (gender IN ('','L','P')),
  birth_date TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  occupation TEXT NOT NULL DEFAULT '',
  domicile TEXT NOT NULL DEFAULT '',
  month TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  medical_note TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'awal' CHECK (origin IN ('awal','baru')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
)`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','admin','supervisor')),
  employment TEXT NOT NULL DEFAULT 'tetap' CHECK (employment IN ('tetap','part_time')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  photo TEXT
);
${customersDdl('IF NOT EXISTS customers')};
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  service_id INTEGER NOT NULL REFERENCES services(id),
  commission INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  batch TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS user_commissions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, service_id)
);
CREATE TABLE IF NOT EXISTS day_reviews (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  late INTEGER NOT NULL CHECK (late IN (0,1)),
  reviewed_by INTEGER NOT NULL REFERENCES users(id),
  reviewed_at TEXT NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
`;
const INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_rm ON customers(rm_no) WHERE rm_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone);
CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);
CREATE INDEX IF NOT EXISTS idx_records_user_day ON records(user_id, day);
CREATE INDEX IF NOT EXISTS idx_records_day ON records(day);
CREATE INDEX IF NOT EXISTS idx_records_customer ON records(customer_id);
CREATE INDEX IF NOT EXISTS idx_records_service ON records(service_id);
`;

// Versi 4: jejak audit dan kunci idempotensi.
const AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_id INTEGER,
  actor_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',
  ip TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, key)
);
`;
const AUDIT_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_idem_created ON idempotency_keys(created_at);
`;
export const SCHEMA_VERSION = 4;

const hasUsers = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
const version = db.prepare('PRAGMA user_version').get().user_version;

if (hasUsers && version < 2) {
  // Migrasi dari versi 1: admin lama (akses penuh) -> supervisor; komisi per layanan -> komisi tiap user.
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    const usersDdl = SCHEMA.match(/CREATE TABLE IF NOT EXISTS users \([\s\S]*?\n\);/)[0]
      .replace('CREATE TABLE IF NOT EXISTS users (', 'CREATE TABLE users_new (');
    db.exec(usersDdl);
    db.exec(`INSERT INTO users_new (id, username, name, password_hash, role, employment, active, created_at)
             SELECT id, username, name, password_hash, CASE role WHEN 'admin' THEN 'supervisor' ELSE role END, 'tetap', active, created_at FROM users`);
    db.exec('DROP TABLE users');
    db.exec('ALTER TABLE users_new RENAME TO users');
    for (const col of ["day TEXT NOT NULL DEFAULT ''", "note TEXT NOT NULL DEFAULT ''", "batch TEXT NOT NULL DEFAULT ''"]) {
      try { db.exec(`ALTER TABLE records ADD COLUMN ${col}`); } catch { /* sudah ada */ }
    }
    db.exec(SCHEMA);
    const upd = db.prepare('UPDATE records SET day = ?, batch = ? WHERE id = ?');
    for (const r of db.prepare('SELECT id, user_id, customer_id, created_at FROM records').all()) {
      upd.run(ymd(new Date(r.created_at)), `${r.created_at}|${r.user_id}|${r.customer_id}`, r.id);
    }
    const hasOld = db.prepare("SELECT 1 FROM pragma_table_info('services') WHERE name = 'commission'").get();
    if (hasOld) {
      db.exec(`INSERT OR IGNORE INTO user_commissions (user_id, service_id, amount)
               SELECT u.id, s.id, s.commission FROM users u CROSS JOIN services s WHERE u.role = 'user' AND s.commission > 0`);
    }
    db.exec('PRAGMA user_version = 2');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.exec('PRAGMA foreign_keys = ON');
} else {
  db.exec(SCHEMA);
}

// Migrasi ke versi 3: customer punya No RM, reimburse, jenis kelamin, tgl lahir, pekerjaan, domisili, bulan, referensi.
// Customer lama (dibuat user di versi sebelumnya) tetap ada, ditandai 'baru', dan No RM-nya diisi admin lewat tombol Ubah.
const hasRm = db.prepare("SELECT 1 FROM pragma_table_info('customers') WHERE name = 'rm_no'").get();
if (!hasRm) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(customersDdl('customers_new'));
    db.exec(`INSERT INTO customers_new (id, name, phone, origin, created_at)
             SELECT id, name, phone, 'baru', created_at FROM customers`);
    db.exec('DROP TABLE customers');
    db.exec('ALTER TABLE customers_new RENAME TO customers');
    db.exec('PRAGMA user_version = 3');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  db.exec('PRAGMA foreign_keys = ON');
}
db.exec(INDEXES);

// Migrasi kolom SOAP pada tabel Customer, kolom medical_note (diisi admin/supervisor). Aman dijalankan berulang: hanya menambah kolom bila belum ada,
// semua customer lama mendapat catatan kosong.
if (!db.prepare("SELECT 1 FROM pragma_table_info('customers') WHERE name = 'medical_note'").get()) {
  db.exec("ALTER TABLE customers ADD COLUMN medical_note TEXT NOT NULL DEFAULT ''");
}

// Kolom Catatan (umum, diisi admin/supervisor) pada tabel Customer; terpisah dari medical_note (SOAP). Aman dijalankan berulang.
if (!db.prepare("SELECT 1 FROM pragma_table_info('customers') WHERE name = 'note'").get()) {
  db.exec("ALTER TABLE customers ADD COLUMN note TEXT NOT NULL DEFAULT ''");
}

// Nomor WA tambahan (customer bisa punya lebih dari satu nomor). phone = nomor utama (tujuan kirim WA);
// phone_alt = nomor lain, angka kanonik dipisah koma tanpa spasi (mis. "6281...,6285..."). Aman dijalankan berulang.
if (!db.prepare("SELECT 1 FROM pragma_table_info('customers') WHERE name = 'phone_alt'").get()) {
  db.exec("ALTER TABLE customers ADD COLUMN phone_alt TEXT NOT NULL DEFAULT ''");
}

// Migrasi ke versi 4. Nomor versi hanya dinaikkan, tidak pernah diturunkan, dan hanya setelah
// tabel berhasil dibuat di dalam transaksi yang sama (DB dari versi lebih baru tidak disentuh).
if (db.prepare('PRAGMA user_version').get().user_version < SCHEMA_VERSION) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(AUDIT_SCHEMA);
    db.exec(AUDIT_INDEXES);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
} else {
  db.exec(AUDIT_SCHEMA);
  db.exec(AUDIT_INDEXES);
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('idempotency_keys') WHERE name = 'fingerprint'").get()) {
  db.exec("ALTER TABLE idempotency_keys ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''");
}

// Profil akun: data diri dan foto. Hanya menambah kolom yang belum ada (aman dijalankan berulang).
for (const [col, ddl] of [['phone', "TEXT NOT NULL DEFAULT ''"], ['email', "TEXT NOT NULL DEFAULT ''"], ['birth_date', "TEXT NOT NULL DEFAULT ''"], ['address', "TEXT NOT NULL DEFAULT ''"], ['photo', 'TEXT'],
  // Jabatan dan tanggal bergabung: HANYA supervisor yang mengisi/mengubah (lewat Akun User); pemilik akun hanya melihat.
  ['job_title', "TEXT NOT NULL DEFAULT ''"], ['join_date', "TEXT NOT NULL DEFAULT ''"]]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = ?").get(col)) db.exec(`ALTER TABLE users ADD COLUMN ${col} ${ddl}`);
}

// Integrasi ke WhatsApp (WhatsApp): pengaturan sederhana dan antrean kirim. Selalu IF NOT EXISTS,
// jadi aman dijalankan berulang dan tidak mengubah nomor versi skema.
db.exec(`
CREATE TABLE IF NOT EXISTS integration_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS integration_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  customer_id INTEGER,
  day TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  thanks INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  done_steps INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  sent_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON integration_outbox(status, next_at);
`);

// Jadwal kunjungan customer yang diisi admin/supervisor untuk user (terapis), beserta layanan yang akan dikerjakan
// dan notifikasi untuk user. Selalu IF NOT EXISTS dan tidak mengubah nomor versi skema.
// Kolom soap_* menyimpan SOAP kunjungan (diisi user di Fase 4); isinya tidak pernah masuk log audit.
db.exec(`
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  day TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'baru' CHECK (status IN ('baru','berjalan','selesai','batal')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL DEFAULT '',
  batch TEXT NOT NULL DEFAULT '',
  soap_s TEXT NOT NULL DEFAULT '',
  soap_o TEXT NOT NULL DEFAULT '',
  soap_a TEXT NOT NULL DEFAULT '',
  soap_p TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS schedule_services (
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id),
  PRIMARY KEY (schedule_id, service_id)
);
CREATE INDEX IF NOT EXISTS idx_schedules_user_day ON schedules(user_id, day);
CREATE INDEX IF NOT EXISTS idx_schedules_day ON schedules(day);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  schedule_id INTEGER REFERENCES schedules(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  read_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, id);

CREATE TABLE IF NOT EXISTS incoming_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wa_lead_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'WhatsApp',
  keyword TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  raw_data TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  rm_no TEXT NOT NULL DEFAULT '',
  customer_id INTEGER REFERENCES customers(id),
  rejection_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  processed_at TEXT NOT NULL DEFAULT '',
  processed_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_incoming_leads_status ON incoming_leads(status);
`);

// SOP jadwal setelah DP: waktu staf diberi peringatan "jadwal belum dibuat" (sekali per pengajuan). Aman diulang.
if (!db.prepare("SELECT 1 FROM pragma_table_info('incoming_leads') WHERE name = 'late_notified_at'").get()) {
  db.exec("ALTER TABLE incoming_leads ADD COLUMN late_notified_at TEXT NOT NULL DEFAULT ''");
}

// Jadwal yang dibuat saat staf menerima pengajuan WhatsApp (ditampilkan ke WA-AMN). Aman diulang.
if (!db.prepare("SELECT 1 FROM pragma_table_info('incoming_leads') WHERE name = 'schedule_id'").get()) {
  db.exec('ALTER TABLE incoming_leads ADD COLUMN schedule_id INTEGER');
}

// Timer layanan dan approve. flow = 1 bila jadwal dimulai dengan alur baru (Mulai -> SOAP -> hitung mundur -> approve);
// 0 = jadwal lama atau timer dimatikan. due_at = batas waktu hitung mundur (diisi saat SOAP disimpan).
// approved_at/approved_by = admin/supervisor yang menyatakan pekerjaan terapis selesai (saat itu jadwal Selesai).
// Hanya menambah kolom bila belum ada (aman dijalankan berulang); status jadwal tidak berubah.
// served_at = waktu terapis menekan "Selesai melayani"; form SOAP baru terbuka setelah itu (fase melayani -> soap).
for (const [col, ddl] of [['flow', 'INTEGER NOT NULL DEFAULT 0'], ['due_at', "TEXT NOT NULL DEFAULT ''"], ['approved_at', "TEXT NOT NULL DEFAULT ''"], ['approved_by', 'INTEGER REFERENCES users(id)'], ['served_at', "TEXT NOT NULL DEFAULT ''"]]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('schedules') WHERE name = ?").get(col)) db.exec(`ALTER TABLE schedules ADD COLUMN ${col} ${ddl}`);
}

// Status pesan konfirmasi jadwal ke Calon Customer (WA-AMN). Baris memakai kind 'feedback' (nama lama).
// token_hash hanya pengenal acak (tidak ada link/halaman form lagi).
db.exec(`
CREATE TABLE IF NOT EXISTS customer_form_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('consent','feedback')),
  schedule_id INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_form_links_schedule ON customer_form_links(schedule_id, kind);
`);

// Penilaian (Kritik & Saran) kini hanya di WA-AMN; Form Pernyataan tanda tangan sudah diganti S&K WhatsApp.
// Tabel lama dan datanya dihapus (aman diulang).
db.exec(`
DROP TABLE IF EXISTS feedback;
DROP TABLE IF EXISTS consents;
DROP TABLE IF EXISTS consent_texts;
DELETE FROM customer_form_links WHERE kind = 'consent';
DELETE FROM notifications WHERE type = 'kritik_baru';
`);

// Bukti persetujuan S&K per booking WhatsApp (dasar Surat Persetujuan S&K / PDF di rincian customer).
// Diisi saat pengajuan masuk dari WA-AMN; customer_id diisi sekali saat pengajuan diterima.
// Isi bukti tidak bisa diubah dan baris tidak bisa dihapus (dijaga trigger), dan doc_hash = SHA-256 isi bukti.
db.exec(`
CREATE TABLE IF NOT EXISTS terms_consents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incoming_lead_id INTEGER NOT NULL UNIQUE,
  customer_id INTEGER,
  booking_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  identity TEXT NOT NULL DEFAULT '{}',
  booking TEXT NOT NULL DEFAULT '{}',
  terms_version INTEGER NOT NULL,
  terms_text TEXT NOT NULL,
  terms_summary TEXT NOT NULL DEFAULT '',
  agreed_at TEXT NOT NULL,
  via TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL DEFAULT '',
  wa_message_id TEXT NOT NULL DEFAULT '',
  dp_paid_at TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL,
  doc_no TEXT NOT NULL UNIQUE,
  doc_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_terms_consents_customer ON terms_consents(customer_id, id);
CREATE TRIGGER IF NOT EXISTS terms_consents_no_delete BEFORE DELETE ON terms_consents
BEGIN SELECT RAISE(ABORT, 'Bukti persetujuan S&K tidak boleh dihapus'); END;
CREATE TRIGGER IF NOT EXISTS terms_consents_no_edit BEFORE UPDATE ON terms_consents
WHEN NEW.incoming_lead_id IS NOT OLD.incoming_lead_id OR NEW.booking_id IS NOT OLD.booking_id OR NEW.name IS NOT OLD.name
  OR NEW.phone IS NOT OLD.phone OR NEW.identity IS NOT OLD.identity OR NEW.booking IS NOT OLD.booking
  OR NEW.terms_version IS NOT OLD.terms_version OR NEW.terms_text IS NOT OLD.terms_text OR NEW.terms_summary IS NOT OLD.terms_summary
  OR NEW.agreed_at IS NOT OLD.agreed_at OR NEW.via IS NOT OLD.via OR NEW.answer IS NOT OLD.answer
  OR NEW.wa_message_id IS NOT OLD.wa_message_id OR NEW.dp_paid_at IS NOT OLD.dp_paid_at OR NEW.received_at IS NOT OLD.received_at
  OR NEW.doc_no IS NOT OLD.doc_no OR NEW.doc_hash IS NOT OLD.doc_hash
  OR (OLD.customer_id IS NOT NULL AND NEW.customer_id IS NOT OLD.customer_id)
BEGIN SELECT RAISE(ABORT, 'Bukti persetujuan S&K tidak boleh diubah'); END;
`);

// Pengiriman otomatis link form lewat WhatsApp (WA-AMN): antrean memakai integration_outbox (kind = 'form'),
// statusnya disalin ke link supaya terlihat di dashboard. Hanya menambah kolom bila belum ada.
for (const [col, ddl] of [['kind', "TEXT NOT NULL DEFAULT 'visit'"], ['link_id', 'INTEGER']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('integration_outbox') WHERE name = ?").get(col)) db.exec(`ALTER TABLE integration_outbox ADD COLUMN ${col} ${ddl}`);
}
for (const [col, ddl] of [['send_status', "TEXT NOT NULL DEFAULT ''"], ['send_via', "TEXT NOT NULL DEFAULT ''"], ['send_error', "TEXT NOT NULL DEFAULT ''"],
  ['sent_at', "TEXT NOT NULL DEFAULT ''"], ['opened_at', "TEXT NOT NULL DEFAULT ''"], ['outbox_id', 'INTEGER'], ['auto', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('customer_form_links') WHERE name = ?").get(col)) db.exec(`ALTER TABLE customer_form_links ADD COLUMN ${col} ${ddl}`);
}

// Layanan: database baru diisi 29 kotak awal (SERVICE_COUNT). Setelah itu supervisor bebas menambah, mengubah,
// dan menghapus; jumlah tidak dikunci lagi, jadi isi awal HANYA dibuat saat tabel masih kosong (kalau tidak,
// layanan yang sudah dihapus akan muncul lagi setiap server dimulai ulang).
// active = 0: layanan dihapus tetapi masih dipakai riwayat (data layanan/jadwal lama), jadi barisnya disimpan
// supaya laporan lama tetap utuh; layanan itu tidak muncul lagi untuk jadwal baru.
// position: nomor urut tampilan 1..n untuk layanan aktif; layanan nonaktif memakai -id.
export const SERVICE_COUNT = 29;
export const SERVICE_MAX = 100;
if (!db.prepare("SELECT 1 FROM pragma_table_info('services') WHERE name = 'active'").get()) {
  db.exec('ALTER TABLE services ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
}
export const activeServiceCount = () => db.prepare('SELECT COUNT(*) AS n FROM services WHERE active = 1').get().n;
if (db.prepare('SELECT COUNT(*) AS n FROM services').get().n === 0) {
  const ins = db.prepare('INSERT OR IGNORE INTO services (position, name) VALUES (?, ?)');
  for (let i = 1; i <= SERVICE_COUNT; i++) ins.run(i, `Layanan ${i}`);
}

// Transaksi. Boleh bersarang: pemanggilan di dalam transaksi yang sedang berjalan ikut transaksi luar
// (error di dalam membatalkan semuanya). fn harus sinkron; fungsi async ditolak karena COMMIT akan
// terjadi sebelum fn selesai.
let txDepth = 0;
export function tx(fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') throw new Error('tx() tidak mendukung fungsi async');
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* sudah tidak ada transaksi */ }
    throw err;
  } finally {
    txDepth--;
  }
}

export function closeDb() {
  try { db.close(); } catch { /* sudah tertutup */ }
}