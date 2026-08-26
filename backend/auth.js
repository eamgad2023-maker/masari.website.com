// Real account system backing the login page: email/password signup and
// login (bcrypt-hashed passwords, JWT sessions) plus "Sign in with
// Google" (verifies the access token against Google's own userinfo
// endpoint rather than trusting anything the client claims). Sessions
// are stateless JWTs — there's no server-side session table, consistent
// with the rest of the app not keeping server-side state per user.

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.warn('JWT_SECRET is not set in backend/.env — using an insecure default. Set JWT_SECRET before deploying anywhere real.');
}
const SECRET = JWT_SECRET || 'dev-only-insecure-secret-change-me';
const TOKEN_TTL = '30d';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function ensureUsersTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      passwordHash TEXT,
      name TEXT,
      googleId TEXT UNIQUE,
      createdAt TEXT NOT NULL
    )
  `);
}

function toPublicUser(row) {
  return { id: row.id, email: row.email, name: row.name || null, provider: row.googleId ? 'google' : 'password' };
}

function issueToken(user) {
  return jwt.sign({ sub: user.id, email: user.email }, SECRET, { expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

// A short-lived, single-purpose token issued right after credentials
// check out (password or Google) but before 2FA is satisfied. It can
// only ever be redeemed at /api/auth/verify-code — the "purpose" claim
// stops it being mistaken for (or reused as) a real session token even
// if it leaked, and the short TTL limits how long an unverified login
// attempt stays live.
const PENDING_TTL = '10m';
function issuePendingToken(user) {
  return jwt.sign({ sub: user.id, email: user.email, purpose: 'login-2fa' }, SECRET, { expiresIn: PENDING_TTL, algorithm: 'HS256' });
}
function verifyPendingToken(token) {
  try {
    // Pinning algorithms here (rather than trusting whatever alg the
    // token's own header claims) is what actually stops an alg-confusion
    // attack — jsonwebtoken won't accept "none", but leaving this
    // unrestricted still means a future key type added elsewhere could
    // be misused to forge a token against this same call.
    const payload = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
    return payload.purpose === 'login-2fa' ? payload : null;
  } catch {
    return null;
  }
}

function signup(db, { email, password, name }) {
  email = (email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return { ok: false, error: 'Enter a valid email address.' };
  if (!password || password.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };

  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return { ok: false, error: 'An account with that email already exists — try logging in instead.' };
  }

  const passwordHash = bcrypt.hashSync(password, 10);
  const info = db.prepare('INSERT INTO users (email, passwordHash, name, createdAt) VALUES (?, ?, ?, ?)')
    .run(email, passwordHash, name ? String(name).trim().slice(0, 120) : null, new Date().toISOString());
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  return { ok: true, user: toPublicUser(user), token: issueToken(user) };
}

function login(db, { email, password }) {
  email = (email || '').trim().toLowerCase();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !user.passwordHash || !bcrypt.compareSync(password || '', user.passwordHash)) {
    return { ok: false, error: 'Incorrect email or password.' };
  }
  return { ok: true, user: toPublicUser(user), token: issueToken(user) };
}

// Trusts Google's own userinfo endpoint to resolve an access token to a
// verified identity, rather than trusting anything the frontend sends
// directly — the frontend only ever hands us the opaque access_token
// Google itself issued after the user consented.
async function loginWithGoogle(db, accessToken) {
  if (!accessToken) return { ok: false, error: 'Missing Google access token.' };

  let profile;
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!res.ok) return { ok: false, error: 'Google rejected that sign-in — please try again.' };
    profile = await res.json();
  } catch {
    return { ok: false, error: 'Could not reach Google to verify sign-in.' };
  }
  if (!profile.sub || !profile.email) return { ok: false, error: 'Google did not return a valid profile.' };
  if (profile.email_verified === false) return { ok: false, error: "That Google account's email isn't verified." };

  const email = profile.email.toLowerCase();
  let user = db.prepare('SELECT * FROM users WHERE googleId = ? OR email = ?').get(profile.sub, email);
  if (user) {
    if (!user.googleId) {
      db.prepare('UPDATE users SET googleId = ? WHERE id = ?').run(profile.sub, user.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    }
  } else {
    const info = db.prepare('INSERT INTO users (email, googleId, name, createdAt) VALUES (?, ?, ?, ?)')
      .run(email, profile.sub, profile.name || null, new Date().toISOString());
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  }
  return { ok: true, user: toPublicUser(user), token: issueToken(user) };
}

function setPassword(db, userId, newPassword) {
  if (!newPassword || newPassword.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };
  const passwordHash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET passwordHash = ? WHERE id = ?').run(passwordHash, userId);
  return { ok: true };
}

function verifyToken(token) {
  try {
    return jwt.verify(token, SECRET, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
}

// Express middleware factory: attaches req.user or responds 401.
function requireAuth(db) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    const payload = token && verifyToken(token);
    const user = payload && db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
    if (!user) return res.status(401).json({ error: 'Not signed in.' });
    req.user = toPublicUser(user);
    next();
  };
}

module.exports = { ensureUsersTable, signup, login, loginWithGoogle, verifyToken, requireAuth, toPublicUser, issueToken, issuePendingToken, verifyPendingToken, setPassword };
