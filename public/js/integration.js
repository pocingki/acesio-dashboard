// Menu samping "Integrasi" (khusus supervisor): hubungkan Acesio ke WhatsApp dalam 3 langkah.
// Bahasa sengaja awam: tidak ada istilah teknis (API, webhook, token) di layar utama.
import { api } from './api.js';
import { h, icon, openModal, toast, confirmDialog, fmtDate } from './ui.js';

// ---------- fungsi murni (diekspor untuk tes) ----------

// "AMN1.<base64url JSON>" -> alamat server WhatsApp di dalam kode, atau '' bila bukan kode sambungan.
export function urlFromCode(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, '');
  if (!/^AMN1\./i.test(s)) return '';
  try {
    const b64 = s.slice(5).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const u = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))).u;
    return typeof u === 'string' ? u : '';
  } catch {
    return '';
  }
}

export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!iso || Number.isNaN(t)) return '';
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 60) return 'baru saja';
  if (sec < 3600) return `${Math.floor(sec / 60)} menit lalu`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} jam lalu`;
  return fmtDate(iso);
}

// Judul + penjelasan banner status menurut keadaan.
export function statusInfo(s, now = Date.now()) {
  const waiting = s.stats?.pending ? ` ${s.stats.pending} kiriman sedang menunggu.` : '';
  if (s.status === 'none') return { tone: 'off', title: 'Belum tersambung', text: 'Ikuti 3 langkah di bawah. Cukup beberapa menit.' };
  if (s.status === 'paused') return { tone: 'wait', title: 'Tersambung, belum dinyalakan', text: 'Lanjut ke langkah 3 untuk mulai mengirim.' };
  if (s.status === 'problem') {
    const failed = s.stats?.failed ? `${s.stats.failed} kiriman gagal. ` : '';
    return { tone: 'bad', title: 'Perlu perhatian', text: `${s.last_error ? `${s.last_error}. ` : ''}${failed}${waiting}`.trim() };
  }
  const last = s.stats?.last_ok_at ? `Terakhir terkirim ${ago(s.stats.last_ok_at, now)}.` : 'Menunggu kunjungan pertama dicatat.';
  return { tone: 'ok', title: 'Berjalan lancar', text: `${last}${waiting}` };
}

const WA_TEXT = {
  connected: ['ok', 'WhatsApp tersambung'],
  qr: ['wait', 'WhatsApp menunggu pindai QR'],
  connecting: ['wait', 'WhatsApp sedang menyambung'],
  disconnected: ['bad', 'WhatsApp belum tersambung. Pindai kode QR di pengelola WhatsApp Anda.'],
};
export const waText = (st) => WA_TEXT[st] || ['wait', 'Status WhatsApp belum diketahui'];

const ITEM_LABEL = { sent: ['ok', 'Terkirim'], pending: ['wait', 'Menunggu'], failed: ['late', 'Gagal'], skipped: ['off', 'Dilewati'] };

// ---------- tombol di topbar ----------

const DOT_LABEL = { none: 'belum tersambung', paused: 'tersambung, belum dinyalakan', on: 'berjalan', problem: 'perlu perhatian' };

// Item untuk dropdown Pengaturan (lihat createShell): membuka panel Integrasi dan menampilkan titik status.
export function integrationItem() {
  return {
    key: 'integration',
    label: 'Integrasi',
    desc: 'Koneksi WhatsApp',
    init: (set) => { api('/api/sv/integration').then(set).catch(() => { /* titik tetap abu-abu */ }); },
    onClick: (set) => openIntegrationDrawer(set),
  };
}

// ---------- panel samping ----------

function toggle({ id, label, desc, on, disabled, onChange }) {
  const sw = h('button', { class: 'switch', type: 'button', role: 'switch', 'aria-checked': String(!!on), 'aria-labelledby': `${id}-l`, 'aria-describedby': desc ? `${id}-d` : null, disabled: disabled || null },
    h('span', { class: 'switch__knob' }));
  sw.addEventListener('click', () => onChange(!on, sw));
  return h('div', { class: `intg-row${disabled ? ' is-disabled' : ''}` },
    h('div', { class: 'intg-row__text' }, h('b', { id: `${id}-l` }, label), desc ? h('p', { id: `${id}-d`, class: 'hint' }, desc) : null),
    sw);
}

function step({ n, title, done, locked, children }) {
  const body = h('div', { class: 'intg-step__body' }, children);
  if (locked) body.setAttribute('inert', '');
  return h('li', { class: `intg-step${done ? ' is-done' : ''}${locked ? ' is-locked' : ''}` },
    h('div', { class: 'intg-step__head' },
      h('span', { class: 'intg-step__num', 'aria-hidden': 'true' }, done ? icon('check', 16) : String(n)),
      h('h3', null, title),
      done ? h('span', { class: 'pill pill--ok' }, 'Selesai') : null,
      locked ? h('span', { class: 'pill pill--off' }, 'Selesaikan langkah sebelumnya') : null),
    body);
}

export function openIntegrationDrawer(onState) {
  const body = h('div', { class: 'intg' });
  let current = null;
  let busy = false;

  const modal = openModal({ title: 'Hubungkan ke WhatsApp', content: body, size: 'drawer', onClose: () => { if (current && onState) onState(current); } });

  async function run(fn, { ok } = {}) {
    if (busy) return;
    busy = true;
    body.setAttribute('aria-busy', 'true');
    try {
      const s = await fn();
      if (s) { current = s; if (onState) onState(s); render(s); }
      if (ok) toast(typeof ok === 'function' ? ok(s) : ok);
      return s;
    } catch (e) {
      if (!e.aborted) toast(e.message, 'err');
      return null;
    } finally {
      busy = false;
      body.removeAttribute('aria-busy');
    }
  }

  const put = (patch) => api('/api/sv/integration', { method: 'PUT', body: patch });

  function flow(s) {
    const live = s.status === 'on';
    const node = (name, sub) => h('div', { class: 'intg-node' }, h('b', null, name), h('span', null, sub));
    const arrow = h('div', { class: `intg-arrow${live ? ' is-live' : ''}`, 'aria-hidden': 'true' }, h('span', null, 'otomatis'));
    return h('div', { class: 'intg-flow', role: 'img', 'aria-label': 'Terapis mencatat layanan di Acesio, otomatis diteruskan ke WhatsApp, lalu tampil di chat pelanggan' },
      node('Acesio', 'Terapis mencatat layanan'), arrow, node('WhatsApp', 'Pesan ke pelanggan'), arrow.cloneNode(true), node('Pelanggan', 'Riwayat kunjungan tampil di chat'));
  }

  function banner(s) {
    const info = statusInfo(s);
    const retry = s.stats.failed > 0
      ? h('button', { class: 'btn btn--sm btn--ghost', type: 'button', onclick: () => run(() => api('/api/sv/integration/retry', { method: 'POST' }), { ok: 'Mengirim ulang…' }) }, `Kirim ulang ${s.stats.failed} yang gagal`)
      : null;
    return h('div', { class: `intg-banner intg-banner--${info.tone}`, role: 'status' },
      h('span', { class: 'intg-banner__dot', 'aria-hidden': 'true' }),
      h('div', null, h('b', null, info.title), info.text ? h('p', null, info.text) : null, retry));
  }

  function connectForm() {
    const code = h('textarea', { class: 'textarea', id: 'intg-code', rows: 2, spellcheck: 'false', autocomplete: 'off', placeholder: 'Tempel kode sambungan WhatsApp di sini' });
    const url = h('input', { class: 'input', id: 'intg-url', type: 'url', autocomplete: 'off', placeholder: 'https://wa.klinikanda.id' });
    const err = h('p', { class: 'error', role: 'alert' });
    const go = h('button', { class: 'btn btn--primary', type: 'submit' }, 'Sambungkan');
    code.addEventListener('input', () => {
      const u = urlFromCode(code.value);
      if (u && !url.dataset.touched) url.value = u;
    });
    url.addEventListener('input', () => { url.dataset.touched = '1'; });
    const form = h('form', { novalidate: true },
      h('div', { class: 'field' }, h('label', { for: 'intg-code' }, 'Kode sambungan'), code,
        h('p', { class: 'hint' }, 'Minta ke admin WhatsApp Anda (menu Integrasi). Kodenya diawali AMN1. atau amk_.')),
      h('div', { class: 'field' }, h('label', { for: 'intg-url' }, 'Alamat server WhatsApp'), url,
        h('p', { class: 'hint' }, 'Terisi otomatis dari kode. Kalau server WhatsApp ada di server yang sama dengan Acesio, isi http://127.0.0.1:8080')),
      err, go);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (!code.value.trim()) { err.textContent = 'Tempel kode sambungan dulu.'; code.focus(); return; }
      go.disabled = true;
      go.textContent = 'Menyambungkan…';
      try {
        const s = await api('/api/sv/integration/connect', { method: 'POST', body: { code: code.value, url: url.value } });
        current = s;
        if (onState) onState(s);
        render(s);
        toast('Tersambung ke WhatsApp');
      } catch (ex) {
        if (!ex.aborted) err.textContent = ex.message;
        go.disabled = false;
        go.textContent = 'Sambungkan';
      }
    });
    return form;
  }

  function connectedView(s) {
    const [wTone, wText] = waText(s.wa_status);
    return h('div', null,
      h('dl', { class: 'intg-kv' },
        h('dt', null, 'Tersambung ke'), h('dd', null, s.brand || s.url),
        h('dt', null, 'Alamat'), h('dd', { class: 'break' }, s.url),
        h('dt', null, 'Kunci akses'), h('dd', { class: 'break' }, s.key_hint)),
      h('p', { class: `intg-note intg-note--${wTone}` }, wText),
      h('div', { class: 'intg-actions' },
        h('button', { class: 'btn btn--sm btn--ghost', type: 'button', onclick: () => run(async () => {
          const r = await api('/api/sv/integration/test', { method: 'POST' });
          toast(r.test.ok ? 'Sambungan baik' : r.test.message, r.test.ok ? 'ok' : 'err');
          return r;
        }) }, 'Tes sambungan'),
        h('button', { class: 'btn btn--sm btn--danger', type: 'button', onclick: async () => {
          if (!(await confirmDialog('Putuskan sambungan ke WhatsApp? Kunjungan berikutnya tidak akan dikirim, dan kiriman yang masih menunggu dibatalkan.', { confirmText: 'Ya, putuskan', danger: true }))) return;
          run(() => api('/api/sv/integration/disconnect', { method: 'POST' }), { ok: 'Sambungan diputus' });
        } }, 'Putuskan')));
  }

  function chooseView(s) {
    return h('div', null,
      h('p', { class: 'hint' }, 'Pilihan bawaan sudah cocok untuk kebanyakan klinik. Boleh langsung lanjut ke langkah 3.'),
      toggle({
        id: 'intg-visit', label: 'Catat kunjungan di chat WhatsApp', on: s.send_visit,
        desc: 'Setiap layanan yang dicatat terapis ikut tampil di profil pelanggan WhatsApp: nama, No RM, kunjungan ke-berapa, dan layanannya. SOAP dan komisi tidak pernah dikirim.',
        onChange: (on) => run(() => put({ send_visit: on })),
      }),
      toggle({
        id: 'intg-forms', label: 'Kirim konfirmasi jadwal + Kritik & Saran lewat WhatsApp', on: s.send_forms,
        desc: 'Saat jadwal untuk Calon Customer (dari WhatsApp, sudah bayar DP) dibuat, customer menerima pesan bahwa jadwal sudah dibuat, pengingat agar tidak telat, dan link Kritik & Saran. Status kirim, dibuka, dan diisi tampil di detail jadwal dan menu Status Pesan.',
        onChange: (on) => run(() => put({ send_forms: on })),
      }),
      s.send_forms && !s.can_send_forms
        ? h('p', { class: 'intg-err' }, 'Kunci WhatsApp ini belum boleh mengirim pesan (izin messages:send). Minta admin WA-AMN menambah izin itu, lalu tekan Tes sambungan.')
        : null,
      s.send_forms && !s.public_url
        ? h('p', { class: 'intg-err' }, 'Alamat internet Acesio belum diisi (PUBLIC_URL di .env, mis. https://acesio.klinikanda.id). Tanpa itu link tidak bisa dibuka customer, jadi pesan belum dikirim.')
        : null,
      s.send_forms
        ? h('p', { class: 'hint' }, 'Pesan hanya dikirim gratis, dalam 24 jam sejak chat terakhir customer. Lewat dari itu pesan tidak dikirim dan staf diminta menghubungi customer manual. Teks pesan diatur di WA-AMN: Pengaturan > Agen CRM > Konfirmasi jadwal + Kritik & Saran.')
        : null,
      null);
  }

  function switchOnView(s) {
    return h('div', null,
      toggle({
        id: 'intg-on', label: s.enabled ? 'Integrasi menyala' : 'Integrasi mati', on: s.enabled, disabled: !s.send_visit && !s.enabled,
        desc: s.enabled
          ? 'Kunjungan yang dicatat mulai sekarang langsung dikirim ke WhatsApp.'
          : (s.send_visit ? 'Hanya kunjungan yang dicatat SETELAH dinyalakan yang dikirim. Data lama tidak ikut.' : 'Nyalakan "Catat kunjungan" di langkah 2 dulu.'),
        onChange: (on) => run(() => put({ enabled: on }), { ok: on ? 'Integrasi dinyalakan' : 'Integrasi dimatikan' }),
      }));
  }

  function activity(s) {
    const items = s.recent.length
      ? s.recent.map((r) => {
        const [tone, label] = ITEM_LABEL[r.status] || ['off', r.status];
        return h('li', { class: 'intg-item' },
          h('span', { class: `pill pill--${tone}` }, label),
          h('div', null,
            h('b', null, r.customer || 'Customer'),
            h('p', { class: 'hint' }, [r.services, ago(r.at)].filter(Boolean).join(' · ')),
            r.error && r.status !== 'sent' ? h('p', { class: 'intg-err' }, r.error) : null));
      })
      : [h('li', { class: 'hint' }, 'Belum ada kiriman. Akan muncul di sini setelah terapis mencatat layanan.')];
    return h('details', { class: 'intg-activity' },
      h('summary', null, `Aktivitas terakhir${s.stats.sent_24h ? ` (${s.stats.sent_24h} terkirim 24 jam terakhir)` : ''}`),
      h('ul', { class: 'intg-list' }, items),
      h('details', { class: 'intg-tech' }, h('summary', null, 'Info teknis'),
        h('p', { class: 'hint' }, s.amnan_can_read
          ? 'Arah sebaliknya (server WhatsApp membaca data customer Acesio) sudah bisa dipakai: kunci server aktif.'
          : 'Arah sebaliknya (server WhatsApp membaca data customer Acesio) belum aktif: buat kunci di bagian "Kunci untuk server WhatsApp".')));
  }

  // Kunci untuk server WhatsApp (BOT_API_KEY): dibuat dari sini, tidak perlu membuka .env. Kunci utuh tampil sekali.
  function botKeySection(s) {
    const k = s.bot_key || { active: false, source: 'none' };
    const create = (label) => h('button', { class: 'btn btn--sm', type: 'button', onclick: async () => {
      if (k.source === 'dashboard' && !(await confirmDialog('Buat kunci baru? Kunci lama langsung tidak berlaku, jadi server WhatsApp harus diisi kunci yang baru.', { confirmText: 'Ya, buat baru' }))) return;
      run(() => api('/api/sv/integration/bot-key', { method: 'POST' }), { ok: 'Kunci baru dibuat. Salin sekarang.' });
    } }, label);
    const parts = [];
    if (s.new_bot_key) {
      const val = h('input', { class: 'input', type: 'text', readonly: true, value: s.new_bot_key, 'aria-label': 'Kunci baru', onfocus: (e) => e.target.select() });
      parts.push(h('div', { class: 'intg-newkey' },
        h('p', null, h('b', null, 'Salin kunci ini sekarang.'), ' Setelah panel ini ditutup, kunci utuh tidak bisa dilihat lagi. Tempel di WhatsApp: Pengaturan, bagian Acesio.'),
        h('div', { class: 'copyrow' }, val, h('button', { class: 'btn btn--sm', type: 'button', onclick: async () => {
          try { await navigator.clipboard.writeText(s.new_bot_key); toast('Kunci disalin'); } catch { val.select(); toast('Tekan Ctrl+C untuk menyalin', 'err'); }
        } }, 'Salin'))));
    }
    const status = k.source === 'dashboard' ? `Aktif (${k.hint}), dibuat ${ago(k.created_at)}.`
      : k.source === 'env' ? 'Aktif lewat berkas .env server. Buat kunci di sini agar tidak perlu membuka .env lagi.'
        : 'Belum ada kunci. Buat satu supaya WhatsApp bisa mengirim lead dan membaca data customer.';
    parts.push(h('p', { class: 'hint' }, status));
    parts.push(h('div', { class: 'intg-actions' },
      create(k.source === 'dashboard' ? 'Buat kunci baru' : 'Buat kunci'),
      k.source === 'dashboard' ? h('button', { class: 'btn btn--sm btn--danger', type: 'button', onclick: async () => {
        if (!(await confirmDialog('Cabut kunci? Server WhatsApp tidak bisa lagi mengirim lead atau membaca data Acesio sampai kunci baru dibuat.', { confirmText: 'Ya, cabut', danger: true }))) return;
        run(() => api('/api/sv/integration/bot-key/revoke', { method: 'POST' }), { ok: 'Kunci dicabut' });
      } }, 'Cabut') : null));
    return h('section', { class: 'intg-activity', 'aria-label': 'Kunci untuk server WhatsApp' },
      h('b', null, 'Kunci untuk server WhatsApp'), ...parts);
  }

  // Jam layanan untuk slot booking dari WhatsApp. Dimuat terpisah; gagal memuat tidak mengganggu panel lain.
  function bookingSection() {
    const box = h('section', { class: 'intg-activity', 'aria-label': 'Jam layanan booking WhatsApp' }, h('b', null, 'Jam layanan untuk booking WhatsApp'), h('p', { class: 'hint' }, 'Memuat…'));
    api('/api/sv/booking-hours').then((c) => {
      const from = h('input', { class: 'input', type: 'time', id: 'bk-from', value: c.from, 'aria-label': 'Jam buka' });
      const to = h('input', { class: 'input', type: 'time', id: 'bk-to', value: c.to, 'aria-label': 'Jam tutup' });
      const step = h('input', { class: 'input', type: 'number', id: 'bk-step', min: 15, max: 240, step: 5, value: c.step, 'aria-label': 'Lama tiap sesi (menit)' });
      const save = h('button', { class: 'btn btn--sm btn--ghost', type: 'button', onclick: async () => {
        try { await api('/api/sv/booking-hours', { method: 'PUT', body: { from: from.value, to: to.value, step: Number(step.value) } }); toast('Jam layanan disimpan'); } catch (e) { if (!e.aborted) toast(e.message, 'err'); }
      } }, 'Simpan jam layanan');
      box.replaceChildren(h('b', null, 'Jam layanan untuk booking WhatsApp'),
        h('p', { class: 'hint' }, 'Bot WhatsApp hanya menawarkan jam di rentang ini. Sebuah jam dianggap tersedia bila masih ada terapis aktif yang kosong.'),
        h('div', { class: 'row' }, h('label', { for: 'bk-from' }, 'Buka'), from, h('label', { for: 'bk-to' }, 'Tutup'), to, h('label', { for: 'bk-step' }, 'Menit per sesi'), step), save);
    }).catch(() => box.replaceChildren(h('b', null, 'Jam layanan untuk booking WhatsApp'), h('p', { class: 'hint' }, 'Tidak dapat dimuat.')));
    return box;
  }

  // Ringkasan 3 langkah sekali lihat; langkah aktif = yang pertama belum selesai.
  function progress(s) {
    const items = [['Sambungkan', s.connected], ['Pilih yang dikirim', s.connected && s.send_visit && s.enabled], ['Nyalakan', s.enabled]];
    const cur = items.findIndex(([, d]) => !d);
    return h('ol', { class: 'intg-progress', 'aria-label': 'Ringkasan langkah' },
      items.map(([label, done], i) => h('li', { class: done ? 'is-done' : (i === cur ? 'is-now' : '') },
        h('span', { class: 'intg-progress__n', 'aria-hidden': 'true' }, done ? icon('check', 12) : String(i + 1)), label,
        done ? h('span', { class: 'sr-only' }, ' (selesai)') : null)));
  }

  function render(s) {
    const x = s.connected;
    body.replaceChildren(
      flow(s),
      h('p', { class: 'intg-lead' }, 'Setiap layanan yang dicatat di Acesio otomatis tampil di riwayat chat WhatsApp pelanggan. Tim admin langsung tahu pelanggan sudah berkunjung berapa kali dan layanan apa.'),
      banner(s),
      progress(s),
      h('ol', { class: 'intg-steps' },
        step({ n: 1, title: 'Sambungkan ke WhatsApp', done: x, children: x ? connectedView(s) : connectForm() }),
        step({ n: 2, title: 'Pilih yang dikirim', done: false, locked: !x, children: x ? chooseView(s) : [h('p', { class: 'hint' }, 'Muncul setelah tersambung.')] }),
        step({ n: 3, title: 'Nyalakan', done: s.enabled, locked: !x, children: x ? switchOnView(s) : [h('p', { class: 'hint' }, 'Muncul setelah tersambung.')] })),
      ...(x ? [activity(s)] : []),
      botKeySection(s),
      bookingSection());
  }

  body.append(h('p', { class: 'muted' }, 'Memuat…'));
  api('/api/sv/integration').then((s) => { current = s; if (onState) onState(s); render(s); })
    .catch((e) => { if (!e.aborted) body.replaceChildren(h('p', { class: 'error' }, e.message)); });
  return modal;
}
