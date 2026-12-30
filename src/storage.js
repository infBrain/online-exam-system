const fs = require('fs');
const Database = require('better-sqlite3');
const { DATA_DIR, DB_FILE } = require('./config');
const { getNowIso } = require('./timeSync');

let db = null;
let lastSessionCleanupMs = 0;

function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '未分组',
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS exams (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL,
  total_score REAL NOT NULL,
  passing_score REAL NOT NULL,
  max_attempts INTEGER NOT NULL DEFAULT 0,
  allow_retake INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  publish_at TEXT,
  close_at TEXT,
  question_count INTEGER NOT NULL DEFAULT 0,
  questions_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  cookie_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS drafts (
  user_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '{}',
  flagged_json TEXT NOT NULL DEFAULT '[]',
  current_index INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, exam_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS records (
  record_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '',
  exam_id TEXT NOT NULL,
  exam_title TEXT NOT NULL,
  score REAL NOT NULL,
  total_score REAL NOT NULL,
  passing_score REAL NOT NULL,
  passed INTEGER NOT NULL,
  correct_count INTEGER NOT NULL,
  wrong_count INTEGER NOT NULL,
  unanswered_count INTEGER NOT NULL,
  total_questions INTEGER NOT NULL,
  flagged_count INTEGER NOT NULL DEFAULT 0,
  accuracy REAL NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  submit_reason TEXT NOT NULL DEFAULT 'manual',
  started_at TEXT,
  submitted_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  answers_json TEXT NOT NULL DEFAULT '{}',
  flagged_json TEXT NOT NULL DEFAULT '[]',
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_exam_resets (
  user_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  reset_at TEXT NOT NULL,
  reset_by TEXT,
  PRIMARY KEY (user_id, exam_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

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
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);
CREATE INDEX IF NOT EXISTS idx_users_department ON users(department);
CREATE INDEX IF NOT EXISTS idx_exams_enabled_sort ON exams(enabled, sort_order ASC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_exams_visibility ON exams(enabled, publish_at, sort_order ASC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_drafts_expires ON drafts(expires_at);
CREATE INDEX IF NOT EXISTS idx_records_user_exam_score ON records(user_id, exam_id, score DESC, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_user_submitted ON records(user_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_exam_submitted ON records(exam_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_submitted ON records(submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_passed_submitted ON records(passed, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_attempts_locked ON login_attempts(locked_until);
CREATE INDEX IF NOT EXISTS idx_audit_created ON security_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_event_created ON security_audit(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_username ON security_audit(username, created_at DESC);
`;

const INSERT_USER_SQL = `INSERT INTO users
  (id, username, username_lower, password_hash, display_name, department, role, status, created_at, updated_at)
  VALUES (@id, @username, @usernameLower, @passwordHash, @displayName, @department, @role, @status, @createdAt, @updatedAt)`;

const INSERT_EXAM_SQL = `INSERT INTO exams
  (id, title, description, duration_minutes, total_score, passing_score, max_attempts, allow_retake, enabled,
   publish_at, close_at, question_count, questions_json, created_at, updated_at, sort_order)
  VALUES (@id, @title, @description, @durationMinutes, @totalScore, @passingScore, @maxAttempts, @allowRetake, @enabled,
   @publishAt, @closeAt, @questionCount, @questionsJson, @createdAt, @updatedAt, @sortOrder)`;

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

const INSERT_RECORD_SQL = `INSERT INTO records
  (record_id, user_id, username, display_name, department, exam_id, exam_title, score, total_score,
   passing_score, passed, correct_count, wrong_count, unanswered_count, total_questions, flagged_count,
   accuracy, duration_seconds, submit_reason, started_at, submitted_at, details_json, answers_json, flagged_json)
  VALUES (@recordId, @userId, @username, @displayName, @department, @examId, @examTitle, @score, @totalScore,
   @passingScore, @passed, @correctCount, @wrongCount, @unansweredCount, @totalQuestions, @flaggedCount,
   @accuracy, @durationSeconds, @submitReason, @startedAt, @submittedAt, @detailsJson, @answersJson, @flaggedJson)`;

const RECORD_SUMMARY_COLS = `record_id, user_id, username, display_name, department, exam_id, exam_title,
  score, total_score, passing_score, passed, correct_count, wrong_count, unanswered_count, total_questions,
  flagged_count, accuracy, duration_seconds, submit_reason, started_at, submitted_at`;

const EXAM_SUMMARY_COLS = `id, title, description, duration_minutes, total_score, passing_score,
  max_attempts, allow_retake, enabled, publish_at, close_at, question_count, created_at, updated_at`;

function getTableColumns(d, tableName) {
  return new Set(d.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
}

function migrateSchemaIfNeeded(d) {
  // 1. Add users.updated_at if upgrading from an older schema
  const userCols = getTableColumns(d, 'users');
  if (!userCols.has('updated_at')) {
    d.exec('ALTER TABLE users ADD COLUMN updated_at TEXT');
    d.exec('UPDATE users SET updated_at = created_at WHERE updated_at IS NULL');
  }

  // 2. Add exams.question_count and backfill from questions_json
  const examCols = getTableColumns(d, 'exams');
  if (!examCols.has('question_count')) {
    d.exec('ALTER TABLE exams ADD COLUMN question_count INTEGER NOT NULL DEFAULT 0');
    const rows = d.prepare('SELECT id, questions_json FROM exams').all();
    const upd = d.prepare('UPDATE exams SET question_count = ? WHERE id = ?');
    d.transaction(() => {
      for (const r of rows) {
        let count = 0;
        try {
          const parsed = JSON.parse(r.questions_json);
          count = Array.isArray(parsed) ? parsed.length : 0;
        } catch {}
        upd.run(count, r.id);
      }
    })();
  }

  // 2b. Add exams.max_attempts & publish_at if upgrading from an older schema
  if (!examCols.has('max_attempts')) {
    d.exec('ALTER TABLE exams ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 0');
    d.exec('UPDATE exams SET max_attempts = CASE WHEN allow_retake = 0 THEN 1 ELSE 0 END');
  }
  if (!examCols.has('publish_at')) {
    d.exec('ALTER TABLE exams ADD COLUMN publish_at TEXT');
  }
  if (!examCols.has('close_at')) {
    d.exec('ALTER TABLE exams ADD COLUMN close_at TEXT');
  }

  // 3. Normalize records table: split payload_json -> details_json / answers_json / flagged_json & drop saved_file
  const recCols = getTableColumns(d, 'records');
  if (recCols.has('payload_json') || recCols.has('saved_file') || !recCols.has('details_json')) {
    const legacyRows = d.prepare('SELECT * FROM records').all();
    d.transaction(() => {
      d.exec(`
        CREATE TABLE records_new (
          record_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          username TEXT NOT NULL,
          display_name TEXT NOT NULL,
          department TEXT NOT NULL DEFAULT '',
          exam_id TEXT NOT NULL,
          exam_title TEXT NOT NULL,
          score REAL NOT NULL,
          total_score REAL NOT NULL,
          passing_score REAL NOT NULL,
          passed INTEGER NOT NULL,
          correct_count INTEGER NOT NULL,
          wrong_count INTEGER NOT NULL,
          unanswered_count INTEGER NOT NULL,
          total_questions INTEGER NOT NULL,
          flagged_count INTEGER NOT NULL DEFAULT 0,
          accuracy REAL NOT NULL,
          duration_seconds INTEGER NOT NULL DEFAULT 0,
          submit_reason TEXT NOT NULL DEFAULT 'manual',
          started_at TEXT,
          submitted_at TEXT NOT NULL,
          details_json TEXT NOT NULL,
          answers_json TEXT NOT NULL DEFAULT '{}',
          flagged_json TEXT NOT NULL DEFAULT '[]'
        );
      `);
      const ins = d.prepare(INSERT_RECORD_SQL.replace('INSERT INTO records', 'INSERT INTO records_new'));
      for (const r of legacyRows) {
        let payload = {};
        if (r.payload_json) {
          try {
            payload = JSON.parse(r.payload_json) || {};
          } catch {}
        }
        ins.run({
          recordId: r.record_id,
          userId: r.user_id,
          username: r.username || payload.username || '',
          displayName: r.display_name || payload.displayName || r.username || '',
          department: r.department || payload.department || '',
          examId: r.exam_id,
          examTitle: r.exam_title || payload.examTitle || '',
          score: Number(r.score) || 0,
          totalScore: Number(r.total_score) || 0,
          passingScore: Number(r.passing_score) || 0,
          passed: r.passed ? 1 : 0,
          correctCount: Number(r.correct_count) || 0,
          wrongCount: Number(r.wrong_count) || 0,
          unansweredCount: Number(r.unanswered_count) || 0,
          totalQuestions: Number(r.total_questions) || 0,
          flaggedCount: Number(r.flagged_count) || 0,
          accuracy: Number(r.accuracy) || 0,
          durationSeconds: Number(r.duration_seconds) || 0,
          submitReason: r.submit_reason || 'manual',
          startedAt: r.started_at || payload.startedAt || null,
          submittedAt: r.submitted_at || payload.submittedAt || new Date().toISOString(),
          detailsJson: r.details_json || JSON.stringify(payload.details || []),
          answersJson: r.answers_json || JSON.stringify(payload.answers || {}),
          flaggedJson: r.flagged_json || JSON.stringify(payload.flagged || [])
        });
      }
      d.exec('DROP TABLE records');
      d.exec('ALTER TABLE records_new RENAME TO records');
    })();
    console.log(`[db] normalized records table (${legacyRows.length} rows migrated)`);
  }
}

function getDb() {
  if (db) return db;
  ensureDataDirs();
  const opened = new Database(DB_FILE);
  opened.pragma('journal_mode = WAL');
  opened.pragma('synchronous = NORMAL');
  opened.pragma('busy_timeout = 5000');
  opened.pragma('foreign_keys = ON');
  opened.pragma('temp_store = MEMORY');
  opened.pragma('cache_size = -16000');
  opened.exec(SCHEMA);
  migrateSchemaIfNeeded(opened);
  opened.exec(INDEXES);
  db = opened;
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
    createdAt: r.created_at,
    updatedAt: r.updated_at || r.created_at
  };
}

function rowToExamSummary(r) {
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    description: r.description || '',
    durationMinutes: r.duration_minutes,
    totalScore: r.total_score,
    passingScore: r.passing_score,
    maxAttempts: Number(r.max_attempts) || 0,
    allowRetake: Boolean(r.allow_retake),
    enabled: Boolean(r.enabled),
    publishAt: r.publish_at || null,
    closeAt: r.close_at || null,
    questionCount: r.question_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function rowToExam(r) {
  if (!r) return null;
  const questions = JSON.parse(r.questions_json);
  return {
    ...rowToExamSummary(r),
    questionCount: questions.length,
    questions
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
    submittedAt: r.submitted_at
  };
}

function rowToFullRecord(r) {
  if (!r) return null;
  return {
    ...rowToRecordSummary(r),
    details: JSON.parse(r.details_json || '[]'),
    answers: JSON.parse(r.answers_json || '{}'),
    flagged: JSON.parse(r.flagged_json || '[]')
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
  const now = u.createdAt || new Date().toISOString();
  return {
    id: u.id,
    username: u.username,
    usernameLower: String(u.username).toLowerCase(),
    passwordHash: u.passwordHash,
    displayName: u.displayName || u.username,
    department: u.department || '未分组',
    role: u.role || 'user',
    status: u.status || 'active',
    createdAt: now,
    updatedAt: u.updatedAt || now
  };
}

function examParams(exam, sortOrder) {
  const questions = Array.isArray(exam.questions) ? exam.questions : [];
  const now = new Date().toISOString();
  const maxAttempts = exam.maxAttempts !== undefined
    ? Math.max(0, Math.round(Number(exam.maxAttempts) || 0))
    : (exam.allowRetake === false ? 1 : 0);
  return {
    id: exam.id,
    title: exam.title,
    description: exam.description || '',
    durationMinutes: exam.durationMinutes,
    totalScore: exam.totalScore,
    passingScore: exam.passingScore,
    maxAttempts,
    allowRetake: maxAttempts !== 1 ? 1 : 0,
    enabled: exam.enabled ? 1 : 0,
    publishAt: exam.publishAt || null,
    closeAt: exam.closeAt || null,
    questionCount: questions.length,
    questionsJson: JSON.stringify(questions),
    createdAt: exam.createdAt || now,
    updatedAt: exam.updatedAt || now,
    sortOrder
  };
}

function draftParams(userId, examId, draft) {
  const now = new Date().toISOString();
  return {
    userId: String(userId),
    examId: String(examId),
    startedAt: draft.startedAt || now,
    expiresAt: draft.expiresAt || now,
    answersJson: JSON.stringify(draft.answers || {}),
    flaggedJson: JSON.stringify(draft.flagged || []),
    currentIndex: Number(draft.currentIndex) || 0,
    updatedAt: draft.updatedAt || now
  };
}

function recordParams(record) {
  return {
    recordId: record.recordId,
    userId: record.userId,
    username: record.username || '',
    displayName: record.displayName || record.username || '',
    department: record.department || '',
    examId: record.examId,
    examTitle: record.examTitle || '',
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
    submitReason: record.submitReason || 'manual',
    startedAt: record.startedAt || null,
    submittedAt: record.submittedAt || new Date().toISOString(),
    detailsJson: JSON.stringify(record.details || []),
    answersJson: JSON.stringify(record.answers || {}),
    flaggedJson: JSON.stringify(record.flagged || [])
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
      department = @department, role = @role, status = @status, updated_at = @updatedAt WHERE id = @id`)
    .run({
      id: user.id,
      passwordHash: user.passwordHash,
      displayName: user.displayName,
      department: user.department,
      role: user.role,
      status: user.status,
      updatedAt: new Date().toISOString()
    });
}

function deleteUser(userId) {
  const d = getDb();
  return d.transaction((id) => {
    d.prepare('DELETE FROM records WHERE user_id = ?').run(id);
    d.prepare('DELETE FROM drafts WHERE user_id = ?').run(id);
    d.prepare('DELETE FROM user_exam_resets WHERE user_id = ?').run(id);
    d.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    return d.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  })(String(userId));
}

function deleteUsersBatch(userIds) {
  const d = getDb();
  const delRecords = d.prepare('DELETE FROM records WHERE user_id = ?');
  const delDrafts = d.prepare('DELETE FROM drafts WHERE user_id = ?');
  const delResets = d.prepare('DELETE FROM user_exam_resets WHERE user_id = ?');
  const delSessions = d.prepare('DELETE FROM sessions WHERE user_id = ?');
  const delUser = d.prepare('DELETE FROM users WHERE id = ?');
  return d.transaction((ids) => {
    let deleted = 0;
    for (const rawId of ids) {
      const id = String(rawId);
      delRecords.run(id);
      delDrafts.run(id);
      delResets.run(id);
      delSessions.run(id);
      deleted += delUser.run(id).changes;
    }
    return deleted;
  })(userIds);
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

function loadExamSummaries({ enabledOnly = false, visibleOnly = false } = {}) {
  const d = getDb();
  if (visibleOnly) {
    const nowIso = getNowIso();
    return d
      .prepare(
        `SELECT ${EXAM_SUMMARY_COLS} FROM exams
         WHERE enabled = 1 AND (publish_at IS NULL OR publish_at <= ?)
         ORDER BY sort_order ASC, created_at DESC`
      )
      .all(nowIso)
      .map(rowToExamSummary);
  }
  const where = enabledOnly ? 'WHERE enabled = 1' : '';
  return d
    .prepare(`SELECT ${EXAM_SUMMARY_COLS} FROM exams ${where} ORDER BY sort_order ASC, created_at DESC`)
    .all()
    .map(rowToExamSummary);
}

function loadExams({ enabledOnly = false, visibleOnly = false } = {}) {
  const d = getDb();
  if (visibleOnly) {
    const nowIso = getNowIso();
    return d
      .prepare(
        `SELECT * FROM exams
         WHERE enabled = 1 AND (publish_at IS NULL OR publish_at <= ?)
         ORDER BY sort_order ASC, created_at DESC`
      )
      .all(nowIso)
      .map(rowToExam);
  }
  const where = enabledOnly ? 'WHERE enabled = 1' : '';
  return d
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
  const { sortOrder, ...rest } = examParams(exam, 0);
  getDb()
    .prepare(`UPDATE exams SET title = @title, description = @description, duration_minutes = @durationMinutes,
      total_score = @totalScore, passing_score = @passingScore, max_attempts = @maxAttempts,
      allow_retake = @allowRetake, enabled = @enabled, publish_at = @publishAt, close_at = @closeAt,
      question_count = @questionCount, questions_json = @questionsJson, updated_at = @updatedAt WHERE id = @id`)
    .run(rest);
}

function deleteExam(examId) {
  return getDb().prepare('DELETE FROM exams WHERE id = ?').run(String(examId)).changes > 0;
}

function deleteExamsBatch(examIds) {
  const d = getDb();
  const stmt = d.prepare('DELETE FROM exams WHERE id = ?');
  return d.transaction((ids) => {
    let deleted = 0;
    for (const id of ids) {
      deleted += stmt.run(String(id)).changes;
    }
    return deleted;
  })(examIds);
}

function clampExamDraftsExpiresAt(examId, closeAtIso) {
  if (!closeAtIso) return 0;
  return getDb()
    .prepare('UPDATE drafts SET expires_at = ? WHERE exam_id = ? AND expires_at > ?')
    .run(closeAtIso, String(examId), closeAtIso).changes;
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

function listUserDrafts(userId) {
  return getDb()
    .prepare('SELECT * FROM drafts WHERE user_id = ?')
    .all(String(userId))
    .map(rowToDraft);
}

function getUserExamResetAt(userId, examId) {
  const r = getDb()
    .prepare('SELECT reset_at FROM user_exam_resets WHERE user_id = ? AND exam_id = ?')
    .get(String(userId), String(examId));
  return r ? r.reset_at : null;
}

function listUserExamResets(userId) {
  const rows = getDb()
    .prepare('SELECT exam_id, reset_at FROM user_exam_resets WHERE user_id = ?')
    .all(String(userId));
  const map = new Map();
  for (const r of rows) map.set(r.exam_id, r.reset_at);
  return map;
}

function resetUserExamAttempts(userId, { examIds = null, resetBy = 'admin' } = {}) {
  const d = getDb();
  const uid = String(userId);
  const resetAt = getNowIso();
  const upsertReset = d.prepare(`INSERT INTO user_exam_resets (user_id, exam_id, reset_at, reset_by)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, exam_id) DO UPDATE SET reset_at = excluded.reset_at, reset_by = excluded.reset_by`);
  const delDraftOne = d.prepare('DELETE FROM drafts WHERE user_id = ? AND exam_id = ?');
  const delDraftAll = d.prepare('DELETE FROM drafts WHERE user_id = ?');
  const delRecOne = d.prepare('DELETE FROM records WHERE user_id = ? AND exam_id = ?');
  const delRecAll = d.prepare('DELETE FROM records WHERE user_id = ?');

  return d.transaction(() => {
    let targetExamIds;
    let clearedDrafts = 0;
    let clearedRecords = 0;

    if (Array.isArray(examIds) && examIds.length > 0) {
      targetExamIds = [...new Set(examIds.map(String))];
      for (const eid of targetExamIds) {
        clearedRecords += delRecOne.run(uid, eid).changes;
        clearedDrafts += delDraftOne.run(uid, eid).changes;
        upsertReset.run(uid, eid, resetAt, String(resetBy || 'admin'));
      }
    } else {
      const allExamIds = new Set(d.prepare('SELECT id FROM exams').all().map((r) => r.id));
      for (const r of d.prepare('SELECT DISTINCT exam_id FROM records WHERE user_id = ?').all(uid)) {
        allExamIds.add(r.exam_id);
      }
      for (const r of d.prepare('SELECT exam_id FROM drafts WHERE user_id = ?').all(uid)) {
        allExamIds.add(r.exam_id);
      }
      targetExamIds = [...allExamIds];
      clearedRecords = delRecAll.run(uid).changes;
      clearedDrafts = delDraftAll.run(uid).changes;
      for (const eid of targetExamIds) {
        upsertReset.run(uid, eid, resetAt, String(resetBy || 'admin'));
      }
    }

    return { resetAt, clearedRecords, clearedDrafts, examCount: targetExamIds.length };
  })();
}

function getEarliestDraftExpiry() {
  const r = getDb().prepare('SELECT MIN(expires_at) AS min_exp FROM drafts').get();
  return r && r.min_exp ? r.min_exp : null;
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
      ? d.prepare('SELECT * FROM drafts WHERE user_id = ? AND expires_at <= ?').all(uid, cutoff)
      : d.prepare('SELECT * FROM drafts WHERE expires_at <= ?').all(cutoff);
    if (rows.length === 0) return [];
    const del = d.prepare('DELETE FROM drafts WHERE user_id = ? AND exam_id = ?');
    for (const r of rows) del.run(r.user_id, r.exam_id);
    return rows.map(rowToDraft);
  })(String(cutoffIso), userId ? String(userId) : null);
}

function findRecentTimeoutRecord(userId, examId, sinceIso) {
  const r = getDb()
    .prepare(
      "SELECT * FROM records WHERE user_id = ? AND exam_id = ? AND submit_reason = 'timeout' AND submitted_at >= ? ORDER BY submitted_at DESC LIMIT 1"
    )
    .get(String(userId), String(examId), String(sinceIso));
  return rowToFullRecord(r);
}

// ---------- Records (SQLite-only, normalized) ----------
function saveRecord(record) {
  getDb().prepare(INSERT_RECORD_SQL).run(recordParams(record));
  return record;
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
  const r = getDb().prepare('SELECT * FROM records WHERE record_id = ?').get(String(recordId));
  return rowToFullRecord(r);
}

function deleteRecordById(recordId) {
  return getDb().prepare('DELETE FROM records WHERE record_id = ?').run(String(recordId)).changes > 0;
}

function deleteRecordsBatch(recordIds) {
  const d = getDb();
  const stmt = d.prepare('DELETE FROM records WHERE record_id = ?');
  return d.transaction((ids) => {
    let deleted = 0;
    for (const id of ids) {
      deleted += stmt.run(String(id)).changes;
    }
    return deleted;
  })(recordIds);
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

module.exports = {
  ensureDataDirs,
  initDatabase,
  closeDatabase,
  countUsers,
  loadUsers,
  findUserById,
  findUserByUsername,
  listUsers,
  createUser,
  createUsersBatch,
  updateUser,
  deleteUser,
  deleteUsersBatch,
  countActiveAdminsExcluding,
  countExams,
  loadExamSummaries,
  loadExams,
  findExamById,
  createExam,
  updateExam,
  deleteExam,
  deleteExamsBatch,
  clampExamDraftsExpiresAt,
  createSessionRecord,
  findSessionByTokenHash,
  deleteSessionByTokenHash,
  deleteSessionsByUserId,
  cleanupExpiredSessions,
  loadDraft,
  saveDraft,
  deleteDraft,
  listUserDraftExamIds,
  listUserDrafts,
  getUserExamResetAt,
  listUserExamResets,
  resetUserExamAttempts,
  getEarliestDraftExpiry,
  claimDraft,
  claimExpiredDrafts,
  findRecentTimeoutRecord,
  saveRecord,
  listUserRecords,
  listAllRecords,
  findRecordById,
  deleteRecordById,
  deleteRecordsBatch,
  getLoginAttempt,
  recordLoginFailureInDb,
  clearLoginAttempt,
  logSecurityEvent
};
