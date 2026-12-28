const crypto = require('crypto');
const util = require('util');
const { SESSION_TTL_MS, CANDIDATE_COOKIE, ADMIN_COOKIE } = require('./config');
const {
  createSessionRecord,
  findSessionByTokenHash,
  deleteSessionByTokenHash,
  deleteSessionsByUserId,
  cleanupExpiredSessions,
  findUserById
} = require('./storage');

const scryptAsync = util.promisify(crypto.scrypt);
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

function hashPasswordSync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64, SCRYPT_OPTS).toString('hex');
  return `${salt}:${hash}`;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(String(password), salt, 64, SCRYPT_OPTS);
  return `${salt}:${derived.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, originalHex] = storedHash.split(':');
  if (!salt || !originalHex) return false;
  const derived = await scryptAsync(String(password), salt, 64, SCRYPT_OPTS);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

// Used to keep login timing constant when the account does not exist
const DUMMY_PASSWORD_HASH = hashPasswordSync('dummy_timing_protection_value');

function hashSessionToken(sid) {
  return crypto.createHash('sha256').update(String(sid)).digest('hex');
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        map[key] = decodeURIComponent(val);
      } catch {
        map[key] = val;
      }
    }
  }
  return map;
}

function sanitizeUser(user) {
  if (!user) return null;
  const { passwordHash, ...safe } = user;
  return safe;
}

function isSecureRequest(req) {
  return Boolean(
    process.env.COOKIE_SECURE === 'true' ||
    (req && (req.secure || req.headers?.['x-forwarded-proto'] === 'https'))
  );
}

function buildCookieHeader(req, name, value, maxAgeSec) {
  let header = `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}`;
  if (isSecureRequest(req)) header += '; Secure';
  return header;
}

function createSession(req, res, user, cookieName) {
  // Session fixation protection: drop any session the client already presented
  const existing = parseCookies(req.headers?.cookie || '')[cookieName];
  if (existing) {
    deleteSessionByTokenHash(hashSessionToken(existing));
  }

  cleanupExpiredSessions(Date.now());
  const sid = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  createSessionRecord({
    tokenHash: hashSessionToken(sid),
    userId: user.id,
    role: user.role,
    cookieName,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS
  });

  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader('Set-Cookie', buildCookieHeader(req, cookieName, sid, maxAgeSec));
  return sid;
}

function getSessionUser(req, cookieName) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sid = cookies[cookieName];
  if (!sid) return { error: 'unauthenticated', user: null, sid: null };

  cleanupExpiredSessions(Date.now());
  const tokenHash = hashSessionToken(sid);
  const session = findSessionByTokenHash(tokenHash);
  if (!session || session.cookieName !== cookieName) {
    return { error: 'unauthenticated', user: null, sid: null };
  }
  if (session.expiresAt < Date.now()) {
    deleteSessionByTokenHash(tokenHash);
    return { error: 'unauthenticated', user: null, sid: null };
  }

  const user = findUserById(session.userId);
  if (!user) {
    deleteSessionByTokenHash(tokenHash);
    return { error: 'unauthenticated', user: null, sid: null };
  }
  if (user.status !== 'active') {
    deleteSessionByTokenHash(tokenHash);
    return { error: 'disabled', user: null, sid: null };
  }
  return { error: null, user, sid };
}

function destroySession(req, res, cookieName) {
  const sid = parseCookies(req.headers.cookie || '')[cookieName];
  if (sid) {
    deleteSessionByTokenHash(hashSessionToken(sid));
  }
  res.setHeader('Set-Cookie', buildCookieHeader(req, cookieName, '', 0));
}

function destroyAllUserSessions(userId) {
  deleteSessionsByUserId(userId);
}

function requireCandidate(req, res, next) {
  const { error, user } = getSessionUser(req, CANDIDATE_COOKIE);
  if (error === 'disabled') {
    return res.status(403).json({ error: '账号已被禁用，请联系管理员' });
  }
  if (!user) {
    return res.status(401).json({ error: '请先登录考生账号' });
  }
  if (user.role !== 'user') {
    return res.status(403).json({ error: '请使用考生账号登录前台答题端' });
  }
  req.user = sanitizeUser(user);
  return next();
}

function requireAdmin(req, res, next) {
  const { error, user } = getSessionUser(req, ADMIN_COOKIE);
  if (error === 'disabled') {
    return res.status(403).json({ error: '管理员账号已被禁用' });
  }
  if (!user) {
    return res.status(401).json({ error: '请先登录管理员账号' });
  }
  if (user.role !== 'admin') {
    return res.status(403).json({ error: '无权访问后台管理接口' });
  }
  req.admin = sanitizeUser(user);
  return next();
}

module.exports = {
  hashPassword,
  hashPasswordSync,
  verifyPassword,
  DUMMY_PASSWORD_HASH,
  hashSessionToken,
  parseCookies,
  sanitizeUser,
  buildCookieHeader,
  createSession,
  getSessionUser,
  destroySession,
  destroyAllUserSessions,
  requireCandidate,
  requireAdmin
};
