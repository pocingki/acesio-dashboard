// Halaman Kritik & Saran customer (/f/<token>), link dikirim bersama konfirmasi jadwal. Tanpa login, tanpa modul dashboard.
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
  const admin = stars('cf-r2', 'Bagaimana pelayanan admin saat booking? (boleh dilewati)');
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
      h('p', null, `Terima kasih sudah booking terapi untuk ${f.day_label} pukul ${String(f.start_time).replace(':', '.')} WIB. Bagaimana pengalaman Anda sejauh ini, mulai dari chat hingga pembayaran DP? Pendapat Anda, termasuk kritik, sangat membantu kami melayani lebih baik.`)),
    h('section', { class: 'cf-card' },
      overall.el,
      admin.el,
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
      await call('POST', { rating: overall.value, admin_rating: admin.value || null, kritik: kritik.value, saran: saran.value, contact_ok: contact.checked });
      done('Terima kasih', overall.value <= 2
        ? 'Mohon maaf atas pengalaman yang kurang menyenangkan. Masukan Anda sudah kami terima dan akan segera ditindaklanjuti.'
        : 'Masukan Anda sudah kami terima. Sampai jumpa di klinik, mohon datang tepat waktu.');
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
    document.title = 'Kritik & Saran · Acesio';
    renderFeedback(form);
  } catch (e) {
    if (e.code === 'FORM_USED') done('Sudah diisi', e.message);
    else done('Link tidak bisa dibuka', e.message || 'Periksa koneksi internet lalu muat ulang halaman.', true);
  }
}
boot();
