// Pengaturan > Kop Surat (supervisor): gambar kop untuk Surat Persetujuan S&K (PDF di rincian customer).
// Menerima PNG/JPG, atau file Word (.docx) yang kopnya berupa gambar. Kop baru langsung dipakai semua surat.
import { api } from './api.js';
import { h, toast, fmtDate, emptyState, confirmDialog } from './ui.js';
import { toBase64, NO_CTX } from './customers.js';

const MAX = 5 * 1024 * 1024;
const SOURCE = { default: 'Kop bawaan', upload: 'Kop yang diunggah', none: 'Belum ada kop' };

export function letterheadView(main, ctx = NO_CTX) {
  const box = h('div', null, h('p', { class: 'muted' }, 'Memuat…'));
  const err = h('p', { class: 'error', role: 'alert' });
  const file = h('input', { type: 'file', hidden: true, accept: 'image/png,image/jpeg,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  const pick = h('button', { class: 'btn btn--primary', type: 'button', onclick: () => file.click() }, 'Unggah kop baru');
  const reset = h('button', { class: 'btn btn--ghost', type: 'button' }, 'Kembali ke kop bawaan');

  function paint(info) {
    if (!ctx.isCurrent()) return;
    reset.hidden = info.source !== 'upload';
    box.replaceChildren(info.source === 'none'
      ? emptyState('Belum ada kop surat', 'Surat persetujuan memakai judul teks sederhana sampai kop diunggah.')
      : h('div', { class: 'cf-panel' },
        h('img', { src: `/api/sv/letterhead/image?v=${Date.now()}`, alt: 'Kop surat', class: 'lh-preview' }),
        h('p', { class: 'hint' }, `${SOURCE[info.source] || info.source} · ${info.w} × ${info.h} piksel${info.source === 'upload' && info.updated_at ? ` · diunggah ${fmtDate(info.updated_at)}` : ''}`)));
  }
  async function load() {
    try { paint(await api('/api/sv/letterhead', { signal: ctx.signal })); } catch (e) { if (ctx.isCurrent()) box.replaceChildren(emptyState('Kop surat belum bisa dimuat', e.message)); }
  }
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    err.textContent = '';
    if (f.size > MAX) { err.textContent = 'File kop surat maksimal 5 MB.'; return; }
    pick.disabled = true;
    try {
      paint(await api('/api/sv/letterhead', { method: 'PUT', body: { file: toBase64(await f.arrayBuffer()) } }));
      toast('Kop surat tersimpan. Semua surat persetujuan memakai kop ini.');
    } catch (e) { err.textContent = e.message; } finally { pick.disabled = false; }
  });
  reset.addEventListener('click', async () => {
    if (!(await confirmDialog('Hapus kop yang diunggah dan kembali ke kop bawaan?'))) return;
    try { paint(await api('/api/sv/letterhead', { method: 'DELETE' })); toast('Kembali ke kop bawaan'); } catch (e) { toast(e.message, 'err'); }
  });

  main.append(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Kop Surat'),
      h('p', { class: 'muted' }, 'Dipakai di Surat Persetujuan S&K yang bisa diunduh (PDF) dari rincian customer.'))),
    box, err,
    h('div', { class: 'toolbar mb' }, pick, reset, file),
    h('p', { class: 'hint' }, 'Unggah gambar PNG/JPG memanjang (lebar minimal 800 piksel, lebih baik 1600 piksel atau lebih), atau file Word (.docx) yang kopnya berupa gambar. Kop yang dibuat dari teks/bentuk Word perlu disimpan sebagai gambar dulu.'));
  load();
}
