// Password reset tokens: a random high-entropy token is emailed as a
// link, and only its SHA-256 hash is ever stored — same "never store the
// secret itself" discipline as login_codes, but hashed rather than
// bcrypt-compared since the token (unlike a 6-digit code) already has
// enough entropy that a deterministic hash lookup can't be brute-forced.

const crypto = require('crypto');

const RESET_TTL_MS = 30 * 60 * 1000;

function ensurePasswordResetTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      userId INTEGER NOT NULL REFERENCES users(id),
      tokenHash TEXT NOT NULL UNIQUE,
      expiresAt TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    )
  `);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Invalidates any earlier unused reset link for this user first, so
// requesting a new one silently retires the old one rather than leaving
// two valid links outstanding.
function createPasswordResetToken(db, userId) {
  db.prepare('UPDATE password_resets SET used = 1 WHERE userId = ? AND used = 0').run(userId);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + RESET_TTL_MS).toISOString();
  db.prepare('INSERT INTO password_resets (userId, tokenHash, expiresAt, createdAt) VALUES (?, ?, ?, ?)')
    .run(userId, hashToken(token), expiresAt, new Date().toISOString());
  return token;
}

function consumePasswordResetToken(db, token) {
  const row = db.prepare('SELECT * FROM password_resets WHERE tokenHash = ? AND used = 0').get(hashToken(String(token || '')));
  if (!row) return { ok: false, error: 'That reset link is invalid or has already been used.' };
  if (new Date(row.expiresAt) < new Date()) return { ok: false, error: 'That reset link has expired — request a new one.' };
  db.prepare('UPDATE password_resets SET used = 1 WHERE id = ?').run(row.id);
  return { ok: true, userId: row.userId };
}

module.exports = { ensurePasswordResetTable, createPasswordResetToken, consumePasswordResetToken };
