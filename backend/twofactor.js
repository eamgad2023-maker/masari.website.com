// Email 2FA: every successful signup/login (password or Google) issues a
// short-lived "pending" session instead of a real one, and requires a
// 6-digit code emailed to the account before a real token is issued.
// Codes are single-use, expire in 10 minutes, and are stored hashed
// (never in plaintext) — same discipline as passwords.

const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function ensureLoginCodesTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS login_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL REFERENCES users(id),
      codeHash TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    )
  `);
}

function generateCode() {
  // crypto.randomInt, not Math.random — this gates account access.
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// Invalidates any earlier unused code for this user first, so only the
// most recently sent code is ever valid — requesting a new code (e.g.
// "Resend") silently retires the old one rather than leaving two valid
// codes outstanding.
function createLoginCode(db, userId) {
  db.prepare('UPDATE login_codes SET used = 1 WHERE userId = ? AND used = 0').run(userId);
  const code = generateCode();
  const codeHash = bcrypt.hashSync(code, 10);
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
  db.prepare('INSERT INTO login_codes (userId, codeHash, expiresAt, createdAt) VALUES (?, ?, ?, ?)')
    .run(userId, codeHash, expiresAt, new Date().toISOString());
  return code;
}

function checkLoginCode(db, userId, code) {
  const row = db.prepare('SELECT * FROM login_codes WHERE userId = ? AND used = 0 ORDER BY id DESC LIMIT 1').get(userId);
  if (!row) return { ok: false, error: 'No verification code is pending — request a new one.' };
  if (new Date(row.expiresAt) < new Date()) return { ok: false, error: 'That code has expired — request a new one.' };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, error: 'Too many incorrect attempts — request a new code.' };
  if (!bcrypt.compareSync(String(code || ''), row.codeHash)) {
    db.prepare('UPDATE login_codes SET attempts = attempts + 1 WHERE id = ?').run(row.id);
    return { ok: false, error: 'Incorrect code.' };
  }
  db.prepare('UPDATE login_codes SET used = 1 WHERE id = ?').run(row.id);
  return { ok: true };
}

module.exports = { ensureLoginCodesTable, createLoginCode, checkLoginCode };
