// Halaman form customer (/f/<token>): Form Pernyataan atau Kritik & Saran. Tanpa login, tanpa modul dashboard.
const app = document.getElementById('form-app');
const token = location.pathname.split('/').pop();

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function call(method, body) {
  const res = await fetch(`/api/public/forms/${encodeURIComponent(token)}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* bukan JSON */ }
  if (!res.ok) throw Object.assign(new Error(data.error || 'Terjadi kesalahan. Coba lagi.'), { status: res.status, code: data.code });
  return data;
}

function done(title, text, warn = false) {
  app.replaceChildren(h('section', { class: `cf-card cf-done${warn ? ' cf-done--warn' : ''}` },
    h('div', { class: 'cf-done__icon', 'aria-hidden': 'true' }, warn ? '!' : '✓'),
    h('h1', null, title),
    h('p', { class: 'cf-muted' }, text)));
  window.scrollTo(0, 0);
}

// ---------- tanda tangan ----------
function signaturePad() {
  const canvas = h('canvas', { 'aria-label': 'Kotak tanda tangan. Tanda tangani dengan jari atau mouse.', role: 'img' });
  const wrap = h('div', { class: 'cf-sign' }, canvas, h('div', { class: 'cf-sign__line' }), h('div', { class: 'cf-sign__hint' }, 'Tanda tangan di sini'));
  const ctx = canvas.getContext('2d');
  let drawing = false;
  let empty = true;
  let last = null;
  let onChange = () => {};

  function fit() {
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const keep = empty ? null : canvas.toDataURL();
    canvas.width = Math.round(r.width * ratio);
    canvas.height = Math.round(r.height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0e1a3a';
    if (keep) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, r.width, r.height); img.src = keep; }
  }
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drawing = true;
    last = pos(e);
    ctx.beginPath();
    ctx.arc(last.x, last.y, 1.2, 0, Math.PI * 2);
    ctx.fillStyle = '#0e1a3a';
    ctx.fill();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = pos(e);
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last = p;
    if (empty) { empty = false; wrap.querySelector('.cf-sign__hint').hidden = true; onChange(); }
  });
  const stop = () => { drawing = false; };
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
  window.addEventListener('resize', fit);
  requestAnimationFrame(fit);

  return {
    el: wrap,
    isEmpty: () => empty,
    clear() { ctx.clearRect(0, 0, canvas.width, canvas.height); empty = true; wrap.querySelector('.cf-sign__hint').hidden = false; onChange(); },
    // Latar putih supaya tanda tangan tetap terbaca saat dicetak.
    toPng() {
      const out = document.createElement('canvas');
      out.width = canvas.width; out.height = canvas.height;
      const c = out.getContext('2d');
      c.fillStyle = '#fff'; c.fillRect(0, 0, out.width, out.height);
      c.drawImage(canvas, 0, 0);
      return out.toDataURL('image/png');
    },
    set onChange(fn) { onChange = fn; },
  };
}

// ---------- Form Pernyataan ----------
function renderConsent(f) {
  const items = f.consent.health_items.map((it) => {
    const cb = h('input', { type: 'checkbox', value: it.id });
    return { it, cb, el: h('label', { class: 'cf-check' }, cb, h('span', null, it.label)) };
  });
  const none = h('input', { type: 'checkbox' });
  none.addEventListener('change', () => { if (none.checked) for (const x of items) x.cb.checked = false; check(); });
  for (const x of items) x.cb.addEventListener('change', () => { if (x.cb.checked) none.checked = false; check(); });
  const note = h('textarea', { class: 'cf-area', id: 'cf-note', maxlength: '500', placeholder: 'Mis. obat yang sedang diminum, riwayat cedera, atau kondisi lain yang perlu diketahui terapis' });
  const name = h('input', { class: 'cf-input', id: 'cf-name', maxlength: '100', autocomplete: 'name' });
  const relSelf = h('input', { type: 'radio', name: 'rel', value: 'sendiri', checked: true });
  const relWali = h('input', { type: 'radio', name: 'rel', value: 'wali' });
  const agree = h('input', { type: 'checkbox' });
  const pad = signaturePad();
  const err = h('p', { class: 'cf-error', role: 'alert', hidden: true });
  const submit = h('button', { class: 'cf-btn cf-btn--primary', type: 'submit', disabled: true }, 'Kirim Pernyataan');

  function problem() {
    if (!none.checked && !items.some((x) => x.cb.checked)) return 'Pilih kondisi kesehatan Anda, atau centang "Tidak ada kondisi di atas".';
    if (name.value.trim().length < 2) return 'Isi nama lengkap yang menandatangani.';
    if (!agree.checked) return 'Centang persetujuan terlebih dahulu.';
    if (pad.isEmpty()) return 'Bubuhkan tanda tangan di kotak yang tersedia.';
    return '';
  }
  function check() { submit.disabled = !!problem(); }
  for (const el of [name, agree]) el.addEventListener('input', check);
  agree.addEventListener('change', check);
  pad.onChange = check;

  const form = h('form', { class: 'cf-form', novalidate: true },
    h('section', { class: 'cf-card' },
      h('span', { class: 'cf-step' }, 'Form Pernyataan'),
      h('h1', null, `Halo ${f.first_name || 'Bapak/Ibu'},`),
      h('p', null, `Sebelum terapi pada ${f.day_label} pukul ${String(f.start_time).replace(':', '.')} WIB, mohon baca dan isi pernyataan berikut. Data Anda hanya dibaca oleh tim klinik.`)),
    h('section', { class: 'cf-card' },
      h('span', { class: 'cf-step' }, 'Langkah 1 dari 3'),
      h('h2', null, 'Kondisi kesehatan'),
      h('p', { class: 'cf-hint' }, 'Centang yang sedang atau pernah Anda alami. Informasi ini membantu terapis memilih tindakan yang aman.'),
      h('div', { class: 'cf-checks' }, items.map((x) => x.el), h('label', { class: 'cf-check' }, none, h('span', null, h('b', null, 'Tidak ada kondisi di atas')))),
      h('div', { class: 'cf-field' }, h('label', { class: 'cf-label', for: 'cf-note' }, 'Keterangan lain (boleh dikosongkan)'), note)),
    h('section', { class: 'cf-card' },
      h('span', { class: 'cf-step' }, 'Langkah 2 dari 3'),
      h('h2', null, 'Pernyataan'),
      h('p', { class: 'cf-text' }, f.consent.body)),
    h('section', { class: 'cf-card' },
      h('span', { class: 'cf-step' }, 'Langkah 3 dari 3'),
      h('h2', null, 'Persetujuan & tanda tangan'),
      h('div', { class: 'cf-field' }, h('label', { class: 'cf-label', for: 'cf-name' }, 'Nama lengkap yang menandatangani'), name),
      h('div', { class: 'cf-field' }, h('span', { class: 'cf-label' }, 'Yang menandatangani'),
        h('div', { class: 'cf-radio', role: 'radiogroup' },
          h('label', null, relSelf, 'Customer sendiri'),
          h('label', null, relWali, 'Wali / keluarga (customer di bawah umur atau berhalangan)'))),
      h('label', { class: 'cf-check cf-check--agree' }, agree, h('span', null, 'Saya sudah membaca, memahami, dan menyetujui seluruh pernyataan di atas. Informasi yang saya isi benar.')),
      pad.el,
      h('div', { class: 'cf-row' }, h('span', { class: 'cf-hint' }, 'Gunakan jari (HP) atau mouse.'), h('button', { class: 'cf-btn cf-btn--ghost', type: 'button', onclick: () => pad.clear() }, 'Hapus tanda tangan')),
      err, submit));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const p = problem();
    if (p) { err.textContent = p; err.hidden = false; return; }
    err.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Mengirim…';
    try {
      await call('POST', {
        version: f.consent.version,
        health: items.filter((x) => x.cb.checked).map((x) => x.it.id),
        health_note: note.value,
        signer_name: name.value,
        signer_relation: relWali.checked ? 'wali' : 'sendiri',
        agree: true,
        signature: pad.toPng(),
      });
      done('Terima kasih', 'Form Pernyataan sudah kami terima. Sampai jumpa di klinik.');
    } catch (ex) {
      if (ex.code === 'FORM_USED') return done('Sudah diisi', ex.message);
      if (ex.code === 'CONSENT_CHANGED') { err.textContent = ex.message; err.hidden = false; setTimeout(() => location.reload(), 2500); return; }
      err.textContent = ex.message;
      err.hidden = false;
      submit.disabled = false;
      submit.textContent = 'Kirim Pernyataan';
    }
  });
  app.replaceChildren(form);
}

// ---------- Kritik & Saran ----------
const STAR_LABEL = ['', 'Sangat tidak puas', 'Tidak puas', 'Cukup', 'Puas', 'Sangat puas'];
function stars(id, label) {
  let value = 0;
  const caption = h('p', { class: 'cf-star-label', id: `${id}-cap` }, '');
  const btns = [1, 2, 3, 4, 5].map((n) => h('button', {
    class: 'cf-star', type: 'button', role: 'radio', 'aria-checked': 'false', 'aria-label': `${n} dari 5, ${STAR_LABEL[n]}`,
    onclick: () => set(n),
  }, '★'));
  function set(n) {
    value = n;
    btns.forEach((b, i) => { b.setAttribute('aria-checked', String(i + 1 === n)); b.classList.toggle('is-lit', i < n); });
    caption.textContent = STAR_LABEL[n];
    group.dispatchEvent(new Event('change'));
  }
  const group = h('div', { class: 'cf-stars', role: 'radiogroup', 'aria-labelledby': id }, btns);
  group.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); set(Math.min(5, value + 1)); btns[value - 1].focus(); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); set(Math.max(1, value - 1)); btns[value - 1].focus(); }
  });
  return { el: h('div', { class: 'cf-field' }, h('span', { class: 'cf-label', id }, label), group, caption), group, get value() { return value; } };
}

function renderFeedback(f) {
  const overall = stars('cf-r1', 'Seberapa puas Anda dengan layanan kami secara keseluruhan?');
  const therapist = stars('cf-r2', 'Penilaian untuk terapis Anda (boleh dilewati)');
  const kritik = h('textarea', { class: 'cf-area', id: 'cf-kritik', maxlength: '2000', placeholder: 'Apa yang kurang atau membuat Anda tidak nyaman?' });
  const saran = h('textarea', { class: 'cf-area', id: 'cf-saran', maxlength: '2000', placeholder: 'Apa yang sebaiknya kami tingkatkan?' });
  const contact = h('input', { type: 'checkbox' });
  const err = h('p', { class: 'cf-error', role: 'alert', hidden: true });
  const submit = h('button', { class: 'cf-btn cf-btn--primary', type: 'submit', disabled: true }, 'Kirim Kritik & Saran');
  overall.group.addEventListener('change', () => { submit.disabled = !overall.value; });

  const form = h('form', { class: 'cf-form', novalidate: true },
    h('section', { class: 'cf-card' },
      h('span', { class: 'cf-step' }, 'Kritik & Saran'),
      h('h1', null, `Halo ${f.first_name || 'Bapak/Ibu'},`),
      h('p', null, `Terima kasih sudah terapi bersama kami pada ${f.day_label}. Pendapat Anda, termasuk kritik, sangat membantu kami melayani lebih baik.`)),
    h('section', { class: 'cf-card' },
      overall.el,
      therapist.el,
      h('div', { class: 'cf-field' }, h('label', { class: 'cf-label', for: 'cf-kritik' }, 'Kritik'), kritik),
      h('div', { class: 'cf-field' }, h('label', { class: 'cf-label', for: 'cf-saran' }, 'Saran'), saran),
      h('label', { class: 'cf-check' }, contact, h('span', null, 'Saya bersedia dihubungi klinik untuk membahas masukan ini')),
      err, submit));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!overall.value) { err.textContent = 'Pilih nilai kepuasan (1 sampai 5 bintang).'; err.hidden = false; return; }
    err.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Mengirim…';
    try {
      await call('POST', { rating: overall.value, therapist_rating: therapist.value || null, kritik: kritik.value, saran: saran.value, contact_ok: contact.checked });
      done('Terima kasih', overall.value <= 2
        ? 'Mohon maaf atas pengalaman yang kurang menyenangkan. Masukan Anda sudah kami terima dan akan segera ditindaklanjuti.'
        : 'Masukan Anda sudah kami terima. Semoga lekas pulih dan sampai jumpa lagi.');
    } catch (ex) {
      if (ex.code === 'FORM_USED') return done('Sudah diisi', ex.message);
      err.textContent = ex.message;
      err.hidden = false;
      submit.disabled = false;
      submit.textContent = 'Kirim Kritik & Saran';
    }
  });
  app.replaceChildren(form);
}

async function boot() {
  try {
    const { form } = await call('GET');
    document.title = `${form.kind === 'consent' ? 'Form Pernyataan' : 'Kritik & Saran'} · Acesio`;
    if (form.kind === 'consent') renderConsent(form);
    else renderFeedback(form);
  } catch (e) {
    if (e.code === 'FORM_USED') done('Sudah diisi', e.message);
    else done('Link tidak bisa dibuka', e.message || 'Periksa koneksi internet lalu muat ulang halaman.', true);
  }
}
boot();
