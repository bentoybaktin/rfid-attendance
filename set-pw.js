const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const [role, pw] = process.argv.slice(2);
if (!['admin','user'].includes(role) || !pw) { console.log('usage: node set-pw.js admin|user NewPassword'); process.exit(1); }
const db = new DatabaseSync('data.db');
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
const r = db.prepare('UPDATE auth_users SET salt=?, password_hash=? WHERE role=?').run(salt, hash, role);
try { db.exec('DELETE FROM login_rate_limits'); } catch (e) {}
console.log(role, 'password updated, rows:', r.changes);
