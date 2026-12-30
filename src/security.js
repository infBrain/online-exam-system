const crypto = require('crypto');
const {
  REQUIRE_ENCRYPTED_PASSWORD,
  MAX_LOGIN_FAILURES,
  LOGIN_FAIL_WINDOW_MS,
  LOGIN_LOCK_MS
} = require('./config');
const { getLoginAttempt, recordLoginFailureInDb, clearLoginAttempt } = require('./storage');
const { getNowMs } = require('./timeSync');

// ---------- RSA-OAEP-SHA256 password transport encryption ----------
const { publicKey: PUBLIC_KEY_PEM, privateKey: PRIVATE_KEY_PEM } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const KEY_ID = `key_${crypto.randomBytes(6).toString('hex')}`;

const NONCE_TTL_MS = 6 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const nonceCache = new Map();

const nonceTimer = setInterval(() => {
  const now = Date.now();
  for (const [nonce, expiresAt] of nonceCache) {
    if (expiresAt < now) nonceCache.delete(nonce);
  }
}, 60 * 1000);
nonceTimer.unref();

class SecurityError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function getPublicKeyInfo() {
  return {
    keyId: KEY_ID,
    publicKey: PUBLIC_KEY_PEM,
    algorithm: 'RSA-OAEP-SHA256',
    serverNow: getNowMs()
  };
}

function decryptPasswordPayload(encryptedB64, keyId) {
  if (keyId !== KEY_ID) {
    throw new SecurityError(400, '加密公钥已更新，请重试', 'KEY_EXPIRED');
  }
  let payload;
  try {
    const buf = Buffer.from(String(encryptedB64), 'base64');
    const plain = crypto.privateDecrypt(
      { key: PRIVATE_KEY_PEM, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      buf
    );
    payload = JSON.parse(plain.toString('utf8'));
  } catch {
    throw new SecurityError(400, '密码解密失败，请刷新页面后重试', 'DECRYPT_FAILED');
  }

  if (!payload || typeof payload.p !== 'string') {
    throw new SecurityError(400, '密码载荷格式无效', 'DECRYPT_FAILED');
  }
  if (!Number.isFinite(Number(payload.ts)) || Math.abs(getNowMs() - Number(payload.ts)) > MAX_CLOCK_SKEW_MS) {
    throw new SecurityError(400, '请求已过期，请刷新页面后重试', 'REQUEST_EXPIRED');
  }
  if (typeof payload.n !== 'string' || payload.n.length < 8) {
    throw new SecurityError(400, '请求随机数无效', 'DECRYPT_FAILED');
  }
  if (nonceCache.has(payload.n)) {
    throw new SecurityError(400, '检测到重复请求，已拒绝', 'REPLAY_DETECTED');
  }
  nonceCache.set(payload.n, Date.now() + NONCE_TTL_MS);
  return payload.p;
}

function extractPassword(body, { field = 'password', encryptedField = 'encryptedPassword', keyIdField = 'keyId' } = {}) {
  let password;
  if (body && body[encryptedField]) {
    password = decryptPasswordPayload(body[encryptedField], body[keyIdField]);
  } else if (REQUIRE_ENCRYPTED_PASSWORD) {
    throw new SecurityError(400, '安全策略要求密码必须加密传输', 'ENCRYPTION_REQUIRED');
  } else {
    password = String(body?.[field] || '');
  }
  if (password.length > 128) {
    throw new SecurityError(400, '密码长度不能超过 128 位');
  }
  return password;
}

// ---------- Brute-force protection ----------
const IP_FAIL_MAX = 30;
const IP_FAIL_WINDOW_MS = 10 * 60 * 1000;
const IP_FAIL_LOCK_MS = 10 * 60 * 1000;

function getClientIp(req) {
  return String(req.socket?.remoteAddress || req.ip || 'unknown');
}

function lockMessage(lockedUntil) {
  const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000));
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return {
    locked: true,
    retryAfterSeconds,
    message: `登录失败次数过多，请约 ${minutes} 分钟后再试`
  };
}

function checkLoginLockout(scope, username, ip) {
  const now = Date.now();
  const accountAttempt = getLoginAttempt(`${scope}:${String(username).toLowerCase()}`);
  if (accountAttempt && accountAttempt.lockedUntil > now) {
    return lockMessage(accountAttempt.lockedUntil);
  }
  const ipAttempt = getLoginAttempt(`ipfail:${ip}`);
  if (ipAttempt && ipAttempt.lockedUntil > now) {
    return lockMessage(ipAttempt.lockedUntil);
  }
  return { locked: false };
}

function recordFailedLogin(scope, username, ip) {
  recordLoginFailureInDb(`${scope}:${String(username).toLowerCase()}`, {
    maxAttempts: MAX_LOGIN_FAILURES,
    windowMs: LOGIN_FAIL_WINDOW_MS,
    lockMs: LOGIN_LOCK_MS
  });
  // High threshold so that many legitimate users sharing one NAT address are not blocked together
  recordLoginFailureInDb(`ipfail:${ip}`, {
    maxAttempts: IP_FAIL_MAX,
    windowMs: IP_FAIL_WINDOW_MS,
    lockMs: IP_FAIL_LOCK_MS
  });
}

function clearFailedLogin(scope, username) {
  clearLoginAttempt(`${scope}:${String(username).toLowerCase()}`);
}

function createBurstRateLimiter({ windowMs = 60 * 1000, max = 500 } = {}) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) {
      if (entry.resetAt < now) hits.delete(ip);
    }
  }, windowMs);
  timer.unref();

  return function burstLimiter(req, res, next) {
    const ip = getClientIp(req);
    const now = Date.now();
    let entry = hits.get(ip);
    if (!entry || entry.resetAt < now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    }
    return next();
  };
}

// ---------- HTTP security headers & CSRF origin check ----------
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP);
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
}

function hostOf(urlStr) {
  try {
    return new URL(urlStr).host;
  } catch {
    return null;
  }
}

function csrfOriginCheckMiddleware(req, res, next) {
  const method = req.method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !req.path.startsWith('/api/')) {
    return next();
  }
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  const reject = () => res.status(403).json({ error: '跨站请求被拒绝' });

  if (origin) {
    if (hostOf(origin) !== req.headers.host) return reject();
  } else if (referer) {
    if (hostOf(referer) !== req.headers.host) return reject();
  }
  return next();
}

module.exports = {
  SecurityError,
  getPublicKeyInfo,
  decryptPasswordPayload,
  extractPassword,
  getClientIp,
  checkLoginLockout,
  recordFailedLogin,
  clearFailedLogin,
  createBurstRateLimiter,
  securityHeadersMiddleware,
  csrfOriginCheckMiddleware
};
