const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { SAMPLE_EXAM_FILE } = require('../config');
const { requireAdmin, hashPassword, sanitizeUser } = require('../auth');
const {
  loadUsers,
  saveUsers,
  loadExams,
  saveExams,
  listAllRecords,
  findRecordById,
  deleteRecordById
} = require('../storage');
const { validateAndNormalizeExamPayload } = require('../grader');
const { generateScoreExcel } = require('../excelExporter');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

router.use('/api/admin', requireAdmin);

function buildDashboardData(examIdFilter) {
  const users = loadUsers();
  const exams = loadExams();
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

// Dashboard Analytics
router.get('/api/admin/dashboard', (req, res) => {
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
  const exams = loadExams();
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
      allowRetake: exam.allowRetake,
      enabled: exam.enabled,
      questionCount: exam.questions.length,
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
  const exam = loadExams().find((e) => e.id === req.params.examId);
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

  const exams = loadExams();
  const existingIdx = exams.findIndex((e) => e.id === normalized.id);
  if (existingIdx !== -1) {
    normalized.id = `${normalized.id}_${crypto.randomUUID().slice(0, 4)}`;
  }

  exams.unshift(normalized);
  saveExams(exams);
  return res.status(201).json({ exam: normalized });
});

// Update exam settings
router.patch('/api/admin/exams/:examId', (req, res) => {
  const exams = loadExams();
  const idx = exams.findIndex((e) => e.id === req.params.examId);
  if (idx === -1) {
    return res.status(404).json({ error: '试卷不存在' });
  }

  const exam = exams[idx];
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
  if (req.body.allowRetake !== undefined) {
    exam.allowRetake = Boolean(req.body.allowRetake);
  }
  if (req.body.enabled !== undefined) {
    exam.enabled = Boolean(req.body.enabled);
  }
  exam.updatedAt = new Date().toISOString();

  exams[idx] = exam;
  saveExams(exams);
  return res.json({ exam });
});

// Delete exam
router.delete('/api/admin/exams/:examId', (req, res) => {
  const exams = loadExams();
  const next = exams.filter((e) => e.id !== req.params.examId);
  if (next.length === exams.length) {
    return res.status(404).json({ error: '试卷不存在' });
  }
  saveExams(next);
  return res.json({ ok: true });
});

// List users enriched with submission stats
router.get('/api/admin/users', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const roleFilter = String(req.query.role || 'all');
  const users = loadUsers();
  const records = listAllRecords();

  let list = users.map((u) => {
    const uRecs = records.filter((r) => r.userId === u.id);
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

  if (roleFilter === 'user' || roleFilter === 'admin') {
    list = list.filter((u) => u.role === roleFilter);
  }
  if (q) {
    list = list.filter((u) =>
      u.username.toLowerCase().includes(q) ||
      (u.displayName || '').toLowerCase().includes(q) ||
      (u.department || '').toLowerCase().includes(q)
    );
  }

  return res.json({ users: list });
});

// Create single user
router.post('/api/admin/users', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const displayName = String(req.body?.displayName || '').trim() || username;
  const department = String(req.body?.department || '').trim() || '未分组';
  const role = req.body?.role === 'admin' ? 'admin' : 'user';
  const status = req.body?.status === 'disabled' ? 'disabled' : 'active';

  if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: '账号须为 3-32 位字母、数字、下划线或短横线' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: '密码长度至少为 6 位' });
  }

  const users = loadUsers();
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ error: '账号已存在' });
  }

  const newUser = {
    id: `usr_${crypto.randomUUID().slice(0, 8)}`,
    username,
    passwordHash: hashPassword(password),
    displayName,
    department,
    role,
    status,
    createdAt: new Date().toISOString()
  };

  users.push(newUser);
  saveUsers(users);
  return res.status(201).json({ user: sanitizeUser(newUser) });
});

// Batch import users from JSON array
router.post('/api/admin/users/batch', (req, res) => {
  const items = Array.isArray(req.body?.users) ? req.body.users : req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: '请提供非空的用户 JSON 数组' });
  }

  const users = loadUsers();
  const existingNames = new Set(users.map((u) => u.username.toLowerCase()));
  const created = [];
  const skipped = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const username = String(item?.username || '').trim();
    const password = String(item?.password || '123456');
    if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
      skipped.push({ index: i + 1, username, reason: '账号格式无效' });
      continue;
    }
    if (password.length < 6) {
      skipped.push({ index: i + 1, username, reason: '密码不足 6 位' });
      continue;
    }
    if (existingNames.has(username.toLowerCase())) {
      skipped.push({ index: i + 1, username, reason: '账号已存在' });
      continue;
    }

    const newUser = {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username,
      passwordHash: hashPassword(password),
      displayName: String(item.displayName || '').trim() || username,
      department: String(item.department || '').trim() || '未分组',
      role: item.role === 'admin' ? 'admin' : 'user',
      status: item.status === 'disabled' ? 'disabled' : 'active',
      createdAt: new Date().toISOString()
    };
    users.push(newUser);
    existingNames.add(username.toLowerCase());
    created.push(sanitizeUser(newUser));
  }

  saveUsers(users);
  return res.status(201).json({ createdCount: created.length, skippedCount: skipped.length, created, skipped });
});

// Update user
router.patch('/api/admin/users/:userId', (req, res) => {
  const users = loadUsers();
  const idx = users.findIndex((u) => u.id === req.params.userId);
  if (idx === -1) {
    return res.status(404).json({ error: '用户不存在' });
  }

  const target = users[idx];
  const nextRole = req.body.role !== undefined ? (req.body.role === 'admin' ? 'admin' : 'user') : target.role;
  const nextStatus = req.body.status !== undefined ? (req.body.status === 'disabled' ? 'disabled' : 'active') : target.status;

  // Protect the last active admin
  if (target.role === 'admin' && target.status === 'active' && (nextRole !== 'admin' || nextStatus !== 'active')) {
    const otherActiveAdmins = users.filter((u) => u.id !== target.id && u.role === 'admin' && u.status === 'active');
    if (otherActiveAdmins.length === 0) {
      return res.status(400).json({ error: '不能禁用或降级最后一个可用管理员账号' });
    }
  }

  if (req.body.displayName !== undefined) {
    target.displayName = String(req.body.displayName).trim() || target.username;
  }
  if (req.body.department !== undefined) {
    target.department = String(req.body.department).trim() || '未分组';
  }
  if (req.body.password !== undefined && String(req.body.password).length > 0) {
    const pwd = String(req.body.password);
    if (pwd.length < 6) {
      return res.status(400).json({ error: '新密码长度至少为 6 位' });
    }
    target.passwordHash = hashPassword(pwd);
  }
  target.role = nextRole;
  target.status = nextStatus;

  users[idx] = target;
  saveUsers(users);
  return res.json({ user: sanitizeUser(target) });
});

// Delete user
router.delete('/api/admin/users/:userId', (req, res) => {
  const users = loadUsers();
  const target = users.find((u) => u.id === req.params.userId);
  if (!target) {
    return res.status(404).json({ error: '用户不存在' });
  }
  if (target.id === req.admin.id) {
    return res.status(400).json({ error: '不能删除当前登录的管理员账号' });
  }
  if (target.role === 'admin' && target.status === 'active') {
    const otherAdmins = users.filter((u) => u.id !== target.id && u.role === 'admin' && u.status === 'active');
    if (otherAdmins.length === 0) {
      return res.status(400).json({ error: '不能删除最后一个管理员账号' });
    }
  }

  saveUsers(users.filter((u) => u.id !== target.id));
  return res.json({ ok: true });
});

// List filtered records
router.get('/api/admin/records', (req, res) => {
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

  const summaries = records.map((r) => ({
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
    submittedAt: r.submittedAt,
    savedFile: r.savedFile
  }));

  return res.json({ records: summaries });
});

// View single record detail
router.get('/api/admin/records/:recordId', (req, res) => {
  const record = findRecordById(req.params.recordId);
  if (!record) {
    return res.status(404).json({ error: '记录不存在' });
  }
  return res.json({ record });
});

// Delete a record JSON file from disk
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
    const examId = String(req.query.examId || 'all');
    const passed = String(req.query.passed || 'all');
    const includeUnsubmitted = req.query.includeUnsubmitted !== 'false';

    const records = listAllRecords();
    const users = loadUsers();
    const exams = loadExams();

    const buffer = await generateScoreExcel({
      records,
      users,
      exams,
      filter: { examId, passed, includeUnsubmitted }
    });

    const dateTag = new Date().toISOString().slice(0, 10);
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
