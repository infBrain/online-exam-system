const express = require('express');
const { requireCandidate } = require('../auth');
const {
  loadExamSummaries,
  findExamById,
  loadDraft,
  saveDraft,
  deleteDraft,
  claimDraft,
  findRecentTimeoutRecord,
  listUserDraftExamIds,
  getUserExamResetAt,
  listUserExamResets,
  listUserRecords,
  findRecordById
} = require('../storage');
const { stripExamForCandidate, isExamVisibleToCandidate, isExamClosed } = require('../grader');
const { getNowMs } = require('../timeSync');
const {
  buildAndSaveSubmission,
  finalizeExpiredDraft,
  sweepExpiredDrafts,
  scheduleNextAutoSubmit
} = require('../autoSubmit');

const router = express.Router();

router.use('/api/exam', requireCandidate);

function countUsedAttempts(examRecords, resetAt) {
  if (!resetAt) return examRecords.length;
  return examRecords.filter((r) => r.submittedAt > resetAt).length;
}

// List available exams with current user's status
router.get('/api/exam/exams', async (req, res) => {
  await sweepExpiredDrafts({ graceMs: 0, userId: req.user.id });

  const exams = loadExamSummaries({ visibleOnly: true });
  const myRecords = listUserRecords(req.user.id);
  const draftExamIds = new Set(listUserDraftExamIds(req.user.id));
  const resetMap = listUserExamResets(req.user.id);
  const nowMs = getNowMs();

  const list = exams.map((exam) => {
    const attempts = myRecords.filter((r) => r.examId === exam.id);
    const hasDraft = draftExamIds.has(exam.id);
    const resetAt = resetMap.get(exam.id) || null;
    const maxAttempts = Number(exam.maxAttempts) || 0;
    const usedAttempts = countUsedAttempts(attempts, resetAt);
    const remainingAttempts = maxAttempts > 0 ? Math.max(0, maxAttempts - usedAttempts) : null;
    const closed = isExamClosed(exam, nowMs);
    const canStart = !closed && (hasDraft || maxAttempts === 0 || usedAttempts < maxAttempts);
    const latest = attempts[0] || null;
    const bestScore = attempts.length > 0
      ? Math.max(...attempts.map((a) => a.score))
      : null;
    const everPassed = attempts.some((a) => a.passed);

    return {
      id: exam.id,
      title: exam.title,
      description: exam.description,
      durationMinutes: exam.durationMinutes,
      totalScore: exam.totalScore,
      passingScore: exam.passingScore,
      maxAttempts,
      allowRetake: maxAttempts !== 1,
      usedAttempts,
      remainingAttempts,
      closeAt: exam.closeAt || null,
      isClosed: closed,
      canStart,
      questionCount: exam.questionCount,
      hasDraft,
      attemptCount: attempts.length,
      latestRecordId: latest ? latest.recordId : null,
      latestScore: latest ? latest.score : null,
      latestPassed: latest ? latest.passed : null,
      bestScore,
      everPassed
    };
  });

  return res.json({ exams: list });
});

// Start or resume an exam (answers/explanations strictly stripped)
router.post('/api/exam/exams/:examId/start', async (req, res) => {
  const exam = findExamById(req.params.examId);
  if (!exam || !exam.enabled) {
    return res.status(404).json({ error: '试卷不存在或已下线' });
  }
  const nowMs = getNowMs();
  if (!isExamVisibleToCandidate(exam, nowMs)) {
    return res.status(403).json({ error: '该试卷尚未到发布时间，请稍后再来作答' });
  }

  const closed = isExamClosed(exam, nowMs);
  let draft = loadDraft(req.user.id, exam.id);

  // If the candidate has an already-expired draft (or exam has passed closeAt), finalize it immediately on the server
  const draftExpired = Boolean(draft && draft.expiresAt && new Date(draft.expiresAt).getTime() <= nowMs);
  if (draft && (draftExpired || closed)) {
    const claimed = claimDraft(req.user.id, exam.id);
    if (claimed) {
      try {
        const record = await finalizeExpiredDraft(claimed);
        if (record) {
          return res.json({ autoSubmitted: true, record });
        }
      } catch (err) {
        console.error('[start] failed to auto-submit expired draft:', err);
        return res.status(500).json({ error: '超时自动交卷失败，请重试' });
      }
    }
    draft = null;
  }

  if (closed) {
    return res.status(403).json({ error: '该试卷已过开放截止时间，无法继续作答' });
  }

  const myAttempts = listUserRecords(req.user.id).filter((r) => r.examId === exam.id);
  const resetAt = getUserExamResetAt(req.user.id, exam.id);
  const maxAttempts = Number(exam.maxAttempts) || 0;
  const usedAttempts = countUsedAttempts(myAttempts, resetAt);
  const forceNew = Boolean(req.body?.restart);

  if (!draft && maxAttempts > 0 && usedAttempts >= maxAttempts) {
    return res.status(403).json({ error: `该试卷最多允许作答 ${maxAttempts} 次，已达上限` });
  }

  if (forceNew && draft) {
    if (maxAttempts > 0 && usedAttempts >= maxAttempts) {
      return res.status(403).json({ error: `该试卷最多允许作答 ${maxAttempts} 次，已达上限` });
    }
    deleteDraft(req.user.id, exam.id);
    draft = null;
  }

  if (!draft) {
    const durationMs = exam.durationMinutes * 60 * 1000;
    let expiresAtMs = nowMs + durationMs;
    if (exam.closeAt) {
      const closeMs = new Date(exam.closeAt).getTime();
      if (Number.isFinite(closeMs) && closeMs < expiresAtMs) {
        expiresAtMs = closeMs;
      }
    }
    draft = {
      userId: req.user.id,
      examId: exam.id,
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      answers: {},
      flagged: [],
      currentIndex: 0,
      updatedAt: new Date(nowMs).toISOString()
    };
    saveDraft(req.user.id, exam.id, draft);
    scheduleNextAutoSubmit();
  }

  return res.json({
    exam: stripExamForCandidate(exam),
    draft: {
      startedAt: draft.startedAt,
      expiresAt: draft.expiresAt,
      answers: draft.answers || {},
      flagged: Array.isArray(draft.flagged) ? draft.flagged : [],
      currentIndex: Number(draft.currentIndex) || 0
    },
    serverNow: new Date(nowMs).toISOString()
  });
});

// Save in-progress draft answers, flags, and current question index
router.put('/api/exam/exams/:examId/draft', async (req, res) => {
  const exam = findExamById(req.params.examId);
  if (!exam || !exam.enabled) {
    return res.status(404).json({ error: '试卷不存在或已下线' });
  }
  const nowMs = getNowMs();
  if (!isExamVisibleToCandidate(exam, nowMs)) {
    return res.status(403).json({ error: '该试卷尚未到发布时间' });
  }

  let draft = loadDraft(req.user.id, exam.id);

  // Reject late draft writes after deadline or exam closeAt (+3s network tolerance) and finalize saved draft
  const draftExpired = Boolean(draft && draft.expiresAt && new Date(draft.expiresAt).getTime() + 3000 < nowMs);
  const closedPastGrace = Boolean(exam.closeAt && new Date(exam.closeAt).getTime() + 3000 < nowMs);
  if (draft && (draftExpired || closedPastGrace)) {
    const claimed = claimDraft(req.user.id, exam.id);
    let record = null;
    if (claimed) {
      try {
        record = await finalizeExpiredDraft(claimed);
      } catch (err) {
        console.error('[draft] failed to finalize expired draft:', err);
      }
    } else {
      const sinceIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
      record = findRecentTimeoutRecord(req.user.id, exam.id, sinceIso);
    }
    return res.status(409).json({
      error: '考试时间已到，系统已按已作答内容自动交卷',
      autoSubmitted: true,
      record
    });
  }

  // If no active draft exists (e.g., cleared by admin attempt reset or already submitted), reject stale tab save
  if (!draft) {
    return res.status(409).json({
      error: '当前答题会话已被管理员重置或已交卷，请返回考试大厅重新开始',
      sessionReset: true
    });
  }
  if (req.body?.startedAt && draft.startedAt && String(req.body.startedAt) !== draft.startedAt) {
    return res.status(409).json({
      error: '检测到旧的答题会话，请返回考试大厅刷新后继续',
      sessionReset: true
    });
  }

  if (req.body?.answers && typeof req.body.answers === 'object' && !Array.isArray(req.body.answers)) {
    draft.answers = req.body.answers;
  }
  if (Array.isArray(req.body?.flagged)) {
    const validIds = new Set(exam.questions.map((q) => q.id));
    draft.flagged = [...new Set(req.body.flagged.filter((id) => validIds.has(id)))];
  }
  if (req.body?.currentIndex !== undefined) {
    const idx = Number(req.body.currentIndex);
    if (Number.isInteger(idx) && idx >= 0 && idx < exam.questions.length) {
      draft.currentIndex = idx;
    }
  }
  draft.updatedAt = new Date(nowMs).toISOString();
  saveDraft(req.user.id, exam.id, draft);

  return res.json({ ok: true, updatedAt: draft.updatedAt });
});

// Submit exam, grade, and persist record
router.post('/api/exam/exams/:examId/submit', async (req, res) => {
  const exam = findExamById(req.params.examId);
  if (!exam) {
    return res.status(404).json({ error: '试卷不存在' });
  }

  const submitReason = req.body?.submitReason === 'timeout' ? 'timeout' : 'manual';
  const resetAt = getUserExamResetAt(req.user.id, exam.id);
  const clientStartedAt = req.body?.startedAt ? String(req.body.startedAt) : null;

  // Guard against a stale open browser tab submitting an attempt that started BEFORE an admin reset
  if (clientStartedAt && resetAt && clientStartedAt <= resetAt) {
    return res.status(409).json({
      error: '本次答题已被管理员重置，旧进度已作废，请返回考试大厅重新开始',
      sessionReset: true
    });
  }

  const claimedDraft = claimDraft(req.user.id, exam.id);

  // Prevent submitting directly to an unpublished or not-yet-published exam without an active draft
  if (!claimedDraft && !isExamVisibleToCandidate(exam)) {
    return res.status(403).json({ error: '该试卷未发布或尚未到发布时间，无法交卷' });
  }

  // If no draft was found on a timeout submit: either already auto-submitted OR cleared by admin reset
  if (!claimedDraft && submitReason === 'timeout') {
    const sinceIso = new Date(getNowMs() - 10 * 60 * 1000).toISOString();
    const existing = findRecentTimeoutRecord(req.user.id, exam.id, sinceIso);
    if (existing && (!resetAt || existing.submittedAt > resetAt)) {
      return res.status(200).json({ record: existing, alreadyAutoSubmitted: true });
    }
    if (resetAt) {
      return res.status(409).json({
        error: '本次答题已被管理员重置，旧倒计时已作废，请返回考试大厅重新开始',
        sessionReset: true
      });
    }
  }

  // Block direct submission without an active draft after exam open deadline
  if (!claimedDraft && isExamClosed(exam)) {
    return res.status(403).json({ error: '该试卷已过开放截止时间，无法交卷' });
  }

  const myAttempts = listUserRecords(req.user.id).filter((r) => r.examId === exam.id);
  const maxAttempts = Number(exam.maxAttempts) || 0;
  const usedAttempts = countUsedAttempts(myAttempts, resetAt);
  if (maxAttempts > 0 && usedAttempts >= maxAttempts) {
    return res.status(403).json({ error: `该试卷最多允许作答 ${maxAttempts} 次，已达上限` });
  }

  try {
    const persisted = await buildAndSaveSubmission({
      user: req.user,
      exam,
      draft: claimedDraft,
      answers: req.body?.answers,
      flagged: req.body?.flagged,
      submitReason,
      startedAtOverride: req.body?.startedAt
    });
    if (claimedDraft) scheduleNextAutoSubmit();
    return res.status(201).json({ record: persisted });
  } catch (err) {
    if (claimedDraft) {
      try {
        saveDraft(req.user.id, exam.id, claimedDraft);
      } catch {}
    }
    console.error('[submit] failed to persist record:', err);
    return res.status(500).json({ error: '保存答题记录失败，请重试' });
  }
});

// List only the authenticated candidate's own records
router.get('/api/exam/records', async (req, res) => {
  await sweepExpiredDrafts({ graceMs: 0, userId: req.user.id });

  const activeDraftExamIds = new Set(listUserDraftExamIds(req.user.id));
  const records = listUserRecords(req.user.id).map((r) => ({
    recordId: r.recordId,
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
    canReview: !activeDraftExamIds.has(r.examId)
  }));
  return res.json({ records });
});

// Retrieve a single record (strictly enforcing user ownership & blocking review during active retake)
router.get('/api/exam/records/:recordId', async (req, res) => {
  await sweepExpiredDrafts({ graceMs: 0, userId: req.user.id });

  const record = findRecordById(req.params.recordId);
  if (!record) {
    return res.status(404).json({ error: '答题记录不存在' });
  }
  if (record.userId !== req.user.id) {
    return res.status(403).json({ error: '无权查看其他考生的答题记录' });
  }
  if (loadDraft(req.user.id, record.examId)) {
    return res.status(403).json({ error: '该试卷正在作答中，交卷前暂不可查看解析' });
  }
  return res.json({ record });
});

module.exports = router;
