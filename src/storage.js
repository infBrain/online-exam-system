const fs = require('fs');
const path = require('path');
const {
  DATA_DIR,
  RECORDS_DIR,
  DRAFTS_DIR,
  USERS_FILE,
  EXAMS_FILE,
  SESSIONS_FILE
} = require('./config');

function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RECORDS_DIR, { recursive: true });
  fs.mkdirSync(DRAFTS_DIR, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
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

function loadUsers() {
  return readJsonSafe(USERS_FILE, []);
}

function saveUsers(users) {
  atomicWriteJson(USERS_FILE, users);
}

function loadExams() {
  return readJsonSafe(EXAMS_FILE, []);
}

function saveExams(exams) {
  atomicWriteJson(EXAMS_FILE, exams);
}

function loadSessions() {
  return readJsonSafe(SESSIONS_FILE, {});
}

function saveSessions(sessions) {
  atomicWriteJson(SESSIONS_FILE, sessions);
}

function getDraftPath(userId, examId) {
  const safeUser = sanitizeSegment(userId, 'user');
  const safeExam = sanitizeSegment(examId, 'exam');
  return path.join(DRAFTS_DIR, `${safeUser}_${safeExam}.json`);
}

function loadDraft(userId, examId) {
  return readJsonSafe(getDraftPath(userId, examId), null);
}

function saveDraft(userId, examId, draft) {
  atomicWriteJson(getDraftPath(userId, examId), draft);
}

function deleteDraft(userId, examId) {
  const draftPath = getDraftPath(userId, examId);
  if (fs.existsSync(draftPath)) {
    fs.unlinkSync(draftPath);
  }
}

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

function saveRecordToDisk(record) {
  ensureDataDirs();
  const userDir = getUserRecordDir(record.username, record.userId);
  fs.mkdirSync(userDir, { recursive: true });
  const ts = formatCompactTimestamp(record.submittedAt);
  const safeExamId = sanitizeSegment(record.examId, 'exam');
  const safeRecordId = sanitizeSegment(record.recordId, 'rec');
  const fileName = `${ts}_${safeExamId}_${safeRecordId}.json`;
  const filePath = path.join(userDir, fileName);
  const relativePath = path
    .relative(path.resolve(DATA_DIR, '..'), filePath)
    .replace(/\\/g, '/');
  const toPersist = {
    ...record,
    savedFile: relativePath
  };
  atomicWriteJson(filePath, toPersist);
  return { filePath, relativePath, record: toPersist };
}

function collectJsonFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonFilesRecursive(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      results.push(fullPath);
    }
  }
  return results;
}

function listAllRecords() {
  ensureDataDirs();
  const files = collectJsonFilesRecursive(RECORDS_DIR);
  const records = [];
  const projectRoot = path.resolve(DATA_DIR, '..');
  for (const filePath of files) {
    const data = readJsonSafe(filePath, null);
    if (data && data.recordId && data.userId) {
      const relativePath = path.relative(projectRoot, filePath).replace(/\\/g, '/');
      records.push({
        ...data,
        savedFile: data.savedFile || relativePath,
        _filePath: filePath
      });
    }
  }
  records.sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());
  return records;
}

function stripInternalFields(record) {
  if (!record) return null;
  const { _filePath, ...rest } = record;
  return rest;
}

function listUserRecords(userId) {
  return listAllRecords()
    .filter((r) => r.userId === userId)
    .map(stripInternalFields);
}

function findRecordById(recordId) {
  const all = listAllRecords();
  return all.find((r) => r.recordId === recordId) || null;
}

function deleteRecordById(recordId) {
  const found = findRecordById(recordId);
  if (!found || !found._filePath) return false;
  if (fs.existsSync(found._filePath)) {
    fs.unlinkSync(found._filePath);
    return true;
  }
  return false;
}

module.exports = {
  ensureDataDirs,
  atomicWriteJson,
  readJsonSafe,
  sanitizeSegment,
  loadUsers,
  saveUsers,
  loadExams,
  saveExams,
  loadSessions,
  saveSessions,
  loadDraft,
  saveDraft,
  deleteDraft,
  getUserRecordDir,
  saveRecordToDisk,
  listAllRecords: () => listAllRecords().map(stripInternalFields),
  listUserRecords,
  findRecordById: (id) => stripInternalFields(findRecordById(id)),
  deleteRecordById
};
