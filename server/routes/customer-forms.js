// Rute konfirmasi jadwal + penilaian lewat chat. Logika ada di server/customer-forms.js.
//  staff : kirim ulang konfirmasi dari jadwal, status pesan, kelola kritik & saran
//  bot   : POST /api/bot/feedback (penilaian dari WA-AMN) ada di routes/bot.js
// Form Pernyataan sudah diganti S&K di WhatsApp; link/halaman Kritik & Saran diganti penilaian lewat chat.
import { HttpError } from '../util.js';
import { clientIp } from '../auth.js';
import { add } from './index.js';
import { parseId } from './history.js';
import { resendConfirm, listFeedback, updateFeedback, FEEDBACK_STATUSES, listFormLinks, MESSAGE_STAGES } from '../customer-forms.js';

add('POST', '/api/staff/schedules/:id/confirm', 'staff', ({ req, user, params }) => (
  resendConfirm({ scheduleId: parseId(params.id, 'ID jadwal'), actor: user, ip: clientIp(req) })
));

add('GET', '/api/staff/form-links', 'staff', ({ query }) => {
  const stage = String(query.stage || '').trim();
  if (stage && !MESSAGE_STAGES.includes(stage)) throw new HttpError(400, 'Status tidak dikenal');
  const page = query.page ? Number(query.page) : 1;
  if (!Number.isInteger(page) || page < 1) throw new HttpError(400, 'page harus berupa angka bulat positif');
  return listFormLinks({ stage: stage || undefined, page });
});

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
