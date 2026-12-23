'use strict';

const crypto = require('node:crypto');
const { nowIso } = require('./db');

const SESSION_DAYS = Number(process.env.SESSION_DAYS || 7);
const COOKIE_NAMES = {
  nonprofit: 'pfp_nonprofit_session',
  manager: 'pfp_manager_session',
};

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = parts[1];
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(password), salt, 64);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function isSecureRequest(req) {
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function createSession(db, res, req, user, site) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, site, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  ).run(hashToken(token), user.id, site, now.toISOString(), expires.toISOString());

  res.cookie(COOKIE_NAMES[site], token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  });
  return token;
}

function clearSession(db, res, req, site, token) {
  if (token) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  }
  res.clearCookie(COOKIE_NAMES[site], {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    path: '/',
  });
}

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  const parts = header.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

// Attach the signed-in user for one site only. A session for the other site is ignored.
function attachUser(db, site) {
  return (req, res, next) => {
    req.site = site;
    req.user = null;
    req.sessionToken = null;

    const token = getCookie(req, COOKIE_NAMES[site]);
    if (!token) return next();

    const row = db
      .prepare(
        `SELECT s.token_hash, s.expires_at, s.site, u.id, u.role, u.org_id, u.name, u.email, u.is_active,
                o.name AS org_name
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN organizations o ON o.id = u.org_id
         WHERE s.token_hash = ?`
      )
      .get(hashToken(token));

    if (!row) {
      res.clearCookie(COOKIE_NAMES[site], { path: '/' });
      return next();
    }

    if (row.expires_at <= nowIso()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(row.token_hash);
      res.clearCookie(COOKIE_NAMES[site], { path: '/' });
      return next();
    }

    // The session must belong to this site and the account role must match the site.
    if (row.site !== site || row.role !== site || !row.is_active) {
      return next();
    }
    if (site === 'nonprofit' && !row.org_id) {
      return next();
    }

    req.sessionToken = token;
    req.user = {
      id: row.id,
      role: row.role,
      org_id: row.org_id,
      org_name: row.org_name || null,
      name: row.name,
      email: row.email,
    };
    next();
  };
}

function requireAuth(site) {
  return (req, res, next) => {
    if (req.user && req.user.role === site) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ ok: false, error: 'Login required.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.redirect(`/${site}/login`);
    }
    return res.redirect(`/${site}/login`);
  };
}

// Block cross-site form posts. SameSite=Lax cookies are the primary defense;
// this adds an Origin check when the browser sends one.
function sameOriginOnly(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();

  // Browsers send Sec-Fetch-Site on every request. It survives reverse proxies
  // that rewrite the Host header, so it is the primary same-origin signal.
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return res.status(403).type('text/plain').send('Cross-site request blocked.');
  }
  if (fetchSite === 'same-origin') return next();

  // Fallback for clients that do not send Sec-Fetch-Site: compare Origin to the host.
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const allowed = new Set();
      if (req.headers.host) allowed.add(String(req.headers.host).toLowerCase());
      const forwardedHost = req.headers['x-forwarded-host'];
      if (forwardedHost) {
        String(forwardedHost)
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
          .forEach((h) => allowed.add(h));
      }
      if (!allowed.has(originHost)) {
        return res.status(403).type('text/plain').send('Cross-site request blocked.');
      }
    } catch {
      return res.status(403).type('text/plain').send('Cross-site request blocked.');
    }
  }
  next();
}

module.exports = {
  COOKIE_NAMES,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  createSession,
  clearSession,
  attachUser,
  requireAuth,
  sameOriginOnly,
  isSecureRequest,
};
