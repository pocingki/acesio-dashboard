import { api } from './api.js';
import {
  todayInTz, closeAllModals, h, icon, toast, fmtDate, fmtDay, fmtTime, fmtPhone, fmtNum, fmtRp, serviceCard, openModal, confirmDialog, emptyState,
  statusPill, empPill, field, EMP_LABEL, ROLE_LABEL,
} from './ui.js';
import { createShell } from './shell.js';
import { donutCard } from './charts.js';
import {
  customersView, createGate, downloadButton, tableWrap, pagerNodes, rangeLabel, NO_CTX, toBase64,
} from './customers.js';
import { auditView } from './audit.js';
import { integrationItem } from './integration.js';
import { groupRecords, customerGroups } from './groups.js';
import { scheduleView, openDetail as openScheduleDetail, approveRequest, canApprove } from './schedules.js';
import { fmtTimeRange, servicesSummary } from './schedule-ui.js';
import { notificationBell } from './notify.js';
import { letterheadView } from './letterhead.js';

const isAbort = (e) => e?.name === 'AbortError';
const ATT_PAGE_SIZE = 50;

export function renderStaffApp(root, user, { onLogout }) {
  const sv = user.role === 'supervisor';
  const staff = sv || user.role === 'admin'; // admin: Pengaturan Layanan (+ komisi) dan Akun User (hanya akun terapis)
  const tabs = [{ id: 'report', label: 'Laporan' }, { id: 'customers', label: 'Customer' }, { id: 'schedule', label: 'Jadwal' }];
  if (staff) {
    tabs.push({
      label: 'Pengaturan',
      items: [
        { id: 'services', label: 'Pengaturan Layanan', desc: 'Nama, foto, dan komisi layanan' },
        { id: 'accounts', label: 'Akun User', desc: sv ? 'Pengguna dan hak akses' : 'Akun terapis' },
        ...(sv ? [
          integrationItem(),
          { id: 'letterhead', label: 'Kop Surat', desc: 'Kop untuk Surat Persetujuan S&K (PDF)' },
          { id: 'audit', label: 'Log Audit', desc: 'Riwayat aktivitas pengguna' },
        ] : []),
      ],
    });
  }
  let shell;
  const bell = notificationBell({
    goTo: (tab, params) => (tab === 'customers' ? shell.select(tab) : shell.select('schedule', { day: params?.day, status: 'menunggu' })),
  });
  shell = createShell({
    user, onLogout, tabs, actions: [bell],
    // ctx = { signal, isCurrent() } dari shell.select; NO_CTX hanya cadangan bila shell lama.
    onSelect: (id, main, ctx) => {
      const c = ctx || NO_CTX;
      closeAllModals();
      if (id === 'report') reportView(main, user, c);
      else if (id === 'customers') customersView(main, user, c);
      else if (id === 'schedule') scheduleView(main, user, c);
      else if (id === 'services' && staff) settingsView(main, c);
      else if (id === 'audit' && sv) auditView(main, c);
      else if (id === 'letterhead' && sv) letterheadView(main, c);
      else if (id === 'accounts' && staff) accountsView(main, user, c);
    },
  });
  const baseDispose = shell.dispose;
  shell.dispose = () => { bell.dispose(); baseDispose(); };
  root.append(shell.el);
  shell.open('report');
}

// ---------- periode (fungsi murni, diekspor untuk tes) ----------
export function addDays(ymd, n) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export const RANGE_ERROR = 'Tanggal awal tidak boleh setelah tanggal akhir';
export const rangeError = (from, to) => (from && to && from > to ? RANGE_ERROR : '');

// kind: 'today' | 'week' (7 hari terakhir termasuk hari ini) | 'month' (tanggal 1 sampai hari ini) | 'all'
export function quickRange(kind, today) {
  if (kind === 'today') return { from: today, to: today };
  if (kind === 'week') return { from: addDays(today, -6), to: today };
  if (kind === 'month') return { from: `${today.slice(0, 8)}01`, to: today };
  return { from: '', to: '' };
}
const QUICK = [['today', 'Hari ini'], ['week', '7 hari'], ['month', 'Bulan ini'], ['all', 'Semua']];

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'user';
const stampOf = (from, to) => (from || to ? `${from || 'awal'}_${to || 'akhir'}` : 'semua');

// ======================= LAPORAN =======================
function reportView(main, user, ctx) {
  const sv = user.role === 'supervisor' || user.role === 'admin'; // = melihat komisi (admin kini juga mengatur komisi)
  const gate = createGate(ctx); // ringkasan, grafik, data user
  const attGate = createGate(ctx); // Laporan Kinerja (berhalaman)
  // Default: hanya hari ini. Kosongkan tanggal untuk melihat keseluruhan.
  let todayStr = todayInTz();
  const from = h('input', { class: 'input', type: 'date', value: todayStr });
  const to = h('input', { class: 'input', type: 'date', value: todayStr });
  const rangeMsg = h('p', { class: 'error range-msg', role: 'alert' });
  const stats = h('div', { class: 'stats' });
  const chartsBox = h('div', { class: 'charts' });
  const attChips = h('div');
  const attInfo = h('p', { class: 'muted', role: 'status' });
  const attTable = h('div');
  const attPager = h('nav', { class: 'pager', 'aria-label': 'Halaman laporan kinerja' });
  const usersBox = h('div');
  const pendingBox = h('div', { class: 'mb' }); // tugas yang SOAP-nya sudah diisi, menunggu approve (semua tanggal)
  const pendingHead = h('h2', null, 'Tugas menunggu approve');
  let usageData = [];
  let attPage = 1;

  const period = () => { const p = new URLSearchParams(); if (from.value) p.set('from', from.value); if (to.value) p.set('to', to.value); return p; };
  const qs = (extra = {}) => { const p = period(); for (const [k, v] of Object.entries(extra)) p.set(k, v); return p.toString(); };
  const checkRange = () => rangeError(from.value, to.value);

  // Unduhan: tolak periode terbalik, hitung URL saat diklik.
  const exportTarget = (format, extra = {}, base = 'laporan') => {
    const msg = checkRange();
    if (msg) { toast(msg, 'err'); return null; }
    return { url: `/api/staff/export?${qs({ ...extra, format })}`, filename: `${base}-${stampOf(from.value, to.value)}.${format}` };
  };

  const stat = (label, value, { hero, sub, onClick } = {}) => {
    const body = [h('div', { class: 'stat__label' }, label), h('div', { class: 'stat__value' }, value), sub ? h('div', { class: 'stat__sub' }, sub) : null];
    return onClick
      ? h('button', { class: `stat stat--btn${hero ? ' stat--hero' : ''}`, type: 'button', onclick: onClick }, body)
      : h('div', { class: `stat${hero ? ' stat--hero' : ''}` }, body);
  };

  function showUsage() {
    const total = usageData.reduce((a, s) => a + s.uses, 0);
    openModal({
      title: 'Pemakaian layanan', wide: false,
      content: h('div', null,
        h('p', { class: 'muted' }, `${fmtNum(total)} pelayanan dari input user${from.value || to.value ? ' pada periode terpilih' : ''}.`),
        h('div', { class: 'usage usage--list' }, usageRowEls(usageData))),
    });
  }
  function usageRowEls(rows) {
    const max = Math.max(1, ...rows.map((r) => r.uses));
    return rows.map((r) => {
      const el = h('div', { class: `usage__row${r.uses ? '' : ' is-zero'}` },
        h('span', { class: 'usage__label' }, r.name),
        h('b', null, fmtNum(r.uses)));
      el.style.setProperty('--w', `${(r.uses / max) * 100}%`);
      el.title = r.name;
      return el;
    });
  }

  // ---------- periode cepat ----------
  const quickBtns = QUICK.map(([kind, label]) => h('button', {
    class: 'btn btn--ghost btn--sm btn--toggle', type: 'button', 'aria-pressed': 'false',
    onclick: () => {
      const r = quickRange(kind, todayInTz());
      from.value = r.from; to.value = r.to;
      onRangeChange();
    },
  }, label));
  function syncQuick() {
    const now = todayInTz();
    QUICK.forEach(([kind], i) => {
      const r = quickRange(kind, now);
      quickBtns[i].setAttribute('aria-pressed', String(r.from === from.value && r.to === to.value));
    });
  }

  // ---------- tugas menunggu approve (tidak mengikuti periode: semua yang masih menunggu) ----------
  const pendingGate = createGate(ctx);
  async function loadPending() {
    const req = pendingGate.begin();
    try {
      const { schedules, total } = await api('/api/staff/schedules?status=menunggu', { signal: req.signal });
      if (!req.ok()) return;
      pendingHead.textContent = total ? `Tugas menunggu approve (${fmtNum(total)})` : 'Tugas menunggu approve';
      if (!schedules.length) {
        pendingBox.replaceChildren(h('p', { class: 'muted' }, 'Tidak ada tugas yang menunggu approve. Tugas muncul di sini setelah terapis selesai melayani dan mengisi SOAP.'));
        return;
      }
      pendingBox.replaceChildren(tableWrap(h('table', null,
        h('thead', null, h('tr', null, ['Tanggal', 'Terapis', 'Customer', 'Layanan', 'SOAP diisi', ''].map((t) => h('th', null, t || h('span', { class: 'sr-only' }, 'Aksi'))))),
        h('tbody', null, schedules.map((s) => {
          const actions = [];
          const view = h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openScheduleDetail(s, ctx, { onChanged: loadAll }) }, 'Lihat SOAP');
          actions.push(view);
          if (canApprove(s)) {
            const ok = h('button', { class: 'btn btn--primary btn--sm', type: 'button' }, 'Approve');
            ok.addEventListener('click', () => approveRequest(s, { btns: actions, onDone: () => { if (ctx.isCurrent()) loadAll(); } }));
            actions.push(ok);
          }
          return h('tr', null,
            h('td', { class: 'nowrap', 'data-label': 'Tanggal' }, fmtDay(s.day), h('br'), h('small', { class: 'muted' }, fmtTimeRange(s.start_time, s.end_time))),
            h('td', { 'data-label': 'Terapis' }, s.user?.name || '-'),
            h('td', { 'data-label': 'Customer' }, h('b', null, s.customer?.name || '-'), h('br'), h('small', { class: 'muted' }, s.customer?.rm_no ? `No RM ${s.customer.rm_no}` : '')),
            h('td', { 'data-label': 'Layanan' }, servicesSummary(s.services)),
            h('td', { class: 'nowrap', 'data-label': 'SOAP diisi' }, s.soap_at ? fmtDate(s.soap_at) : '-'),
            h('td', { 'data-label': 'Aksi' }, h('div', { class: 'row-actions' }, ...actions,
              canApprove(s) ? null : h('small', { class: 'muted' }, 'Batas approve lewat'))));
        }))), 'Tabel tugas menunggu approve'),
      total > schedules.length ? h('p', { class: 'muted' }, `Menampilkan ${fmtNum(schedules.length)} dari ${fmtNum(total)}. Sisanya ada di tab Jadwal (filter Menunggu approve).`) : null);
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      pendingBox.replaceChildren(emptyState('Daftar menunggu approve belum bisa dimuat', e.message));
    }
  }

  // ---------- ringkasan, grafik, data user ----------
  async function loadAll() {
    const req = gate.begin();
    loadAttendance();
    loadPending();
    try {
      const [{ summary, attendance }, { users }, { usage }, { charts }] = await Promise.all([
        api(`/api/staff/summary?${qs()}`, { signal: req.signal }),
        api(`/api/staff/users?${qs()}`, { signal: req.signal }),
        api(`/api/staff/usage?${qs()}`, { signal: req.signal }),
        api(`/api/staff/charts?${qs()}`, { signal: req.signal }),
      ]);
      if (!req.ok()) return; // permintaan basi: jangan menimpa hasil terbaru
      usageData = usage;
      stats.replaceChildren(
        ...[
          sv ? stat('Total komisi', fmtRp(summary.commission), { hero: true }) : null,
          stat('Total customer', fmtNum(summary.customers)),
          stat('Total pelayanan', fmtNum(summary.services), { sub: 'Klik untuk rincian per layanan', onClick: showUsage }),
          stat('Hari terlambat', fmtNum(attendance.late), { sub: `${fmtNum(attendance.on_time)} tepat waktu · ${fmtNum(attendance.pending)} menunggu approve` }),
        ].filter(Boolean));

      chartsBox.replaceChildren(
        donutCard({ title: 'Kunjungan', subtitle: 'Per terapis · periode terpilih', unit: 'kunjungan', data: charts.visits }),
        donutCard({ title: 'Layanan', subtitle: 'Pemakaian layanan · periode terpilih', unit: 'layanan', data: charts.services }),
        donutCard({ title: 'New customer', subtitle: 'Angka tengah = customer baru pada periode terpilih (default hari ini)', unit: 'customer', centerUnit: 'baru', data: charts.customers }),
        donutCard({ title: 'Jenis kelamin', subtitle: 'Seluruh data customer', unit: 'customer', data: charts.gender }));

      attChips.replaceChildren(h('div', { class: 'summary-chips' },
        h('span', { class: 'pill pill--late' }, `${fmtNum(attendance.late)} terlambat`),
        h('span', { class: 'pill pill--ok' }, `${fmtNum(attendance.on_time)} tepat waktu`),
        h('span', { class: 'pill pill--wait' }, `${fmtNum(attendance.pending)} menunggu approve`),
        h('span', { class: 'pill pill--off' }, `${fmtNum(attendance.expired)} tidak di-approve (tidak dihitung)`)));

      usersBox.replaceChildren(users.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null,
            h('th', null, 'Nama user'), h('th', { class: 'num' }, 'Total customer'), h('th', { class: 'num' }, 'Total pelayanan'),
            sv ? h('th', { class: 'num' }, 'Total komisi') : null, h('th', { class: 'num' }, 'Terlambat (hari)'))),
          h('tbody', null, users.map((u) => {
            const tr = h('tr', { class: 'is-link', tabindex: '0', role: 'button', 'aria-label': `Lihat detail ${u.name}` },
              h('td', { 'data-label': 'Nama user' }, h('b', null, u.name), ' ', u.active ? null : h('span', { class: 'pill pill--off' }, 'Nonaktif'), h('small', null, `@${u.username}`)),
              h('td', { class: 'num', 'data-label': 'Total customer' }, fmtNum(u.total_customers)),
              h('td', { class: 'num', 'data-label': 'Total pelayanan' }, fmtNum(u.total_services)),
              sv ? h('td', { class: 'num', 'data-label': 'Total komisi' }, fmtRp(u.total_commission)) : null,
              h('td', { class: 'num', 'data-label': 'Terlambat (hari)' }, fmtNum(u.late_days)));
            const open = () => openUserDetail(u, user, { period, checkRange, onChanged: loadAll, ctx });
            tr.addEventListener('click', open);
            tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
            return tr;
          }))), 'Tabel data user')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada user', 'Buat akun user di tab Akun User.')));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      stats.replaceChildren();
      chartsBox.replaceChildren();
      attChips.replaceChildren();
      usersBox.replaceChildren(emptyState('Laporan belum bisa dimuat', e.message));
    }
  }

  // ---------- Laporan Kinerja (berhalaman, kontrak F) ----------
  async function loadAttendance() {
    const req = attGate.begin();
    try {
      const { rows, total, page_size: size, today } = await api(`/api/staff/attendance?${qs({ page: attPage, page_size: ATT_PAGE_SIZE })}`, { signal: req.signal });
      if (!req.ok()) return;
      const pageSize = size || ATT_PAGE_SIZE;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      if (attPage > pages) { attPage = pages; return loadAttendance(); }
      attInfo.textContent = rangeLabel({ offset: (attPage - 1) * pageSize, shown: rows.length, total, noun: 'baris' });
      attTable.replaceChildren(rows.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null, h('th', null, 'Tanggal'), h('th', null, 'User'), h('th', { class: 'num' }, 'Customer'), h('th', { class: 'num' }, 'Pelayanan'), h('th', null, 'Status'))),
          h('tbody', null, rows.map((r) => {
            const tr = h('tr', { class: 'is-link', tabindex: '0', role: 'button', 'aria-label': `Buka data ${r.user_name} tanggal ${r.day}` },
              h('td', { class: 'nowrap', 'data-label': 'Tanggal' }, fmtDay(r.day)),
              h('td', { 'data-label': 'User' }, h('b', null, r.user_name)),
              h('td', { class: 'num', 'data-label': 'Customer' }, fmtNum(r.customers)),
              h('td', { class: 'num', 'data-label': 'Pelayanan' }, fmtNum(r.services)),
              h('td', { 'data-label': 'Status' }, statusPill(r.late, r.day < today), r.reviewed_by ? h('small', null, `oleh ${r.reviewed_by}`) : null));
            const open = () => openUserDetail({ id: r.user_id, name: r.user_name }, user, { day: r.day, period, checkRange, onChanged: loadAll, ctx });
            tr.addEventListener('click', open);
            tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
            return tr;
          }))), 'Tabel laporan kinerja', 'table-wrap--scroll')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada data', 'Belum ada input user pada tanggal yang dipilih.')));
      attPager.replaceChildren(...pagerNodes({ page: attPage, pages, onPage: (p) => { attPage = p; loadAttendance(); } }));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      attInfo.textContent = '';
      attTable.replaceChildren(emptyState('Laporan kinerja belum bisa dimuat', e.message));
      attPager.replaceChildren();
    }
  }

  function onRangeChange() {
    const msg = checkRange();
    rangeMsg.textContent = msg;
    for (const el of [from, to]) { if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid'); }
    syncQuick();
    if (msg) return; // jangan memuat periode terbalik; tampilan lama tetap
    attPage = 1;
    loadAll();
  }
  from.addEventListener('change', onRangeChange);
  to.addEventListener('change', onRangeChange);

  main.append(
    h('div', { class: 'page-head' },
      h('div', null, h('h1', null, 'Laporan'), h('p', { class: 'muted' }, 'Rekap input semua user. Default menampilkan hari ini; ubah atau kosongkan tanggal untuk periode lain.')),
      h('div', { class: 'toolbar' },
        field('Dari tanggal', from), field('Sampai tanggal', to),
        h('div', { class: 'field' }, h('span', { class: 'label' }, 'Tarik data'),
          h('div', { class: 'toolbar toolbar--export' }, downloadButton('CSV', () => exportTarget('csv')), downloadButton('Excel', () => exportTarget('xlsx')))))),
    h('div', { class: 'quick', role: 'group', 'aria-label': 'Periode cepat' }, h('span', { class: 'label' }, 'Periode cepat'), quickBtns),
    h('div', { class: 'section-head' }, pendingHead),
    pendingBox,
    rangeMsg,
    stats,
    h('div', { class: 'section-head' }, h('h2', null, 'Grafik customer')),
    chartsBox,
    h('div', { class: 'section-head' }, h('h2', null, 'Laporan Kinerja')),
    attChips, attInfo, attTable, attPager,
    h('div', { class: 'section-head' }, h('h2', null, 'Data user')),
    usersBox);
  syncQuick();
  loadAll();

  // Angka "New customer" mengikuti customer baru secara otomatis: muat ulang berkala selama tab ini tampil,
  // dan saat tab browser kembali aktif. Bila periode masih default "hari ini" dan tanggal berganti (lewat tengah malam),
  // periode ikut maju ke hari yang baru.
  const refresh = () => {
    if (document.hidden || !ctx.isCurrent()) return;
    const was = todayStr;
    const now = todayInTz();
    if (now !== was) { todayStr = now; if (from.value === was && to.value === was) { from.value = now; to.value = now; syncQuick(); } }
    if (!checkRange()) loadAll();
  };
  const timer = setInterval(refresh, 30000);
  document.addEventListener('visibilitychange', refresh, { signal: ctx.signal });
  ctx.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
}

// ======================= DETAIL USER + APPROVE =======================
// Status satu tanggal untuk pemilih tanggal. late: 1 terlambat, 0 tepat waktu, null belum di-approve.
export function dayState(late, day, today) {
  if (late != null) return late ? { dot: 'dot--late', text: 'Terlambat' } : { dot: 'dot--ok', text: 'Tepat waktu' };
  return day < today ? { dot: 'dot--off', text: 'Tidak di-approve' } : { dot: '', text: 'Menunggu approve' };
}

function openUserDetail(u, me, { day: startDay, period, checkRange, onChanged, ctx = NO_CTX }) {
  const sv = me.role === 'supervisor';
  const seesComm = sv || me.role === 'admin';
  const gate = createGate(ctx);
  const body = h('div', null, h('p', { class: 'muted' }, 'Memuat…'));
  openModal({ title: u.name, content: body, size: 'detail', onClose: () => gate.cancel() });

  async function load(day) {
    const req = gate.begin(); // klik tanggal beruntun: hanya yang terakhir yang tampil
    body.setAttribute('aria-busy', 'true');
    try {
      const d = await api(`/api/staff/users/${u.id}/detail${day ? `?day=${encodeURIComponent(day)}` : ''}`, { signal: req.signal });
      if (!req.ok()) return;
      render(d);
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      body.replaceChildren(emptyState('Detail belum bisa dimuat', e.message));
    } finally {
      if (req.ok()) body.removeAttribute('aria-busy');
    }
  }

  // ---------- pemilih tanggal (90 hari terakhir yang punya data) ----------
  function dayPicker(d) {
    const list = (d.days || []).slice();
    if (d.day && !list.some((x) => x.day === d.day)) {
      list.unshift({ day: d.day, services: d.records.length, customers: new Set(d.records.map((r) => r.customer_id)).size, late: d.review ? (d.review.late ? 1 : 0) : null });
    }
    if (!list.length) return null;
    let active = null;
    const btns = list.map((x) => {
      const st = dayState(x.late, x.day, d.today);
      const on = x.day === d.day;
      const b = h('button', {
        class: `day${on ? ' is-active' : ''}`, type: 'button', 'aria-pressed': String(on),
        'aria-label': `${fmtDay(x.day)}: ${st.text}, ${fmtNum(x.services)} pelayanan`,
        onclick: () => { if (!on) load(x.day); },
      },
      h('b', null, fmtDay(x.day, true)),
      h('small', null, h('span', { class: `dot ${st.dot}`, 'aria-hidden': 'true' }), st.text),
      h('small', null, `${fmtNum(x.services)} pelayanan`));
      if (on) active = b;
      return b;
    });
    return { el: h('div', { class: 'detail__days' },
      h('h4', { class: 'detail__label' }, `Pilih tanggal · ${fmtNum(list.length)} hari terakhir yang ada data`),
      h('div', { class: 'days', role: 'group', 'aria-label': 'Pilih tanggal' }, btns)), active };
  }

  // ---------- kartu persetujuan ----------
  // Approve baru hanya pada hari yang sama (d.today). Hari lewat: kartu hanya baca.
  function approveBox(d) {
    if (!d.day) return null;
    const dayLabel = fmtDay(d.day);
    const isToday = d.day === d.today;
    const lockText = icon('lock', 14);
    const head = (badge) => h('header', { class: 'approve__head' },
      h('div', null, h('h3', { class: 'approve__title' }, 'Persetujuan data'), h('p', { class: 'approve__date' }, dayLabel)), badge);

    // Dua pilihan besar (kartu radio): tepat waktu / terlambat
    function choices(initial, onChange) {
      const name = `late-${Math.random().toString(36).slice(2, 7)}`;
      const mk = (val, iconName, title, sub) => {
        const input = h('input', { type: 'radio', name, value: val, checked: initial === (val === 'late') ? true : null });
        input.addEventListener('change', () => onChange(val === 'late'));
        return h('label', { class: `choice choice--${val}` }, input,
          h('span', { class: 'choice__card' }, h('span', { class: 'choice__icon' }, icon(iconName, 20)), h('span', { class: 'choice__text' }, h('b', null, title), h('small', null, sub))));
      };
      return h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Status masuk' },
        mk('ontime', 'check', 'Tepat waktu', 'Masuk sesuai jadwal'),
        mk('late', 'clock', 'Terlambat', 'Masuk melewati jadwal'));
    }
    async function save(late) {
      try {
        await api('/api/staff/reviews', { method: 'POST', body: { user_id: u.id, day: d.day, late } });
        toast('Data di-approve');
        await load(d.day); onChanged();
      } catch (e) { toast(e.message, 'err'); await load(d.day); }
    }

    const rv = d.review;

    // --- belum di-approve ---
    if (!rv) {
      if (!isToday) {
        return h('section', { class: 'approve approve--expired', 'aria-label': 'Persetujuan data' },
          head(h('span', { class: 'pill pill--off' }, 'Tidak di-approve')),
          h('p', { class: 'approve__note' }, 'Hari ini sudah lewat dan data tidak di-approve, jadi tidak dihitung ke laporan keterlambatan. Approve hanya bisa dilakukan pada hari yang sama.'));
      }
      let late = null;
      const btn = h('button', { class: 'btn btn--primary approve__btn', type: 'button', disabled: true, onclick: () => save(late) }, 'Approve data ini');
      const hint = h('p', { class: 'approve__hint' }, 'Pilih status masuk dulu untuk mengaktifkan tombol Approve.');
      return h('section', { class: 'approve', 'aria-label': 'Persetujuan data' },
        head(h('span', { class: 'pill pill--wait' }, 'Belum di-approve')),
        h('p', { class: 'approve__q' }, 'Bagaimana kehadiran user pada tanggal ini?'),
        choices(null, (v) => { late = v; btn.disabled = false; hint.hidden = true; }),
        btn, hint,
        h('p', { class: 'approve__lock' }, lockText, 'Setelah di-approve, user tidak bisa menghapus data hari ini. Status tugas di menu Jadwal tidak berubah dan tetap bisa disetujui.'));
    }

    // --- sudah di-approve ---
    const doneBadge = h('span', { class: 'approve__done' }, icon('check', 14), 'Di-approve');
    const result = h('div', { class: `approve__result approve__result--${rv.late ? 'late' : 'ok'}` },
      h('span', { class: 'choice__icon' }, icon(rv.late ? 'clock' : 'check', 20)),
      h('div', null, h('b', null, rv.late ? 'Terlambat' : 'Tepat waktu'), h('small', null, `Oleh ${rv.reviewed_by} · ${fmtDate(rv.reviewed_at)}`)));
    if (!sv) {
      const msg = 'Data dikunci. Hanya supervisor yang bisa mengubah status atau membatalkan approve.';
      return h('section', { class: 'approve approve--done', 'aria-label': 'Persetujuan data' }, head(doneBadge), result,
        h('p', { class: 'approve__lock' }, icon('lock', 14), msg));
    }
    let late = !!rv.late;
    const saveBtn = h('button', { class: 'btn btn--primary btn--sm', type: 'button', disabled: true, onclick: () => save(late) }, 'Simpan perubahan');
    return h('section', { class: 'approve approve--done', 'aria-label': 'Persetujuan data' }, head(doneBadge), result,
      h('div', { class: 'approve__edit' },
        h('p', { class: 'approve__q' }, 'Ubah status masuk'),
        choices(late, (v) => { late = v; saveBtn.disabled = v === !!rv.late; }),
        h('div', { class: 'approve__actions' }, saveBtn,
          h('button', {
            class: 'btn btn--danger btn--sm', type: 'button',
            onclick: async () => {
              if (!(await confirmDialog('Batalkan approve ketepatan waktu? User bisa menghapus data hari itu lagi. Status tugas tidak berubah.', { confirmText: 'Batalkan approve', danger: true }))) return;
              try { await api(`/api/sv/reviews?user_id=${u.id}&day=${d.day}`, { method: 'DELETE' }); toast('Approve dibatalkan'); await load(d.day); onChanged(); } catch (e) { toast(e.message, 'err'); }
            },
          }, 'Batalkan approve'))));
  }

  function exportTarget(format) {
    const msg = checkRange();
    if (msg) { toast(msg, 'err'); return null; }
    const p = period();
    p.set('user_id', u.id);
    p.set('format', format);
    return { url: `/api/staff/export?${p}`, filename: `data-${slug(u.name)}-${stampOf(p.get('from'), p.get('to'))}.${format}` };
  }

  const openGroups = new Set(); // grup terbuka bertahan saat memuat ulang / ganti tanggal
  function render(d) {
    const customers = new Set(d.records.map((r) => r.customer_id)).size;
    const commission = seesComm ? d.records.reduce((a, r) => a + (Number(r.commission) || 0), 0) : 0;
    const pills = [
      empPill(d.user.employment),
      h('span', { class: 'pill' }, `${fmtNum(customers)} customer`),
      h('span', { class: 'pill' }, `${fmtNum(d.records.length)} pelayanan`),
      seesComm ? h('span', { class: 'pill' }, `${fmtRp(commission)} komisi`) : null,
    ];
    // Satu baris per customer; klik untuk rincian layanan (catatan tampil di rincian bila ada).
    const table = d.records.length
      ? customerGroups(groupRecords(d.records), {
        open: openGroups, showCommission: seesComm, label: 'Data pelayanan per customer',
        renderService: sv ? (r) => h('button', {
          class: 'icon-btn icon-btn--danger', type: 'button', title: 'Hapus', 'aria-label': `Hapus ${r.service_name} untuk ${r.customer_name}`,
          onclick: async () => {
            if (!(await confirmDialog(`Hapus “${r.service_name}” untuk ${r.customer_name}? Total komisi ikut berkurang. Penghapusan oleh supervisor dicatat di Log Audit.`, { confirmText: 'Hapus', danger: true }))) return;
            try { await api(`/api/records/${r.id}`, { method: 'DELETE' }); toast('Data dihapus'); await load(d.day); onChanged(); } catch (e) { toast(e.message, 'err'); }
          },
        }, icon('trash')) : null,
      })
      : emptyState('Belum ada data', d.day ? 'Tidak ada pelayanan pada tanggal ini.' : 'User ini belum menginput pelayanan.');

    const picker = dayPicker(d);
    // Urutan tampilan: ringkasan → tarik data → pilih tanggal → persetujuan → data pelayanan
    body.replaceChildren(h('div', { class: 'detail' },
      h('div', { class: 'summary-chips summary-chips--tight' }, pills),
      h('div', { class: 'detail__export' }, h('span', { class: 'label' }, 'Tarik data (periode laporan)'),
        downloadButton('CSV', () => exportTarget('csv')), downloadButton('Excel', () => exportTarget('xlsx'))),
      picker ? picker.el : null,
      approveBox(d),
      d.day ? h('h4', { class: 'detail__label' }, `Data pelayanan · ${fmtDay(d.day)} · klik customer untuk rincian`) : null,
      table));
    if (picker?.active?.scrollIntoView) picker.active.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
  load(startDay);
}

// ======================= PENGATURAN LAYANAN (SUPERVISOR) =======================
function settingsView(main, ctx) {
  const content = h('div');
  const tabs = [['boxes', 'Kotak layanan'], ['comm', 'Perbedaan komisi']];
  const btns = new Map();
  const bar = h('div', { class: 'subtabs', role: 'tablist' }, tabs.map(([id, label]) => {
    const b = h('button', { class: 'subtab', type: 'button', role: 'tab', onclick: () => show(id) }, label);
    btns.set(id, b);
    return b;
  }));
  function show(id) {
    for (const [k, b] of btns) {
      if (k === id) { b.setAttribute('aria-current', 'page'); b.setAttribute('aria-selected', 'true'); } else { b.removeAttribute('aria-current'); b.setAttribute('aria-selected', 'false'); }
    }
    content.replaceChildren();
    (id === 'boxes' ? boxesView : commissionView)(content, ctx);
  }
  main.append(h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Pengaturan layanan'))), bar, content);
  show('boxes');
}

async function boxesView(box, ctx) {
  const gate = createGate(ctx);
  const grid = h('div', { class: 'svc-grid' });
  box.append(
    h('div', { class: 'section-head' },
      h('p', { class: 'muted mb' }, 'Ketuk kotak untuk mengubah nama dan foto, atau menghapusnya. Komisi diatur di tab Perbedaan komisi.'),
      h('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: () => openServiceEditor(null, load) }, icon('plus', 16), 'Tambah layanan')),
    grid);
  async function load() {
    const req = gate.begin();
    try {
      const { services } = await api('/api/services', { signal: req.signal });
      if (!req.ok()) return;
      grid.replaceChildren(...services.map((s) => serviceCard(s, { editIcon: true, onClick: () => openServiceEditor(s, load) })));
      if (!services.length) grid.replaceChildren(emptyState('Belum ada layanan', 'Klik Tambah layanan untuk membuat kotak pertama.'));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      grid.replaceChildren(emptyState('Layanan belum bisa dimuat', e.message));
    }
  }
  load();
}

function resizeToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const W = 480, H = 600;
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const scale = Math.max(W / img.width, H / img.height);
      canvas.getContext('2d').drawImage(img, (W - img.width * scale) / 2, (H - img.height * scale) / 2, img.width * scale, img.height * scale);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('File gambar tidak bisa dibaca')); };
    img.src = url;
  });
}

// s = null berarti tambah layanan baru. Pada layanan yang sudah ada tersedia tombol Hapus (pop-up konfirmasi).
function openServiceEditor(s, onSaved) {
  const creating = !s;
  let photo;
  const name = h('input', { class: 'input', value: s ? s.name : '', maxlength: '100', placeholder: creating ? 'Mis. Pijat refleksi' : '' });
  const err = h('p', { class: 'error', role: 'alert' });
  const preview = h('div', { class: 'photo-edit__preview' });
  const file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', hidden: true });
  const removeBtn = h('button', { class: 'btn btn--ghost btn--sm', type: 'button' }, 'Hapus foto');
  function paint() {
    const url = photo === undefined ? s?.photo : photo;
    preview.style.backgroundImage = url ? `url("${url}")` : '';
    preview.textContent = url ? '' : (s ? String(s.position) : '+');
    removeBtn.hidden = !url;
  }
  paint();
  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    try { photo = await resizeToDataUrl(f); paint(); } catch (e) { err.textContent = e.message; }
  });
  removeBtn.addEventListener('click', () => { photo = null; paint(); });
  const save = h('button', { class: 'btn btn--primary', type: 'submit' }, creating ? 'Tambah' : 'Simpan');
  const del = creating ? null : h('button', { class: 'btn btn--danger btn--push-left', type: 'button' }, 'Hapus layanan');
  const form = h('form', null,
    field('Nama layanan', name),
    h('div', { class: 'field' }, h('span', { class: 'label' }, 'Foto kotak'),
      h('div', { class: 'photo-edit' }, preview,
        h('div', { class: 'photo-edit__btns' },
          h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => file.click() }, 'Pilih foto'),
          removeBtn, file, h('span', { class: 'hint' }, 'Otomatis dipotong rasio 4:5.')))),
    err,
    h('div', { class: 'modal__actions' }, del, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => modal.close() }, 'Batal'), save));
  const modal = openModal({ title: creating ? 'Tambah layanan' : `Layanan ${s.position}`, content: form });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    save.disabled = true;
    const body = { name: name.value };
    if (photo !== undefined && photo !== null) body.photo = photo;
    else if (photo === null && !creating) body.photo = null;
    try {
      if (creating) await api('/api/sv/services', { method: 'POST', body });
      else await api(`/api/sv/services/${s.id}`, { method: 'PATCH', body });
      modal.close(); toast(creating ? 'Layanan ditambahkan' : 'Layanan disimpan'); onSaved();
    } catch (ex) { err.textContent = ex.message; save.disabled = false; }
  });
  if (del) {
    del.addEventListener('click', async () => {
      const ok = await confirmDialog(`Hapus layanan “${s.name}”? Komisi per user untuk layanan ini ikut dihapus dan nomor layanan sesudahnya bergeser naik. Riwayat dan laporan lama yang memakai layanan ini tetap tersimpan.`, { confirmText: 'Ya, hapus layanan', danger: true });
      if (!ok) return;
      del.disabled = true;
      try {
        await api(`/api/sv/services/${s.id}`, { method: 'DELETE' });
        modal.close(); toast('Layanan dihapus'); onSaved();
      } catch (ex) { err.textContent = ex.message; del.disabled = false; }
    });
  }
}

async function commissionView(box, ctx) {
  const gate = createGate(ctx);
  const wrap = h('div');
  box.append(
    h('p', { class: 'muted mb' }, 'Komisi diatur per user dan per layanan, tidak ada komisi umum. Layanan yang belum diisi dihitung Rp0.'),
    h('div', { class: 'toolbar mb' },
      h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => openCommissionImport(() => load()) }, importIcon(), 'Impor komisi'),
      downloadButton('Template CSV', () => ({ url: '/api/sv/commission-template?format=csv', filename: 'template-komisi-terapis.csv' })),
      downloadButton('Template Excel', () => ({ url: '/api/sv/commission-template?format=xlsx', filename: 'template-komisi-terapis.xlsx' }))),
    wrap);
  async function load() {
    const req = gate.begin();
    try {
      const { users, total_services: total } = await api('/api/sv/commissions', { signal: req.signal });
      if (!req.ok()) return;
      wrap.replaceChildren(users.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null, h('th', null, 'Nama user'), h('th', null, 'Status kerja'), h('th', { class: 'num' }, 'Komisi terisi'), h('th', null, h('span', { class: 'sr-only' }, 'Aksi')))),
          h('tbody', null, users.map((u) => h('tr', null,
            h('td', { 'data-label': 'Nama user' }, h('b', null, u.name), ' ', u.active ? null : h('span', { class: 'pill pill--off' }, 'Nonaktif'), h('small', null, `@${u.username}`)),
            h('td', { 'data-label': 'Status kerja' }, empPill(u.employment)),
            h('td', { class: 'num', 'data-label': 'Komisi terisi' }, u.filled === 0 ? h('span', { class: 'pill pill--wait' }, 'Belum diisi') : `${u.filled} dari ${total} layanan`),
            h('td', { 'data-label': 'Aksi' }, h('div', { class: 'row-actions' }, h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openCommissionEditor(u, users, load, ctx) }, 'Atur komisi'))))))), 'Tabel komisi per user')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada user', 'Buat akun user di tab Akun User dulu.')));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      wrap.replaceChildren(emptyState('Data komisi belum bisa dimuat', e.message));
    }
  }
  load();
}

// ---------- impor komisi per terapis (CSV/Excel), pola sama dengan Upload data customer ----------
const importIcon = () => { const i = icon('download', 16); i.style.transform = 'rotate(180deg)'; return i; };
const MAX_ISSUES_SHOWN = 200;

function commissionImportResult(r) {
  const issues = Array.isArray(r?.issues) ? r.issues : [];
  const shown = issues.slice(0, MAX_ISSUES_SHOWN);
  return h('div', { role: 'status' },
    h('div', { class: 'summary-chips summary-chips--tight imp-sum' },
      h('span', { class: 'pill pill--ok' }, `${fmtNum(r.users)} terapis diproses`),
      h('span', { class: 'pill' }, `${fmtNum(r.changed)} komisi diubah`),
      h('span', { class: 'pill pill--off' }, `${fmtNum(r.unchanged)} tidak berubah`),
      h('span', { class: `pill ${r.skipped ? 'pill--late' : 'pill--off'}` }, `${fmtNum(r.skipped)} dilewati`)),
    r.history_rows ? h('p', { class: 'muted imp-total' }, `${fmtNum(r.history_rows)} data riwayat ikut diperbarui.`) : null,
    issues.length ? h('div', { class: 'imp-issues', tabindex: '0', role: 'region', 'aria-label': 'Catatan hasil impor' },
      h('b', null, 'Catatan'),
      h('ul', null, shown.map((i) => h('li', null,
        i.line ? h('b', null, `Baris ${i.line}${i.skipped ? ' (dilewati)' : ''}: `) : null, String(i.text ?? '')))),
      issues.length > shown.length ? h('p', { class: 'muted' }, `…dan ${fmtNum(issues.length - shown.length)} catatan lain tidak ditampilkan.`) : null) : null);
}

function openCommissionImport(onDone) {
  const file = h('input', { class: 'input', id: 'cimp-file', type: 'file', accept: '.csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const apply = h('input', { type: 'checkbox', id: 'cimp-hist' });
  const err = h('p', { class: 'error', role: 'alert' });
  const result = h('div');
  const send = h('button', { class: 'btn btn--primary', type: 'button' }, 'Upload');
  const body = h('div', null,
    h('p', null, 'Unggah file CSV atau Excel (.xlsx). Satu baris per layanan, satu kolom per terapis:'),
    h('p', { class: 'imp-cols' }, ['No', 'Layanan', 'Nama Terapis (@username)', '…'].map((t) => h('span', { class: 'mini' }, t))),
    h('ul', { class: 'imp-notes' },
      h('li', null, 'Cara termudah: ', h('b', null, 'unduh template'), ' (sudah berisi layanan, terapis aktif, dan komisi saat ini), ubah angkanya, lalu unggah.'),
      h('li', null, 'Terapis dikenali dari ', h('b', null, '@username'), ' di judul kolom (atau username / nama persis). Layanan dikenali dari nama; kolom No dipakai bila nama kosong.'),
      h('li', null, 'Sel kosong tidak mengubah komisi yang sudah ada. Isi 0 untuk mengosongkan. Angka boleh ditulis 25000, 25.000, atau Rp25.000.'),
      h('li', null, 'Baris atau sel yang bermasalah dilewati dan dilaporkan; sisanya tetap disimpan. Setiap perubahan tercatat di Log audit.')),
    h('div', { class: 'toolbar mb' }, h('span', { class: 'label' }, 'Template'),
      downloadButton('CSV', () => ({ url: '/api/sv/commission-template?format=csv', filename: 'template-komisi-terapis.csv' })),
      downloadButton('Excel', () => ({ url: '/api/sv/commission-template?format=xlsx', filename: 'template-komisi-terapis.xlsx' }))),
    field('File komisi', file),
    h('label', { class: 'check', for: 'cimp-hist' }, apply,
      h('span', null, 'Terapkan juga ke data yang sudah tercatat milik terapis ini. Jika tidak dicentang, komisi baru hanya berlaku untuk input berikutnya.')),
    err, result,
    h('div', { class: 'modal__actions' }, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => modal.close() }, 'Tutup'), send));
  const modal = openModal({ title: 'Impor komisi terapis', content: body, wide: true });

  send.addEventListener('click', async () => {
    err.textContent = '';
    result.replaceChildren();
    const f = file.files[0];
    if (!f) { err.textContent = 'Pilih file dulu.'; return; }
    const lower = f.name.toLowerCase();
    if (!lower.endsWith('.csv') && !lower.endsWith('.xlsx')) { err.textContent = 'Format file harus .csv atau .xlsx. File .xls lama: simpan ulang sebagai .xlsx.'; return; }
    if (f.size > 20 * 1024 * 1024) { err.textContent = 'Ukuran file maksimal 20 MB.'; return; }
    send.disabled = true;
    send.textContent = 'Memproses…';
    try {
      const payload = lower.endsWith('.csv')
        ? { format: 'csv', content: await f.text() }
        : { format: 'xlsx', content: toBase64(await f.arrayBuffer()) };
      payload.apply_to_history = apply.checked;
      const { result: r } = await api('/api/sv/commissions/import', { method: 'POST', body: payload });
      toast(`${fmtNum(r.changed)} komisi diubah, ${fmtNum(r.unchanged)} tidak berubah, ${fmtNum(r.skipped)} dilewati`);
      result.replaceChildren(commissionImportResult(r));
      file.value = '';
      onDone();
    } catch (ex) { err.textContent = ex.message; }
    send.disabled = false;
    send.textContent = 'Upload';
  });
}

// ---------- kolom rupiah: tampil "Rp5.000" / "Rp250.000", nilai yang dikirim tetap angka bulat ----------
const COMM_MAX = 1_000_000_000;
const rupiahText = (n) => fmtRp(Math.max(0, Math.min(COMM_MAX, Math.trunc(Number(n) || 0))));
const rupiahValue = (input) => Number(String(input.value).replace(/\D/g, '') || 0);
function rupiahInput({ value, id, label }) {
  const input = h('input', { class: 'input', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: rupiahText(value), id, 'aria-label': label });
  input.addEventListener('focus', () => setTimeout(() => input.select(), 0));
  input.addEventListener('input', () => {
    // Pertahankan posisi kursor berdasarkan jumlah digit di sebelah kanannya.
    const raw = input.value;
    const caret = input.selectionStart ?? raw.length;
    const digitsRight = raw.slice(caret).replace(/\D/g, '').length;
    input.value = rupiahText(rupiahValue(input));
    let pos = input.value.length;
    for (let seen = 0; pos > 2 && seen < digitsRight; pos--) if (/\d/.test(input.value[pos - 1])) seen++;
    input.setSelectionRange(pos, pos);
  });
  return input;
}

async function openCommissionEditor(u, allUsers, onSaved, ctx = NO_CTX) {
  const content = h('div', null, h('p', { class: 'muted' }, 'Memuat…'));
  const modal = openModal({ title: u.name, content, wide: true }); // nama user di paling atas
  let items;
  try {
    ({ items } = await api(`/api/sv/commissions/${u.id}`, { signal: ctx.signal }));
  } catch (e) {
    if (isAbort(e) || !ctx.isCurrent()) return;
    content.replaceChildren(emptyState('Komisi belum bisa dimuat', e.message));
    return;
  }
  if (!ctx.isCurrent()) { modal.close(); return; }
  const inputs = new Map();
  const grid = h('div', { class: 'comm-grid' }, items.map((it) => {
    const input = rupiahInput({ value: it.amount, id: `cm${it.service_id}`, label: `Komisi ${it.name}` });
    inputs.set(it.service_id, input);
    return h('div', { class: 'comm-row' }, h('label', { for: `cm${it.service_id}`, title: it.name }, `${it.position}. ${it.name}`), input);
  }));
  grid.style.setProperty('--rows', String(Math.ceil(items.length / 2)));
  const others = allUsers.filter((x) => x.id !== u.id);
  const src = h('select', { class: 'input select', id: 'copy-from' }, h('option', { value: '' }, 'Pilih user…'), others.map((x) => h('option', { value: x.id }, `${x.name} (${EMP_LABEL[x.employment]})`)));
  const apply = h('input', { type: 'checkbox', id: 'comm-hist' });
  const err = h('p', { class: 'error', role: 'alert' });
  const save = h('button', { class: 'btn btn--primary', type: 'button' }, 'Simpan komisi');
  content.replaceChildren(
    h('div', { class: 'summary-chips summary-chips--tight' }, empPill(u.employment), h('span', { class: 'muted' }, `@${u.username}`)),
    others.length ? h('div', { class: 'copyrow' },
      h('div', { class: 'field' }, h('label', { for: 'copy-from' }, 'Salin angka dari user lain (belum disimpan)'), src),
      h('button', {
        class: 'btn btn--ghost', type: 'button',
        onclick: async () => {
          if (!src.value) return;
          try {
            const { items: from } = await api(`/api/sv/commissions/${src.value}`);
            for (const it of from) inputs.get(it.service_id).value = rupiahText(it.amount);
            toast('Angka disalin. Periksa lalu klik Simpan komisi.');
          } catch (e) { toast(e.message, 'err'); }
        },
      }, 'Salin')) : null,
    grid,
    h('label', { class: 'check', for: 'comm-hist' }, apply, h('span', null, 'Terapkan juga ke data yang sudah tercatat milik user ini. Jika tidak dicentang, komisi baru hanya berlaku untuk input berikutnya.')),
    err,
    h('div', { class: 'modal__actions' }, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => modal.close() }, 'Batal'), save));
  save.addEventListener('click', async () => {
    err.textContent = '';
    const amounts = {};
    for (const [id, input] of inputs) {
      const n = rupiahValue(input);
      if (!Number.isInteger(n) || n < 0 || n > COMM_MAX) { err.textContent = 'Komisi harus angka bulat 0 sampai Rp1.000.000.000'; input.focus(); return; }
      amounts[id] = n;
    }
    save.disabled = true;
    try {
      await api(`/api/sv/commissions/${u.id}`, { method: 'PUT', body: { amounts, apply_to_history: apply.checked } });
      modal.close(); toast(`Komisi ${u.name} disimpan`); onSaved();
    } catch (ex) { err.textContent = ex.message; save.disabled = false; }
  });
}

// ======================= AKUN (SUPERVISOR; ADMIN HANYA AKUN USER) =======================
function accountsView(main, me, ctx) {
  const gate = createGate(ctx);
  const box = h('div');
  main.append(
    h('div', { class: 'page-head' },
      h('div', null, h('h1', null, 'Akun user'), h('p', { class: 'muted' }, me.role === 'supervisor'
        ? 'Hanya akun yang terdaftar di sini yang bisa masuk.'
        : 'Hanya akun yang terdaftar di sini yang bisa masuk. Admin mengelola akun terapis; akun Admin dan Supervisor diatur supervisor.')),
      h('button', { class: 'btn btn--primary', type: 'button', onclick: () => openAccountEditor(null, load, me) }, icon('plus', 18), 'Tambah akun')),
    box);
  async function load() {
    const req = gate.begin();
    try {
      const { accounts } = await api('/api/sv/accounts', { signal: req.signal });
      if (!req.ok()) return;
      box.replaceChildren(tableWrap(h('table', null,
        h('thead', null, h('tr', null, ['Nama', 'Username', 'Jenis akun', 'Jabatan', 'Tgl bergabung', 'Status kerja', 'Status', ''].map((t) => h('th', null, t || h('span', { class: 'sr-only' }, 'Aksi'))))),
        h('tbody', null, accounts.map((a) => h('tr', null,
          h('td', { 'data-label': 'Nama' }, h('b', null, a.name)),
          h('td', { 'data-label': 'Username' }, a.username),
          h('td', { 'data-label': 'Jenis akun' }, ROLE_LABEL[a.role]),
          h('td', { 'data-label': 'Jabatan' }, a.job_title || h('span', { class: 'muted' }, '–')),
          h('td', { class: 'nowrap', 'data-label': 'Tgl bergabung' }, a.join_date ? fmtDay(a.join_date) : h('span', { class: 'muted' }, '–')),
          h('td', { 'data-label': 'Status kerja' }, a.role === 'user' ? empPill(a.employment) : h('span', { class: 'muted' }, '–')),
          h('td', { 'data-label': 'Status' }, h('span', { class: `pill${a.active ? '' : ' pill--off'}` }, a.active ? 'Aktif' : 'Nonaktif')),
          h('td', { 'data-label': 'Aksi' }, h('div', { class: 'row-actions' },
            canManage(me, a) ? h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openAccountEditor(a, load, me) }, 'Ubah') : null,
            canManage(me, a) && a.role !== 'supervisor' && a.id !== me.id
              ? h('button', { class: 'btn btn--danger btn--sm', type: 'button', 'aria-label': `Hapus akun ${a.name}`, onclick: () => deleteAccount(a, load) }, 'Hapus')
              : null)))))), 'Tabel akun user'));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      box.replaceChildren(emptyState('Akun belum bisa dimuat', e.message));
    }
  }
  load();
}

// Supervisor mengelola semua akun; admin hanya akun User (server menegakkan hal yang sama).
export const canManage = (me, a) => me.role === 'supervisor' || (me.role === 'admin' && a.role === 'user');

// Hapus akun admin/user (supervisor; admin hanya akun User). Pop-up konfirmasi wajib; data kerja akun ikut terhapus.
async function deleteAccount(a, onDone) {
  const extra = a.role === 'user' && (a.records_count || a.schedules_count)
    ? ` Data kerjanya ikut terhapus permanen: ${a.records_count || 0} layanan/komisi dan ${a.schedules_count || 0} jadwal beserta SOAP.`
    : '';
  const ok = await confirmDialog(`Hapus akun ${a.name} (@${a.username}, ${ROLE_LABEL[a.role]}) secara permanen?${extra} Tindakan ini tidak bisa dibatalkan.`, { confirmText: 'Ya, hapus akun', danger: true });
  if (!ok) return;
  try {
    await api(`/api/sv/accounts/${a.id}`, { method: 'DELETE' });
    toast('Akun dihapus');
  } catch (e) {
    if (isAbort(e)) return;
    toast(e.message, 'err');
  }
  onDone();
}

function openAccountEditor(account, onSaved, me) {
  const creating = !account;
  const isSelf = !creating && account.id === me.id;
  const name = h('input', { class: 'input', value: account ? account.name : '', maxlength: '100' });
  const username = h('input', { class: 'input', value: account ? account.username : '', maxlength: '32', autocapitalize: 'none', spellcheck: 'false', autocomplete: 'off' });
  const password = h('input', { class: 'input', type: 'text', autocomplete: 'off', placeholder: creating ? '' : 'Kosongkan jika tidak diganti' });
  const onlyUsers = me.role !== 'supervisor'; // admin hanya membuat/mengubah akun User
  const role = h('select', { class: 'input select', disabled: isSelf || onlyUsers },
    [['user', 'User (input layanan)'], ['admin', 'Admin (layanan, komisi, akun terapis, approve)'], ['supervisor', 'Supervisor (akses penuh)']]
      .filter(([v]) => !onlyUsers || v === 'user')
      .map(([v, l]) => h('option', { value: v, selected: (account ? account.role : 'user') === v ? true : null }, l)));
  const employment = h('select', { class: 'input select' },
    [['tetap', EMP_LABEL.tetap], ['part_time', EMP_LABEL.part_time]].map(([v, l]) => h('option', { value: v, selected: (account ? account.employment : 'tetap') === v ? true : null }, l)));
  const empField = field('Status kerja', employment, 'Dipakai untuk membedakan komisi karyawan tetap dan part time.');
  const syncEmp = () => { empField.hidden = role.value !== 'user'; };
  role.addEventListener('change', syncEmp); syncEmp();
  const jobTitle = h('input', { class: 'input', value: account?.job_title || '', maxlength: '60', placeholder: 'Contoh: Terapis Senior' });
  const joinDate = h('input', { class: 'input', type: 'date', value: account?.join_date || '', min: '1950-01-01', max: '2100-12-31' });
  const active = h('input', { type: 'checkbox', id: 'acc-active', checked: creating || !!account.active, disabled: isSelf });
  const err = h('p', { class: 'error', role: 'alert' });
  const save = h('button', { class: 'btn btn--primary', type: 'submit' }, 'Simpan');
  const form = h('form', null,
    field('Nama (tampil di kotak layanan)', name),
    field('Username untuk login', username, 'Huruf, angka, titik, atau strip. Dipakai saat masuk.'),
    field(creating ? 'Password' : 'Password baru', password, 'Minimal 8 karakter. Sampaikan ke yang bersangkutan secara langsung.'),
    field('Jenis akun', role, isSelf ? 'Anda tidak bisa mengubah jenis akun sendiri.' : onlyUsers ? 'Admin hanya bisa mengelola akun User (terapis).' : null),
    empField,
    h('div', { class: 'form-grid' },
      field('Jabatan', jobTitle, 'Hanya admin/supervisor yang bisa mengubah. Pemilik akun hanya melihatnya di profilnya.'),
      field('Tanggal bergabung', joinDate, 'Boleh dikosongkan.')),
    creating ? null : h('label', { class: 'check', for: 'acc-active' }, active, h('span', null, 'Akun aktif (bisa login)')),
    err,
    h('div', { class: 'modal__actions' }, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => modal.close() }, 'Batal'), save));
  const modal = openModal({ title: creating ? 'Tambah akun' : `Ubah ${account.name}`, content: form });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    save.disabled = true;
    try {
      const common = { name: name.value, username: username.value, role: role.value, employment: employment.value, job_title: jobTitle.value, join_date: joinDate.value };
      if (creating) await api('/api/sv/accounts', { method: 'POST', body: { ...common, username: username.value, password: password.value } });
      else {
        const body = { ...common, active: active.checked };
        if (password.value) body.password = password.value;
        await api(`/api/sv/accounts/${account.id}`, { method: 'PATCH', body });
      }
      modal.close(); toast(creating ? 'Akun ditambahkan' : 'Akun diperbarui'); onSaved();
    } catch (ex) { err.textContent = ex.message; save.disabled = false; }
  });
}