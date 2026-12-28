const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.EXAM_DATA_DIR
  ? path.resolve(process.env.EXAM_DATA_DIR)
  : path.join(ROOT_DIR, 'data');

module.exports = {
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
  CANDIDATE_COOKIE: 'exam_candidate_sid',
  ADMIN_COOKIE: 'exam_admin_sid'
};
