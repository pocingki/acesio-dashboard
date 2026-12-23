// Form untuk customer di sisi dashboard: link Form Pernyataan / Kritik & Saran dari detail jadwal,
// melihat pernyataan yang ditandatangani, menu Kritik & Saran (staf), dan teks pernyataan (supervisor).
import { api } from './api.js';
import { h, toast, fmtDate, fmtNum, openModal, emptyState, field, confirmDialog } from './ui.js';
import { createGate, NO_CTX, pagerNodes, rangeLabel, tableWrap } from './customers.js';

const isAbort = (e) => e?.name === 'AbortError';
const KIND_LABEL = { consent: 'Form Pernyataan', feedback: 'Kritik & Saran' };
export const FEEDBACK_STATUS = { baru: ['Baru', 'late'], ditindaklanjuti: ['Ditindaklanjuti', 'wait'], selesai: ['Selesai', 'ok'] };
const stars = (n) => (n ? `${'★'.repeat(n)}${'☆'.repeat(5 - n)}` : '–');
const isLocalUrl = (u) => /^https?:\/\/(localhost|127\.|10\.|192\.168\.|\[?::1)/i.test(u);

// ---------- detail jadwal ----------
// Tahap link form (dari server: stage) -> [label, nada pill].
export const STAGE_LABEL = {
  antre: ['Antre kirim WA', 'wait'], terkirim: ['Terkirim ke WA', 'ok'], gagal: ['Gagal kirim', 'late'], dilewati: ['Tidak dikirim', 'late'],
  dibuka: ['Dibuka customer', 'ok'], diisi: ['Sudah diisi', 'ok'], kedaluwarsa: ['Link kedaluwarsa', 'late'], manual: ['Link dibuat (kirim manual)', ''],
};
const VIA_LABEL = { text: 'pesan biasa', template: 'template WhatsApp' };

// Riwayat singkat satu link: dibuat -> terkirim -> dibuka -> diisi, plus alasan gagal.
function linkTimeline(l) {
  if (!l) return null;
  const steps = [
    `Link dibuat ${fmtDate(l.created_at)}${l.auto ? ' (otomatis)' : ''}`,
    l.sent_at ? `terkirim ${fmtDate(l.sent_at)}${l.send_via ? ` lewat ${VIA_LABEL[l.send_via] || l.send_via}` : ''}` : null,
    l.opened_at ? `dibuka ${fmtDate(l.opened_at)}` : null,
    l.used_at ? `diisi ${fmtDate(l.used_at)}` : null,
  ].filter(Boolean);
  return h('div', null,
    h('p', { class: 'hint' }, steps.join(' · ')),
    l.send_error && (l.stage === 'gagal' || l.stage === 'dilewati' || l.stage === 'antre') ? h('p', { class: 'intg-err' }, l.send_error) : null);
}

const stagePill = (l, fallback) => {
  if (!l) return h('span', { class: 'pill' }, fallback);
  const [label, tone] = STAGE_LABEL[l.stage] || [l.stage, ''];
  return h('span', { class: `pill${tone ? ` pill--${tone}` : ''}` }, label);
};

// Bagian "Form customer" di detail jadwal (admin & supervisor).
export function formsSection(d, onChanged) {
  const c = d.consent || {};
  const f = d.feedback || {};
  const forms = d.forms || {};
  const auto = forms.auto || { ready: false, reason: '' };
  const canLink = d.status !== 'batal';
  const sendBtn = (kind, label) => (auto.ready
    ? h('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: (e) => sendNow(d, kind, e.currentTarget, onChanged) }, label)
    : null);
  return h('section', { class: 'cf-panel', 'aria-label': 'Form customer' },
    h('h3', { class: 'sch-sub' }, 'Form customer'),
    auto.ready
      ? h('p', { class: 'hint' }, 'Dikirim otomatis ke WhatsApp customer: Form Pernyataan saat jadwal dibuat, Kritik & Saran setelah jadwal selesai.')
      : h('p', { class: 'intg-err' }, `Kirim otomatis belum aktif: ${auto.reason} Sementara ini link bisa disalin dan dikirim manual.`),
    h('div', { class: 'cf-panel__item' },
      h('div', { class: 'cf-panel__row' },
        h('div', null,
          h('b', null, 'Form Pernyataan '),
          c.signed ? h('span', { class: 'pill pill--ok' }, `Ditandatangani ${fmtDate(c.signed_at)}`) : stagePill(forms.consent, 'Belum dikirim')),
        h('div', { class: 'toolbar' },
          d.customer?.id ? h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openConsent(d.customer.id) }, 'Lihat') : null,
          canLink ? sendBtn('consent', forms.consent ? 'Kirim ulang ke WA' : 'Kirim ke WA') : null,
          canLink ? h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openLink(d, 'consent', onChanged) }, 'Link manual') : null)),
      c.signed ? null : linkTimeline(forms.consent)),
    h('div', { class: 'cf-panel__item' },
      h('div', { class: 'cf-panel__row' },
        h('div', null,
          h('b', null, 'Kritik & Saran '),
          f.done ? h('span', { class: 'pill pill--ok' }, `Diisi ${fmtDate(f.at)}`) : stagePill(forms.feedback, d.status === 'selesai' ? 'Belum dikirim' : 'Dikirim setelah selesai')),
        h('div', { class: 'toolbar' },
          canLink && !f.done ? sendBtn('feedback', forms.feedback ? 'Kirim ulang ke WA' : 'Kirim ke WA') : null,
          canLink && !f.done ? h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openLink(d, 'feedback', onChanged) }, 'Link manual') : null)),
      linkTimeline(forms.feedback)),
    h('p', { class: 'hint' }, 'Pernyataan cukup sekali per customer; wajib diisi ulang bila supervisor mengganti teks pernyataan.'));
}

// Link manual: disalin atau dibuka di WhatsApp admin sendiri (cadangan bila kirim otomatis belum aktif).
async function openLink(d, kind, onChanged) {
  if (kind === 'consent' && d.consent?.signed
    && !(await confirmDialog('Customer ini sudah menandatangani pernyataan versi terbaru. Tetap buat link baru?'))) return;
  const content = h('div', null, h('p', { class: 'muted' }, 'Membuat link…'));
  openModal({ title: `Link ${KIND_LABEL[kind]}`, content, onClose: () => onChanged?.() });
  let link;
  try {
    ({ link } = await api(`/api/staff/schedules/${d.id}/form-link`, { method: 'POST', body: { kind } }));
  } catch (e) {
    content.replaceChildren(emptyState('Link belum bisa dibuat', e.message));
    return;
  }
  const url = h('input', { class: 'input', id: 'cf-link-url', readonly: true, value: link.url });
  const msg = h('textarea', { class: 'input', id: 'cf-link-msg', rows: '6' }, link.message);
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} disalin`); } catch { toast('Tidak bisa menyalin otomatis. Salin manual.', 'err'); }
  };
  const waHref = () => `https://wa.me/${link.phone}?text=${encodeURIComponent(msg.value)}`;
  const wa = link.phone ? h('a', { class: 'btn btn--primary', href: waHref(), target: '_blank', rel: 'noopener noreferrer' }, 'Buka di WhatsApp saya') : null;
  msg.addEventListener('input', () => { if (wa) wa.href = waHref(); });
  content.replaceChildren(
    isLocalUrl(link.url)
      ? h('div', { class: 'sch-approve' }, h('p', null, 'Perhatian: Acesio masih berjalan di komputer lokal, jadi link ini belum bisa dibuka customer dari HP-nya. Setelah Acesio dipasang di VPS (isi PUBLIC_URL di .env), link memakai alamat internet.'))
      : null,
    field(`Link (berlaku sampai ${fmtDate(link.expires_at)}, hanya bisa diisi sekali)`, url),
    field('Pesan untuk customer', msg),
    h('div', { class: 'modal__actions' },
      h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => copy(link.url, 'Link') }, 'Salin link'),
      h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => copy(msg.value, 'Pesan') }, 'Salin pesan'),
      wa),
    h('p', { class: 'hint' }, 'Link manual tidak tercatat sebagai terkirim; statusnya berubah saat customer membuka dan mengisinya.'));
}

async function sendNow(d, kind, btn, onChanged) {
  if (kind === 'consent' && d.consent?.signed
    && !(await confirmDialog('Customer ini sudah menandatangani pernyataan versi terbaru. Tetap kirim link baru?'))) return;
  btn.disabled = true;
  try {
    await api(`/api/staff/schedules/${d.id}/form-link`, { method: 'POST', body: { kind, send: true } });
    toast(`${KIND_LABEL[kind]} masuk antrean kirim WhatsApp`);
    onChanged?.();
  } catch (e) {
    toast(e.message, 'err');
    if (btn.isConnected) btn.disabled = false;
  }
}

export async function openConsent(customerId) {
  const content = h('div', null, h('p', { class: 'muted' }, 'Memuat…'));
  openModal({ title: 'Form Pernyataan', content, wide: true });
  try {
    const { customer, consent: c } = await api(`/api/staff/customers/${customerId}/consent`);
    if (!c) { content.replaceChildren(emptyState('Belum ada pernyataan', `${customer.name} belum pernah menandatangani Form Pernyataan.`)); return; }
    content.replaceChildren(
      c.current ? null : h('div', { class: 'sch-approve' }, h('p', null, 'Pernyataan ini memakai teks versi lama. Kirim link baru agar customer menandatangani versi terbaru.')),
      h('dl', { class: 'kv' },
        h('dt', null, 'Customer'), h('dd', null, `${customer.name} · ${customer.rm_no || '–'}`),
        h('dt', null, 'Ditandatangani'), h('dd', null, `${fmtDate(c.signed_at)} oleh ${c.signer_name} (${c.signer_relation === 'wali' ? 'wali/keluarga' : 'customer sendiri'})`),
        h('dt', null, 'Versi teks'), h('dd', null, String(c.version))),
      h('h3', { class: 'sch-sub' }, 'Kondisi kesehatan'),
      c.health.length ? h('ul', { class: 'sch-svc-list' }, c.health.map((x) => h('li', null, x.label))) : h('p', null, 'Tidak ada kondisi yang dicentang.'),
      c.health_note ? h('p', null, h('b', null, 'Keterangan: '), c.health_note) : null,
      h('h3', { class: 'sch-sub' }, 'Pernyataan yang disetujui'),
      h('p', { class: 'cf-text' }, c.body),
      h('h3', { class: 'sch-sub' }, 'Tanda tangan'),
      h('img', { class: 'cf-signature', src: c.signature, alt: `Tanda tangan ${c.signer_name}` }),
      h('div', { class: 'modal__actions' }, h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => window.print() }, 'Cetak')));
  } catch (e) {
    content.replaceChildren(emptyState('Pernyataan belum bisa dimuat', e.message));
  }
}

// Terapis menekan Mulai: ingatkan bila customer belum menandatangani pernyataan (tidak memblokir).
export async function consentGuard(s) {
  if (!s?.consent || s.consent.signed || s.status !== 'baru') return true;
  return confirmDialog('Customer ini belum mengisi Form Pernyataan. Minta admin mengirim link, atau minta customer mengisinya sebelum terapi. Tetap mulai?', { confirmText: 'Tetap mulai' });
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
        h('span', { class: 'pill' }, `Rata-rata kepuasan: ${r.average != null ? `${String(r.average).replace('.', ',')} / 5` : '–'} (${fmtNum(r.count_all)} masukan)`),
        ...Object.entries(FEEDBACK_STATUS).map(([k, [l, tone]]) => h('span', { class: `pill pill--${tone}` }, `${l}: ${fmtNum(r.counts[k])}`)));
      box.replaceChildren(r.items.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null, ['Masuk', 'Customer', 'Terapis', 'Kepuasan', 'Kritik / saran', 'Status', ''].map((t) => h('th', null, t || h('span', { class: 'sr-only' }, 'Aksi'))))),
          h('tbody', null, r.items.map((it) => {
            const [label, tone] = FEEDBACK_STATUS[it.status];
            const text = [it.kritik, it.saran].filter(Boolean).join(' · ');
            return h('tr', null,
              h('td', { class: 'nowrap', 'data-label': 'Masuk' }, fmtDate(it.created_at)),
              h('td', { 'data-label': 'Customer' }, h('b', null, it.customer.name), h('div', { class: 'muted' }, it.customer.rm_no || '')),
              h('td', { 'data-label': 'Terapis' }, it.therapist?.name || '–'),
              h('td', { class: `nowrap${it.rating <= 2 ? ' cf-low' : ''}`, 'data-label': 'Kepuasan', title: `${it.rating} dari 5` }, stars(it.rating)),
              h('td', { class: 'audit-sum', title: text, 'data-label': 'Kritik / saran' }, text || h('span', { class: 'muted' }, 'Tanpa komentar')),
              h('td', { 'data-label': 'Status' }, h('span', { class: `pill pill--${tone}` }, label)),
              h('td', { 'data-label': 'Aksi' }, h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: () => openFeedback(it, load) }, 'Buka')));
          }))), 'Tabel kritik & saran')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada kritik & saran', 'Kirim link Kritik & Saran ke customer dari detail jadwal setelah terapi selesai.')));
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
        h('dt', null, 'Terapis'), h('dd', null, it.therapist?.name || '–'),
        h('dt', null, 'Kepuasan'), h('dd', null, `${stars(it.rating)} (${it.rating}/5)`),
        h('dt', null, 'Nilai terapis'), h('dd', null, it.therapist_rating ? `${stars(it.therapist_rating)} (${it.therapist_rating}/5)` : '–'),
        h('dt', null, 'Boleh dihubungi'), h('dd', null, it.contact_ok ? 'Ya' : 'Tidak')),
      h('h3', { class: 'sch-sub' }, 'Kritik'), h('p', { class: 'cf-text' }, it.kritik || '–'),
      h('h3', { class: 'sch-sub' }, 'Saran'), h('p', { class: 'cf-text' }, it.saran || '–'),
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

// ---------- teks pernyataan (supervisor) ----------
export function consentTextView(main, ctx = NO_CTX) {
  const gate = createGate(ctx);
  const area = h('textarea', { class: 'input cf-textarea', id: 'ct-body', rows: '18', maxlength: '8000' });
  const info = h('p', { class: 'muted', role: 'status' }, 'Memuat…');
  const items = h('ul', { class: 'sch-svc-list' });
  const save = h('button', { class: 'btn btn--primary', type: 'button', disabled: true }, 'Simpan sebagai versi baru');
  let current = null;

  async function load() {
    const req = gate.begin();
    try {
      const r = await api('/api/sv/consent-text', { signal: req.signal });
      if (!req.ok()) return;
      current = r.text;
      area.value = r.text.body;
      info.textContent = `Versi ${r.text.version} · berlaku sejak ${fmtDate(r.text.created_at)}`;
      items.replaceChildren(...r.health_items.map((x) => h('li', null, x.label)));
      save.disabled = false;
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      info.textContent = e.message;
    }
  }
  save.addEventListener('click', async () => {
    if (!current || area.value.trim() === current.body) { toast('Teks belum diubah'); return; }
    if (!(await confirmDialog('Teks baru menjadi versi baru. Semua customer wajib menandatangani ulang pada kunjungan berikutnya. Lanjutkan?'))) return;
    save.disabled = true;
    try {
      await api('/api/sv/consent-text', { method: 'PUT', body: { body: area.value } });
      toast('Teks pernyataan disimpan');
      load();
    } catch (e) {
      toast(e.message, 'err');
      save.disabled = false;
    }
  });

  main.append(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Teks Form Pernyataan'), info)),
    h('div', { class: 'card cf-settings' },
      field('Isi pernyataan (setiap baris tampil sebagai paragraf)', area,
        'Sebaiknya diperiksa oleh tenaga medis atau penasihat hukum klinik. Pernyataan lama tetap tersimpan dengan teks versinya masing-masing.'),
      h('div', { class: 'modal__actions' }, save),
      h('h3', { class: 'sch-sub' }, 'Daftar kondisi kesehatan yang ditanyakan'),
      items));
  load();
}

// ---------- menu Status Form: semua link yang dikirim/dibuat dan tahapnya ----------
export function formStatusView(main, ctx = NO_CTX) {
  const gate = createGate(ctx);
  const kind = h('select', { class: 'input select', id: 'fs-kind' },
    h('option', { value: '' }, 'Semua form'), h('option', { value: 'consent' }, 'Form Pernyataan'), h('option', { value: 'feedback' }, 'Kritik & Saran'));
  const stage = h('select', { class: 'input select', id: 'fs-stage' },
    h('option', { value: '' }, 'Semua status'),
    ['antre', 'terkirim', 'gagal', 'dilewati', 'dibuka', 'diisi', 'kedaluwarsa'].map((k) => h('option', { value: k }, STAGE_LABEL[k][0])));
  const info = h('p', { class: 'muted', role: 'status' }, 'Memuat…');
  const note = h('div');
  const box = h('div');
  const pager = h('nav', { class: 'pager', 'aria-label': 'Halaman status form' });
  let page = 1;

  async function load() {
    const req = gate.begin();
    const p = new URLSearchParams({ page: String(page) });
    if (kind.value) p.set('kind', kind.value);
    if (stage.value) p.set('stage', stage.value);
    try {
      const r = await api(`/api/staff/form-links?${p}`, { signal: req.signal });
      if (!req.ok()) return;
      const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
      if (page > pages) { page = pages; return load(); }
      info.textContent = rangeLabel({ offset: (page - 1) * r.pageSize, shown: r.items.length, total: r.total, noun: 'link' });
      note.replaceChildren(r.auto?.ready ? null : h('div', { class: 'sch-approve' }, h('p', null, `Kirim otomatis belum aktif: ${r.auto?.reason || ''}`)));
      box.replaceChildren(r.items.length
        ? tableWrap(h('table', null,
          h('thead', null, h('tr', null, ['Dibuat', 'Customer', 'Form', 'Jadwal', 'Status', 'Keterangan'].map((t) => h('th', null, t)))),
          h('tbody', null, r.items.map((it) => {
            const [label, tone] = STAGE_LABEL[it.stage] || [it.stage, ''];
            const ket = [
              it.sent_at ? `Terkirim ${fmtDate(it.sent_at)}${it.send_via ? ` (${VIA_LABEL[it.send_via] || it.send_via})` : ''}` : null,
              it.opened_at ? `Dibuka ${fmtDate(it.opened_at)}` : null,
              it.used_at ? `Diisi ${fmtDate(it.used_at)}` : null,
            ].filter(Boolean).join(' · ');
            return h('tr', null,
              h('td', { class: 'nowrap', 'data-label': 'Dibuat' }, fmtDate(it.created_at), it.auto ? h('div', { class: 'muted' }, 'otomatis') : null),
              h('td', { 'data-label': 'Customer' }, h('b', null, it.customer.name), h('div', { class: 'muted' }, it.customer.rm_no || '')),
              h('td', { 'data-label': 'Form' }, KIND_LABEL[it.kind]),
              h('td', { class: 'nowrap', 'data-label': 'Jadwal' }, it.schedule?.day ? `${it.schedule.day} ${it.schedule.start_time}` : '–'),
              h('td', { 'data-label': 'Status' }, h('span', { class: `pill${tone ? ` pill--${tone}` : ''}` }, label)),
              h('td', { class: 'audit-sum', 'data-label': 'Keterangan' },
                ket || h('span', { class: 'muted' }, '–'),
                it.send_error && ['gagal', 'dilewati', 'antre'].includes(it.stage) ? h('div', { class: 'intg-err' }, it.send_error) : null));
          }))), 'Tabel status form')
        : h('div', { class: 'table-wrap' }, emptyState('Belum ada link form', 'Link muncul di sini setelah jadwal dibuat (Form Pernyataan) atau selesai (Kritik & Saran).')));
      pager.replaceChildren(...pagerNodes({ page, pages, onPage: (n) => { page = n; load(); } }));
    } catch (e) {
      if (!req.ok() || isAbort(e)) return;
      info.textContent = '';
      box.replaceChildren(emptyState('Status form belum bisa dimuat', e.message));
    }
  }
  kind.addEventListener('change', () => { page = 1; load(); });
  stage.addEventListener('change', () => { page = 1; load(); });
  main.append(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Status Form Customer'), info)),
    note,
    h('div', { class: 'toolbar mb' }, field('Form', kind), field('Status', stage)),
    box, pager);
  load();
}
