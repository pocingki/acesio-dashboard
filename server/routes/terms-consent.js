// Rute Surat Persetujuan S&K (rincian customer) dan kop surat (Pengaturan, supervisor).
import { db } from '../db.js';
import { HttpError } from '../util.js';
import { logAudit } from '../audit.js';
import { clientIp } from '../auth.js';
import { add } from './index.js';
import { parseId } from './history.js';
import { listConsents, consentPdf, letterhead, letterheadInfo, saveLetterhead, resetLetterhead, LETTERHEAD_MAX } from '../terms-consent.js';

add('GET', '/api/staff/customers/:id/consents', 'staff', ({ params }) => {
  const id = parseId(params.id, 'ID customer');
  if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(id)) throw new HttpError(404, 'Customer tidak ditemukan');
  return { consents: listConsents(id) };
});

add('GET', '/api/staff/consents/:id/pdf', 'staff', ({ req, res, user, params }) => {
  const id = parseId(params.id, 'ID surat');
  const { buffer, filename } = consentPdf(id);
  logAudit({ actor: user, action: 'consent.download', targetType: 'terms_consent', targetId: id, detail: {}, ip: clientIp(req) });
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
  });
  res.end(buffer);
});

add('GET', '/api/sv/letterhead', 'sv', () => letterheadInfo());
add('GET', '/api/sv/letterhead/image', 'sv', ({ res }) => {
  const img = letterhead();
  if (!img) throw new HttpError(404, 'Belum ada kop surat');
  res.writeHead(200, { 'Content-Type': img[0] === 0x89 ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' });
  res.end(img);
});
add('PUT', '/api/sv/letterhead', 'sv', ({ req, user, body }) => {
  const info = saveLetterhead(body?.file);
  logAudit({ actor: user, action: 'letterhead.update', targetType: 'setting', targetId: 'letterhead', detail: { w: info.w, h: info.h }, ip: clientIp(req) });
  return info;
}, { limit: Math.ceil(LETTERHEAD_MAX * 1.4) + 4096 });
add('DELETE', '/api/sv/letterhead', 'sv', ({ req, user }) => {
  const info = resetLetterhead();
  logAudit({ actor: user, action: 'letterhead.reset', targetType: 'setting', targetId: 'letterhead', detail: {}, ip: clientIp(req) });
  return info;
});
