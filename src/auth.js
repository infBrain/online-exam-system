const crypto = require('crypto');
const { SESSION_TTL_MS, CANDIDATE_COOKIE, ADMIN_COOKIE } = require('./config');
const { loadSessions, saveSessions, loadUsers } = require('./storage');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, originalHex] = storedHash.split(':');
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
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
      map[key] = decodeURIComponent(val);
    }
  }
  return map;
}

function sanitizeUser(user) {
  if (!user) return null;
  const { passwordHash, ...safe } = user;
  return safe;
}

function cleanupExpiredSessions(sessions) {
  const now = Date.now();
  let changed = false;
  for (const [sid, session] of Object.entries(sessions)) {
    if (!session || !session.expiresAt || session.expiresAt < now) {
      delete sessions[sid];
      changed = true;
    }
  }
  return changed;
}

function createSession(res, user, cookieName) {
  const sessions = loadSessions();
  cleanupExpiredSessions(sessions);
  const sid = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions[sid] = {
    sid,
    userId: user.id,
    role: user.role,
    cookieName,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS
  };
  saveSessions(sessions);

  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader(
    'Set-Cookie',
    `${cookieName}=${encodeURIComponent(sid)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}`
  );
  return sid;
}

function getSessionUser(req, cookieName) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sid = cookies[cookieName];
  if (!sid) return { error: 'unauthenticated', user: null, sid: null };

  const sessions = loadSessions();
  const changed = cleanupExpiredSessions(sessions);
  const session = sessions[sid];
  if (!session || session.cookieName !== cookieName) {
    if (changed) saveSessions(sessions);
    return { error: 'unauthenticated', user: null, sid: null };
  }

  const users = loadUsers();
  const user = users.find((u) => u.id === session.userId);
  if (!user) {
    delete sessions[sid];
    saveSessions(sessions);
    return { error: 'unauthenticated', user: null, sid: null };
  }

  if (user.status !== 'active') {
    delete sessions[sid];
    saveSessions(sessions);
    return { error: 'disabled', user: null, sid: null };
  }

  if (changed) saveSessions(sessions);
  return { error: null, user, sid };
}

function destroySession(req, res, cookieName) {
  const cookies = parseCookies(req.headers.cookie || '');
  const sid = cookies[cookieName];
  if (sid) {
    const sessions = loadSessions();
    if (sessions[sid]) {
      delete sessions[sid];
      saveSessions(sessions);
    }
  }
  res.setHeader(
    'Set-Cookie',
    `${cookieName}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
  );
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
  verifyPassword,
  parseCookies,
  sanitizeUser,
  createSession,
  getSessionUser,
  destroySession,
  requireCandidate,
  requireAdmin
};
