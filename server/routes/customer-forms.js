// Rute konfirmasi jadwal (kirim ulang dari detail jadwal). Logika ada di server/customer-forms.js.
// Penilaian customer ada di WA-AMN saja; Acesio tidak punya menu Kritik & Saran / Status Pesan lagi.
import { clientIp } from '../auth.js';
import { add } from './index.js';
import { parseId } from './history.js';
import { resendConfirm } from '../customer-forms.js';

add('POST', '/api/staff/schedules/:id/confirm', 'staff', ({ req, user, params }) => (
  resendConfirm({ scheduleId: parseId(params.id, 'ID jadwal'), actor: user, ip: clientIp(req) })
));
