#!/usr/bin/env node
// Ganti password akun Acesio dari terminal (mis. lupa password supervisor). Semua sesi akun itu dikeluarkan.
//   node scripts/reset-password.js <username> [--password <pw>]
//   node scripts/reset-password.js --list
// Tanpa --password, password dibaca dari prompt tersembunyi (atau baris pertama stdin bila dipipa).
// Hentikan server lebih dulu bila memungkinkan (database dibuka bersama tetap aman, tetapi sesi lama baru habis setelah ini).
import readline from 'node:readline';
import { db } from '../server/db.js';
import { hashPassword, assertPassword } from '../server/auth.js';

const args = process.argv.slice(2);
const fail = (msg) => { console.error(`  ${msg}`); process.exit(1); };

if (args[0] === '--list' || !args.length) {
  const rows = db.prepare('SELECT username, role, active FROM users ORDER BY id').all();
  console.log(rows.map((r) => `  ${r.username} (${r.role}${r.active ? '' : ', nonaktif'})`).join('\n') || '  Belum ada akun.');
  if (!args.length) console.log('\n  Pakai: npm run reset-password -- <username> [--password <pw>]');
  process.exit(0);
}

function ask(prompt) {
  if (!process.stdin.isTTY) {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', (l) => { rl.close(); resolve(l); });
      rl.once('close', () => resolve(''));
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    let s = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const on = (ch) => {
      if (ch === '\r' || ch === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', on); process.stdout.write('\n'); resolve(s); }
      else if (ch === '\u0003') process.exit(130);
      else if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1);
      else s += ch;
    };
    stdin.on('data', on);
  });
}

const username = args[0];
const user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username);
if (!user) fail(`Akun "${username}" tidak ditemukan. Lihat daftar: npm run reset-password -- --list`);

const i = args.indexOf('--password');
let password = i >= 0 ? String(args[i + 1] ?? '') : await ask('  Password baru: ');
if (i < 0 && process.stdin.isTTY && (await ask('  Ulangi password: ')) !== password) fail('Password tidak sama.');
try { assertPassword(password); } catch (e) { fail(e.message); }

db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), user.id);
const out = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id).changes;
password = '';
console.log(`  Password "${user.username}" diganti. ${out} sesi dikeluarkan.`);
