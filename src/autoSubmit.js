const crypto = require('crypto');
const { AUTO_SUBMIT_INTERVAL_MS, AUTO_SUBMIT_GRACE_MS } = require('./config');
const {
  findUserById,
  findExamById,
  listUserRecords,
  saveDraft,
  claimExpiredDrafts,
  saveRecordToDisk
} = require('./storage');
const { gradeSubmission } = require('./grader');

async function buildAndSaveSubmission({ user, exam, draft, answers, flagged, submitReason = 'manual', startedAtOverride }) {
  const nowMs = Date.now();
  const submittedAt = new Date(nowMs).toISOString();
  const startedAt = draft?.startedAt || startedAtOverride || submittedAt;
  const startedMs = new Date(startedAt).getTime();
  const maxDurationSec = exam.durationMinutes * 60;
  let durationSeconds = Number.isFinite(startedMs)
    ? Math.max(1, Math.round((nowMs - startedMs) / 1000))
    : 0;
  durationSeconds = submitReason === 'timeout'
    ? Math.min(durationSeconds, maxDurationSec)
    : Math.min(durationSeconds, maxDurationSec + 30);

  const normalizedAnswers = (answers && typeof answers === 'object' && !Array.isArray(answers))
    ? answers
    : (draft?.answers || {});
  const normalizedFlagged = Array.isArray(flagged)
    ? flagged
    : (Array.isArray(draft?.flagged) ? draft.flagged : []);

  const graded = gradeSubmission(exam, normalizedAnswers, normalizedFlagged);
  const recordId = `rec_${nowMs.toString(36)}_${crypto.randomUUID().slice(0, 6)}`;

  const recordPayload = {
    recordId,
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    department: user.department,
    examId: exam.id,
    examTitle: exam.title,
    startedAt,
    submittedAt,
    durationSeconds,
    submitReason,
    ...graded,
    answers: normalizedAnswers,
    flagged: normalizedFlagged
  };

  const { record: persisted } = await saveRecordToDisk(recordPayload);
  return persisted;
}

async function finalizeExpiredDraft(draft) {
  const user = findUserById(draft.userId);
  const exam = findExamById(draft.examId);
  if (!user || !exam) return null;

  if (!exam.allowRetake) {
    const existing = listUserRecords(user.id).filter((r) => r.examId === exam.id);
    if (existing.length > 0) return null;
  }

  try {
    const record = await buildAndSaveSubmission({
      user,
      exam,
      draft,
      answers: draft.answers || {},
      flagged: draft.flagged || [],
      submitReason: 'timeout'
    });
    return record;
  } catch (err) {
    // Restore the draft so candidate answers are never lost if disk/db write transiently fails
    try {
      saveDraft(draft.userId, draft.examId, draft);
    } catch {}
    throw err;
  }
}

let sweepingAll = false;

async function sweepExpiredDrafts({ graceMs = AUTO_SUBMIT_GRACE_MS, userId = null } = {}) {
  if (!userId && sweepingAll) return [];
  if (!userId) sweepingAll = true;
  try {
    const cutoffIso = new Date(Date.now() - Math.max(0, graceMs)).toISOString();
    const expired = claimExpiredDrafts(cutoffIso, userId);
    if (expired.length === 0) return [];

    const results = [];
    for (const draft of expired) {
      try {
        const record = await finalizeExpiredDraft(draft);
        if (record) results.push(record);
      } catch (err) {
        console.error(`[auto-submit] failed for user=${draft.userId} exam=${draft.examId}:`, err.message);
      }
    }
    if (results.length > 0) {
      console.log(`[auto-submit] finalized ${results.length} expired exam draft(s)`);
    }
    return results;
  } finally {
    if (!userId) sweepingAll = false;
  }
}

function startAutoSubmitScheduler() {
  // Run once on boot to settle drafts that expired while the server was stopped
  sweepExpiredDrafts({ graceMs: 0 }).catch((err) => {
    console.error('[auto-submit] startup sweep error:', err.message);
  });

  const timer = setInterval(() => {
    sweepExpiredDrafts().catch((err) => {
      console.error('[auto-submit] sweep error:', err.message);
    });
  }, AUTO_SUBMIT_INTERVAL_MS);
  timer.unref();

  return () => clearInterval(timer);
}

module.exports = {
  buildAndSaveSubmission,
  finalizeExpiredDraft,
  sweepExpiredDrafts,
  startAutoSubmitScheduler
};
