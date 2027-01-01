import { clientIp } from '../auth.js';
import { add } from './index.js';
import { requireWorker } from './helpers.js';
import { getLeaveMonth, saveLeaveMonth, myLeaves } from '../leaves.js';

// Jadwal Bulanan Terapis (libur/cuti). Staff (admin & supervisor) mengatur; user hanya melihat miliknya.
add('GET', '/api/staff/leave-month', 'staff', ({ query }) => getLeaveMonth(query.month));

add('PUT', '/api/staff/leave-month', 'staff', ({ req, user, body }) => saveLeaveMonth(body || {}, user, clientIp(req)));

add('GET', '/api/my/leaves', 'user', ({ user }) => {
  requireWorker(user);
  return myLeaves(user.id);
});
