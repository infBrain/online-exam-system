const express = require('express');
const crypto = require('crypto');
const {
  CANDIDATE_COOKIE,
  ADMIN_COOKIE,
  EMAIL_REGEX,
  DEPARTMENTS,
  PASSWORD_COMPLEXITY_REGEX
} = require('../config');
const { findUserByUsername, createUser, logSecurityEvent } = require('../storage');
const {
  hashPassword,
  verifyPassword,
  DUMMY_PASSWORD_HASH,
  sanitizeUser,
  createSession,
  getSessionUser,
  destroySession
} = require('../auth');
const {
  SecurityError,
  getPublicKeyInfo,
  extractPassword,
  getClientIp,
  checkLoginLockout,
  recordFailedLogin,
  clearFailedLogin,
  createBurstRateLimiter
} = require('../security');

const router = express.Router();
const authBurstLimiter = createBurstRateLimiter({ windowMs: 60 * 1000, max: 500 });

function sendSecurityError(res, err) {
  if (err instanceof SecurityError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error('[auth error]', err);
  return res.status(500).json({ error: '服务器内部错误' });
}

// RSA public key for client-side password encryption
router.get('/api/auth/public-key', (req, res) => {
  return res.json(getPublicKeyInfo());
});

// Available departments for registration
router.get('/api/auth/departments', (req, res) => {
  return res.json({ departments: DEPARTMENTS });
});

// Shared login flow for candidate and admin portals
async function handleLogin(req, res, { scope, requiredRole, cookieName, messages }) {
  const username = String(req.body?.username || '').trim();
  const ip = getClientIp(req);

  let password;
  try {
    password = extractPassword(req.body);
  } catch (err) {
    return sendSecurityError(res, err);
  }

  if (!username || !password) {
    return res.status(400).json({ error: messages.missing });
  }

  const lock = checkLoginLockout(scope, username, ip);
  if (lock.locked) {
    res.setHeader('Retry-After', String(lock.retryAfterSeconds));
    return res.status(429).json({ error: lock.message });
  }

  const user = findUserByUsername(username);
  // Always run one scrypt verification so response time does not reveal whether the account exists
  const passwordOk = await verifyPassword(password, user ? user.passwordHash : DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    recordFailedLogin(scope, username, ip);
    logSecurityEvent({ eventType: 'login_failed', username, userId: user ? user.id : null, ip, detail: scope });
    return res.status(401).json({ error: messages.invalid });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ error: messages.disabled });
  }
  if (user.role !== requiredRole) {
    return res.status(403).json({ error: messages.wrongRole });
  }

  clearFailedLogin(scope, username);
  createSession(req, res, user, cookieName);
  logSecurityEvent({ eventType: 'login_success', username: user.username, userId: user.id, ip, detail: scope });
  return res.json({ user: sanitizeUser(user) });
}

// Candidate Login
router.post('/api/auth/login', authBurstLimiter, (req, res) => {
  return handleLogin(req, res, {
    scope: 'candidate',
    requiredRole: 'user',
    cookieName: CANDIDATE_COOKIE,
    messages: {
      missing: '请输入账号和密码',
      invalid: '账号或密码错误',
      disabled: '账号已被禁用，请联系管理员',
      wrongRole: '管理员账号请前往 /admin 后台管理入口登录'
    }
  }).catch((err) => sendSecurityError(res, err));
});

// Candidate Registration
router.post('/api/auth/register', authBurstLimiter, async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const confirmUsername = String(req.body?.confirmUsername || '').trim().toLowerCase();
    const displayName = String(req.body?.displayName || '').trim() || username;
    const department = String(req.body?.department || '').trim();
    const ip = getClientIp(req);

    const password = extractPassword(req.body, { field: 'password', encryptedField: 'encryptedPassword' });
    const confirmPassword = extractPassword(req.body, {
      field: 'confirmPassword',
      encryptedField: 'encryptedConfirmPassword'
    });

    if (!EMAIL_REGEX.test(username) || username.length > 254) {
      return res.status(400).json({ error: '注册账号必须为有效的邮箱地址' });
    }
    if (!confirmUsername || username !== confirmUsername) {
      return res.status(400).json({ error: '两次输入的邮箱账号不一致' });
    }
    if (!PASSWORD_COMPLEXITY_REGEX.test(password)) {
      return res.status(400).json({ error: '密码须为 8-128 位，且同时包含字母和数字' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ error: '两次输入的密码不一致' });
    }
    if (!DEPARTMENTS.includes(department)) {
      return res.status(400).json({ error: '请选择有效的部门' });
    }
    if (findUserByUsername(username)) {
      return res.status(409).json({ error: '该邮箱账号已被注册，请更换邮箱或直接登录' });
    }

    const newUser = {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username,
      passwordHash: await hashPassword(password),
      displayName,
      department,
      role: 'user',
      status: 'active',
      createdAt: new Date().toISOString()
    };

    try {
      createUser(newUser);
    } catch (err) {
      if (String(err.code || '').startsWith('SQLITE_CONSTRAINT')) {
        return res.status(409).json({ error: '该邮箱账号已被注册，请更换邮箱或直接登录' });
      }
      throw err;
    }

    createSession(req, res, newUser, CANDIDATE_COOKIE);
    logSecurityEvent({ eventType: 'register', username, userId: newUser.id, ip });
    return res.status(201).json({ user: sanitizeUser(newUser) });
  } catch (err) {
    return sendSecurityError(res, err);
  }
});

router.post('/api/auth/logout', (req, res) => {
  destroySession(req, res, CANDIDATE_COOKIE);
  return res.json({ ok: true });
});

router.get('/api/auth/me', (req, res) => {
  const { error, user } = getSessionUser(req, CANDIDATE_COOKIE);
  if (error === 'disabled') {
    return res.status(403).json({ error: '账号已被禁用，请联系管理员' });
  }
  if (!user || user.role !== 'user') {
    return res.status(401).json({ error: '未登录' });
  }
  return res.json({ user: sanitizeUser(user) });
});

// Admin Login
router.post('/api/admin/auth/login', authBurstLimiter, (req, res) => {
  return handleLogin(req, res, {
    scope: 'admin',
    requiredRole: 'admin',
    cookieName: ADMIN_COOKIE,
    messages: {
      missing: '请输入管理员账号和密码',
      invalid: '管理员账号或密码错误',
      disabled: '管理员账号已被禁用',
      wrongRole: '该账号不是管理员，无法登录管理后台'
    }
  }).catch((err) => sendSecurityError(res, err));
});

router.post('/api/admin/auth/logout', (req, res) => {
  destroySession(req, res, ADMIN_COOKIE);
  return res.json({ ok: true });
});

router.get('/api/admin/auth/me', (req, res) => {
  const { error, user } = getSessionUser(req, ADMIN_COOKIE);
  if (error === 'disabled') {
    return res.status(403).json({ error: '管理员账号已被禁用' });
  }
  if (!user || user.role !== 'admin') {
    return res.status(401).json({ error: '未登录' });
  }
  return res.json({ user: sanitizeUser(user) });
});

module.exports = router;
