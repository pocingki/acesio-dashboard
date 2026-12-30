// Integrasi Acesio -> WhatsApp (kontrak v1; lihat docs/INTEGRASI.md).
//
// Alurnya: saat terapis mencatat layanan, Acesio menaruh satu baris di antrean (integration_outbox) DALAM
// transaksi yang sama dengan pencatatan, lalu pekerja latar mengirimnya ke WhatsApp. Layanan WhatsApp mati atau lambat
// tidak pernah menggagalkan pencatatan layanan; kiriman diulang otomatis dan bisa dikirim ulang manual.
//
// Yang dikirim ke WhatsApp: nama, No RM, jumlah kunjungan, waktu dan nama layanan terakhir. SOAP,
// komisi, dan data terapis TIDAK pernah dikirim.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { db, tx } from './db.js';
import { HttpError } from './util.js';
import { seal, open } from './secretbox.js';
import { notifyStaff, NOTIFICATION_TYPES as NT } from './notifications.js';

// Pesan ke pasien dari Acesio hanya konfirmasi jadwal, dan tetap dikirim lewat WA-AMN (/api/v1/messages).
const REQUIRED_SCOPES = ['leads:write', 'events:write'];
const SCOPE_LABEL = {
  'leads:write': 'mengisi data pelanggan',
  'events:write': 'mencatat kunjungan',
};
const RETRY_DELAYS_SEC = [30, 120, 600, 3600, 21600];
const TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- pengaturan

const DEFAULTS = {
  enabled: '0', amnan_url: '', api_key: '', brand: '', app_slug: 'acesio', wa_status: '', scopes: '[]',
  tested_at: '', last_error: '', last_ok_at: '', send_visit: '1', send_forms: '1',
};

function readAll() {
  const out = { ...DEFAULTS };
  for (const r of db.prepare('SELECT key, value FROM integration_settings').all()) if (r.key in out) out[r.key] = r.value;
  return out;
}

function write(obj) {
  const up = db.prepare('INSERT INTO integration_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  tx(() => { for (const [k, v] of Object.entries(obj)) up.run(k, String(v)); });
}

const scopesOf = (S) => { try { const a = JSON.parse(S.scopes); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

// ---------------------------------------------------------------- alamat dan kode sambungan

const b64uJson = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

// Menerima "kode sambungan" WhatsApp (AMN1....) atau kunci akses polos (amk_...).
export function parseCode(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, '');
  if (!s) return { url: '', key: '' };
  if (/^AMN1\./i.test(s)) {
    try {
      const d = b64uJson(s.slice(5));
      if (typeof d.k === 'string' && d.k) return { url: typeof d.u === 'string' ? d.u : '', key: d.k };
    } catch { /* jatuh ke galat di bawah */ }
    throw new HttpError(400, 'Kode sambungan tidak bisa dibaca. Salin ulang kodenya dari WhatsApp.');
  }
  if (/^amk_[A-Za-z0-9]{4,16}\.[A-Za-z0-9_-]{16,}$/.test(s)) return { url: '', key: s };
  throw new HttpError(400, 'Kode tidak dikenali. Tempel "kode sambungan" atau "kunci akses" dari WhatsApp.');
}

function ipv4Parts(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

function unwrapIp(ip) {
  const lower = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  return mapped ? mapped[1] : lower;
}

// public = boleh di internet. loopback/private = gateway di klinik, hanya bila ditulis sebagai IP.
// blocked = metadata, link-local, multicast, dan alamat yang tidak boleh dihubungi sama sekali.
export function addressClass(ip) {
  const raw = unwrapIp(ip);
  const v4 = ipv4Parts(raw);
  if (v4) {
    const [a, b] = v4;
    const n = ((a << 24) >>> 0) + (b << 16) + (v4[2] << 8) + v4[3];
    if (a === 0 || a === 127) return a === 127 ? 'loopback' : 'blocked';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    if (a === 169 && b === 254) return 'blocked';
    if (a === 100 && b >= 64 && b <= 127) return 'blocked';
    if (a >= 224) return 'blocked';
    if (n >= 0xC0000000 && n <= 0xC00000FF) return 'blocked';
    if (n >= 0xC0000200 && n <= 0xC00002FF) return 'blocked';
    if (n >= 0xC6336400 && n <= 0xC63364FF) return 'blocked';
    if (n >= 0xCB007100 && n <= 0xCB0071FF) return 'blocked';
    return 'public';
  }
  if (net.isIP(raw) !== 6) return 'blocked';
  if (raw.startsWith('2001:db8')) return 'blocked';
  if (raw === '::1') return 'loopback';
  if (raw === '::') return 'blocked';
  if (/^fe[89ab]/i.test(raw) || raw.startsWith('ff')) return 'blocked';
  if (/^f[cd]/i.test(raw)) return 'private';
  return 'public';
}

function literalLocalName(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const kind = addressClass(host);
  return kind === 'loopback' || kind === 'private';
}

async function resolveClasses(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal' || host.endsWith('.local')) {
    if (host === 'metadata.google.internal' || host.endsWith('.local')) return ['blocked'];
    return ['loopback'];
  }
  if (/^\d+$/.test(host)) return ['blocked'];
  if (net.isIP(host)) return [addressClass(host)];
  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new HttpError(400, 'Alamat server WhatsApp tidak dapat ditemukan.');
  }
  if (!records.length) throw new HttpError(400, 'Alamat server WhatsApp tidak dapat ditemukan.');
  return records.map((r) => addressClass(r.address));
}

// resolveHost boleh diganti pada tes. Nama domain yang mengarah ke IP internal ditolak;
// IP loopback atau LAN yang ditulis langsung tetap boleh (gateway WhatsApp di klinik).
export async function cleanUrl(raw, resolveHost = resolveClasses) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new HttpError(400, 'Alamat server WhatsApp tidak valid. Contoh: https://wa.klinikanda.id'); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash) {
    throw new HttpError(400, 'Alamat server WhatsApp harus berbentuk https://... tanpa tambahan apa pun di belakangnya.');
  }
  const written = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(String(raw || '').trim());
  const writtenHost = (written ? written[1] : '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (/^\d+$/.test(writtenHost) || /^0x[0-9a-f.]+$/i.test(writtenHost)) {
    throw new HttpError(400, 'Alamat ini tidak diizinkan.');
  }
  if (u.protocol === 'http:' && !literalLocalName(u.hostname)) {
    throw new HttpError(400, 'Gunakan alamat https:// agar kunci akses tidak terkirim tanpa enkripsi. (http:// hanya boleh untuk server yang sama, mis. http://127.0.0.1:8080)');
  }
  const classes = await resolveHost(u.hostname);
  if (classes.some((c) => c === 'blocked')) throw new HttpError(400, 'Alamat ini tidak diizinkan.');
  if (classes.some((c) => c === 'loopback' || c === 'private') && !literalLocalName(u.hostname)) {
    throw new HttpError(400, 'Nama domain yang mengarah ke jaringan internal tidak diizinkan.');
  }
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

// ---------------------------------------------------------------- panggilan ke WhatsApp

async function call({ url, key }, method, path, body, idem) {
  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idem) headers['Idempotency-Key'] = idem;
  let res;
  try {
    res = await fetch(url + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { network: true, status: 0, json: null };
  }
  let json = null;
  try { json = JSON.parse((await res.text()).slice(0, 50_000)); } catch { /* bukan JSON */ }
  return { network: false, status: res.status, json };
}

// Mengubah balasan WhatsApp menjadi keputusan: ok | retry (coba lagi nanti) | perm (gagal tetap) | skip.
// link = masalah di sambungan itu sendiri, jadi sisa antrean juga ditunda.
function classify(r) {
  const msg = r.json?.error ? String(r.json.error).slice(0, 200) : '';
  if (r.network) return { retry: true, link: true, msg: 'Server WhatsApp tidak bisa dijangkau' };
  if (r.status >= 200 && r.status < 300) return { ok: true };
  if (r.status >= 300 && r.status < 400) return { retry: true, link: true, msg: 'Alamat server WhatsApp dialihkan ke tempat lain' };
  if (r.status === 401) return { retry: true, link: true, msg: 'Kunci akses ditolak WhatsApp (salah atau sudah dicabut)', auth: true };
  if (r.status === 403 && r.json?.code === 'BLOCKED') return { skip: true, msg: 'Nomor ini diblokir di WhatsApp' };
  if (r.status === 429) return { retry: true, link: true, msg: 'Batas kirim harian WhatsApp tercapai' };
  if (r.status === 503) return { retry: true, link: true, msg: 'WhatsApp belum tersambung' };
  if (r.status >= 500) return { retry: true, link: true, msg: 'WhatsApp sedang bermasalah' };
  return { perm: true, msg: msg || `Ditolak WhatsApp (kode ${r.status})` };
}

function friendlyTestError(r) {
  if (r.network) return 'Server WhatsApp tidak bisa dijangkau di alamat itu. Pastikan alamatnya benar dan server WhatsApp sedang menyala.';
  if (r.status === 401) return 'Kunci akses ditolak WhatsApp. Salin ulang kode terbaru dari WhatsApp.';
  if (r.status === 429) return 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.';
  if (r.status >= 300 && r.status < 400) return 'Alamat dialihkan ke tempat lain. Pakai alamat akhirnya (biasanya yang diawali https://).';
  if (r.status >= 500) return 'WhatsApp menjawab dengan galat. Coba lagi sebentar lagi.';
  return 'Alamat ini sepertinya bukan server WhatsApp, atau versinya terlalu lama.';
}

// Uji sambungan (GET /api/v1/ping). Melempar HttpError berbahasa awam bila gagal.
async function ping(cfg) {
  const r = await call(cfg, 'GET', '/api/v1/ping');
  if (!(r.status === 200 && r.json?.ok === true && r.json?.app)) throw new HttpError(400, friendlyTestError(r));
  return {
    brand: String(r.json.brand || r.json.client || '').slice(0, 100),
    wa: String(r.json.wa?.status || ''),
    scopes: Array.isArray(r.json.app.scopes) ? r.json.app.scopes.map(String) : [],
  };
}

function missingOf(scopes, needed = REQUIRED_SCOPES) {
  return needed.filter((s) => !scopes.includes(s));
}

const missingText = (m) => m.map((s) => SCOPE_LABEL[s] || s).join(', ');

// ---------------------------------------------------------------- sambung / putus / pengaturan

export async function connect({ code, url, key }) {
  const parsed = parseCode(code);
  const finalKey = parsed.key || String(key || '').trim();
  if (!finalKey) throw new HttpError(400, 'Tempel kode sambungan dari WhatsApp.');
  if (!parsed.key && !/^amk_[A-Za-z0-9]{4,16}\.[A-Za-z0-9_-]{16,}$/.test(finalKey)) throw new HttpError(400, 'Kunci akses tidak dikenali. Salin ulang dari WhatsApp.');
  const finalUrl = await cleanUrl(String(url || '').trim() || parsed.url);
  const info = await ping({ url: finalUrl, key: finalKey });
  const missing = missingOf(info.scopes);
  if (missing.length) throw new HttpError(400, `Kunci ini belum boleh ${missingText(missing)}. Minta admin WhatsApp memberi izin itu, atau buat kunci baru.`);
  const S = readAll();
  write({
    amnan_url: finalUrl, api_key: seal(finalKey), brand: info.brand, wa_status: info.wa, scopes: JSON.stringify(info.scopes),
    tested_at: new Date().toISOString(), last_error: '',
  });
  return { brand: info.brand, wa: info.wa };
}

export async function retest() {
  const S = readAll();
  const key = open(S.api_key);
  if (!key) throw new HttpError(409, 'Belum tersambung ke WhatsApp.');
  try {
    const info = await ping({ url: S.amnan_url, key });
    write({ brand: info.brand, wa_status: info.wa, scopes: JSON.stringify(info.scopes), tested_at: new Date().toISOString(), last_error: '', last_ok_at: new Date().toISOString() });
    return { ok: true, message: 'Sambungan baik.' };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    write({ tested_at: new Date().toISOString(), last_error: e.message });
    return { ok: false, message: e.message };
  }
}

export function disconnect() {
  tx(() => {
    write({ enabled: '0', api_key: '', brand: '', wa_status: '', scopes: '[]', tested_at: '', last_error: '', last_ok_at: '' });
    db.prepare("UPDATE integration_outbox SET status = 'skipped', last_error = 'Integrasi diputus sebelum terkirim' WHERE status = 'pending'").run();
  });
}

export function update(patch) {
  const S = readAll();
  const next = {};
  const bool = (v, name) => {
    if (typeof v !== 'boolean') throw new HttpError(400, `Nilai ${name} tidak valid`);
    return v ? '1' : '0';
  };
  const connected = !!S.api_key;
  if (patch.send_visit !== undefined) next.send_visit = bool(patch.send_visit, 'send_visit');
  if (patch.send_forms !== undefined) next.send_forms = bool(patch.send_forms, 'send_forms');
  if (patch.enabled !== undefined) {
    next.enabled = bool(patch.enabled, 'enabled');
    if (next.enabled === '1' && !connected) throw new HttpError(409, 'Sambungkan ke WhatsApp dulu sebelum menyalakan.');
  }
  write(next);
  return Object.keys(next);
}

// ---------------------------------------------------------------- antrean

const phoneOk = (p) => /^\d{8,15}$/.test(String(p || ''));

// Dipanggil DI DALAM transaksi pencatatan layanan (server/records.js). Tidak pernah melempar error.
export function enqueueVisit({ customer, serviceIds, day }) {
  try {
    const S = readAll();
    if (S.enabled !== '1' || S.send_visit !== '1' || !S.api_key) return;
    const names = db.prepare(`SELECT name FROM services WHERE id IN (${serviceIds.map(() => '?').join(',')}) ORDER BY position`).all(...serviceIds).map((r) => r.name);
    const visits = db.prepare('SELECT COUNT(DISTINCT batch) AS n FROM records WHERE customer_id = ?').get(customer.id).n;
    const phone = String(customer.phone || '');
    const when = new Date().toISOString();
    const payload = { name: customer.name, rm: customer.rm_no || '', services: names, visits, at: when };
    const skipped = !phoneOk(phone);
    db.prepare(`INSERT INTO integration_outbox (uid, created_at, customer_id, day, phone, payload, thanks, status, last_error)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(crypto.randomUUID(), when, customer.id, day, phone, JSON.stringify(payload), 0, skipped ? 'skipped' : 'pending', skipped ? 'Customer belum punya nomor WA yang valid' : '');
    if (!skipped) kick();
  } catch (err) {
    console.error(`[${new Date().toISOString()}] integrasi: gagal mengantre`, err);
  }
}

// ---------------------------------------------------------------- konfirmasi jadwal ke customer
// Dikirim lewat POST /api/v1/messages di WA-AMN (scope messages:send) dengan kind 'scheduleConfirm': teksnya diatur
// di Pengaturan WA-AMN. Hanya pesan biasa dalam 24 jam sejak pesan terakhir customer (gratis); di luar itu WA-AMN
// menolak 409 WINDOW_CLOSED -> gagal tetap (tidak dicoba ulang) dan staf diberi tahu untuk menghubungi manual.
export const FORM_SCOPE = 'messages:send';

/** Bisa mengirim otomatis? -> { ready, reason } (reason dalam bahasa awam untuk dashboard). */
export function formSendReady() {
  const S = readAll();
  if (!S.api_key) return { ready: false, reason: 'Acesio belum tersambung ke WhatsApp (menu Integrasi).' };
  if (S.enabled !== '1') return { ready: false, reason: 'Integrasi WhatsApp belum dinyalakan (menu Integrasi).' };
  if (S.send_forms !== '1') return { ready: false, reason: 'Kirim form ke customer dimatikan di menu Integrasi.' };
  if (!scopesOf(S).includes(FORM_SCOPE)) return { ready: false, reason: 'Kunci WhatsApp belum boleh mengirim pesan (izin messages:send). Minta admin WA-AMN memberi izin itu, lalu tekan Uji sambungan.' };
  return { ready: true, reason: '' };
}

// Dipanggil DI DALAM transaksi pembuatan link. Tidak pernah melempar; mengembalikan id antrean atau null.
// notBefore (ms): jangan kirim sebelum waktu ini (mis. jam tenang malam hari).
export function enqueueFormMessage({ linkId, customerId, name, phone, day, kind = 'scheduleConfirm', vars, notBefore = 0 }) {
  try {
    const skipped = !phoneOk(phone);
    const info = db.prepare(`INSERT INTO integration_outbox (uid, created_at, customer_id, day, phone, payload, thanks, status, next_at, last_error, kind, link_id)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'form', ?)`).run(
      crypto.randomUUID(), new Date().toISOString(), customerId, day || '', String(phone || ''),
      JSON.stringify({ name, kind, vars }), skipped ? 'skipped' : 'pending', Number(notBefore) || 0,
      skipped ? 'Customer belum punya nomor WA yang valid' : '', linkId,
    );
    const id = Number(info.lastInsertRowid);
    syncFormLink({ id, kind: 'form', link_id: linkId });
    if (!skipped) kick();
    return id;
  } catch (err) {
    console.error(`[${new Date().toISOString()}] integrasi: gagal mengantre link form`, err);
    return null;
  }
}

// Konfirmasi jadwal yang ditolak karena customer > 24 jam tidak chat bukan gangguan integrasi: tetap "gagal" di
// jadwalnya (staf menghubungi manual), tetapi tidak membuat status integrasi "Perlu perhatian" dan tidak dikirim ulang.
export const WINDOW_MSG = 'Lewat 24 jam sejak pesan terakhir customer, jadi tidak dikirim (agar tidak berbayar).';
const REAL_FAILED = "status = 'failed' AND NOT (kind = 'form' AND last_error LIKE 'Lewat 24 jam%')";
const LINK_STATUS = { pending: 'antre', sent: 'terkirim', failed: 'gagal', skipped: 'dilewati' };
// Salin status antrean ke link form (dashboard membaca dari link). via = 'text' | 'template' dari WA-AMN.
function syncFormLink(row, via = '') {
  if (row.kind !== 'form' || !row.link_id) return;
  const o = db.prepare('SELECT status, last_error, sent_at, attempts FROM integration_outbox WHERE id = ?').get(row.id);
  if (!o) return;
  const err = o.status === 'pending' && o.attempts > 0 ? o.last_error : (o.status === 'failed' || o.status === 'skipped' ? o.last_error : '');
  db.prepare(`UPDATE customer_form_links SET send_status = ?, send_error = ?, sent_at = ?, outbox_id = ?${via ? ', send_via = ?' : ''} WHERE id = ?`)
    .run(...[LINK_STATUS[o.status] || o.status, err, o.sent_at || '', row.id, ...(via ? [via] : []), row.link_id]);
}

// Hanya data: kontak (profil + kunjungan) dan kejadian. Kolom outbox.thanks tersisa dari skema lama dan selalu 0.
// Link form: satu langkah, kirim pesan.
const steps = (row) => (row?.kind === 'form' ? ['message'] : ['contact', 'event']);
const trim500 = (s) => String(s).slice(0, 500);

async function runStep(name, row, p, cfg, S) {
  const slug = S.app_slug || 'acesio';
  const idem = (suffix = '') => `${row.uid}-${name}${suffix}`;
  if (name === 'message') {
    const body = p.kind ? { phone: row.phone, name: p.name, kind: p.kind, vars: p.vars || {} } : { phone: row.phone, name: p.name, text: p.text };
    return call(cfg, 'POST', '/api/v1/messages', body, idem());
  }
  if (name === 'contact') {
    return call(cfg, 'PUT', `/api/v1/contacts/${row.phone}`, {
      name: p.name,
      data: { rmNo: String(p.rm || ''), visits: Number(p.visits) || 0, lastVisitAt: p.at, lastServices: trim500((p.services || []).join(', ')) },
    }, idem());
  }
  if (name === 'event') {
    const send = (s) => call(cfg, 'POST', '/api/v1/events', {
      type: `${s}.visit_recorded`, phone: row.phone, name: p.name,
      summary: trim500(`Kunjungan dicatat di Acesio: ${(p.services || []).join(', ') || '-'}${p.rm ? ` (RM ${p.rm})` : ''}`),
      data: { rmNo: String(p.rm || ''), services: (p.services || []).length },
    }, idem(`-${s}`));
    let r = await send(slug);
    // WhatsApp hanya menerima kejadian berawalan nama aplikasi milik kunci. Bila beda dari bawaan, ikuti dan ingat.
    const m = r.status === 403 && r.json?.code === 'FORBIDDEN_SCOPE' && /berawalan "([a-z][a-z0-9-]*)\./.exec(String(r.json?.error || ''));
    if (m && m[1] !== slug) {
      write({ app_slug: m[1] });
      r = await send(m[1]);
    }
    return r;
  }
  return { status: 0, network: false, json: { error: `Langkah tidak dikenal: ${name}` } };
}

async function deliver(row, cfg, S) {
  let p;
  try { p = JSON.parse(row.payload); } catch { p = {}; }
  const list = steps(row);
  let via = '';
  for (let i = row.done_steps; i < list.length; i++) {
    const res = await runStep(list[i], row, p, cfg, S);
    const d = classify(res);
    if (d.ok) {
      if (list[i] === 'message') via = String(res.json?.via || 'text');
      db.prepare('UPDATE integration_outbox SET done_steps = ? WHERE id = ?').run(i + 1, row.id);
      continue;
    }
    if (d.skip) {
      db.prepare("UPDATE integration_outbox SET status = 'skipped', last_error = ? WHERE id = ?").run(d.msg, row.id);
      syncFormLink(row);
      return { link: false };
    }
    if (d.auth) write({ last_error: d.msg });
    const attempts = row.attempts + 1;
    const windowClosed = row.kind === 'form' && res.json?.code === 'WINDOW_CLOSED';
    if (windowClosed) {
      d.msg = `${WINDOW_MSG} ${res.json?.admin_reminded ? 'Chat sudah ditandai Perlu perhatian di WA-AMN: hubungi customer manual atau kirim pengingat jadwal dari sana.' : 'Hubungi customer manual.'}`;
      d.perm = true;
    }
    if (d.perm || attempts > RETRY_DELAYS_SEC.length) {
      db.prepare("UPDATE integration_outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?").run(attempts, d.msg, row.id);
      if (windowClosed) {
        notifyStaff({ type: NT.pengajuan_baru, title: 'Konfirmasi jadwal tidak terkirim: hubungi customer manual', body: `${p.name || 'Customer'} · ${row.day || ''} · lewat 24 jam` });
      }
    } else {
      const next = Date.now() + RETRY_DELAYS_SEC[attempts - 1] * 1000;
      db.prepare('UPDATE integration_outbox SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?').run(attempts, next, d.msg, row.id);
    }
    syncFormLink(row);
    return { link: !!d.link };
  }
  const now = new Date().toISOString();
  // Link form: isi pesan (berisi link) tidak perlu disimpan lagi setelah terkirim.
  const keep = row.kind === 'form' ? JSON.stringify({ name: p.name, kind: p.kind || '' }) : row.payload;
  db.prepare("UPDATE integration_outbox SET status = 'sent', sent_at = ?, last_error = '', payload = ? WHERE id = ?").run(now, keep, row.id);
  syncFormLink(row, via);
  write({ last_ok_at: now, last_error: '' });
  return { link: false };
}

let timer = null;
let busy = false;
let kickTimer = null;

export async function tick() {
  if (busy) return;
  busy = true;
  try {
    const S = readAll();
    const key = open(S.api_key);
    if (S.enabled !== '1' || !key) return;
    const cfg = { url: S.amnan_url, key };
    for (let i = 0; i < 25; i++) {
      const row = db.prepare("SELECT * FROM integration_outbox WHERE status = 'pending' AND next_at <= ? ORDER BY id LIMIT 1").get(Date.now());
      if (!row) break;
      const r = await deliver(row, cfg, readAll());
      if (r.link) break; // sambungan bermasalah: jangan menghantam WhatsApp dengan sisa antrean
    }
    db.prepare("DELETE FROM integration_outbox WHERE status IN ('sent','skipped') AND created_at < ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString());
  } catch (err) {
    if (!/not open|closed/i.test(String(err?.message))) console.error(`[${new Date().toISOString()}] integrasi: pekerja error`, err);
  } finally {
    busy = false;
  }
}

function kick() {
  if (kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; tick(); }, 400);
  kickTimer.unref();
}

export function startWorker() {
  if (timer) return;
  timer = setInterval(tick, 5000);
  timer.unref();
  kick();
}

export function stopWorker() {
  clearInterval(timer);
  clearTimeout(kickTimer);
  timer = null;
  kickTimer = null;
}

export function retryFailed() {
  const ids = db.prepare(`SELECT id, kind, link_id FROM integration_outbox WHERE ${REAL_FAILED}`).all();
  const r = db.prepare(`UPDATE integration_outbox SET status = 'pending', attempts = 0, next_at = 0, last_error = '' WHERE ${REAL_FAILED}`).run();
  for (const row of ids) syncFormLink(row);
  if (r.changes) kick();
  return Number(r.changes);
}

// ---------------------------------------------------------------- kunci untuk server WhatsApp (BOT_API_KEY)
// Dibuat dan dicabut dari dashboard, jadi tidak perlu membuka .env. Yang disimpan hanya hash SHA-256 dan
// 8 huruf pertama sebagai petunjuk; kunci utuh tampil SEKALI saat dibuat. BOT_API_KEY di .env tetap jadi cadangan.
const BOT_KEY_ROWS = ['bot_key_hash', 'bot_key_hint', 'bot_key_at'];
const botRow = (k) => db.prepare('SELECT value FROM integration_settings WHERE key = ?').get(k)?.value || '';

/** Hash (hex SHA-256) kunci dari dashboard, atau '' bila belum dibuat. */
export const botKeyHash = () => botRow('bot_key_hash');

export function createBotKey() {
  const key = 'acb_' + crypto.randomBytes(24).toString('base64url');
  write({
    bot_key_hash: crypto.createHash('sha256').update(key).digest('hex'),
    bot_key_hint: key.slice(0, 8),
    bot_key_at: new Date().toISOString(),
  });
  return key;
}

export function revokeBotKey() {
  const del = db.prepare('DELETE FROM integration_settings WHERE key = ?');
  tx(() => { for (const k of BOT_KEY_ROWS) del.run(k); });
}

export function botKeyInfo() {
  if (botKeyHash()) return { active: true, source: 'dashboard', hint: botRow('bot_key_hint') + '••••••••', created_at: botRow('bot_key_at') };
  if (process.env.BOT_API_KEY) return { active: true, source: 'env', hint: '', created_at: '' };
  return { active: false, source: 'none', hint: '', created_at: '' };
}

// ---------------------------------------------------------------- tampilan untuk dashboard

const hintOf = (key) => {
  const id = String(key || '').split('.')[0];
  return id ? `${id}.••••••••` : '';
};

export function state() {
  const S = readAll();
  const key = open(S.api_key);
  const scopes = scopesOf(S);
  const n = (sql, ...a) => db.prepare(sql).get(...a).n;
  const day = new Date(Date.now() - 86_400_000).toISOString();
  const stats = {
    pending: n("SELECT COUNT(*) AS n FROM integration_outbox WHERE status = 'pending'"),
    failed: n(`SELECT COUNT(*) AS n FROM integration_outbox WHERE ${REAL_FAILED}`),
    sent_24h: n("SELECT COUNT(*) AS n FROM integration_outbox WHERE status = 'sent' AND sent_at >= ?", day),
    last_ok_at: S.last_ok_at || '',
  };
  const FORM_LABEL = { scheduleConfirm: 'Konfirmasi jadwal' };
  const recent = db.prepare('SELECT id, created_at, status, attempts, last_error, payload, kind FROM integration_outbox ORDER BY id DESC LIMIT 8').all().map((r) => {
    let p = {};
    try { p = JSON.parse(r.payload); } catch { /* abaikan */ }
    const services = r.kind === 'form' ? (FORM_LABEL[p.kind] || 'Pesan ke customer') : (p.services || []).join(', ');
    return { id: r.id, at: r.created_at, status: r.status, error: r.last_error, customer: p.name || '', services };
  });
  const connected = !!(S.api_key && key);
  const enabled = connected && S.enabled === '1';
  let status = 'none';
  if (connected) status = !enabled ? 'paused' : (S.last_error || stats.failed > 0 ? 'problem' : 'on');
  return {
    status, connected, enabled,
    url: connected ? S.amnan_url : '', key_hint: connected ? hintOf(key) : '', brand: S.brand,
    wa_status: S.wa_status, scopes,
    missing_scopes: missingOf(scopes).map((s) => SCOPE_LABEL[s] || s),
    tested_at: S.tested_at, last_error: S.last_error,
    send_visit: S.send_visit === '1',
    send_forms: S.send_forms === '1',
    can_send_forms: scopes.includes(FORM_SCOPE),
    public_url: String(process.env.PUBLIC_URL || '').trim(),
    stats, recent,
    // Arah sebaliknya (WhatsApp membaca data customer Acesio) memakai kunci yang dibuat di dashboard (atau BOT_API_KEY di .env).
    amnan_can_read: botKeyInfo().active,
    bot_key: botKeyInfo(),
  };
}
