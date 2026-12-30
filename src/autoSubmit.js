const crypto = require('crypto');
const { AUTO_SUBMIT_GRACE_MS } = require('./config');
const { getNowMs } = require('./timeSync');
const {
  findUserById,
  findExamById,
  listUserRecords,
  getUserExamResetAt,
  saveDraft,
  getEarliestDraftExpiry,
  claimExpiredDrafts,
  saveRecord
} = require('./storage');
const { gradeSubmission } = require('./grader');

const MAX_TIMEOUT_MS = 2_147_483_647; // 32-bit signed int max (~24.8 days)

async function buildAndSaveSubmission({ user, exam, draft, answers, flagged, submitReason = 'manual', startedAtOverride }) {
  const nowMs = getNowMs();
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

  return saveRecord(recordPayload);
}

async function finalizeExpiredDraft(draft) {
  const user = findUserById(draft.userId);
  const exam = findExamById(draft.examId);
  if (!user || !exam) return null;

  const maxAttempts = Number(exam.maxAttempts) || 0;
  if (maxAttempts > 0) {
    const resetAt = getUserExamResetAt(user.id, exam.id);
    const usedAttempts = listUserRecords(user.id).filter(
      (r) => r.examId === exam.id && (!resetAt || r.submittedAt > resetAt)
    ).length;
    if (usedAttempts >= maxAttempts) return null;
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
let schedulerActive = false;
let nextTimer = null;
let scheduledGraceMs = AUTO_SUBMIT_GRACE_MS;

function clearScheduledTimer() {
  if (nextTimer) {
    clearTimeout(nextTimer);
    nextTimer = null;
  }
}

// Event-driven exact-deadline scheduler: zero polling when no active exam drafts exist
function scheduleNextAutoSubmit() {
  clearScheduledTimer();
  if (!schedulerActive) return false;

  const earliestIso = getEarliestDraftExpiry();
  if (!earliestIso) return false;

  const targetMs = new Date(earliestIso).getTime() + Math.max(0, scheduledGraceMs);
  const delayMs = Number.isFinite(targetMs)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(0, targetMs - getNowMs()))
    : 0;

  nextTimer = setTimeout(async () => {
    nextTimer = null;
    try {
      await sweepExpiredDrafts({ graceMs: scheduledGraceMs });
    } catch (err) {
      console.error('[auto-submit] scheduled sweep error:', err.message);
    } finally {
      scheduleNextAutoSubmit();
    }
  }, delayMs);
  nextTimer.unref();
  return true;
}

function hasScheduledTimer() {
  return nextTimer !== null;
}

async function sweepExpiredDrafts({ graceMs = AUTO_SUBMIT_GRACE_MS, userId = null } = {}) {
  if (!userId && sweepingAll) return [];
  if (!userId) sweepingAll = true;
  try {
    const cutoffIso = new Date(getNowMs() - Math.max(0, graceMs)).toISOString();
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
    if (schedulerActive) scheduleNextAutoSubmit();
  }
}

function startAutoSubmitScheduler({ graceMs = AUTO_SUBMIT_GRACE_MS } = {}) {
  scheduledGraceMs = graceMs;
  schedulerActive = true;

  // Settle any drafts that expired while the server was stopped, then arm a single timer only if drafts remain
  sweepExpiredDrafts({ graceMs: 0 })
    .catch((err) => {
      console.error('[auto-submit] startup sweep error:', err.message);
    })
    .finally(() => {
      if (schedulerActive) scheduleNextAutoSubmit();
    });

  return () => {
    schedulerActive = false;
    clearScheduledTimer();
  };
}

module.exports = {
  buildAndSaveSubmission,
  finalizeExpiredDraft,
  sweepExpiredDrafts,
  scheduleNextAutoSubmit,
  hasScheduledTimer,
  startAutoSubmitScheduler
};
