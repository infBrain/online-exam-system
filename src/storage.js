const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const {
  DATA_DIR,
  RECORDS_DIR,
  DRAFTS_DIR,
  USERS_FILE,
  EXAMS_FILE,
  DB_FILE
} = require('./config');

let db = null;
let lastSessionCleanupMs = 0;

function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RECORDS_DIR, { recursive: true });
  fs.mkdirSync(DRAFTS_DIR, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[storage] Failed to read ${filePath}:`, err.message);
    return fallback;
  }
}

function sanitizeSegment(value, fallback = 'item') {
  const cleaned = String(value || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function formatCompactTimestamp(isoString) {
  const d = isoString ? new Date(isoString) : new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return [
    d.getUTCFullYear(),
    pad(d.getUTCMonth() + 1),
    pad(d.getUTCDate()),
    '_',
    pad(d.getUTCHours()),
    pad(d.getUTCMinutes()),
    pad(d.getUTCSeconds())
  ].join('');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  department TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS exams (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  duration_minutes INTEGER NOT NULL,
  total_score REAL NOT NULL,
  passing_score REAL NOT NULL,
  allow_retake INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  questions_json TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT,
  cookie_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS drafts (
  user_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  started_at TEXT,
  expires_at TEXT,
  answers_json TEXT NOT NULL DEFAULT '{}',
  flagged_json TEXT NOT NULL DEFAULT '[]',
  current_index INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (user_id, exam_id)
);

CREATE TABLE IF NOT EXISTS records (
  record_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT,
  display_name TEXT,
  department TEXT,
  exam_id TEXT NOT NULL,
  exam_title TEXT,
  score REAL,
  total_score REAL,
  passing_score REAL,
  passed INTEGER,
  correct_count INTEGER,
  wrong_count INTEGER,
  unanswered_count INTEGER,
  total_questions INTEGER,
  flagged_count INTEGER,
  accuracy REAL,
  duration_seconds INTEGER,
  submit_reason TEXT,
  started_at TEXT,
  submitted_at TEXT,
  saved_file TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_records_user ON records(user_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_exam ON records(exam_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_submitted ON records(submitted_at DESC);

CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  first_fail_at INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS security_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  username TEXT,
  user_id TEXT,
  ip TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON security_audit(created_at DESC);
`;

const INSERT_USER_SQL = `INSERT INTO users
  (id, username, username_lower, password_hash, display_name, department, role, status, created_at)
  VALUES (@id, @username, @usernameLower, @passwordHash, @displayName, @department, @role, @status, @createdAt)`;

const INSERT_EXAM_SQL = `INSERT INTO exams
  (id, title, description, duration_minutes, total_score, passing_score, allow_retake, enabled,
   questions_json, created_at, updated_at, sort_order)
  VALUES (@id, @title, @description, @durationMinutes, @totalScore, @passingScore, @allowRetake, @enabled,
   @questionsJson, @createdAt, @updatedAt, @sortOrder)`;

const UPSERT_DRAFT_SQL = `INSERT INTO drafts
  (user_id, exam_id, started_at, expires_at, answers_json, flagged_json, current_index, updated_at)
  VALUES (@userId, @examId, @startedAt, @expiresAt, @answersJson, @flaggedJson, @currentIndex, @updatedAt)
  ON CONFLICT(user_id, exam_id) DO UPDATE SET
    started_at = excluded.started_at,
    expires_at = excluded.expires_at,
    answers_json = excluded.answers_json,
    flagged_json = excluded.flagged_json,
    current_index = excluded.current_index,
    updated_at = excluded.updated_at`;

const INSERT_RECORD_SQL = `INSERT OR IGNORE INTO records
  (record_id, user_id, username, display_name, department, exam_id, exam_title, score, total_score,
   passing_score, passed, correct_count, wrong_count, unanswered_count, total_questions, flagged_count,
   accuracy, duration_seconds, submit_reason, started_at, submitted_at, saved_file, payload_json)
  VALUES (@recordId, @userId, @username, @displayName, @department, @examId, @examTitle, @score, @totalScore,
   @passingScore, @passed, @correctCount, @wrongCount, @unansweredCount, @totalQuestions, @flaggedCount,
   @accuracy, @durationSeconds, @submitReason, @startedAt, @submittedAt, @savedFile, @payloadJson)`;

const RECORD_SUMMARY_COLS = `record_id, user_id, username, display_name, department, exam_id, exam_title,
  score, total_score, passing_score, passed, correct_count, wrong_count, unanswered_count, total_questions,
  flagged_count, accuracy, duration_seconds, submit_reason, started_at, submitted_at, saved_file`;

function getDb() {
  if (db) return db;
  ensureDataDirs();
  const opened = new Database(DB_FILE);
  opened.pragma('journal_mode = WAL');
  opened.pragma('synchronous = NORMAL');
  opened.pragma('busy_timeout = 5000');
  opened.pragma('foreign_keys = ON');
  opened.exec(SCHEMA);
  db = opened;
  migrateLegacyJsonIfNeeded(opened);
  return db;
}

function initDatabase() {
  return getDb();
}

function closeDatabase() {
  if (db) {
    try {
      db.close();
    } catch (err) {
      console.error('[storage] close db failed:', err.message);
    }
    db = null;
  }
}

// ---------- Row mappers ----------
function rowToUser(r) {
  if (!r) return null;
  return {
    id: r.id,
    username: r.username,
    passwordHash: r.password_hash,
    displayName: r.display_name,
    department: r.department,
    role: r.role,
    status: r.status,
    createdAt: r.created_at
  };
}

function rowToExam(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    description: r.description || '',
    durationMinutes: r.duration_minutes,
    totalScore: r.total_score,
    passingScore: r.passing_score,
    allowRetake: Boolean(r.allow_retake),
    enabled: Boolean(r.enabled),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    questions: JSON.parse(r.questions_json)
  };
}

function rowToRecordSummary(r) {
  return {
    recordId: r.record_id,
    userId: r.user_id,
    username: r.username,
    displayName: r.display_name,
    department: r.department,
    examId: r.exam_id,
    examTitle: r.exam_title,
    score: r.score,
    totalScore: r.total_score,
    passingScore: r.passing_score,
    passed: Boolean(r.passed),
    correctCount: r.correct_count,
    wrongCount: r.wrong_count,
    unansweredCount: r.unanswered_count,
    totalQuestions: r.total_questions,
    flaggedCount: r.flagged_count,
    accuracy: r.accuracy,
    durationSeconds: r.duration_seconds,
    submitReason: r.submit_reason,
    startedAt: r.started_at,
    submittedAt: r.submitted_at,
    savedFile: r.saved_file
  };
}

function rowToDraft(r) {
  if (!r) return null;
  return {
    userId: r.user_id,
    examId: r.exam_id,
    startedAt: r.started_at,
    expiresAt: r.expires_at,
    answers: JSON.parse(r.answers_json || '{}'),
    flagged: JSON.parse(r.flagged_json || '[]'),
    currentIndex: r.current_index,
    updatedAt: r.updated_at
  };
}

// ---------- Param builders ----------
function userParams(u) {
  return {
    id: u.id,
    username: u.username,
    usernameLower: String(u.username).toLowerCase(),
    passwordHash: u.passwordHash,
    displayName: u.displayName || u.username,
    department: u.department || '',
    role: u.role || 'user',
    status: u.status || 'active',
    createdAt: u.createdAt || new Date().toISOString()
  };
}

function examParams(exam, sortOrder) {
  return {
    id: exam.id,
    title: exam.title,
    description: exam.description || '',
    durationMinutes: exam.durationMinutes,
    totalScore: exam.totalScore,
    passingScore: exam.passingScore,
    allowRetake: exam.allowRetake ? 1 : 0,
    enabled: exam.enabled ? 1 : 0,
    questionsJson: JSON.stringify(exam.questions || []),
    createdAt: exam.createdAt || new Date().toISOString(),
    updatedAt: exam.updatedAt || new Date().toISOString(),
    sortOrder
  };
}

function draftParams(userId, examId, draft) {
  return {
    userId: String(userId),
    examId: String(examId),
    startedAt: draft.startedAt || null,
    expiresAt: draft.expiresAt || null,
    answersJson: JSON.stringify(draft.answers || {}),
    flaggedJson: JSON.stringify(draft.flagged || []),
    currentIndex: Number(draft.currentIndex) || 0,
    updatedAt: draft.updatedAt || new Date().toISOString()
  };
}

function recordParams(record) {
  return {
    recordId: record.recordId,
    userId: record.userId,
    username: record.username || null,
    displayName: record.displayName || null,
    department: record.department || null,
    examId: record.examId,
    examTitle: record.examTitle || null,
    score: Number(record.score) || 0,
    totalScore: Number(record.totalScore) || 0,
    passingScore: Number(record.passingScore) || 0,
    passed: record.passed ? 1 : 0,
    correctCount: Number(record.correctCount) || 0,
    wrongCount: Number(record.wrongCount) || 0,
    unansweredCount: Number(record.unansweredCount) || 0,
    totalQuestions: Number(record.totalQuestions) || 0,
    flaggedCount: Number(record.flaggedCount) || 0,
    accuracy: Number(record.accuracy) || 0,
    durationSeconds: Number(record.durationSeconds) || 0,
    submitReason: record.submitReason || null,
    startedAt: record.startedAt || null,
    submittedAt: record.submittedAt || null,
    savedFile: record.savedFile || null,
    payloadJson: JSON.stringify(record)
  };
}

// ---------- Users ----------
function countUsers() {
  return getDb().prepare('SELECT COUNT(*) AS c FROM users').get().c;
}

function loadUsers() {
  return getDb().prepare('SELECT * FROM users ORDER BY created_at ASC, rowid ASC').all().map(rowToUser);
}

function findUserById(id) {
  return rowToUser(getDb().prepare('SELECT * FROM users WHERE id = ?').get(String(id)));
}

function findUserByUsername(username) {
  return rowToUser(
    getDb().prepare('SELECT * FROM users WHERE username_lower = ?').get(String(username).toLowerCase())
  );
}

function listUsers({ q = '', role = 'all' } = {}) {
  const clauses = [];
  const params = [];
  if (role === 'user' || role === 'admin') {
    clauses.push('role = ?');
    params.push(role);
  }
  const kw = String(q || '').trim().toLowerCase();
  if (kw) {
    clauses.push(
      '(instr(username_lower, ?) > 0 OR instr(lower(display_name), ?) > 0 OR instr(lower(department), ?) > 0)'
    );
    params.push(kw, kw, kw);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return getDb()
    .prepare(`SELECT * FROM users ${where} ORDER BY created_at ASC, rowid ASC`)
    .all(...params)
    .map(rowToUser);
}

function createUser(user) {
  getDb().prepare(INSERT_USER_SQL).run(userParams(user));
  return user;
}

function createUsersBatch(userList) {
  const d = getDb();
  const stmt = d.prepare(INSERT_USER_SQL);
  d.transaction((list) => {
    for (const u of list) stmt.run(userParams(u));
  })(userList);
}

function updateUser(user) {
  getDb()
    .prepare(`UPDATE users SET password_hash = @passwordHash, display_name = @displayName,
      department = @department, role = @role, status = @status WHERE id = @id`)
    .run({
      id: user.id,
      passwordHash: user.passwordHash,
      displayName: user.displayName,
      department: user.department,
      role: user.role,
      status: user.status
    });
}

function deleteUser(userId) {
  const d = getDb();
  return d.transaction((id) => {
    d.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    return d.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  })(String(userId));
}

function countActiveAdminsExcluding(userId) {
  return getDb()
    .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND status = 'active' AND id != ?")
    .get(String(userId)).c;
}

// ---------- Exams ----------
function countExams() {
  return getDb().prepare('SELECT COUNT(*) AS c FROM exams').get().c;
}

function loadExams({ enabledOnly = false } = {}) {
  const where = enabledOnly ? 'WHERE enabled = 1' : '';
  return getDb()
    .prepare(`SELECT * FROM exams ${where} ORDER BY sort_order ASC, created_at DESC`)
    .all()
    .map(rowToExam);
}

function findExamById(examId) {
  return rowToExam(getDb().prepare('SELECT * FROM exams WHERE id = ?').get(String(examId)));
}

function createExam(exam) {
  const d = getDb();
  const minRow = d.prepare('SELECT MIN(sort_order) AS m FROM exams').get();
  const sortOrder = (minRow && minRow.m !== null ? minRow.m : 0) - 1;
  d.prepare(INSERT_EXAM_SQL).run(examParams(exam, sortOrder));
  return exam;
}

function updateExam(exam) {
  getDb()
    .prepare(`UPDATE exams SET title = @title, description = @description, duration_minutes = @durationMinutes,
      total_score = @totalScore, passing_score = @passingScore, allow_retake = @allowRetake, enabled = @enabled,
      questions_json = @questionsJson, updated_at = @updatedAt WHERE id = @id`)
    .run((() => {
      const { sortOrder, ...rest } = examParams(exam, 0);
      return rest;
    })());
}

function deleteExam(examId) {
  return getDb().prepare('DELETE FROM exams WHERE id = ?').run(String(examId)).changes > 0;
}

// ---------- Sessions (token hashes only) ----------
function createSessionRecord({ tokenHash, userId, role, cookieName, createdAt, expiresAt }) {
  getDb()
    .prepare(`INSERT OR REPLACE INTO sessions (token_hash, user_id, role, cookie_name, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
    .run(tokenHash, userId, role, cookieName, createdAt, expiresAt);
}

function findSessionByTokenHash(tokenHash) {
  const r = getDb().prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash);
  if (!r) return null;
  return {
    tokenHash: r.token_hash,
    userId: r.user_id,
    role: r.role,
    cookieName: r.cookie_name,
    createdAt: r.created_at,
    expiresAt: r.expires_at
  };
}

function deleteSessionByTokenHash(tokenHash) {
  getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

function deleteSessionsByUserId(userId) {
  getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(String(userId));
}

function cleanupExpiredSessions(nowMs = Date.now(), force = false) {
  if (!force && nowMs - lastSessionCleanupMs < 60 * 1000) return;
  lastSessionCleanupMs = nowMs;
  getDb().prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowMs);
}

// ---------- Drafts ----------
function loadDraft(userId, examId) {
  return rowToDraft(
    getDb().prepare('SELECT * FROM drafts WHERE user_id = ? AND exam_id = ?').get(String(userId), String(examId))
  );
}

function saveDraft(userId, examId, draft) {
  getDb().prepare(UPSERT_DRAFT_SQL).run(draftParams(userId, examId, draft));
}

function deleteDraft(userId, examId) {
  getDb().prepare('DELETE FROM drafts WHERE user_id = ? AND exam_id = ?').run(String(userId), String(examId));
}

function listUserDraftExamIds(userId) {
  return getDb()
    .prepare('SELECT exam_id FROM drafts WHERE user_id = ?')
    .all(String(userId))
    .map((r) => r.exam_id);
}

function claimDraft(userId, examId) {
  const d = getDb();
  return d.transaction((uid, eid) => {
    const row = d.prepare('SELECT * FROM drafts WHERE user_id = ? AND exam_id = ?').get(uid, eid);
    if (!row) return null;
    d.prepare('DELETE FROM drafts WHERE user_id = ? AND exam_id = ?').run(uid, eid);
    return rowToDraft(row);
  })(String(userId), String(examId));
}

function claimExpiredDrafts(cutoffIso, userId = null) {
  const d = getDb();
  return d.transaction((cutoff, uid) => {
    const rows = uid
      ? d.prepare('SELECT * FROM drafts WHERE user_id = ? AND expires_at IS NOT NULL AND expires_at <= ?').all(uid, cutoff)
      : d.prepare('SELECT * FROM drafts WHERE expires_at IS NOT NULL AND expires_at <= ?').all(cutoff);
    if (rows.length === 0) return [];
    const del = d.prepare('DELETE FROM drafts WHERE user_id = ? AND exam_id = ?');
    for (const r of rows) del.run(r.user_id, r.exam_id);
    return rows.map(rowToDraft);
  })(String(cutoffIso), userId ? String(userId) : null);
}

function findRecentTimeoutRecord(userId, examId, sinceIso) {
  const r = getDb()
    .prepare(
      "SELECT payload_json FROM records WHERE user_id = ? AND exam_id = ? AND submit_reason = 'timeout' AND submitted_at >= ? ORDER BY submitted_at DESC LIMIT 1"
    )
    .get(String(userId), String(examId), String(sinceIso));
  return r ? JSON.parse(r.payload_json) : null;
}

// ---------- Records ----------
function getUserRecordDir(username, userId) {
  const safeUsername = sanitizeSegment(username, 'user');
  const shortId = sanitizeSegment(String(userId || '').slice(0, 8), '00000000');
  const dir = path.join(RECORDS_DIR, `${safeUsername}_${shortId}`);
  const resolvedBase = path.resolve(RECORDS_DIR);
  const resolvedTarget = path.resolve(dir);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Invalid record directory path');
  }
  return resolvedTarget;
}

async function saveRecordToDisk(record) {
  const userDir = getUserRecordDir(record.username, record.userId);
  const ts = formatCompactTimestamp(record.submittedAt);
  const safeExamId = sanitizeSegment(record.examId, 'exam');
  const safeRecordId = sanitizeSegment(record.recordId, 'rec');
  const fileName = `${ts}_${safeExamId}_${safeRecordId}.json`;
  const filePath = path.join(userDir, fileName);
  const relativePath = path
    .relative(path.resolve(DATA_DIR, '..'), filePath)
    .replace(/\\/g, '/');
  const toPersist = { ...record, savedFile: relativePath };

  // Source of truth: SQLite (synchronous, transactional)
  getDb().prepare(INSERT_RECORD_SQL).run(recordParams(toPersist));

  // JSON archive copy: written asynchronously so the event loop is never blocked
  await fs.promises.mkdir(userDir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.promises.writeFile(tmpPath, JSON.stringify(toPersist, null, 2), 'utf8');
  await fs.promises.rename(tmpPath, filePath);

  return { filePath, relativePath, record: toPersist };
}

function listUserRecords(userId) {
  return getDb()
    .prepare(`SELECT ${RECORD_SUMMARY_COLS} FROM records WHERE user_id = ? ORDER BY submitted_at DESC`)
    .all(String(userId))
    .map(rowToRecordSummary);
}

function listAllRecords({ examId } = {}) {
  const d = getDb();
  if (examId && examId !== 'all') {
    return d
      .prepare(`SELECT ${RECORD_SUMMARY_COLS} FROM records WHERE exam_id = ? ORDER BY submitted_at DESC`)
      .all(String(examId))
      .map(rowToRecordSummary);
  }
  return d
    .prepare(`SELECT ${RECORD_SUMMARY_COLS} FROM records ORDER BY submitted_at DESC`)
    .all()
    .map(rowToRecordSummary);
}

function findRecordById(recordId) {
  const r = getDb().prepare('SELECT payload_json FROM records WHERE record_id = ?').get(String(recordId));
  return r ? JSON.parse(r.payload_json) : null;
}

function deleteRecordById(recordId) {
  const d = getDb();
  const row = d.prepare('SELECT saved_file FROM records WHERE record_id = ?').get(String(recordId));
  if (!row) return false;
  d.prepare('DELETE FROM records WHERE record_id = ?').run(String(recordId));
  if (row.saved_file) {
    try {
      const abs = path.resolve(DATA_DIR, '..', row.saved_file);
      const base = path.resolve(RECORDS_DIR) + path.sep;
      if (abs.startsWith(base) && fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
    } catch (err) {
      console.error('[storage] failed to remove record archive:', err.message);
    }
  }
  return true;
}

// ---------- Login attempts & audit ----------
function getLoginAttempt(key) {
  const r = getDb().prepare('SELECT * FROM login_attempts WHERE key = ?').get(key);
  if (!r) return null;
  return {
    key: r.key,
    failCount: r.fail_count,
    firstFailAt: r.first_fail_at,
    lockedUntil: r.locked_until
  };
}

function recordLoginFailureInDb(key, { maxAttempts, windowMs, lockMs, nowMs = Date.now() }) {
  const d = getDb();
  return d.transaction(() => {
    const row = d.prepare('SELECT * FROM login_attempts WHERE key = ?').get(key);
    let failCount = 1;
    let firstFailAt = nowMs;
    let lockedUntil = 0;

    if (row) {
      if (row.locked_until > nowMs) {
        return { failCount: row.fail_count, lockedUntil: row.locked_until };
      }
      const lockExpired = row.locked_until > 0 && row.locked_until <= nowMs;
      const windowExpired = nowMs - row.first_fail_at > windowMs;
      if (!lockExpired && !windowExpired) {
        failCount = row.fail_count + 1;
        firstFailAt = row.first_fail_at;
      }
    }

    if (failCount >= maxAttempts) {
      lockedUntil = nowMs + lockMs;
    }
    d.prepare(`INSERT INTO login_attempts (key, fail_count, first_fail_at, locked_until, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET fail_count = excluded.fail_count,
        first_fail_at = excluded.first_fail_at, locked_until = excluded.locked_until,
        updated_at = excluded.updated_at`).run(key, failCount, firstFailAt, lockedUntil, nowMs);
    return { failCount, lockedUntil };
  })();
}

function clearLoginAttempt(key) {
  getDb().prepare('DELETE FROM login_attempts WHERE key = ?').run(key);
}

function logSecurityEvent({ eventType, username = null, userId = null, ip = null, detail = null }) {
  try {
    getDb()
      .prepare(`INSERT INTO security_audit (event_type, username, user_id, ip, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
      .run(eventType, username, userId, ip, detail, new Date().toISOString());
  } catch (err) {
    console.error('[audit] failed to write security event:', err.message);
  }
}

// ---------- Legacy JSON migration ----------
function collectJsonFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonFilesRecursive(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      results.push(fullPath);
    }
  }
  return results;
}

function migrateLegacyJsonIfNeeded(d) {
  const count = (table) => d.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

  if (count('users') === 0 && fs.existsSync(USERS_FILE)) {
    const users = readJsonSafe(USERS_FILE, []);
    if (Array.isArray(users) && users.length > 0) {
      const stmt = d.prepare(INSERT_USER_SQL.replace('INSERT INTO', 'INSERT OR IGNORE INTO'));
      d.transaction(() => {
        for (const u of users) {
          if (u && u.id && u.username && u.passwordHash) stmt.run(userParams(u));
        }
      })();
      console.log(`[migrate] imported ${users.length} users from users.json`);
    }
  }

  if (count('exams') === 0 && fs.existsSync(EXAMS_FILE)) {
    const exams = readJsonSafe(EXAMS_FILE, []);
    if (Array.isArray(exams) && exams.length > 0) {
      const stmt = d.prepare(INSERT_EXAM_SQL.replace('INSERT INTO', 'INSERT OR IGNORE INTO'));
      d.transaction(() => {
        exams.forEach((e, idx) => {
          if (e && e.id && Array.isArray(e.questions)) stmt.run(examParams(e, idx));
        });
      })();
      console.log(`[migrate] imported ${exams.length} exams from exams.json`);
    }
  }

  if (count('records') === 0 && fs.existsSync(RECORDS_DIR)) {
    const files = collectJsonFilesRecursive(RECORDS_DIR);
    const projectRoot = path.resolve(DATA_DIR, '..');
    const stmt = d.prepare(INSERT_RECORD_SQL);
    let imported = 0;
    d.transaction(() => {
      for (const filePath of files) {
        const data = readJsonSafe(filePath, null);
        if (data && data.recordId && data.userId && data.examId) {
          const rel = path.relative(projectRoot, filePath).replace(/\\/g, '/');
          stmt.run(recordParams({ ...data, savedFile: data.savedFile || rel }));
          imported += 1;
        }
      }
    })();
    if (imported > 0) console.log(`[migrate] imported ${imported} records from JSON files`);
  }

  if (count('drafts') === 0 && fs.existsSync(DRAFTS_DIR)) {
    const files = collectJsonFilesRecursive(DRAFTS_DIR);
    const stmt = d.prepare(UPSERT_DRAFT_SQL);
    let imported = 0;
    d.transaction(() => {
      for (const filePath of files) {
        const data = readJsonSafe(filePath, null);
        if (data && data.userId && data.examId) {
          stmt.run(draftParams(data.userId, data.examId, data));
          imported += 1;
        }
      }
    })();
    if (imported > 0) console.log(`[migrate] imported ${imported} drafts from JSON files`);
  }
}

module.exports = {
  ensureDataDirs,
  initDatabase,
  closeDatabase,
  sanitizeSegment,
  countUsers,
  loadUsers,
  findUserById,
  findUserByUsername,
  listUsers,
  createUser,
  createUsersBatch,
  updateUser,
  deleteUser,
  countActiveAdminsExcluding,
  countExams,
  loadExams,
  findExamById,
  createExam,
  updateExam,
  deleteExam,
  createSessionRecord,
  findSessionByTokenHash,
  deleteSessionByTokenHash,
  deleteSessionsByUserId,
  cleanupExpiredSessions,
  loadDraft,
  saveDraft,
  deleteDraft,
  listUserDraftExamIds,
  claimDraft,
  claimExpiredDrafts,
  findRecentTimeoutRecord,
  getUserRecordDir,
  saveRecordToDisk,
  listUserRecords,
  listAllRecords,
  findRecordById,
  deleteRecordById,
  getLoginAttempt,
  recordLoginFailureInDb,
  clearLoginAttempt,
  logSecurityEvent
};
