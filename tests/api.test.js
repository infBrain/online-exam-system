const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const ExcelJS = require('exceljs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-test-'));
process.env.EXAM_DATA_DIR = tmpDir;
process.env.TIME_SYNC_URL = 'off';

const crypto = require('node:crypto');
const { createApp, closeDatabase } = require('../server');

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
  closeDatabase();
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

  // Verify record is persisted in normalized SQLite schema and no redundant JSON files are written
  const Database = require('better-sqlite3');
  const dbCheck = new Database(path.join(tmpDir, 'exam.db'), { readonly: true });
  const dbRow = dbCheck.prepare('SELECT record_id, username, score, details_json, answers_json, flagged_json FROM records WHERE record_id = ?').get(aliceRecord.recordId);
  dbCheck.close();
  assert.ok(dbRow);
  assert.equal(dbRow.score, 100);
  assert.equal(dbRow.username, 'alice');
  assert.equal(JSON.parse(dbRow.details_json).length, 6);
  assert.deepEqual(JSON.parse(dbRow.flagged_json), ['sec-q3']);
  assert.equal(fs.existsSync(path.join(tmpDir, 'records')), false, 'No redundant records/*.json directory should be created');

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

  // 11. Excel export verification via ExcelJS (only personal best score per exam is exported)
  // Have Alice submit a second lower score (15) to verify Excel still exports ONLY Alice's highest score (100)
  const aliceSecondSubmit = await reqJson(`/api/exam/exams/${secExamId}/submit`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { answers: { 'sec-q1': 'C' }, flagged: [] }
  });
  assert.equal(aliceSecondSubmit.status, 201);
  assert.equal(aliceSecondSubmit.data.record.score, 15);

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
  // Header + Alice (best=100, 1 row despite 2 attempts) + Bob (failed=15) + Charlie (unsubmitted) = 4 rows
  assert.equal(s1.rowCount, 4);

  const labels = [];
  let aliceRow = null;
  assert.equal(s1.getRow(1).getCell(1).value, '考生账号');
  s1.eachRow((row, rowNumber) => {
    if (rowNumber > 1) {
      labels.push(row.getCell(9).value);
      if (row.getCell(1).value === 'alice') {
        aliceRow = { score: row.getCell(6).value, attempts: row.getCell(15).value };
      }
    }
  });
  assert.deepEqual(aliceRow, { score: 100, attempts: 2 });
  assert.ok(labels.includes('通过'));
  assert.ok(labels.includes('未通过'));
  assert.ok(labels.includes('未作答'));
});

test('Candidate registration: email account, double confirmation, department dropdown', async () => {
  const deps = await reqJson('/api/auth/departments');
  assert.equal(deps.status, 200);
  assert.deepEqual(deps.data.departments, ['科技云运行与技术发展部']);

  const dept = '科技云运行与技术发展部';
  const valid = {
    username: 'Tester@CstCloud.cn',
    confirmUsername: 'Tester@CstCloud.cn',
    password: 'secret123',
    confirmPassword: 'secret123',
    displayName: '测试员',
    department: dept
  };
  const post = (override) => reqJson('/api/auth/register', { method: 'POST', body: { ...valid, ...override } });

  assert.equal((await post({ username: 'notemail', confirmUsername: 'notemail' })).status, 400);
  assert.equal((await post({ username: 'a..b@cstcloud.cn', confirmUsername: 'a..b@cstcloud.cn' })).status, 400);
  assert.equal((await post({ username: '.a@cstcloud.cn', confirmUsername: '.a@cstcloud.cn' })).status, 400);
  assert.equal((await post({ username: 'a@-cstcloud.cn', confirmUsername: 'a@-cstcloud.cn' })).status, 400);
  assert.equal((await post({ username: 'a@cstcloud.123', confirmUsername: 'a@cstcloud.123' })).status, 400);
  assert.equal((await post({ confirmUsername: 'other@cstcloud.cn' })).status, 400);
  assert.equal((await post({ confirmPassword: 'different' })).status, 400);
  assert.equal((await post({ password: '123', confirmPassword: '123' })).status, 400);
  assert.equal((await post({ department: '其他部门' })).status, 400);
  assert.equal((await post({ department: '' })).status, 400);

  const ok = await post({});
  assert.equal(ok.status, 201);
  assert.equal(ok.data.user.username, 'tester@cstcloud.cn');
  assert.equal(ok.data.user.department, dept);

  assert.equal((await post({ username: 'TESTER@cstcloud.cn', confirmUsername: 'TESTER@cstcloud.cn' })).status, 409);

  const login = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'TESTER@CSTCLOUD.CN', password: 'secret123' }
  });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.username, 'tester@cstcloud.cn');
});


// ---------- Security helpers ----------
function encryptWithKey(keyInfo, password) {
  const payload = JSON.stringify({
    p: password,
    ts: Date.now(),
    n: crypto.randomBytes(16).toString('hex')
  });
  return crypto
    .publicEncrypt(
      { key: keyInfo.publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(payload, 'utf8')
    )
    .toString('base64');
}

test('Security: RSA password transport, anti-replay, headers, CSRF, brute-force lockout, session revocation', async () => {
  const dept = '科技云运行与技术发展部';
  const keyRes = await reqJson('/api/auth/public-key');
  assert.equal(keyRes.status, 200);
  assert.equal(keyRes.data.algorithm, 'RSA-OAEP-SHA256');
  assert.ok(keyRes.data.publicKey.includes('BEGIN PUBLIC KEY'));
  assert.equal(keyRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(keyRes.headers.get('x-frame-options'), 'DENY');
  assert.ok((keyRes.headers.get('content-security-policy') || '').includes("default-src 'self'"));
  assert.equal(keyRes.headers.get('cache-control'), 'no-store');
  const keyInfo = keyRes.data;

  // Encrypted registration (separate ciphertext for password and confirmation)
  const email = 'enc.user@cstcloud.cn';
  const reg = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: email,
      confirmUsername: email,
      displayName: '加密用户',
      department: dept,
      encryptedPassword: encryptWithKey(keyInfo, 'Passw0rdEnc'),
      encryptedConfirmPassword: encryptWithKey(keyInfo, 'Passw0rdEnc'),
      keyId: keyInfo.keyId
    }
  });
  assert.equal(reg.status, 201);

  // Verify database never stores plaintext password (stored as salt:scryptHash)
  const Database = require('better-sqlite3');
  const checkDb = new Database(path.join(tmpDir, 'exam.db'), { readonly: true });
  const stored = checkDb.prepare('SELECT password_hash FROM users WHERE username_lower = ?').get(email);
  checkDb.close();
  assert.ok(stored && /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(stored.password_hash));
  assert.equal(stored.password_hash.includes('Passw0rdEnc'), false);

  // Too-short password (< 6 chars) rejected even when encrypted
  const shortPw = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: 'short.user@cstcloud.cn',
      confirmUsername: 'short.user@cstcloud.cn',
      displayName: 'short',
      department: dept,
      encryptedPassword: encryptWithKey(keyInfo, '12345'),
      encryptedConfirmPassword: encryptWithKey(keyInfo, '12345'),
      keyId: keyInfo.keyId
    }
  });
  assert.equal(shortPw.status, 400);

  // 6-character password succeeds when encrypted
  const sixChar = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: 'sixchar.user@cstcloud.cn',
      confirmUsername: 'sixchar.user@cstcloud.cn',
      displayName: 'sixchar',
      department: dept,
      encryptedPassword: encryptWithKey(keyInfo, '123456'),
      encryptedConfirmPassword: encryptWithKey(keyInfo, '123456'),
      keyId: keyInfo.keyId
    }
  });
  assert.equal(sixChar.status, 201);

  // Encrypted login works once, replay of the same ciphertext is rejected
  const cipher = encryptWithKey(keyInfo, 'Passw0rdEnc');
  const login1 = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: email, encryptedPassword: cipher, keyId: keyInfo.keyId }
  });
  assert.equal(login1.status, 200);
  const replay = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: email, encryptedPassword: cipher, keyId: keyInfo.keyId }
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.data.code, 'REPLAY_DETECTED');

  // Unknown key id
  const badKey = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: email, encryptedPassword: cipher, keyId: 'key_old' }
  });
  assert.equal(badKey.status, 400);
  assert.equal(badKey.data.code, 'KEY_EXPIRED');

  // Encrypted admin login
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', encryptedPassword: encryptWithKey(keyInfo, 'admin123'), keyId: keyInfo.keyId }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  // Session cookie must be HttpOnly + SameSite
  const setCookie = (await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bob', password: '123456' })
  })).headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('HttpOnly'));
  assert.ok(setCookie.includes('SameSite=Lax'));

  // Cross-site POST is rejected
  const csrf = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ username: 'bob', password: '123456' })
  });
  assert.equal(csrf.status, 403);

  // Brute force lockout on a dedicated account
  const bruteEmail = 'brute.user@cstcloud.cn';
  const bruteReg = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: bruteEmail,
      confirmUsername: bruteEmail,
      displayName: 'brute',
      department: dept,
      password: 'Brute12345',
      confirmPassword: 'Brute12345'
    }
  });
  assert.equal(bruteReg.status, 201);
  for (let i = 0; i < 5; i++) {
    const bad = await reqJson('/api/auth/login', { method: 'POST', body: { username: bruteEmail, password: 'wrong-pass' } });
    assert.equal(bad.status, 401);
  }
  const locked = await reqJson('/api/auth/login', { method: 'POST', body: { username: bruteEmail, password: 'Brute12345' } });
  assert.equal(locked.status, 429);

  // Admin password reset revokes active sessions immediately
  const revokeEmail = 'revoke.user@cstcloud.cn';
  const revokeReg = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: revokeEmail,
      confirmUsername: revokeEmail,
      displayName: 'revoke',
      department: dept,
      password: 'Revoke12345',
      confirmPassword: 'Revoke12345'
    }
  });
  assert.equal(revokeReg.status, 201);
  const revokeCookie = revokeReg.cookie;
  assert.equal((await reqJson('/api/auth/me', { cookie: revokeCookie })).status, 200);

  const patch = await reqJson(`/api/admin/users/${revokeReg.data.user.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { encryptedPassword: encryptWithKey(keyInfo, 'NewPass12345'), keyId: keyInfo.keyId }
  });
  assert.equal(patch.status, 200);
  assert.equal((await reqJson('/api/auth/me', { cookie: revokeCookie })).status, 401);
  const relogin = await reqJson('/api/auth/login', { method: 'POST', body: { username: revokeEmail, password: 'NewPass12345' } });
  assert.equal(relogin.status, 200);

  // Disabling an account also revokes its session
  const disable = await reqJson(`/api/admin/users/${revokeReg.data.user.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { status: 'disabled' }
  });
  assert.equal(disable.status, 200);
  assert.notEqual((await reqJson('/api/auth/me', { cookie: relogin.cookie })).status, 200);
});

test('Concurrency: 200 candidates login, start, save draft and submit simultaneously', async () => {
  const N = 200;
  const examId = 'exam-security-compliance';
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  const batch = [];
  for (let i = 1; i <= N; i++) {
    batch.push({
      username: `loaduser${String(i).padStart(3, '0')}@cstcloud.cn`,
      displayName: `压测用户${i}`,
      department: '科技云运行与技术发展部',
      password: 'Load123456'
    });
  }
  const batchRes = await reqJson('/api/admin/users/batch', { method: 'POST', cookie: adminCookie, body: { users: batch } });
  assert.equal(batchRes.status, 201);
  assert.equal(batchRes.data.createdCount, N);

  const t0 = Date.now();
  const logins = await Promise.all(
    batch.map((u) => reqJson('/api/auth/login', { method: 'POST', body: { username: u.username, password: u.password } }))
  );
  assert.ok(logins.every((r) => r.status === 200), 'all 200 logins must succeed');
  const cookies = logins.map((r) => r.cookie);

  const starts = await Promise.all(
    cookies.map((cookie) => reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie }))
  );
  assert.ok(starts.every((r) => r.status === 200), 'all 200 starts must succeed');

  const drafts = await Promise.all(
    cookies.map((cookie) =>
      reqJson(`/api/exam/exams/${examId}/draft`, {
        method: 'PUT',
        cookie,
        body: { answers: { 'sec-q1': 'C' }, flagged: [], currentIndex: 1 }
      })
    )
  );
  assert.ok(drafts.every((r) => r.status === 200), 'all 200 draft saves must succeed');

  const lists = await Promise.all(cookies.map((cookie) => reqJson('/api/exam/exams', { cookie })));
  assert.ok(lists.every((r) => r.status === 200));

  const submits = await Promise.all(
    cookies.map((cookie) =>
      reqJson(`/api/exam/exams/${examId}/submit`, {
        method: 'POST',
        cookie,
        body: {
          answers: { 'sec-q1': 'C', 'sec-q2': 'C', 'sec-q3': 'B', 'sec-q4': ['A', 'B', 'D'], 'sec-q5': 'B', 'sec-q6': 'A' },
          flagged: []
        }
      })
    )
  );
  assert.ok(submits.every((r) => r.status === 201), 'all 200 submits must succeed');
  assert.ok(submits.every((r) => r.data.record.score === 100));
  console.log(`# 200-user concurrent flow finished in ${Date.now() - t0} ms`);

  const dash = await reqJson(`/api/admin/dashboard?examId=${examId}`, { cookie: adminCookie });
  assert.equal(dash.status, 200);
  assert.ok(dash.data.summary.participatedUsers >= N);

  // Verify admin pagination on users & records
  const pagedUsers = await reqJson('/api/admin/users?page=2&pageSize=20', { cookie: adminCookie });
  assert.equal(pagedUsers.status, 200);
  assert.equal(pagedUsers.data.users.length, 20);
  assert.equal(pagedUsers.data.page, 2);
  assert.equal(pagedUsers.data.pageSize, 20);
  assert.ok(pagedUsers.data.total >= N);
  assert.equal(pagedUsers.data.totalPages, Math.ceil(pagedUsers.data.total / 20));

  const pagedRecs = await reqJson(`/api/admin/records?examId=${examId}&page=3&pageSize=15`, { cookie: adminCookie });
  assert.equal(pagedRecs.status, 200);
  assert.equal(pagedRecs.data.records.length, 15);
  assert.equal(pagedRecs.data.page, 3);
  assert.ok(pagedRecs.data.total >= N);

  const clampedRecs = await reqJson(`/api/admin/records?examId=${examId}&page=999&pageSize=20`, { cookie: adminCookie });
  assert.equal(clampedRecs.status, 200);
  assert.equal(clampedRecs.data.page, clampedRecs.data.totalPages);

  // Verify all 200 submissions are stored purely in SQLite with no redundant JSON files on disk
  const Database = require('better-sqlite3');
  const checkDb = new Database(path.join(tmpDir, 'exam.db'), { readonly: true });
  const totalInDb = checkDb.prepare('SELECT COUNT(*) AS c FROM records WHERE exam_id = ?').get(examId).c;
  checkDb.close();
  assert.ok(totalInDb >= N);
  assert.equal(fs.existsSync(path.join(tmpDir, 'records')), false);
});

test('Server-side auto-submit: expired drafts are graded even when browser is closed, without duplicates', async () => {
  const { sweepExpiredDrafts } = require('../src/autoSubmit');
  const Database = require('better-sqlite3');
  const examId = 'exam-security-compliance';

  // Register a dedicated candidate
  const email = 'autosubmit.user@cstcloud.cn';
  const reg = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: email,
      confirmUsername: email,
      displayName: '离线自动交卷测试',
      department: '科技云运行与技术发展部',
      password: 'password123',
      confirmPassword: 'password123'
    }
  });
  assert.equal(reg.status, 201);
  const cookie = reg.cookie;
  const userId = reg.data.user.id;

  // 1. Start exam, save 2 correct answers (sec-q1=C, sec-q2=C -> 30 points), then "close browser"
  assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie })).status, 200);
  assert.equal(
    (await reqJson(`/api/exam/exams/${examId}/draft`, {
      method: 'PUT',
      cookie,
      body: { answers: { 'sec-q1': 'C', 'sec-q2': 'C' }, flagged: ['sec-q3'], currentIndex: 2 }
    })).status,
    200
  );

  // Force draft expiry in SQLite (30 seconds ago)
  const db = new Database(path.join(tmpDir, 'exam.db'));
  const pastIso = new Date(Date.now() - 30 * 1000).toISOString();
  db.prepare('UPDATE drafts SET expires_at = ? WHERE user_id = ? AND exam_id = ?').run(pastIso, userId, examId);
  db.close();

  // Trigger server-side sweeper (same function run by background timer)
  const finalized = await sweepExpiredDrafts({ graceMs: 0 });
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].userId, userId);
  assert.equal(finalized[0].score, 30);
  assert.equal(finalized[0].submitReason, 'timeout');

  // Verify candidate history shows the auto-submitted record
  const hist = await reqJson('/api/exam/records', { cookie });
  assert.equal(hist.status, 200);
  assert.equal(hist.data.records.length, 1);
  assert.equal(hist.data.records[0].recordId, finalized[0].recordId);
  assert.equal(hist.data.records[0].score, 30);

  // Late timeout submit from a waking tab must NOT create a duplicate record
  const lateTimeout = await reqJson(`/api/exam/exams/${examId}/submit`, {
    method: 'POST',
    cookie,
    body: { answers: { 'sec-q1': 'C', 'sec-q2': 'C', 'sec-q3': 'B' }, submitReason: 'timeout' }
  });
  assert.equal(lateTimeout.status, 200);
  assert.equal(lateTimeout.data.alreadyAutoSubmitted, true);
  assert.equal(lateTimeout.data.record.recordId, finalized[0].recordId);

  // 2. While retaking an exam (active draft exists), candidate cannot view previous record explanation
  assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie })).status, 200);
  const blockedReview = await reqJson(`/api/exam/records/${finalized[0].recordId}`, { cookie });
  assert.equal(blockedReview.status, 403);
  const histDuringRetake = await reqJson('/api/exam/records', { cookie });
  assert.equal(histDuringRetake.data.records[0].canReview, false);

  // Late PUT /draft after deadline rejects new answers and auto-submits previously saved draft
  assert.equal(
    (await reqJson(`/api/exam/exams/${examId}/draft`, {
      method: 'PUT',
      cookie,
      body: { answers: { 'sec-q1': 'C' }, flagged: [], currentIndex: 1 }
    })).status,
    200
  );
  const db2 = new Database(path.join(tmpDir, 'exam.db'));
  db2.prepare('UPDATE drafts SET expires_at = ? WHERE user_id = ? AND exam_id = ?').run(pastIso, userId, examId);
  db2.close();

  const lateDraft = await reqJson(`/api/exam/exams/${examId}/draft`, {
    method: 'PUT',
    cookie,
    body: { answers: { 'sec-q1': 'C', 'sec-q2': 'C', 'sec-q3': 'B' }, flagged: [], currentIndex: 3 }
  });
  assert.equal(lateDraft.status, 409);
  assert.equal(lateDraft.data.autoSubmitted, true);
  assert.equal(lateDraft.data.record.score, 15);
  assert.equal(lateDraft.data.record.submitReason, 'timeout');

  // Once retake finishes (draft cleared), viewing previous explanation is allowed again
  const allowedReview = await reqJson(`/api/exam/records/${finalized[0].recordId}`, { cookie });
  assert.equal(allowedReview.status, 200);
  const histAfterRetake = await reqJson('/api/exam/records', { cookie });
  assert.equal(histAfterRetake.data.records.every((r) => r.canReview === true), true);

  // 3. Event-driven zero-polling scheduler: no timer when idle, fires once on exact expiry, disarms afterward
  const { startAutoSubmitScheduler, scheduleNextAutoSubmit, hasScheduledTimer } = require('../src/autoSubmit');
  const stopScheduler = startAutoSubmitScheduler({ graceMs: 0 });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hasScheduledTimer(), false, 'No timer should be armed when there are zero active drafts');

    assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie })).status, 200);
    assert.equal(hasScheduledTimer(), true, 'Timer must be armed once an exam draft is created');

    const db3 = new Database(path.join(tmpDir, 'exam.db'));
    db3.prepare('UPDATE drafts SET expires_at = ? WHERE user_id = ? AND exam_id = ?')
      .run(new Date(Date.now() + 80).toISOString(), userId, examId);
    db3.close();
    scheduleNextAutoSubmit();

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hasScheduledTimer(), false, 'Timer must disarm itself after all drafts are settled');
    const histAfterScheduled = await reqJson('/api/exam/records', { cookie });
    assert.equal(histAfterScheduled.data.records.length, 3);
  } finally {
    stopScheduler();
  }
});

test('Admin batch delete: exams, users (with self-admin protection), and records', async () => {
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;
  const adminId = adminLogin.data.user.id;

  // 1. Batch delete exams
  const mkExam = (title) => reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      title,
      durationMinutes: 10,
      passingScore: 10,
      questions: [{ type: 'judge', stem: '测试题', answer: 'A', score: 10 }]
    }
  });
  const e1 = await mkExam('批量删除测试卷1');
  const e2 = await mkExam('批量删除测试卷2');
  assert.equal(e1.status, 201);
  assert.equal(e2.status, 201);

  const delExams = await reqJson('/api/admin/exams/batch-delete', {
    method: 'POST',
    cookie: adminCookie,
    body: { ids: [e1.data.exam.id, e2.data.exam.id] }
  });
  assert.equal(delExams.status, 200);
  assert.equal(delExams.data.deletedCount, 2);
  assert.equal((await reqJson(`/api/admin/exams/${e1.data.exam.id}`, { cookie: adminCookie })).status, 404);

  // 2. Batch delete users (cannot delete currently logged-in admin)
  const u1 = await reqJson('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { username: 'bdel1@cstcloud.cn', displayName: '批删甲', department: '科技云运行与技术发展部', password: 'password123' }
  });
  const u2 = await reqJson('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { username: 'bdel2@cstcloud.cn', displayName: '批删乙', department: '科技云运行与技术发展部', password: 'password123' }
  });
  assert.equal(u1.status, 201);
  assert.equal(u2.status, 201);

  // Have u1 submit an exam record to verify deleting a user cascades their exam records
  const u1Login = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'bdel1@cstcloud.cn', password: 'password123' }
  });
  assert.equal(u1Login.status, 200);
  const u1Submit = await reqJson('/api/exam/exams/exam-security-compliance/submit', {
    method: 'POST',
    cookie: u1Login.cookie,
    body: { answers: { 'sec-q1': 'C' }, flagged: [] }
  });
  assert.equal(u1Submit.status, 201);
  const u1RecId = u1Submit.data.record.recordId;
  assert.equal((await reqJson(`/api/admin/records/${u1RecId}`, { cookie: adminCookie })).status, 200);

  const delSelfOnly = await reqJson('/api/admin/users/batch-delete', {
    method: 'POST',
    cookie: adminCookie,
    body: { ids: [adminId] }
  });
  assert.equal(delSelfOnly.status, 400);

  const delUsers = await reqJson('/api/admin/users/batch-delete', {
    method: 'POST',
    cookie: adminCookie,
    body: { ids: [u1.data.user.id, u2.data.user.id, adminId] }
  });
  assert.equal(delUsers.status, 200);
  assert.equal(delUsers.data.deletedCount, 2);
  assert.equal(delUsers.data.skippedCount, 1);
  // u1's submitted record must be cascade-deleted along with u1
  assert.equal((await reqJson(`/api/admin/records/${u1RecId}`, { cookie: adminCookie })).status, 404);

  // 3. Batch delete records
  const recsBefore = await reqJson('/api/admin/records?page=1&pageSize=2', { cookie: adminCookie });
  assert.equal(recsBefore.status, 200);
  assert.equal(recsBefore.data.records.length, 2);
  const recIds = recsBefore.data.records.map((r) => r.recordId);

  const delRecs = await reqJson('/api/admin/records/batch-delete', {
    method: 'POST',
    cookie: adminCookie,
    body: { ids: recIds }
  });
  assert.equal(delRecs.status, 200);
  assert.equal(delRecs.data.deletedCount, 2);
  assert.equal((await reqJson(`/api/admin/records/${recIds[0]}`, { cookie: adminCookie })).status, 404);
});

test('Exam maxAttempts limit, admin reset attempts, and active draft/timer cleanup without conflict', async () => {
  const { startAutoSubmitScheduler, hasScheduledTimer } = require('../src/autoSubmit');
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  // Create a dedicated exam with maxAttempts = 2
  const examRes = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      title: '限次作答测试卷',
      durationMinutes: 10,
      passingScore: 10,
      maxAttempts: 2,
      questions: [{ id: 'lim-q1', type: 'judge', stem: '测试判断题', answer: 'A', score: 10 }]
    }
  });
  assert.equal(examRes.status, 201);
  const examId = examRes.data.exam.id;
  assert.equal(examRes.data.exam.maxAttempts, 2);

  // Also verify PATCH can update maxAttempts
  const patchLim = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { maxAttempts: 2 }
  });
  assert.equal(patchLim.status, 200);
  assert.equal(patchLim.data.exam.maxAttempts, 2);

  // Register dedicated candidate
  const email = 'limit.user@cstcloud.cn';
  const reg = await reqJson('/api/auth/register', {
    method: 'POST',
    body: {
      username: email,
      confirmUsername: email,
      displayName: '限次考生',
      department: '科技云运行与技术发展部',
      password: 'password123',
      confirmPassword: 'password123'
    }
  });
  assert.equal(reg.status, 201);
  const userCookie = reg.cookie;
  const userId = reg.data.user.id;

  // Attempt 1 & 2 succeed
  for (let i = 1; i <= 2; i++) {
    const st = await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: userCookie });
    assert.equal(st.status, 200);
    const sub = await reqJson(`/api/exam/exams/${examId}/submit`, {
      method: 'POST',
      cookie: userCookie,
      body: { answers: { 'lim-q1': 'B' }, startedAt: st.data.draft.startedAt }
    });
    assert.equal(sub.status, 201);
  }

  // Attempt 3 is blocked (403)
  const blockedStart = await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: userCookie });
  assert.equal(blockedStart.status, 403);
  const blockedSubmit = await reqJson(`/api/exam/exams/${examId}/submit`, {
    method: 'POST',
    cookie: userCookie,
    body: { answers: { 'lim-q1': 'A' } }
  });
  assert.equal(blockedSubmit.status, 403);

  // Admin inspects attempts -> 2/2 used
  const infoBefore = await reqJson(`/api/admin/users/${userId}/attempts`, { cookie: adminCookie });
  assert.equal(infoBefore.status, 200);
  const examInfoBefore = infoBefore.data.exams.find((e) => e.examId === examId);
  assert.equal(examInfoBefore.usedAttempts, 2);
  assert.equal(examInfoBefore.remainingAttempts, 0);

  // Admin resets attempts for this exam -> completely resets user back to unattempted (records cleared)
  const reset1 = await reqJson(`/api/admin/users/${userId}/reset-attempts`, {
    method: 'POST',
    cookie: adminCookie,
    body: { examId }
  });
  assert.equal(reset1.status, 200);
  assert.equal(reset1.data.clearedRecords, 2);
  assert.equal(reset1.data.clearedDrafts, 0);

  const listAfterReset = await reqJson('/api/exam/exams', { cookie: userCookie });
  const card = listAfterReset.data.exams.find((e) => e.id === examId);
  assert.equal(card.usedAttempts, 0);
  assert.equal(card.remainingAttempts, 2);
  assert.equal(card.canStart, true);
  assert.equal(card.attemptCount, 0, 'Reset must completely clear previous records back to unattempted');
  assert.equal(card.bestScore, null);
  assert.equal(card.latestRecordId, null);

  const histAfterReset = await reqJson('/api/exam/records', { cookie: userCookie });
  assert.equal(histAfterReset.data.records.filter((r) => r.examId === examId).length, 0);

  // Mid-exam reset: arm auto-submit scheduler, start exam, then admin resets mid-exam
  const stopScheduler = startAutoSubmitScheduler({ graceMs: 0 });
  try {
    await new Promise((r) => setTimeout(r, 20));
    const stMid = await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: userCookie });
    assert.equal(stMid.status, 200);
    const oldStartedAt = stMid.data.draft.startedAt;
    assert.equal(hasScheduledTimer(), true, 'Active draft should arm the auto-submit timer');

    const saveDraftRes = await reqJson(`/api/exam/exams/${examId}/draft`, {
      method: 'PUT',
      cookie: userCookie,
      body: { answers: { 'lim-q1': 'A' }, flagged: [], currentIndex: 0, startedAt: oldStartedAt }
    });
    assert.equal(saveDraftRes.status, 200);

    // Admin resets while user has an unfinished draft
    const resetMid = await reqJson(`/api/admin/users/${userId}/reset-attempts`, {
      method: 'POST',
      cookie: adminCookie,
      body: { examId }
    });
    assert.equal(resetMid.status, 200);
    assert.equal(resetMid.data.clearedDrafts, 1);
    assert.equal(hasScheduledTimer(), false, 'Auto-submit timer must be disarmed immediately after mid-exam reset');

    // Stale open tab trying to save draft or submit old attempt is rejected cleanly (409 sessionReset)
    const staleDraft = await reqJson(`/api/exam/exams/${examId}/draft`, {
      method: 'PUT',
      cookie: userCookie,
      body: { answers: { 'lim-q1': 'A' }, flagged: [], currentIndex: 0, startedAt: oldStartedAt }
    });
    assert.equal(staleDraft.status, 409);
    assert.equal(staleDraft.data.sessionReset, true);
    assert.equal(hasScheduledTimer(), false, 'Rejected stale draft must NOT recreate draft or re-arm timer');

    const staleTimeout = await reqJson(`/api/exam/exams/${examId}/submit`, {
      method: 'POST',
      cookie: userCookie,
      body: { answers: { 'lim-q1': 'A' }, submitReason: 'timeout', startedAt: oldStartedAt }
    });
    assert.equal(staleTimeout.status, 409);
    assert.equal(staleTimeout.data.sessionReset, true);

    // Candidate starts fresh and submits cleanly (consuming 1 of 2 reset attempts)
    const freshStart = await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: userCookie });
    assert.equal(freshStart.status, 200);
    const freshSubmit = await reqJson(`/api/exam/exams/${examId}/submit`, {
      method: 'POST',
      cookie: userCookie,
      body: { answers: { 'lim-q1': 'A' }, startedAt: freshStart.data.draft.startedAt }
    });
    assert.equal(freshSubmit.status, 201);
    assert.equal(freshSubmit.data.record.score, 10);

    const listFinal = await reqJson('/api/exam/exams', { cookie: userCookie });
    const cardFinal = listFinal.data.exams.find((e) => e.id === examId);
    assert.equal(cardFinal.usedAttempts, 1);
    assert.equal(cardFinal.remainingAttempts, 1);
  } finally {
    stopScheduler();
  }
});

test('Scheduled exam publishing and candidate visibility enforcement across list, start, draft, and submit', async () => {
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  const aliceLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: '123456' }
  });
  assert.equal(aliceLogin.status, 200);
  const aliceCookie = aliceLogin.cookie;

  // 1. Upload exam scheduled 1 hour in the future
  const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const up = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      title: '定时发布测试卷',
      durationMinutes: 15,
      passingScore: 10,
      enabled: true,
      publishAt: futureIso,
      questions: [{ id: 'sched-q1', type: 'judge', stem: '定时发布题', answer: 'A', score: 10 }]
    }
  });
  assert.equal(up.status, 201);
  const examId = up.data.exam.id;

  // Admin list sees publishStatus = 'scheduled'
  const adminList1 = await reqJson('/api/admin/exams', { cookie: adminCookie });
  const adminItem1 = adminList1.data.exams.find((e) => e.id === examId);
  assert.equal(adminItem1.publishStatus, 'scheduled');
  assert.equal(adminItem1.publishAt, futureIso);

  // Candidate CANNOT see it in list, CANNOT start, CANNOT direct-submit
  const candList1 = await reqJson('/api/exam/exams', { cookie: aliceCookie });
  assert.equal(candList1.data.exams.some((e) => e.id === examId), false);
  assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: aliceCookie })).status, 403);
  assert.equal(
    (await reqJson(`/api/exam/exams/${examId}/submit`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { answers: { 'sched-q1': 'A' } }
    })).status,
    403
  );

  // Invalid publishAt rejected with 400
  const badPatch = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { publishAt: 'not-a-date' }
  });
  assert.equal(badPatch.status, 400);

  // 2. Once publishAt is in the past, exam automatically becomes visible & playable
  const pastIso = new Date(Date.now() - 60 * 1000).toISOString();
  const patchPast = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { enabled: true, publishAt: pastIso }
  });
  assert.equal(patchPast.status, 200);
  assert.equal(patchPast.data.exam.publishStatus, 'published');

  const candList2 = await reqJson('/api/exam/exams', { cookie: aliceCookie });
  assert.equal(candList2.data.exams.some((e) => e.id === examId), true);
  const st = await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: aliceCookie });
  assert.equal(st.status, 200);
  const sub = await reqJson(`/api/exam/exams/${examId}/submit`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { answers: { 'sched-q1': 'A' }, startedAt: st.data.draft.startedAt }
  });
  assert.equal(sub.status, 201);

  // 3. Disabling exam (enabled=false) overrides publishAt and hides + blocks candidate access
  const patchDisabled = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { enabled: false }
  });
  assert.equal(patchDisabled.status, 200);
  assert.equal(patchDisabled.data.exam.publishStatus, 'disabled');

  const candList3 = await reqJson('/api/exam/exams', { cookie: aliceCookie });
  assert.equal(candList3.data.exams.some((e) => e.id === examId), false);
  assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: aliceCookie })).status, 404);
  assert.equal(
    (await reqJson(`/api/exam/exams/${examId}/submit`, {
      method: 'POST',
      cookie: aliceCookie,
      body: { answers: { 'sched-q1': 'A' } }
    })).status,
    403
  );

  // 4. Switching back to immediate publish (enabled=true, publishAt=null) makes it visible again
  const patchImmediate = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { enabled: true, publishAt: null }
  });
  assert.equal(patchImmediate.status, 200);
  assert.equal(patchImmediate.data.exam.publishStatus, 'published');
  assert.equal(patchImmediate.data.exam.publishAt, null);
  const candList4 = await reqJson('/api/exam/exams', { cookie: aliceCookie });
  assert.equal(candList4.data.exams.some((e) => e.id === examId), true);
});

test('Online time calibration (Suning format): parses UTC+8 accurately and calibrates scheduled visibility', async () => {
  const {
    parseSuningTimeMs,
    syncTimeNow,
    getTimeSyncStatus,
    resetTimeSync,
    formatBeijingDateTime,
    formatBeijingDate
  } = require('../src/timeSync');

  // 0. Beijing UTC+8 formatting is independent of host/container timezone (works in UTC Docker containers)
  assert.equal(formatBeijingDateTime('2026-12-30T03:20:05.000Z'), '2026-12-30 11:20:05');
  assert.equal(formatBeijingDate('2026-12-29T18:30:00.000Z'), '2026-12-30');

  // 1. Exact UTC+8 parsing of Suning API format
  const parsed = parseSuningTimeMs('{"sysTime2":"2026-12-30 10:22:35","sysTime1":"20261230102235"}');
  assert.ok(parsed);
  assert.equal(parsed.ms, Date.parse('2026-12-30T10:22:35+08:00'));

  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  const adminCookie = adminLogin.cookie;
  const aliceLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: '123456' }
  });
  const aliceCookie = aliceLogin.cookie;

  // Admin time status & manual sync endpoints work cleanly
  const timeRes = await reqJson('/api/admin/time', { cookie: adminCookie });
  assert.equal(timeRes.status, 200);
  assert.equal(typeof timeRes.data.serverNowMs, 'number');
  const syncEndpoint = await reqJson('/api/admin/time/sync', { method: 'POST', cookie: adminCookie });
  assert.equal(syncEndpoint.status, 200);

  // 2. Upload exam scheduled +1h in the future (relative to local machine clock)
  const plus1h = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const up = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      title: '在线校时触发卷',
      durationMinutes: 10,
      passingScore: 10,
      enabled: true,
      publishAt: plus1h,
      questions: [{ id: 'ts-q1', type: 'judge', stem: '校时题', answer: 'A', score: 10 }]
    }
  });
  assert.equal(up.status, 201);
  const examId = up.data.exam.id;

  // Hidden before calibration
  assert.equal((await reqJson('/api/exam/exams', { cookie: aliceCookie })).data.exams.some((e) => e.id === examId), false);

  // Spin up a local mock server mimicking http://quan.suning.com/getSysTime.do shifted +2h ahead of local clock
  const mockServer = http.createServer((req, res) => {
    const bj = new Date(Date.now() + 2 * 60 * 60 * 1000 + 8 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const sysTime2 = `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}`;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ sysTime2, sysTime1: sysTime2.replace(/[- :]/g, '') }));
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}/getSysTime.do`;

  try {
    const st = await syncTimeNow({ url: mockUrl, timeoutMs: 2000 });
    assert.equal(st.synced, true);
    assert.ok(st.offsetMs > 1.9 * 60 * 60 * 1000 && st.offsetMs < 2.1 * 60 * 60 * 1000);

    // Calibrated time is now +2h, past the +1h publishAt -> exam immediately becomes visible!
    assert.equal((await reqJson('/api/exam/exams', { cookie: aliceCookie })).data.exams.some((e) => e.id === examId), true);
  } finally {
    resetTimeSync();
    await new Promise((resolve) => mockServer.close(resolve));
  }
  assert.equal(getTimeSyncStatus().offsetMs, 0);
});

test('Exam open deadline (closeAt): visible after deadline with unattempted state, blocks start/submit, caps draft expiresAt', async () => {
  const adminLogin = await reqJson('/api/admin/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.cookie;

  const bobLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'bob', password: '123456' }
  });
  assert.equal(bobLogin.status, 200);
  const bobCookie = bobLogin.cookie;

  // 1. Upload with closeAt <= publishAt is rejected with 400
  const tPub = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const tCloseBefore = new Date(Date.now() + 1 * 60 * 60 * 1000).toISOString();
  const badUpload = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      title: '非法截止卷',
      durationMinutes: 30,
      passingScore: 10,
      publishAt: tPub,
      closeAt: tCloseBefore,
      questions: [{ id: 'dl-bad', type: 'judge', stem: '测试', answer: 'A', score: 10 }]
    }
  });
  assert.equal(badUpload.status, 400);

  // 2. Upload exam with closeAt 5 minutes in the future while durationMinutes=30 -> draft expiresAt must be capped at closeAt
  const soonCloseIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const up = await reqJson('/api/admin/exams/upload', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      title: '开放截止时间测试卷',
      durationMinutes: 30,
      passingScore: 10,
      enabled: true,
      closeAt: soonCloseIso,
      questions: [{ id: 'dl-q1', type: 'judge', stem: '截止测试题', answer: 'A', score: 10 }]
    }
  });
  assert.equal(up.status, 201);
  const examId = up.data.exam.id;

  const aliceLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'alice', password: '123456' }
  });
  const aliceCookie = aliceLogin.cookie;

  // Alice starts before closeAt: draft expiresAt is capped to <= closeAt
  const stAlice = await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: aliceCookie });
  assert.equal(stAlice.status, 200);
  assert.ok(new Date(stAlice.data.draft.expiresAt).getTime() <= new Date(soonCloseIso).getTime() + 50);

  // Alice submits before closeAt
  const subAlice = await reqJson(`/api/exam/exams/${examId}/submit`, {
    method: 'POST',
    cookie: aliceCookie,
    body: { answers: { 'dl-q1': 'A' }, startedAt: stAlice.data.draft.startedAt }
  });
  assert.equal(subAlice.status, 201);

  // 3. Move closeAt into the past -> Bob (unattempted) STILL sees exam in lobby with isClosed=true, canStart=false, attemptCount=0
  const pastCloseIso = new Date(Date.now() - 60 * 1000).toISOString();
  const patchClosed = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { closeAt: pastCloseIso }
  });
  assert.equal(patchClosed.status, 200);
  assert.equal(patchClosed.data.exam.publishStatus, 'closed');
  assert.equal(patchClosed.data.exam.isClosed, true);

  const adminExams = await reqJson('/api/admin/exams', { cookie: adminCookie });
  const adminEntry = adminExams.data.exams.find((e) => e.id === examId);
  assert.equal(adminEntry.publishStatus, 'closed');
  assert.equal(adminEntry.closeAt, pastCloseIso);

  const bobList = await reqJson('/api/exam/exams', { cookie: bobCookie });
  const bobEntry = bobList.data.exams.find((e) => e.id === examId);
  assert.ok(bobEntry, 'closed exam must still appear in candidate lobby');
  assert.equal(bobEntry.isClosed, true);
  assert.equal(bobEntry.canStart, false);
  assert.equal(bobEntry.attemptCount, 0);
  assert.equal(bobEntry.latestRecordId, null);

  // Bob is blocked from starting or directly submitting
  assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: bobCookie })).status, 403);
  assert.equal(
    (await reqJson(`/api/exam/exams/${examId}/submit`, {
      method: 'POST',
      cookie: bobCookie,
      body: { answers: { 'dl-q1': 'A' } }
    })).status,
    403
  );

  // Alice (who already submitted) cannot start a retake after closeAt, but can still view her record
  const aliceList = await reqJson('/api/exam/exams', { cookie: aliceCookie });
  const aliceEntry = aliceList.data.exams.find((e) => e.id === examId);
  assert.equal(aliceEntry.isClosed, true);
  assert.equal(aliceEntry.canStart, false);
  assert.equal(aliceEntry.attemptCount, 1);
  assert.ok(aliceEntry.latestRecordId);
  assert.equal((await reqJson(`/api/exam/records/${aliceEntry.latestRecordId}`, { cookie: aliceCookie })).status, 200);

  // 4. Clearing closeAt re-opens the exam for Bob
  const patchOpen = await reqJson(`/api/admin/exams/${examId}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { closeAt: null }
  });
  assert.equal(patchOpen.status, 200);
  assert.equal(patchOpen.data.exam.publishStatus, 'published');
  assert.equal(patchOpen.data.exam.closeAt, null);

  const bobList2 = await reqJson('/api/exam/exams', { cookie: bobCookie });
  const bobEntry2 = bobList2.data.exams.find((e) => e.id === examId);
  assert.equal(bobEntry2.isClosed, false);
  assert.equal(bobEntry2.canStart, true);
  assert.equal((await reqJson(`/api/exam/exams/${examId}/start`, { method: 'POST', cookie: bobCookie })).status, 200);
});
