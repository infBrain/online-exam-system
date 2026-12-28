const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.EXAM_DATA_DIR
  ? path.resolve(process.env.EXAM_DATA_DIR)
  : path.join(ROOT_DIR, 'data');

const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,63}$/;

function isValidEmail(value) {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  if (email.length === 0 || email.length > 254) return false;
  if (!EMAIL_REGEX.test(email)) return false;
  const local = email.slice(0, email.indexOf('@'));
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return true;
}

// 注册时可选的部门列表，后续新增部门在此追加即可
const DEPARTMENTS = ['科技云运行与技术发展部'];

const MIN_PASSWORD_LENGTH = 6;
const MAX_PASSWORD_LENGTH = 128;

module.exports = {
  DB_FILE: path.join(DATA_DIR, 'exam.db'),
  REQUIRE_ENCRYPTED_PASSWORD:
    process.env.REQUIRE_ENCRYPTED_PASSWORD === 'true' || process.env.REQUIRE_ENCRYPTED_PASSWORD === '1',
  MAX_LOGIN_FAILURES: Number(process.env.MAX_LOGIN_FAILURES) || 5,
  LOGIN_FAIL_WINDOW_MS: 15 * 60 * 1000,
  LOGIN_LOCK_MS: 15 * 60 * 1000,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  EMAIL_REGEX,
  isValidEmail,
  DEPARTMENTS,
  PORT: Number(process.env.PORT) || 3000,
  ROOT_DIR,
  DATA_DIR,
  RECORDS_DIR: path.join(DATA_DIR, 'records'),
  DRAFTS_DIR: path.join(DATA_DIR, 'drafts'),
  USERS_FILE: path.join(DATA_DIR, 'users.json'),
  EXAMS_FILE: path.join(DATA_DIR, 'exams.json'),
  SESSIONS_FILE: path.join(DATA_DIR, 'sessions.json'),
  SAMPLE_EXAM_FILE: path.join(ROOT_DIR, 'sample', 'sample-exam.json'),
  SESSION_TTL_MS: 24 * 60 * 60 * 1000,
  AUTO_SUBMIT_INTERVAL_MS: Number(process.env.AUTO_SUBMIT_INTERVAL_MS) || 10 * 1000,
  AUTO_SUBMIT_GRACE_MS: Number(process.env.AUTO_SUBMIT_GRACE_MS) || 15 * 1000,
  CANDIDATE_COOKIE: 'exam_candidate_sid',
  ADMIN_COOKIE: 'exam_admin_sid'
};
