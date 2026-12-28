const express = require('express');
const crypto = require('crypto');
const { CANDIDATE_COOKIE, ADMIN_COOKIE } = require('../config');
const { loadUsers, saveUsers } = require('../storage');
const {
  hashPassword,
  verifyPassword,
  sanitizeUser,
  createSession,
  getSessionUser,
  destroySession
} = require('../auth');

const router = express.Router();

// Candidate Login
router.post('/api/auth/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username || !password) {
    return res.status(400).json({ error: '请输入账号和密码' });
  }

  const users = loadUsers();
  const user = users.find((u) => u.username === username);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: '账号或密码错误' });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ error: '账号已被禁用，请联系管理员' });
  }
  if (user.role !== 'user') {
    return res.status(403).json({ error: '管理员账号请前往 /admin 后台管理入口登录' });
  }

  createSession(res, user, CANDIDATE_COOKIE);
  return res.json({ user: sanitizeUser(user) });
});

// Candidate Registration
router.post('/api/auth/register', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const displayName = String(req.body?.displayName || '').trim() || username;
  const department = String(req.body?.department || '').trim() || '未分组';

  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: '账号须为 3-32 位字母、数字、下划线或短横线' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: '密码长度至少为 6 位' });
  }

  const users = loadUsers();
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ error: '该账号已被注册，请更换账号名' });
  }

  const newUser = {
    id: `usr_${crypto.randomUUID().slice(0, 8)}`,
    username,
    passwordHash: hashPassword(password),
    displayName,
    department,
    role: 'user',
    status: 'active',
    createdAt: new Date().toISOString()
  };

  users.push(newUser);
  saveUsers(users);
  createSession(res, newUser, CANDIDATE_COOKIE);
  return res.status(201).json({ user: sanitizeUser(newUser) });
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
router.post('/api/admin/auth/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (!username || !password) {
    return res.status(400).json({ error: '请输入管理员账号和密码' });
  }

  const users = loadUsers();
  const user = users.find((u) => u.username === username);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: '管理员账号或密码错误' });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ error: '管理员账号已被禁用' });
  }
  if (user.role !== 'admin') {
    return res.status(403).json({ error: '该账号不是管理员，无法登录管理后台' });
  }

  createSession(res, user, ADMIN_COOKIE);
  return res.json({ user: sanitizeUser(user) });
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
