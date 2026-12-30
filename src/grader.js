const crypto = require('crypto');
const { getNowMs } = require('./timeSync');

const ALLOWED_TYPES = new Set(['single', 'multiple', 'judge']);

function normalizeJudgeAnswer(raw) {
  if (raw === true) return 'A';
  if (raw === false) return 'B';
  const s = String(raw || '').trim().toUpperCase();
  if (['A', 'TRUE', 'T', 'YES', 'Y', '1', '正确', '对', '是'].includes(s)) return 'A';
  if (['B', 'FALSE', 'F', 'NO', 'N', '0', '错误', '错', '否'].includes(s)) return 'B';
  return '';
}

function normalizeOptions(rawOptions, type, qNum) {
  if (type === 'judge' && (!Array.isArray(rawOptions) || rawOptions.length === 0)) {
    return [
      { key: 'A', text: '正确' },
      { key: 'B', text: '错误' }
    ];
  }

  if (!Array.isArray(rawOptions) || rawOptions.length < 2) {
    throw new Error(`第 ${qNum} 题的 options 至少需要包含 2 个选项`);
  }

  const normalized = [];
  const seenKeys = new Set();

  for (let i = 0; i < rawOptions.length; i++) {
    const item = rawOptions[i];
    const defaultKey = String.fromCharCode(65 + i);
    let key = defaultKey;
    let text = '';

    if (typeof item === 'string') {
      text = item.trim();
    } else if (item && typeof item === 'object') {
      key = String(item.key || item.label || defaultKey).trim().toUpperCase();
      text = String(item.text ?? item.value ?? item.content ?? '').trim();
    } else {
      throw new Error(`第 ${qNum} 题第 ${i + 1} 个选项格式无效`);
    }

    if (!text) {
      throw new Error(`第 ${qNum} 题选项 ${key} 内容不能为空`);
    }
    if (seenKeys.has(key)) {
      throw new Error(`第 ${qNum} 题存在重复的选项编号: ${key}`);
    }
    seenKeys.add(key);
    normalized.push({ key, text });
  }

  return normalized;
}

function validateAndNormalizeExamPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('试卷 JSON 顶层必须是一个对象');
  }

  const title = String(payload.title || '').trim();
  if (!title) {
    throw new Error('缺少有效的试卷标题 title');
  }

  const description = String(payload.description || '').trim();
  const durationMinutes = Number(payload.durationMinutes ?? 30);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 300) {
    throw new Error('durationMinutes 必须是 1 到 300 之间的数字');
  }

  let maxAttempts = 0;
  if (payload.maxAttempts !== undefined && payload.maxAttempts !== null && payload.maxAttempts !== '') {
    const m = Number(payload.maxAttempts);
    if (!Number.isFinite(m) || m < 0 || m > 999) {
      throw new Error('maxAttempts 必须是 0 到 999 之间的整数（0 表示不限次数）');
    }
    maxAttempts = Math.round(m);
  } else if (payload.allowRetake !== undefined) {
    maxAttempts = Boolean(payload.allowRetake) ? 0 : 1;
  }
  const allowRetake = maxAttempts !== 1;
  const enabled = payload.enabled !== undefined ? Boolean(payload.enabled) : true;

  let publishAt = null;
  if (payload.publishAt !== undefined && payload.publishAt !== null && String(payload.publishAt).trim() !== '') {
    const parsedPub = new Date(payload.publishAt);
    if (Number.isNaN(parsedPub.getTime())) {
      throw new Error('publishAt 必须是有效的日期时间格式（例如：2026-12-30T14:00:00+08:00）');
    }
    publishAt = parsedPub.toISOString();
  }

  let closeAt = null;
  if (payload.closeAt !== undefined && payload.closeAt !== null && String(payload.closeAt).trim() !== '') {
    const parsedClose = new Date(payload.closeAt);
    if (Number.isNaN(parsedClose.getTime())) {
      throw new Error('closeAt 必须是有效的日期时间格式（例如：2026-12-30T18:00:00+08:00）');
    }
    closeAt = parsedClose.toISOString();
  }
  if (publishAt && closeAt && new Date(closeAt).getTime() <= new Date(publishAt).getTime()) {
    throw new Error('开放截止时间 closeAt 必须晚于定时发布时间 publishAt');
  }

  if (!Array.isArray(payload.questions) || payload.questions.length === 0) {
    throw new Error('questions 必须是非空数组');
  }

  const questions = [];
  const usedIds = new Set();
  let totalScore = 0;

  for (let i = 0; i < payload.questions.length; i++) {
    const q = payload.questions[i];
    const qNum = i + 1;
    if (!q || typeof q !== 'object') {
      throw new Error(`第 ${qNum} 题必须是对象`);
    }

    const stem = String(q.stem || q.question || '').trim();
    if (!stem) {
      throw new Error(`第 ${qNum} 题缺少题干 stem`);
    }

    let type = q.type ? String(q.type).trim().toLowerCase() : '';
    if (!type) {
      type = Array.isArray(q.answer) ? 'multiple' : 'single';
    }
    if (!ALLOWED_TYPES.has(type)) {
      throw new Error(`第 ${qNum} 题题型 type 仅支持 single / multiple / judge`);
    }

    const score = q.score !== undefined ? Number(q.score) : 10;
    if (!Number.isFinite(score) || score <= 0) {
      throw new Error(`第 ${qNum} 题分值 score 必须为正数`);
    }

    const options = normalizeOptions(q.options, type, qNum);
    const validKeys = new Set(options.map((o) => o.key));

    if (q.answer === undefined || q.answer === null || q.answer === '') {
      throw new Error(`第 ${qNum} 题缺少 answer 字段`);
    }

    let answer;
    if (type === 'judge') {
      const normalizedJudge = normalizeJudgeAnswer(q.answer);
      if (!normalizedJudge || !validKeys.has(normalizedJudge)) {
        throw new Error(`第 ${qNum} 题判断题 answer 无效（支持 A/B、true/false、正确/错误）`);
      }
      answer = normalizedJudge;
    } else if (type === 'single') {
      const singleAns = String(q.answer).trim().toUpperCase();
      if (!validKeys.has(singleAns)) {
        throw new Error(`第 ${qNum} 题答案 "${singleAns}" 不在选项 [${[...validKeys].join(', ')}] 中`);
      }
      answer = singleAns;
    } else {
      let arr;
      if (Array.isArray(q.answer)) {
        arr = q.answer;
      } else if (typeof q.answer === 'string') {
        arr = q.answer.split(/[,，\s]+/).filter(Boolean);
      } else {
        throw new Error(`第 ${qNum} 题多选题 answer 必须是数组或逗号分隔字符串`);
      }
      const uniqueSorted = [...new Set(arr.map((a) => String(a).trim().toUpperCase()).filter(Boolean))].sort();
      if (uniqueSorted.length === 0) {
        throw new Error(`第 ${qNum} 题多选题至少需要一个正确答案`);
      }
      for (const k of uniqueSorted) {
        if (!validKeys.has(k)) {
          throw new Error(`第 ${qNum} 题多选题答案 "${k}" 不在选项 [${[...validKeys].join(', ')}] 中`);
        }
      }
      answer = uniqueSorted;
    }

    let qId = String(q.id || `q${qNum}`).trim();
    if (usedIds.has(qId)) {
      qId = `q${qNum}_${crypto.randomUUID().slice(0, 4)}`;
    }
    usedIds.add(qId);

    totalScore += score;
    questions.push({
      id: qId,
      type,
      stem,
      options,
      answer,
      score,
      explanation: String(q.explanation || '').trim()
    });
  }

  totalScore = Number(totalScore.toFixed(2));
  const passingScore = payload.passingScore !== undefined
    ? Number(payload.passingScore)
    : Number((totalScore * 0.6).toFixed(2));

  if (!Number.isFinite(passingScore) || passingScore < 0) {
    throw new Error('passingScore 必须为非负数字');
  }
  if (passingScore > totalScore) {
    throw new Error(`及格分数线 (${passingScore}) 不能大于试卷总分 (${totalScore})`);
  }

  const now = new Date().toISOString();
  const examId = payload.id
    ? String(payload.id).trim().replace(/[^a-zA-Z0-9_-]/g, '_')
    : `exam_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;

  return {
    id: examId,
    title,
    description,
    durationMinutes: Math.round(durationMinutes),
    totalScore,
    passingScore: Number(passingScore.toFixed(2)),
    maxAttempts,
    allowRetake,
    enabled,
    publishAt,
    closeAt,
    createdAt: now,
    updatedAt: now,
    questions
  };
}

function stripExamForCandidate(exam) {
  return {
    id: exam.id,
    title: exam.title,
    description: exam.description,
    durationMinutes: exam.durationMinutes,
    totalScore: exam.totalScore,
    passingScore: exam.passingScore,
    maxAttempts: Number(exam.maxAttempts) || 0,
    allowRetake: exam.allowRetake,
    enabled: exam.enabled,
    publishAt: exam.publishAt || null,
    closeAt: exam.closeAt || null,
    questionCount: exam.questions.length,
    questions: exam.questions.map((q) => ({
      id: q.id,
      type: q.type,
      stem: q.stem,
      options: q.options,
      score: q.score
    }))
  };
}

function normalizeCandidateAnswer(type, raw) {
  if (raw === undefined || raw === null) {
    return type === 'multiple' ? [] : '';
  }
  if (type === 'multiple') {
    const list = Array.isArray(raw) ? raw : String(raw).split(/[,，\s]+/).filter(Boolean);
    return [...new Set(list.map((v) => String(v).trim().toUpperCase()).filter(Boolean))].sort();
  }
  return String(raw).trim().toUpperCase();
}

function gradeSubmission(exam, answersMap = {}, flaggedIds = []) {
  const flaggedSet = new Set(Array.isArray(flaggedIds) ? flaggedIds : []);
  let score = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let unansweredCount = 0;

  const details = exam.questions.map((q, idx) => {
    const userAnswer = normalizeCandidateAnswer(q.type, answersMap[q.id]);
    const isUnanswered = q.type === 'multiple' ? userAnswer.length === 0 : userAnswer === '';
    let isCorrect = false;

    if (!isUnanswered) {
      if (q.type === 'multiple') {
        const expected = [...q.answer].map((v) => String(v).toUpperCase()).sort();
        isCorrect = expected.length === userAnswer.length &&
          expected.every((v, i) => v === userAnswer[i]);
      } else {
        isCorrect = userAnswer === String(q.answer).toUpperCase();
      }
    }

    const earnedScore = isCorrect ? q.score : 0;
    score += earnedScore;

    if (isUnanswered) {
      unansweredCount += 1;
    } else if (isCorrect) {
      correctCount += 1;
    } else {
      wrongCount += 1;
    }

    return {
      questionId: q.id,
      index: idx + 1,
      type: q.type,
      stem: q.stem,
      options: q.options,
      userAnswer,
      correctAnswer: q.answer,
      isUnanswered,
      isCorrect,
      earnedScore,
      maxScore: q.score,
      flagged: flaggedSet.has(q.id),
      explanation: q.explanation || ''
    };
  });

  score = Number(score.toFixed(2));
  const totalQuestions = exam.questions.length;
  const accuracy = totalQuestions > 0
    ? Number(((correctCount / totalQuestions) * 100).toFixed(1))
    : 0;

  return {
    score,
    totalScore: exam.totalScore,
    passingScore: exam.passingScore,
    passed: score >= exam.passingScore,
    totalQuestions,
    correctCount,
    wrongCount,
    unansweredCount,
    flaggedCount: flaggedSet.size,
    accuracy,
    details
  };
}

function isExamVisibleToCandidate(exam, nowMs = getNowMs()) {
  if (!exam || !exam.enabled) return false;
  if (!exam.publishAt) return true;
  const pubMs = new Date(exam.publishAt).getTime();
  if (!Number.isFinite(pubMs)) return true;
  return nowMs >= pubMs;
}

function isExamClosed(exam, nowMs = getNowMs()) {
  if (!exam || !exam.closeAt) return false;
  const closeMs = new Date(exam.closeAt).getTime();
  if (!Number.isFinite(closeMs)) return false;
  return nowMs >= closeMs;
}

function getExamPublishStatus(exam, nowMs = getNowMs()) {
  if (!exam || !exam.enabled) return 'disabled';
  if (exam.publishAt) {
    const pubMs = new Date(exam.publishAt).getTime();
    if (Number.isFinite(pubMs) && nowMs < pubMs) return 'scheduled';
  }
  if (isExamClosed(exam, nowMs)) return 'closed';
  return 'published';
}

module.exports = {
  validateAndNormalizeExamPayload,
  stripExamForCandidate,
  isExamVisibleToCandidate,
  isExamClosed,
  getExamPublishStatus,
  gradeSubmission
};
