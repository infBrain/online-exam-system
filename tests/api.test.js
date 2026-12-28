const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const ExcelJS = require('exceljs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-test-'));
process.env.EXAM_DATA_DIR = tmpDir;

const { createApp } = require('../server');

let server;
let baseUrl;

function extractCookie(resp, existing = '') {
  const setCookies = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
  const jar = new Map();
  if (existing) {
    existing.split(';').forEach((part) => {
      const idx = part.indexOf('=');
      if (idx > 0) jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    });
  }
  for (const raw of setCookies) {
    const first = raw.split(';')[0];
    const idx = first.indexOf('=');
    if (idx > 0) {
      const k = first.slice(0, idx).trim();
      const v = first.slice(idx + 1).trim();
      if (!v) jar.delete(k);
      else jar.set(k, v);
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function reqJson(urlPath, { method = 'GET', body, cookie = '' } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
  const nextCookie = extractCookie(resp, cookie);
  const ct = resp.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await resp.json() : await resp.text();
  return { status: resp.status, data, cookie: nextCookie, headers: resp.headers };
}

test.before(async () => {
  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Full end-to-end exam flow, isolation, JSON disk persistence, admin upload, analytics & Excel export', async () => {
  // 1. Health & seed verification
  const health = await reqJson('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  // 2. Unauthenticated access rejected
  assert.equal((await reqJson('/api/exam/exams')).status, 401);
  assert.equal((await reqJson('/api/admin/dashboard')).status, 401);

  // 3. Candidate login (alice) & admin login separation
  const adminAtCandidate = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminAtCandidate.status, 403);

  const aliceLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: '123456' }
  });
  assert.equal(aliceLogin.status, 200);
  const aliceCookie = aliceLogin.cookie;

  // Candidate cannot access admin routes
  assert.equal((await reqJson('/api/admin/dashboard', { cookie: aliceCookie })).status, 401);

  // 4. Candidate exam list & answer stripping
  const examsRes = await reqJson('/api/exam/exams', { cookie: aliceCookie });
  assert.equal(examsRes.status, 200);
  assert.ok(examsRes.data.exams.length >= 2);

  const secExamId = 'exam-security-compliance';
  const startRes = await reqJson(`/api/exam/exams/${secExamId}/start`, {
    method: 'POST',
    cookie: aliceCookie
  });
  assert.equal(startRes.status, 200);
  for (const q of startRes.data.exam.questions) {
    assert.equal('answer' in q, false, 'Exam questions sent to candidate must NOT include answer');
    assert.equal('explanation' in q, false, 'Exam questions sent to candidate must NOT include explanation');
  }

  // 5. Draft save & resume verification (with flags)
  const draftRes = await reqJson(`/api/exam/exams/${secExamId}/draft`, {
    method: 'PUT',
    cookie: aliceCookie,
    body: {
      answers: { 'sec-q1': 'C', 'sec-q2': 'C' },
      flagged: ['sec-q3'],
      currentIndex: 2
    }
  });
  assert.equal(draftRes.status, 200);

  const resumeRes = await reqJson(`/api/exam/exams/${secExamId}/start`, {
    method: 'POST',
    cookie: aliceCookie
  });
  assert.deepEqual(resumeRes.data.draft.answers, { 'sec-q1': 'C', 'sec-q2': 'C' });
  assert.deepEqual(resumeRes.data.draft.flagged, ['sec-q3']);
  assert.equal(resumeRes.data.draft.currentIndex, 2);

  // 6. Alice submits with 100/100 (PASS)
  const aliceSubmit = await reqJson(`/api/exam/exams/${secExamId}/submit`, {
    method: 'POST',
    cookie: aliceCookie,
    body: {
      answers: {
        'sec-q1': 'C',
        'sec-q2': 'C',
        'sec-q3': 'B',
        'sec-q4': ['A', 'B', 'D'],
        'sec-q5': 'B',
        'sec-q6': 'A'
      },
      flagged: ['sec-q3']
    }
  });
  assert.equal(aliceSubmit.status, 201);
  const aliceRecord = aliceSubmit.data.record;
  assert.equal(aliceRecord.score, 100);
  assert.equal(aliceRecord.passed, true);
  assert.equal(aliceRecord.flaggedCount, 1);

  // Verify JSON file actually written to disk in temp data/records
  const absRecordPath = path.resolve(tmpDir, '..', aliceRecord.savedFile);
  // Compute under tmpDir/records directly
  const recordFiles = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith('.json')) recordFiles.push(p);
    }
  }
  walk(path.join(tmpDir, 'records'));
  assert.equal(recordFiles.length, 1);
  const persisted = JSON.parse(fs.readFileSync(recordFiles[0], 'utf8'));
  assert.equal(persisted.recordId, aliceRecord.recordId);
  assert.equal(persisted.score, 100);
  assert.equal(persisted.username, 'alice');
  assert.ok(absRecordPath.endsWith('.json'));

  // 7. Bob logs in, submits failing score (FAIL), and cannot access Alice's record
  const bobLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'bob', password: '123456' }
  });
  assert.equal(bobLogin.status, 200);
  const bobCookie = bobLogin.cookie;

  const crossRead = await reqJson(`/api/exam/records/${aliceRecord.recordId}`, { cookie: bobCookie });
  assert.equal(crossRead.status, 403, 'Candidate B must not read Candidate A record');

  const bobSubmit = await reqJson(`/api/exam/exams/${secExamId}/submit`, {
    method: 'POST',
    cookie: bobCookie,
    body: {
      answers: { 'sec-q1': 'C', 'sec-q2': 'A', 'sec-q5': 'A' },
      flagged: []
    }
  });
  assert.equal(bobSubmit.status, 201);
  assert.equal(bobSubmit.data.record.score, 15);
  assert.equal(bobSubmit.data.record.passed, false);

  const bobHistory = await reqJson('/api/exam/records', { cookie: bobCookie });
  assert.equal(bobHistory.data.records.length, 1);
  assert.equal(bobHistory.data.records[0].recordId, bobSubmit.data.record.recordId);

  // 8. Admin login & dashboard analytics accuracy
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  // Verify candidate cookie doesn't work as admin & vice versa
  assert.equal((await reqJson('/api/exam/exams', { cookie: adminCookie })).status, 401);

  const dash = await reqJson(`/api/admin/dashboard?examId=${secExamId}`, { cookie: adminCookie });
  assert.equal(dash.status, 200);
  assert.equal(dash.data.summary.totalUsers, 3);
  assert.equal(dash.data.summary.participatedUsers, 2);
  assert.equal(dash.data.summary.unparticipatedUsers, 1);
  assert.equal(dash.data.summary.passedUsers, 1);
  assert.equal(dash.data.summary.failedUsers, 1);
  assert.equal(dash.data.summary.avgScore, 57.5);
  assert.equal(dash.data.scoreBuckets.reduce((s, b) => s + b.count, 0), 2);

  // 9. Admin upload sample-exam.json via multipart/form-data AND raw JSON rejection on invalid payload
  const badUpload = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: { title: 'Bad Exam', questions: [{ type: 'single', stem: 'No options', answer: 'A' }] }
  });
  assert.equal(badUpload.status, 400);

  const samplePath = path.join(__dirname, '..', 'sample', 'sample-exam.json');
  const sampleBuf = fs.readFileSync(samplePath);
  const form = new FormData();
  form.append('file', new Blob([sampleBuf], { type: 'application/json' }), 'sample-exam.json');
  const uploadRes = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: form
  });
  assert.equal(uploadRes.status, 201);
  assert.equal(uploadRes.data.exam.totalScore, 100);
  assert.equal(uploadRes.data.exam.questions.length, 8);

  // Admin updates passing score
  const patchExam = await reqJson(`/api/admin/exams/${uploadRes.data.exam.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { passingScore: 75 }
  });
  assert.equal(patchExam.status, 200);
  assert.equal(patchExam.data.exam.passingScore, 75);

  // Admin downloads template
  const tplRes = await reqJson('/api/admin/exams/template', { cookie: adminCookie });
  assert.equal(tplRes.status, 200);

  // 10. Admin user CRUD & disabled login block
  const createUser = await reqJson('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { username: 'test_user1', displayName: '测试员甲', department: 'QA', password: 'password123' }
  });
  assert.equal(createUser.status, 201);
  const newUserId = createUser.data.user.id;

  const disableUser = await reqJson(`/api/admin/users/${newUserId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { status: 'disabled' }
  });
  assert.equal(disableUser.status, 200);

  const disabledLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'test_user1', password: 'password123' }
  });
  assert.equal(disabledLogin.status, 403);

  const delUser = await reqJson(`/api/admin/users/${newUserId}`, {
    method: 'DELETE',
    cookie: adminCookie
  });
  assert.equal(delUser.status, 200);

  // 11. Excel export verification via ExcelJS
  const excelResp = await fetch(`${baseUrl}/api/admin/export/excel?examId=${secExamId}&includeUnsubmitted=true`, {
    headers: { Cookie: adminCookie }
  });
  assert.equal(excelResp.status, 200);
  assert.ok((excelResp.headers.get('content-type') || '').includes('spreadsheetml.sheet'));
  const excelBuf = Buffer.from(await excelResp.arrayBuffer());

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(excelBuf);
  const s1 = wb.getWorksheet('成绩与通过情况');
  const s2 = wb.getWorksheet('统计汇总');
  assert.ok(s1, 'Workbook must contain 成绩与通过情况 sheet');
  assert.ok(s2, 'Workbook must contain 统计汇总 sheet');
  // Header + Alice (passed) + Bob (failed) + Charlie (unsubmitted) = 4 rows
  assert.equal(s1.rowCount, 4);

  const labels = [];
  s1.eachRow((row, rowNumber) => {
    if (rowNumber > 1) labels.push(row.getCell(10).value);
  });
  assert.ok(labels.includes('通过'));
  assert.ok(labels.includes('未通过'));
  assert.ok(labels.includes('未作答'));
});
