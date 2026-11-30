import crypto from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';
import { mailer } from './ses-mailer.js';

export function authUser(user) {
  return { id: user.id, email: user.email, emailVerified: !!user.email_verified_at,
    emailVerificationRequired: user.email_verification_required === 1 && !user.email_verified_at };
}

// Caller holds BEGIN IMMEDIATE: quota admission and token rotation precede await.
export function reserveVerification(userId, connection = db) {
  const now = Date.now();
  const hourAgo = now - 3_600_000;
  const recent = connection.prepare('SELECT COUNT(*) AS count, MAX(attempted_at) AS last FROM email_send_attempts WHERE user_id = ? AND attempted_at > ?').get(userId, hourAgo);
  const global = connection.prepare('SELECT COUNT(*) AS count FROM email_send_attempts WHERE attempted_at > ?').get(hourAgo);
  if ((recent.last !== null && now - recent.last < 60_000) || recent.count >= 5 || global.count >= 50) {
    throw new Error('VERIFICATION_EMAIL_RATE_LIMITED');
  }
  const token = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  connection.prepare(`INSERT INTO email_verifications(user_id,token_hash,expires_at,sent_at) VALUES (?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash, expires_at=excluded.expires_at, sent_at=excluded.sent_at`)
    .run(userId, hash, new Date(now + 86_400_000).toISOString(), new Date(now).toISOString());
  connection.prepare('DELETE FROM email_send_attempts WHERE attempted_at <= ?').run(hourAgo);
  connection.prepare('INSERT INTO email_send_attempts(user_id,attempted_at) VALUES (?,?)').run(userId, now);
  return token;
}

export async function sendVerification(email, token) {
  const link = new URL('/app', config.APP_BASE_URL);
  link.hash = `verify-email=${token}`;
  try { await mailer.send({ to: email, link: link.href }); return true; }
  catch { return false; }
}

export function consumeVerification(userId, token) {
  if (typeof token !== 'string' || !/^[a-fA-F0-9]{64}$/.test(token)) return false;
  const hash = crypto.createHash('sha256').update(token.toLowerCase()).digest('hex');
  return db.transaction(() => {
    const row = db.queryOne('SELECT expires_at FROM email_verifications WHERE user_id = ? AND token_hash = ?', [userId, hash]);
    const expiry = Date.parse(row?.expires_at);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) return false;
    db.run('UPDATE users SET email_verified_at = ?, auth_email_verified = 1, auth_updated_at = ? WHERE id = ?', [new Date().toISOString(), new Date().toISOString(), userId]);
    db.run('DELETE FROM email_verifications WHERE user_id = ?', [userId]);
    db.run('DELETE FROM web_sessions WHERE user_id = ?', [userId]);
    db.run('DELETE FROM auth_sessions WHERE user_id = ?', [userId]);
    return true;
  });
}
