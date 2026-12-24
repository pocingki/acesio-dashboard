// Konfirmasi jadwal + penilaian lewat chat di sisi dashboard: status pesan di detail jadwal, kirim ulang,
// menu Kritik & Saran (staf), dan menu Status Pesan. Penilaian diisi customer langsung di WhatsApp (WA-AMN):
// satu nilai 1-5 (pelayanan admin/booking) lalu kritik/saran. Tidak ada link/halaman form.
import { api } from './api.js';
import { h, toast, fmtDate, fmtNum, openModal, emptyState, field } from './ui.js';
import { createGate, NO_CTX, pagerNodes, rangeLabel, tableWrap } from './customers.js';

const isAbort = (e) => e?.name === 'AbortError';
export const FEEDBACK_STATUS = { baru: ['Baru', 'late'], ditindaklanjuti: ['Ditindaklanjuti', 'wait'], selesai: ['Selesai', 'ok'] };
const stars = (n) => (n ? `${'★'.repeat(n)}${'☆'.repeat(5 - n)}` : '–');

// ---------- detail jadwal ----------
// Tahap pesan (dari server: stage) -> [label, nada pill].
export const STAGE_LABEL = {
  antre: ['Antre kirim WA', 'wait'], terkirim: ['Terkirim, menunggu nilai', 'ok'], gagal: ['Tidak terkirim', 'late'],
  dilewati: ['Tidak dikirim', 'late'], dinilai: ['Sudah dinilai', 'ok'],
};

// Riwayat singkat satu pesan: diantre -> terkirim -> dinilai, plus alasan gagal.
function msgTimeline(l) {
  if (!l) return null;
  const steps = [
    `Diantre ${fmtDate(l.created_at)}${l.auto ? ' (otomatis)' : ''}`,
    l.sent_at ? `terkirim ${fmtDate(l.sent_at)}` : null,
    l.used_at ? `dinilai ${fmtDate(l.used_at)}` : null,
  ].filter(Boolean);
  return h('div', null,
    h('p', { class: 'hint' }, steps.join(' · ')),
    l.send_error && ['gagal', 'dilewati', 'antre'].includes(l.stage) ? h('p', { class: 'intg-err' }, l.send_error) : null);
}

const stagePill = (l, fallback) => {
  if (!l) return h('span', { class: 'pill' }, fallback);
  const [label, tone] = STAGE_LABEL[l.stage] || [l.stage, ''];
  return h('span', { class: `pill${tone ? ` pill--${tone}` : ''}` }, label);
};

// Bagian "Konfirmasi jadwal & penilaian" di detail jadwal (admin & supervisor).
export function formsSection(d, onChanged) {
  const f = d.feedback || {};
  const forms = d.forms || {};
  const auto = forms.auto || { ready: false, reason: '' };
  const canSend = d.status !== 'batal' && !f.done && auto.ready;
  const fb = forms.feedback;
  const closed = fb?.stage === 'gagal' && /24 jam/.test(fb.send_error || '');
  return h('section', { class: 'cf-panel', 'aria-label': 'Konfirmasi jadwal dan penilaian' },
    h('h3', { class: 'sch-sub' }, 'Konfirmasi jadwal & penilaian'),
    forms.candidate
      ? h('p', { class: 'hint' }, 'Calon Customer dari WhatsApp: konfirmasi jadwal dikirim otomatis saat jadwal dibuat, sekaligus meminta customer memberi nilai 1–5 dan kritik & saran lewat chat (gratis, hanya dalam 24 jam sejak pesan terakhir customer).')
      : h('p', { class: 'hint' }, 'Bukan dari pengajuan WhatsApp, jadi tidak dikirim otomatis.'),
    auto.ready ? null : h('p', { class: 'intg-err' }, `Kirim lewat WhatsApp belum aktif: ${auto.reason}`),
    closed ? h('div', { class: 'sch-approve' }, h('p', null, 'Pesan tidak dikirim karena sudah lewat 24 jam sejak customer terakhir chat. Hubungi customer manual (telepon atau WhatsApp admin) dan sampaikan jadwalnya.')) : null,
    h('div', { class: 'cf-panel__item' },
      h('div', { class: 'cf-panel__row' },
        h('div', null,
          h('b', null, 'Status '),
          f.done ? h('span', { class: 'pill pill--ok' }, `Dinilai ${fmtDate(f.at)}`) : stagePill(fb, 'Belum dikirim')),
        h('div', { class: 'toolbar' },
          canSend ? h('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: (e) => sendNow(d, e.currentTarget, onChanged) }, fb ? 'Kirim ulang ke WA' : 'Kirim ke WA') : null)),
      msgTimeline(fb)));
}

async function sendNow(d, btn, onChanged) {
  btn.disabled = true;
  try {
    await api(`/api/staff/schedules/${d.id}/confirm`, { method: 'POST', body: {} });
    toast('Konfirmasi jadwal masuk antrean kirim WhatsApp');
    onChanged?.();
  } catch (e) {
    toast(e.message, 'err');
    if (btn.isConnected) btn.disabled = false;
  }
}

// ---------- menu Kritik & Saran ----------
export function feedbackView(main, ctx = NO_CTX) {
  const gate = createGate(ctx);
  const status = h('select', { class: 'input select', id: 'fb-status' },
    h('option', { value: '' }, 'Semua status'),
    Object.entries(FEEDBACK_STATUS).map(([v, [l]]) => h('option', { value: v }, l)));
  const low = h('input', { type: 'checkbox', id: 'fb-low' });
  const info = h('p', { class: 'muted', role: 'status' }, 'Memuat…');
  const chips = h('div', { class: 'summary-chips' });
  const box = h('div');
  const pager = h('nav', { class: 'pager', 'aria-label': 'Halaman kritik & saran' });
  let page = 1;

  async function load() {
    const req = gate.begin();
    const p = new URLSearchParams({ page: String(page) });
    if (status.value) p.set('status', status.value);
    if (low.checked) p.set('low', '1');
    try {
      const r = await api(`/api/staff/feedback?${p}`, { signal: req.signal });
      if (!req.ok()) return;
      const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
      if (page > pages) { page = pages; return load(); }
      info.textContent = rangeLabel({ offset: (page - 1) * r.pageSize, shown: r.items.length, total: r.total, noun: 'masukan' });
      chips.replaceChildren(
        h('span', { class: 'pill' }, `Rata-rata nilai: ${r.average != null ? `${String(r.average).replace('.', ',')} / 5` : '–'} (${fmtNum(r.count_all)} masukan)`),
        ...Object.entries(FEEDBACK_STATUS).map(([k, [l, tone]]) => h('span', { class: `pill pill--${tone}` }, `${l}: ${fmtNum(r.counts[k])}`)));
      box.replaceChildren(r.items.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null, ['Masuk', 'Customer', 'Nilai', 'Kritik & saran', 'Status', ''].map((t) => h('th', null, t || h('span', { class: 'sr-only' }, 'Aksi'))))),
          h('tbody', null, r.items.map((it) => {
            const [label, tone] = FEEDBACK_STATUS[it.status];
            const text = [it.kritik, it.saran].filter(Boolean).join(' · ');
            return h('tr', null,
              h('td', { class: 'nowrap', 'data-label': 'Masuk' }, fmtDate(it.created_at)),
              h('td', { 'data-label': 'Customer' }, h('b', null, it.customer.name), h('div', { class: 'muted' }, it.customer.rm_no || '')),
              h('td', { class: `nowrap${it.rating <= 2 ? ' cf-low' : ''}`, 'data-label': 'Nilai', title: `${it.rating} dari 5` }, stars(it.rating)),
              h('td', { class: 'audit-sum', title: text, 'data-label': 'Kritik & saran' }, text || h('span', { class: 'muted' }, 'Tanpa komentar')),
              h('td', { 'data-label': 'Status' }, h('span', { class: `pill pill--${tone}` }, label)),
              h('td', { 'data-label': 'Aksi' }, h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openFeedback(it, load) }, 'Buka')));
          }))), 'Tabel kritik & saran')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada penilaian', 'Customer memberi nilai lewat chat setelah menerima pesan konfirmasi jadwal (Calon Customer dari WhatsApp).')));
      pager.replaceChildren(...pagerNodes({ page, pages, onPage: (n) => { page = n; load(); } }));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      info.textContent = '';
      box.replaceChildren(emptyState('Kritik & saran belum bisa dimuat', e.message));
    }
  }
  status.addEventListener('change', () => { page = 1; load(); });
  low.addEventListener('change', () => { page = 1; load(); });

  main.append(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Kritik & Saran'), info)),
    chips,
    h('div', { class: 'toolbar mb' }, field('Status', status), h('label', { class: 'check', for: 'fb-low' }, low, ' Hanya nilai rendah (1–2 bintang)')),
    box, pager);
  load();
}

function openFeedback(it, onSaved) {
  const status = h('select', { class: 'input select', id: 'fb-edit-status' }, Object.entries(FEEDBACK_STATUS).map(([v, [l]]) => h('option', { value: v, selected: v === it.status }, l)));
  const note = h('textarea', { class: 'input', id: 'fb-edit-note', rows: '4', maxlength: '2000', placeholder: 'Mis. sudah ditelepon, minta maaf, dijadwalkan ulang gratis' }, it.follow_note || '');
  const save = h('button', { class: 'btn btn--primary', type: 'button' }, 'Simpan');
  const wa = it.customer.phone && it.contact_ok
    ? h('a', { class: 'btn btn--ghost', href: `https://wa.me/${it.customer.phone}`, target: '_blank', rel: 'noopener noreferrer' }, 'Hubungi lewat WhatsApp')
    : null;
  const modal = openModal({
    title: `Kritik & saran · ${it.customer.name}`,
    wide: true,
    content: h('div', null,
      h('dl', { class: 'kv' },
        h('dt', null, 'Masuk'), h('dd', null, fmtDate(it.created_at)),
        h('dt', null, 'Jadwal'), h('dd', null, it.schedule ? `${it.schedule.day} ${it.schedule.start_time}` : '–'),
        h('dt', null, 'Nilai pelayanan'), h('dd', null, `${stars(it.rating)} (${it.rating}/5)`),
        it.admin_rating ? h('dt', null, 'Pelayanan admin (data lama)') : null, it.admin_rating ? h('dd', null, `${stars(it.admin_rating)} (${it.admin_rating}/5)`) : null,
        it.therapist_rating ? h('dt', null, 'Nilai terapis (data lama)') : null, it.therapist_rating ? h('dd', null, `${stars(it.therapist_rating)} (${it.therapist_rating}/5)`) : null,
        h('dt', null, 'Boleh dihubungi'), h('dd', null, it.contact_ok ? 'Ya' : 'Tidak')),
      h('h3', { class: 'sch-sub' }, 'Kritik & saran'), h('p', { class: 'cf-text' }, [it.kritik, it.saran].filter(Boolean).join('\n\n') || 'Tanpa komentar'),
      h('h3', { class: 'sch-sub' }, 'Tindak lanjut'),
      it.handled_at ? h('p', { class: 'hint' }, `Terakhir diubah ${fmtDate(it.handled_at)} oleh ${it.handled_by_name || '–'}`) : null,
      field('Status', status),
      field('Catatan tindak lanjut (wajib bila Selesai)', note),
      h('div', { class: 'modal__actions' }, wa, save)),
  });
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await api(`/api/staff/feedback/${it.id}`, { method: 'PATCH', body: { status: status.value, follow_note: note.value } });
      toast('Tindak lanjut disimpan');
      modal.close();
      onSaved?.();
    } catch (e) {
      toast(e.message, 'err');
      save.disabled = false;
    }
  });
}

// ---------- menu Status Pesan: konfirmasi jadwal + link Kritik & Saran dan tahapnya ----------
export function formStatusView(main, ctx = NO_CTX) {
  const gate = createGate(ctx);
  const stage = h('select', { class: 'input select', id: 'fs-stage' },
    h('option', { value: '' }, 'Semua status'),
    ['antre', 'terkirim', 'gagal', 'dilewati', 'dinilai'].map((k) => h('option', { value: k }, STAGE_LABEL[k][0])));
  const info = h('p', { class: 'muted', role: 'status' }, 'Memuat…');
  const note = h('div');
  const box = h('div');
  const pager = h('nav', { class: 'pager', 'aria-label': 'Halaman status form' });
  let page = 1;

  async function load() {
    const req = gate.begin();
    const p = new URLSearchParams({ page: String(page) });
    if (stage.value) p.set('stage', stage.value);
    try {
      const r = await api(`/api/staff/form-links?${p}`, { signal: req.signal });
      if (!req.ok()) return;
      const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
      if (page > pages) { page = pages; return load(); }
      info.textContent = rangeLabel({ offset: (page - 1) * r.pageSize, shown: r.items.length, total: r.total, noun: 'pesan' });
      note.replaceChildren(r.auto?.ready ? null : h('div', { class: 'sch-approve' }, h('p', null, `Kirim otomatis belum aktif: ${r.auto?.reason || ''}`)));
      box.replaceChildren(r.items.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null, ['Dibuat', 'Customer', 'Jadwal', 'Status', 'Keterangan'].map((t) => h('th', null, t)))),
          h('tbody', null, r.items.map((it) => {
            const [label, tone] = STAGE_LABEL[it.stage] || [it.stage, ''];
            const ket = [
              it.sent_at ? `Terkirim ${fmtDate(it.sent_at)}` : null,
              it.used_at ? `Dinilai ${fmtDate(it.used_at)}` : null,
            ].filter(Boolean).join(' · ');
            return h('tr', null,
              h('td', { class: 'nowrap', 'data-label': 'Dibuat' }, fmtDate(it.created_at), it.auto ? h('div', { class: 'muted' }, 'otomatis') : null),
              h('td', { 'data-label': 'Customer' }, h('b', null, it.customer.name), h('div', { class: 'muted' }, it.customer.rm_no || '')),
              h('td', { class: 'nowrap', 'data-label': 'Jadwal' }, it.schedule?.day ? `${it.schedule.day} ${it.schedule.start_time}` : '–'),
              h('td', { 'data-label': 'Status' }, h('span', { class: `pill${tone ? ` pill--${tone}` : ''}` }, label)),
              h('td', { class: 'audit-sum', 'data-label': 'Keterangan' },
                ket || h('span', { class: 'muted' }, '–'),
                it.send_error && ['gagal', 'dilewati', 'antre'].includes(it.stage) ? h('div', { class: 'intg-err' }, it.send_error) : null));
          }))), 'Tabel status pesan')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada pesan', 'Pesan konfirmasi jadwal muncul di sini setelah jadwal Calon Customer dibuat.')));
      pager.replaceChildren(...pagerNodes({ page, pages, onPage: (n) => { page = n; load(); } }));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      info.textContent = '';
      box.replaceChildren(emptyState('Status form belum bisa dimuat', e.message));
    }
  }
  stage.addEventListener('change', () => { page = 1; load(); });
  main.append(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Status Pesan ke Customer'), info)),
    note,
    h('div', { class: 'toolbar mb' }, field('Status', stage)),
    box, pager);
  load();
}
