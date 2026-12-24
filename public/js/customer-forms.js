// Konfirmasi jadwal di detail jadwal: status pesan WhatsApp ke Calon Customer dan tombol kirim ulang.
// Penilaian customer ada di WA-AMN saja.
import { api } from './api.js';
import { h, toast, fmtDate } from './ui.js';

// ---------- detail jadwal ----------
// Tahap pesan (dari server: stage) -> [label, nada pill].
export const STAGE_LABEL = {
  antre: ['Antre kirim WA', 'wait'], terkirim: ['Terkirim', 'ok'], gagal: ['Tidak terkirim', 'late'],
  dilewati: ['Tidak dikirim', 'late'],
};

// Riwayat singkat satu pesan: diantre -> terkirim, plus alasan gagal.
function msgTimeline(l) {
  if (!l) return null;
  const steps = [
    `Diantre ${fmtDate(l.created_at)}${l.auto ? ' (otomatis)' : ''}`,
    l.sent_at ? `terkirim ${fmtDate(l.sent_at)}` : null,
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

// Bagian "Konfirmasi jadwal" di detail jadwal (admin & supervisor).
export function formsSection(d, onChanged) {
  const forms = d.forms || {};
  const auto = forms.auto || { ready: false, reason: '' };
  const canSend = d.status !== 'batal' && auto.ready;
  const fb = forms.feedback;
  const closed = fb?.stage === 'gagal' && /24 jam/.test(fb.send_error || '');
  return h('section', { class: 'cf-panel', 'aria-label': 'Konfirmasi jadwal' },
    h('h3', { class: 'sch-sub' }, 'Konfirmasi jadwal'),
    forms.candidate
      ? h('p', { class: 'hint' }, 'Calon Customer dari WhatsApp: konfirmasi jadwal dikirim otomatis saat jadwal dibuat (gratis, hanya dalam 24 jam sejak pesan terakhir customer).')
      : h('p', { class: 'hint' }, 'Bukan dari pengajuan WhatsApp, jadi tidak dikirim otomatis.'),
    auto.ready ? null : h('p', { class: 'intg-err' }, `Kirim lewat WhatsApp belum aktif: ${auto.reason}`),
    closed ? h('div', { class: 'sch-approve' }, h('p', null, 'Pesan tidak dikirim karena sudah lewat 24 jam sejak customer terakhir chat. Hubungi customer manual (telepon atau WhatsApp admin) dan sampaikan jadwalnya.')) : null,
    h('div', { class: 'cf-panel__item' },
      h('div', { class: 'cf-panel__row' },
        h('div', null,
          h('b', null, 'Status '),
          stagePill(fb, 'Belum dikirim')),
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
