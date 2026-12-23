// Rute Form Pernyataan dan Kritik & Saran. Logika ada di server/customer-forms.js.
//  public : /api/public/forms/:token  (customer, tanpa login; dibatasi per IP)
//  staff  : buat link dari jadwal, lihat pernyataan customer, kelola kritik & saran
//  sv     : ubah teks pernyataan
import { HttpError } from '../util.js';
import { clientIp, isSecure } from '../auth.js';
import { createLimiter } from '../ratelimit.js';
import { add } from './index.js';
import { parseId } from './history.js';
import {
  createFormLink, publicForm, submitForm, latestConsent, listFeedback, updateFeedback, currentConsentText, setConsentText,
  FEEDBACK_STATUSES, HEALTH_ITEMS, listFormLinks, FORM_KINDS,
} from '../customer-forms.js';

const viewLimiter = createLimiter({ max: 60, windowMs: 60_000, maxKeys: 10_000 });
const submitLimiter = createLimiter({ max: 10, windowMs: 10 * 60_000, maxKeys: 10_000 });

function limit(limiter, req) {
  const r = limiter.hit(clientIp(req));
  if (!r.allowed) throw new HttpError(429, 'Terlalu banyak percobaan. Coba lagi sebentar lagi.', 'RATE_LIMITED', { 'Retry-After': String(r.retryAfterSec) });
}

// Alamat link untuk customer. PUBLIC_URL (mis. https://acesio.klinikanda.id) dipakai bila diisi;
// tanpa itu memakai alamat yang sedang dibuka staf.
export function publicBaseUrl(req) {
  const env = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s/]+/i.test(env)) return env;
  const host = String(req.headers.host || 'localhost').replace(/[^A-Za-z0-9.:[\]-]/g, '');
  return `${isSecure(req) ? 'https' : 'http'}://${host}`;
}

// ---------- customer ----------
add('GET', '/api/public/forms/:token', 'public', ({ req, params }) => {
  limit(viewLimiter, req);
  return { form: publicForm(params.token) };
});

add('POST', '/api/public/forms/:token', 'public', ({ req, params, body }) => {
  limit(submitLimiter, req);
  return submitForm(params.token, body || {}, { ip: clientIp(req), userAgent: req.headers['user-agent'] || '' });
}, { limit: 512 * 1024 });

// ---------- staf ----------
add('POST', '/api/staff/schedules/:id/form-link', 'staff', ({ req, user, params, body }) => (
  { link: createFormLink({ scheduleId: parseId(params.id, 'ID jadwal'), kind: String(body?.kind || ''), actor: user, ip: clientIp(req), baseUrl: publicBaseUrl(req), send: body?.send === true }) }
));

const STAGES = ['antre', 'terkirim', 'gagal', 'dilewati', 'dibuka', 'diisi', 'kedaluwarsa'];
add('GET', '/api/staff/form-links', 'staff', ({ query }) => {
  const kind = String(query.kind || '').trim();
  const stage = String(query.stage || '').trim();
  if (kind && !FORM_KINDS.includes(kind)) throw new HttpError(400, 'Jenis form harus consent atau feedback');
  if (stage && !STAGES.includes(stage)) throw new HttpError(400, 'Status tidak dikenal');
  const page = query.page ? Number(query.page) : 1;
  if (!Number.isInteger(page) || page < 1) throw new HttpError(400, 'page harus berupa angka bulat positif');
  return listFormLinks({ kind: kind || undefined, stage: stage || undefined, page });
});

add('GET', '/api/staff/customers/:id/consent', 'staff', ({ params }) => latestConsent(parseId(params.id, 'ID customer')));

add('GET', '/api/staff/feedback', 'staff', ({ query }) => {
  const status = String(query.status || '').trim();
  if (status && !FEEDBACK_STATUSES.includes(status)) throw new HttpError(400, 'Status harus baru, ditindaklanjuti, atau selesai');
  const page = query.page ? Number(query.page) : 1;
  if (!Number.isInteger(page) || page < 1) throw new HttpError(400, 'page harus berupa angka bulat positif');
  return listFeedback({ status: status || undefined, page, low: query.low === '1' });
});

add('PATCH', '/api/staff/feedback/:id', 'staff', ({ req, user, params, body }) => (
  { item: updateFeedback(parseId(params.id, 'ID kritik & saran'), body || {}, user, clientIp(req)) }
));

// ---------- supervisor ----------
add('GET', '/api/sv/consent-text', 'sv', () => ({ text: currentConsentText(), health_items: HEALTH_ITEMS }));

add('PUT', '/api/sv/consent-text', 'sv', ({ req, user, body }) => ({ text: setConsentText(body?.body, user, clientIp(req)) }));
