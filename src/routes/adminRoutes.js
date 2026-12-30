const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { SAMPLE_EXAM_FILE, isValidEmail } = require('../config');

function isValidUsername(u) {
  return /^[a-zA-Z0-9_-]{3,32}$/.test(u) || isValidEmail(u);
}
const { requireAdmin, hashPassword, sanitizeUser, destroyAllUserSessions } = require('../auth');
const { SecurityError, extractPassword } = require('../security');
const {
  loadUsers,
  listUsers,
  findUserById,
  findUserByUsername,
  createUser,
  createUsersBatch,
  updateUser,
  deleteUser,
  deleteUsersBatch,
  countActiveAdminsExcluding,
  loadExamSummaries,
  findExamById,
  createExam,
  updateExam,
  deleteExam,
  deleteExamsBatch,
  clampExamDraftsExpiresAt,
  listAllRecords,
  listUserRecords,
  listUserDrafts,
  listUserExamResets,
  resetUserExamAttempts,
  findRecordById,
  deleteRecordById,
  deleteRecordsBatch,
  logSecurityEvent
} = require('../storage');
const { validateAndNormalizeExamPayload, getExamPublishStatus, isExamClosed } = require('../grader');
const { generateScoreExcel } = require('../excelExporter');
const { sweepExpiredDrafts, scheduleNextAutoSubmit } = require('../autoSubmit');
const { getTimeSyncStatus, syncTimeNow, getNowMs, formatBeijingDate } = require('../timeSync');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 }
});

router.use('/api/admin', requireAdmin);

function buildDashboardData(examIdFilter) {
  const users = loadUsers();
  const exams = loadExamSummaries();
  const allRecords = listAllRecords();

  const candidateUsers = users.filter((u) => u.role === 'user');
  const activeCandidates = candidateUsers.filter((u) => u.status === 'active');
  const candidateIdSet = new Set(activeCandidates.map((u) => u.id));

  const scopeExam = examIdFilter && examIdFilter !== 'all'
    ? exams.find((e) => e.id === examIdFilter) || null
    : null;

  const scopeRecords = scopeExam
    ? allRecords.filter((r) => r.examId === scopeExam.id)
    : allRecords;

  const candidateScopeRecords = scopeRecords.filter((r) => candidateIdSet.has(uIdOrFallback(r)));
  function uIdOrFallback(r) {
    return r.userId;
  }

  const participatedSet = new Set(candidateScopeRecords.map((r) => r.userId));
  const totalUsers = activeCandidates.length;
  const participatedUsers = participatedSet.size;
  const unparticipatedUsers = Math.max(0, totalUsers - participatedUsers);
  const participationRate = totalUsers > 0
    ? Number(((participatedUsers / totalUsers) * 100).toFixed(1))
    : 0;

  // Per-user best attempt in scope for pass/fail user count
  const userBestMap = new Map();
  for (const r of candidateScopeRecords) {
    const prev = userBestMap.get(r.userId);
    if (!prev || r.score > prev.score) {
      userBestMap.set(r.userId, r);
    }
  }
  const bestRecords = [...userBestMap.values()];
  const passedUsers = bestRecords.filter((r) => r.passed).length;
  const failedUsers = bestRecords.filter((r) => !r.passed).length;
  const passRate = participatedUsers > 0
    ? Number(((passedUsers / participatedUsers) * 100).toFixed(1))
    : 0;

  const scores = scopeRecords.map((r) => Number(r.score) || 0);
  const avgScore = scores.length > 0
    ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1))
    : 0;
  const maxScore = scores.length > 0 ? Math.max(...scores) : 0;
  const minScore = scores.length > 0 ? Math.min(...scores) : 0;

  // Score distribution buckets (percentage-normalized to 100 when mixing exams, raw when single exam with total=100)
  const buckets = [
    { label: '0-59', min: 0, max: 59.999, count: 0 },
    { label: '60-69', min: 60, max: 69.999, count: 0 },
    { label: '70-79', min: 70, max: 79.999, count: 0 },
    { label: '80-89', min: 80, max: 89.999, count: 0 },
    { label: '90-100', min: 90, max: 100.001, count: 0 }
  ];

  for (const r of scopeRecords) {
    const pct = r.totalScore > 0 ? (r.score / r.totalScore) * 100 : 0;
    const clamped = Math.max(0, Math.min(100, pct));
    const bucket = buckets.find((b) => clamped >= b.min && clamped <= b.max) || buckets[buckets.length - 1];
    bucket.count += 1;
  }

  const examComparison = exams.map((exam) => {
    const recs = allRecords.filter((r) => r.examId === exam.id);
    const cRecs = recs.filter((r) => candidateIdSet.has(r.userId));
    const participants = new Set(cRecs.map((r) => r.userId));
    const bestByUser = new Map();
    for (const r of cRecs) {
      const prev = bestByUser.get(r.userId);
      if (!prev || r.score > prev.score) bestByUser.set(r.userId, r);
    }
    const passed = [...bestByUser.values()].filter((r) => r.passed).length;
    const avg = recs.length > 0
      ? Number((recs.reduce((s, r) => s + r.score, 0) / recs.length).toFixed(1))
      : 0;
    const pr = participants.size > 0
      ? Number(((passed / participants.size) * 100).toFixed(1))
      : 0;

    return {
      examId: exam.id,
      title: exam.title,
      shortTitle: exam.title.length > 10 ? `${exam.title.slice(0, 10)}…` : exam.title,
      totalScore: exam.totalScore,
      passingScore: exam.passingScore,
      participatedCount: participants.size,
      submissionCount: recs.length,
      passedCount: passed,
      failedCount: participants.size - passed,
      avgScore: avg,
      passRate: pr
    };
  });

  const recentRecords = scopeRecords.slice(0, 10).map((r) => ({
    recordId: r.recordId,
    username: r.username,
    displayName: r.displayName,
    department: r.department,
    examId: r.examId,
    examTitle: r.examTitle,
    score: r.score,
    totalScore: r.totalScore,
    passingScore: r.passingScore,
    passed: r.passed,
    accuracy: r.accuracy,
    durationSeconds: r.durationSeconds,
    submittedAt: r.submittedAt
  }));

  return {
    scope: scopeExam
      ? { id: scopeExam.id, title: scopeExam.title, totalScore: scopeExam.totalScore, passingScore: scopeExam.passingScore }
      : { id: 'all', title: '全部试卷', totalScore: 100, passingScore: 60 },
    summary: {
      totalUsers,
      totalAccounts: users.length,
      totalExams: exams.length,
      participatedUsers,
      unparticipatedUsers,
      participationRate,
      totalSubmissions: scopeRecords.length,
      passedUsers,
      failedUsers,
      passRate,
      passedSubmissions: scopeRecords.filter((r) => r.passed).length,
      failedSubmissions: scopeRecords.filter((r) => !r.passed).length,
      avgScore,
      maxScore,
      minScore,
      passingScore: scopeExam ? scopeExam.passingScore : 60
    },
    scoreBuckets: buckets.map((b) => ({ label: b.label, count: b.count })),
    examComparison,
    recentRecords
  };
}

// Time sync status & manual online calibration
router.get('/api/admin/time', (req, res) => {
  return res.json(getTimeSyncStatus());
});

router.post('/api/admin/time/sync', async (req, res) => {
  const status = await syncTimeNow();
  scheduleNextAutoSubmit();
  return res.json(status);
});

// Dashboard Analytics
router.get('/api/admin/dashboard', async (req, res) => {
  await sweepExpiredDrafts();
  const examId = String(req.query.examId || 'all');
  return res.json(buildDashboardData(examId));
});

// Sample exam JSON template download
router.get('/api/admin/exams/template', (req, res) => {
  if (!fs.existsSync(SAMPLE_EXAM_FILE)) {
    return res.status(404).json({ error: '模板文件不存在' });
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="sample-exam.json"');
  return res.send(fs.readFileSync(SAMPLE_EXAM_FILE, 'utf8'));
});

// List all exams
router.get('/api/admin/exams', (req, res) => {
  const exams = loadExamSummaries();
  const records = listAllRecords();
  const data = exams.map((exam) => {
    const recs = records.filter((r) => r.examId === exam.id);
    const participants = new Set(recs.map((r) => r.userId)).size;
    return {
      id: exam.id,
      title: exam.title,
      description: exam.description,
      durationMinutes: exam.durationMinutes,
      totalScore: exam.totalScore,
      passingScore: exam.passingScore,
      maxAttempts: Number(exam.maxAttempts) || 0,
      allowRetake: exam.allowRetake,
      enabled: exam.enabled,
      publishAt: exam.publishAt || null,
      closeAt: exam.closeAt || null,
      isClosed: isExamClosed(exam),
      publishStatus: getExamPublishStatus(exam),
      questionCount: exam.questionCount,
      submissionCount: recs.length,
      participantCount: participants,
      createdAt: exam.createdAt,
      updatedAt: exam.updatedAt
    };
  });
  return res.json({ exams: data });
});

// Get full exam including answers for admin preview
router.get('/api/admin/exams/:examId', (req, res) => {
  const exam = findExamById(req.params.examId);
  if (!exam) {
    return res.status(404).json({ error: '试卷不存在' });
  }
  return res.json({ exam });
});

// Upload exam via JSON file (multipart) or raw JSON body
router.post('/api/admin/exams/upload', upload.single('file'), (req, res) => {
  let rawPayload;
  try {
    if (req.file) {
      const content = req.file.buffer.toString('utf8').replace(/^\uFEFF/, '');
      rawPayload = JSON.parse(content);
    } else if (typeof req.body?.rawJson === 'string') {
      rawPayload = JSON.parse(req.body.rawJson.replace(/^\uFEFF/, ''));
    } else {
      rawPayload = req.body;
    }
  } catch (err) {
    return res.status(400).json({ error: `JSON 解析失败：${err.message}` });
  }

  let normalized;
  try {
    normalized = validateAndNormalizeExamPayload(rawPayload);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  if (findExamById(normalized.id)) {
    normalized.id = `${normalized.id}_${crypto.randomUUID().slice(0, 4)}`;
  }

  createExam(normalized);
  return res.status(201).json({ exam: normalized });
});

// Update exam settings
router.patch('/api/admin/exams/:examId', (req, res) => {
  const exam = findExamById(req.params.examId);
  if (!exam) {
    return res.status(404).json({ error: '试卷不存在' });
  }

  if (req.body.title !== undefined) {
    const title = String(req.body.title).trim();
    if (!title) return res.status(400).json({ error: '试卷标题不能为空' });
    exam.title = title;
  }
  if (req.body.description !== undefined) {
    exam.description = String(req.body.description).trim();
  }
  if (req.body.durationMinutes !== undefined) {
    const d = Number(req.body.durationMinutes);
    if (!Number.isFinite(d) || d < 1 || d > 300) {
      return res.status(400).json({ error: '考试时长需为 1-300 分钟' });
    }
    exam.durationMinutes = Math.round(d);
  }
  if (req.body.passingScore !== undefined) {
    const p = Number(req.body.passingScore);
    if (!Number.isFinite(p) || p < 0 || p > exam.totalScore) {
      return res.status(400).json({ error: `分数线须在 0 到 ${exam.totalScore} 之间` });
    }
    exam.passingScore = Number(p.toFixed(2));
  }
  if (req.body.maxAttempts !== undefined) {
    const m = Number(req.body.maxAttempts);
    if (!Number.isFinite(m) || m < 0 || m > 999) {
      return res.status(400).json({ error: '最多作答次数须为 0-999 的整数（0 表示不限次数）' });
    }
    exam.maxAttempts = Math.round(m);
    exam.allowRetake = exam.maxAttempts !== 1;
  } else if (req.body.allowRetake !== undefined) {
    exam.allowRetake = Boolean(req.body.allowRetake);
    if (!exam.allowRetake) {
      exam.maxAttempts = 1;
    } else if (Number(exam.maxAttempts) === 1) {
      exam.maxAttempts = 0;
    }
  }
  if (req.body.enabled !== undefined) {
    exam.enabled = Boolean(req.body.enabled);
  }
  if (req.body.publishAt !== undefined) {
    if (req.body.publishAt === null || String(req.body.publishAt).trim() === '') {
      exam.publishAt = null;
    } else {
      const parsedPub = new Date(req.body.publishAt);
      if (Number.isNaN(parsedPub.getTime())) {
        return res.status(400).json({ error: '定时发布时间格式无效' });
      }
      exam.publishAt = parsedPub.toISOString();
    }
  }
  if (req.body.closeAt !== undefined) {
    if (req.body.closeAt === null || String(req.body.closeAt).trim() === '') {
      exam.closeAt = null;
    } else {
      const parsedClose = new Date(req.body.closeAt);
      if (Number.isNaN(parsedClose.getTime())) {
        return res.status(400).json({ error: '开放截止时间格式无效' });
      }
      exam.closeAt = parsedClose.toISOString();
    }
  }
  if (exam.publishAt && exam.closeAt && new Date(exam.closeAt).getTime() <= new Date(exam.publishAt).getTime()) {
    return res.status(400).json({ error: '开放截止时间必须晚于定时发布时间' });
  }
  exam.updatedAt = new Date().toISOString();

  updateExam(exam);
  if (exam.closeAt) {
    const clamped = clampExamDraftsExpiresAt(exam.id, exam.closeAt);
    if (clamped > 0) scheduleNextAutoSubmit();
  }
  return res.json({ exam: { ...exam, isClosed: isExamClosed(exam), publishStatus: getExamPublishStatus(exam) } });
});

// Batch delete exams
router.post('/api/admin/exams/batch-delete', (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? [...new Set(req.body.ids.map((v) => String(v || '').trim()).filter(Boolean))]
    : [];
  if (ids.length === 0) {
    return res.status(400).json({ error: '请选择要删除的试卷' });
  }
  const deletedCount = deleteExamsBatch(ids);
  return res.json({ ok: true, deletedCount });
});

// Delete exam
router.delete('/api/admin/exams/:examId', (req, res) => {
  if (!deleteExam(req.params.examId)) {
    return res.status(404).json({ error: '试卷不存在' });
  }
  return res.json({ ok: true });
});

function paginateArray(items, query) {
  const total = items.length;
  const hasPaging = query.page !== undefined || query.pageSize !== undefined;
  if (!hasPaging) {
    return { items, total, page: 1, pageSize: total || 20, totalPages: 1 };
  }
  const pageSize = Math.min(200, Math.max(1, parseInt(query.pageSize, 10) || 20));
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(totalPages, Math.max(1, parseInt(query.page, 10) || 1));
  const start = (page - 1) * pageSize;
  return { items: items.slice(start, start + pageSize), total, page, pageSize, totalPages };
}

// List users enriched with submission stats
router.get('/api/admin/users', (req, res) => {
  const users = listUsers({
    q: String(req.query.q || ''),
    role: String(req.query.role || 'all')
  });

  const paged = paginateArray(users, req.query);
  const pageUserIds = new Set(paged.items.map((u) => u.id));
  const recordsByUser = new Map();
  for (const r of listAllRecords()) {
    if (!pageUserIds.has(r.userId)) continue;
    if (!recordsByUser.has(r.userId)) recordsByUser.set(r.userId, []);
    recordsByUser.get(r.userId).push(r);
  }

  const list = paged.items.map((u) => {
    const uRecs = recordsByUser.get(u.id) || [];
    const latest = uRecs[0] || null;
    const bestScore = uRecs.length > 0 ? Math.max(...uRecs.map((r) => r.score)) : null;
    const everPassed = uRecs.some((r) => r.passed);
    return {
      ...sanitizeUser(u),
      submissionCount: uRecs.length,
      latestScore: latest ? latest.score : null,
      bestScore,
      everPassed,
      lastSubmittedAt: latest ? latest.submittedAt : null
    };
  });

  return res.json({
    users: list,
    total: paged.total,
    page: paged.page,
    pageSize: paged.pageSize,
    totalPages: paged.totalPages
  });
});

function sendAdminError(res, err) {
  if (err instanceof SecurityError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error('[admin error]', err);
  return res.status(500).json({ error: '服务器内部错误' });
}

// Create single user
router.post('/api/admin/users', async (req, res) => {
  try {
    let username = String(req.body?.username || '').trim();
    if (username.includes('@')) username = username.toLowerCase();
    const password = extractPassword(req.body);
    const displayName = String(req.body?.displayName || '').trim() || username;
    const department = String(req.body?.department || '').trim() || '未分组';
    const role = req.body?.role === 'admin' ? 'admin' : 'user';
    const status = req.body?.status === 'disabled' ? 'disabled' : 'active';

    if (!isValidUsername(username)) {
      return res.status(400).json({ error: '账号须为有效邮箱或 3-32 位字母、数字、下划线、短横线' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: '密码长度至少为 6 位' });
    }
    if (findUserByUsername(username)) {
      return res.status(409).json({ error: '账号已存在' });
    }

    const newUser = {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username,
      passwordHash: await hashPassword(password),
      displayName,
      department,
      role,
      status,
      createdAt: new Date().toISOString()
    };

    try {
      createUser(newUser);
    } catch (err) {
      if (String(err.code || '').startsWith('SQLITE_CONSTRAINT')) {
        return res.status(409).json({ error: '账号已存在' });
      }
      throw err;
    }
    return res.status(201).json({ user: sanitizeUser(newUser) });
  } catch (err) {
    return sendAdminError(res, err);
  }
});

// Batch import users from JSON array
router.post('/api/admin/users/batch', async (req, res) => {
  try {
    const items = Array.isArray(req.body?.users) ? req.body.users : req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: '请提供非空的用户 JSON 数组' });
    }

    const existingNames = new Set(loadUsers().map((u) => u.username.toLowerCase()));
    const candidates = [];
    const skipped = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let username = String(item?.username || '').trim();
      if (username.includes('@')) username = username.toLowerCase();
      let password;
      try {
        password = item?.encryptedPassword
          ? extractPassword({ encryptedPassword: item.encryptedPassword, keyId: item.keyId || req.body?.keyId })
          : String(item?.password || '123456');
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'KEY_EXPIRED') throw err;
        skipped.push({ index: i + 1, username, reason: err.message || '密码解密失败' });
        continue;
      }
      if (!isValidUsername(username)) {
        skipped.push({ index: i + 1, username, reason: '账号格式无效' });
        continue;
      }
      if (password.length < 6 || password.length > 128) {
        skipped.push({ index: i + 1, username, reason: '密码长度需为 6-128 位' });
        continue;
      }
      if (existingNames.has(username.toLowerCase())) {
        skipped.push({ index: i + 1, username, reason: '账号已存在' });
        continue;
      }
      existingNames.add(username.toLowerCase());
      candidates.push({ item, username, password });
    }

    // scrypt runs on the libuv thread pool, so hash all candidates in parallel
    const hashes = await Promise.all(candidates.map((c) => hashPassword(c.password)));
    const newUsers = candidates.map((c, idx) => ({
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username: c.username,
      passwordHash: hashes[idx],
      displayName: String(c.item.displayName || '').trim() || c.username,
      department: String(c.item.department || '').trim() || '未分组',
      role: c.item.role === 'admin' ? 'admin' : 'user',
      status: c.item.status === 'disabled' ? 'disabled' : 'active',
      createdAt: new Date().toISOString()
    }));

    if (newUsers.length > 0) {
      createUsersBatch(newUsers);
    }
    return res.status(201).json({
      createdCount: newUsers.length,
      skippedCount: skipped.length,
      created: newUsers.map(sanitizeUser),
      skipped
    });
  } catch (err) {
    return sendAdminError(res, err);
  }
});

// Update user
router.patch('/api/admin/users/:userId', async (req, res) => {
  try {
    const target = findUserById(req.params.userId);
    if (!target) {
      return res.status(404).json({ error: '用户不存在' });
    }

    const nextRole = req.body.role !== undefined ? (req.body.role === 'admin' ? 'admin' : 'user') : target.role;
    const nextStatus = req.body.status !== undefined ? (req.body.status === 'disabled' ? 'disabled' : 'active') : target.status;

    // Protect the last active admin
    if (target.role === 'admin' && target.status === 'active' && (nextRole !== 'admin' || nextStatus !== 'active')) {
      if (countActiveAdminsExcluding(target.id) === 0) {
        return res.status(400).json({ error: '不能禁用或降级最后一个可用管理员账号' });
      }
    }

    let revokeSessions = nextRole !== target.role || nextStatus !== target.status;

    if (req.body.displayName !== undefined) {
      target.displayName = String(req.body.displayName).trim() || target.username;
    }
    if (req.body.department !== undefined) {
      target.department = String(req.body.department).trim() || '未分组';
    }

    const hasPasswordInput = Boolean(req.body.encryptedPassword) ||
      (req.body.password !== undefined && String(req.body.password).length > 0);
    if (hasPasswordInput) {
      const pwd = extractPassword(req.body);
      if (pwd.length < 6) {
        return res.status(400).json({ error: '新密码长度至少为 6 位' });
      }
      target.passwordHash = await hashPassword(pwd);
      revokeSessions = true;
    }
    target.role = nextRole;
    target.status = nextStatus;

    updateUser(target);
    if (revokeSessions) {
      destroyAllUserSessions(target.id);
    }
    return res.json({ user: sanitizeUser(target) });
  } catch (err) {
    return sendAdminError(res, err);
  }
});

// Batch delete users (protects current admin and last active admin)
router.post('/api/admin/users/batch-delete', (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? [...new Set(req.body.ids.map((v) => String(v || '').trim()).filter(Boolean))]
    : [];
  if (ids.length === 0) {
    return res.status(400).json({ error: '请选择要删除的用户' });
  }

  const deletableIds = [];
  const skipped = [];
  for (const id of ids) {
    if (id === req.admin.id) {
      skipped.push({ id, reason: '不能删除当前登录的管理员账号' });
      continue;
    }
    deletableIds.push(id);
  }

  if (deletableIds.length === 0) {
    return res.status(400).json({ error: skipped[0]?.reason || '没有可删除的用户' });
  }

  const allUsers = loadUsers();
  const deleteSet = new Set(deletableIds);
  const remainingActiveAdmins = allUsers.filter(
    (u) => !deleteSet.has(u.id) && u.role === 'admin' && u.status === 'active'
  );
  if (remainingActiveAdmins.length === 0) {
    return res.status(400).json({ error: '不能删除最后一个可用管理员账号' });
  }

  const deletedCount = deleteUsersBatch(deletableIds);
  scheduleNextAutoSubmit();
  return res.json({ ok: true, deletedCount, skippedCount: skipped.length, skipped });
});

// Get per-exam attempt counts & draft status for a specific user
router.get('/api/admin/users/:userId/attempts', async (req, res) => {
  const target = findUserById(req.params.userId);
  if (!target) {
    return res.status(404).json({ error: '用户不存在' });
  }
  await sweepExpiredDrafts({ graceMs: 0, userId: target.id });

  const exams = loadExamSummaries();
  const records = listUserRecords(target.id);
  const drafts = listUserDrafts(target.id);
  const draftMap = new Map(drafts.map((d) => [d.examId, d]));
  const resetMap = listUserExamResets(target.id);

  const items = exams.map((exam) => {
    const examRecs = records.filter((r) => r.examId === exam.id);
    const resetAt = resetMap.get(exam.id) || null;
    const usedAttempts = resetAt
      ? examRecs.filter((r) => r.submittedAt > resetAt).length
      : examRecs.length;
    const maxAttempts = Number(exam.maxAttempts) || 0;
    const draft = draftMap.get(exam.id) || null;
    return {
      examId: exam.id,
      examTitle: exam.title,
      maxAttempts,
      usedAttempts,
      totalAttempts: examRecs.length,
      remainingAttempts: maxAttempts > 0 ? Math.max(0, maxAttempts - usedAttempts) : null,
      hasDraft: Boolean(draft),
      draftExpiresAt: draft ? draft.expiresAt : null,
      resetAt
    };
  });

  return res.json({
    user: sanitizeUser(target),
    exams: items
  });
});

// Reset a user's exam attempts (for one exam or all exams) and clear active drafts/timers
router.post('/api/admin/users/:userId/reset-attempts', (req, res) => {
  const target = findUserById(req.params.userId);
  if (!target) {
    return res.status(404).json({ error: '用户不存在' });
  }

  const rawExamId = String(req.body?.examId || 'all').trim();
  let examIds = null;
  if (rawExamId && rawExamId !== 'all') {
    const exam = findExamById(rawExamId);
    if (!exam) {
      return res.status(404).json({ error: '试卷不存在' });
    }
    examIds = [exam.id];
  }

  const result = resetUserExamAttempts(target.id, {
    examIds,
    resetBy: req.admin.username
  });
  // Immediately cancel or reschedule the server-side auto-submit timer so cleared drafts never fire
  scheduleNextAutoSubmit();

  logSecurityEvent({
    eventType: 'reset_attempts',
    username: target.username,
    userId: target.id,
    ip: String(req.socket?.remoteAddress || req.ip || 'unknown'),
    detail: `by=${req.admin.username},exam=${rawExamId || 'all'},clearedRecords=${result.clearedRecords},clearedDrafts=${result.clearedDrafts}`
  });

  return res.json({
    ok: true,
    userId: target.id,
    examId: rawExamId || 'all',
    ...result
  });
});

// Delete user
router.delete('/api/admin/users/:userId', (req, res) => {
  const target = findUserById(req.params.userId);
  if (!target) {
    return res.status(404).json({ error: '用户不存在' });
  }
  if (target.id === req.admin.id) {
    return res.status(400).json({ error: '不能删除当前登录的管理员账号' });
  }
  if (target.role === 'admin' && target.status === 'active' && countActiveAdminsExcluding(target.id) === 0) {
    return res.status(400).json({ error: '不能删除最后一个管理员账号' });
  }

  deleteUser(target.id);
  scheduleNextAutoSubmit();
  return res.json({ ok: true });
});

// List filtered records
router.get('/api/admin/records', async (req, res) => {
  await sweepExpiredDrafts();
  const examId = String(req.query.examId || 'all');
  const passed = String(req.query.passed || 'all');
  const q = String(req.query.q || '').trim().toLowerCase();

  let records = listAllRecords();
  if (examId && examId !== 'all') {
    records = records.filter((r) => r.examId === examId);
  }
  if (passed === 'passed') {
    records = records.filter((r) => r.passed === true);
  } else if (passed === 'failed') {
    records = records.filter((r) => r.passed === false);
  }
  if (q) {
    records = records.filter((r) =>
      (r.username || '').toLowerCase().includes(q) ||
      (r.displayName || '').toLowerCase().includes(q) ||
      (r.department || '').toLowerCase().includes(q) ||
      (r.examTitle || '').toLowerCase().includes(q) ||
      (r.recordId || '').toLowerCase().includes(q)
    );
  }

  const paged = paginateArray(records, req.query);
  const summaries = paged.items.map((r) => ({
    recordId: r.recordId,
    userId: r.userId,
    username: r.username,
    displayName: r.displayName,
    department: r.department,
    examId: r.examId,
    examTitle: r.examTitle,
    score: r.score,
    totalScore: r.totalScore,
    passingScore: r.passingScore,
    passed: r.passed,
    correctCount: r.correctCount,
    wrongCount: r.wrongCount,
    unansweredCount: r.unansweredCount,
    totalQuestions: r.totalQuestions,
    accuracy: r.accuracy,
    durationSeconds: r.durationSeconds,
    submitReason: r.submitReason,
    submittedAt: r.submittedAt
  }));

  return res.json({
    records: summaries,
    total: paged.total,
    page: paged.page,
    pageSize: paged.pageSize,
    totalPages: paged.totalPages
  });
});

// View single record detail
router.get('/api/admin/records/:recordId', (req, res) => {
  const record = findRecordById(req.params.recordId);
  if (!record) {
    return res.status(404).json({ error: '记录不存在' });
  }
  return res.json({ record });
});

// Batch delete records
router.post('/api/admin/records/batch-delete', (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? [...new Set(req.body.ids.map((v) => String(v || '').trim()).filter(Boolean))]
    : [];
  if (ids.length === 0) {
    return res.status(400).json({ error: '请选择要删除的答题记录' });
  }
  const deletedCount = deleteRecordsBatch(ids);
  return res.json({ ok: true, deletedCount });
});

// Delete a record from SQLite
router.delete('/api/admin/records/:recordId', (req, res) => {
  const ok = deleteRecordById(req.params.recordId);
  if (!ok) {
    return res.status(404).json({ error: '记录不存在' });
  }
  return res.json({ ok: true });
});

// Export scores & pass/fail Excel (.xlsx)
router.get('/api/admin/export/excel', async (req, res) => {
  try {
    await sweepExpiredDrafts();
    const examId = String(req.query.examId || 'all');
    const passed = String(req.query.passed || 'all');
    const includeUnsubmitted = req.query.includeUnsubmitted !== 'false';

    const records = listAllRecords();
    const users = loadUsers();
    const exams = loadExamSummaries();

    const buffer = await generateScoreExcel({
      records,
      users,
      exams,
      filter: { examId, passed, includeUnsubmitted }
    });

    const dateTag = formatBeijingDate(getNowMs());
    const filename = `exam_scores_${dateTag}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(buffer);
  } catch (err) {
    console.error('[export] Failed to generate Excel:', err);
    return res.status(500).json({ error: '导出 Excel 失败' });
  }
});

module.exports = router;
