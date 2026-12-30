(function () {
  const { escapeHtml, showToast, apiFetch, formatDateTime, formatDuration, typeLabel, formatAnswerText, encryptPassword, authPost } = window.ExamUI;

  const EMAIL_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.[a-zA-Z]{2,63}$/;
  const MIN_PASSWORD_LENGTH = 6;

  function isValidEmail(value) {
    if (typeof value !== 'string') return false;
    const email = value.trim();
    if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) return false;
    const local = email.slice(0, email.indexOf('@'));
    return !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
  }

  const state = {
    user: null,
    lobbyTab: 'exams',
    exams: [],
    history: [],
    activeExam: null,
    answers: {},
    flagged: new Set(),
    currentIndex: 0,
    draftStartedAt: null,
    navFilter: 'all',
    expiresAtMs: 0,
    clockOffsetMs: 0,
    timerId: null,
    draftTimerId: null,
    submitting: false,
    currentRecord: null,
    reviewFilter: 'all'
  };

  function showView(viewId) {
    ['view-auth', 'view-lobby', 'view-exam', 'view-result'].forEach((id) => {
      document.getElementById(id).classList.toggle('hidden', id !== viewId);
    });
    if (viewId !== 'view-exam') {
      stopTimer();
      closeDrawer();
    }
  }

  function stopTimer() {
    if (state.timerId) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
    if (state.draftTimerId) {
      clearTimeout(state.draftTimerId);
      state.draftTimerId = null;
    }
  }

  // Auth Logic
  function switchAuthTab(mode) {
    const isLogin = mode === 'login';
    document.getElementById('tab-login').classList.toggle('active', isLogin);
    document.getElementById('tab-register').classList.toggle('active', !isLogin);
    document.getElementById('tab-login').setAttribute('aria-selected', String(isLogin));
    document.getElementById('tab-register').setAttribute('aria-selected', String(!isLogin));
    document.getElementById('form-login').classList.toggle('hidden', !isLogin);
    document.getElementById('form-register').classList.toggle('hidden', isLogin);
    hideAuthError();
    const firstInput = document.getElementById(isLogin ? 'login-username' : 'reg-username');
    if (firstInput) firstInput.focus();
  }

  function showAuthError(msg) {
    const el = document.getElementById('auth-error');
    el.textContent = msg;
    el.classList.remove('hidden');
  }
  function hideAuthError() {
    document.getElementById('auth-error').classList.add('hidden');
  }

  async function loadRegisterDepartments() {
    try {
      const data = await apiFetch('/api/auth/departments');
      if (Array.isArray(data.departments) && data.departments.length > 0) {
        document.getElementById('reg-department').innerHTML = data.departments
          .map((d, i) => `<option value="${escapeHtml(d)}"${i === 0 ? ' selected' : ''}>${escapeHtml(d)}</option>`)
          .join('');
      }
    } catch {}
  }

  async function initSession() {
    try {
      const data = await apiFetch('/api/auth/me');
      state.user = data.user;
      enterLobby();
    } catch {
      state.user = null;
      showView('view-auth');
    }
  }

  async function handleLogin(e) {
    e.preventDefault();
    hideAuthError();
    const username = document.getElementById('login-username').value.trim();
    const password = document.getElementById('login-password').value;
    const btn = document.getElementById('btn-login-submit');
    btn.disabled = true;
    try {
      const data = await authPost('/api/auth/login', async () => {
        const enc = await encryptPassword(password);
        return { username, encryptedPassword: enc.encryptedPassword, keyId: enc.keyId };
      });
      state.user = data.user;
      showToast(`欢迎回来，${state.user.displayName}`, 'success');
      enterLobby();
    } catch (err) {
      showAuthError(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function handleRegister(e) {
    e.preventDefault();
    hideAuthError();
    const username = document.getElementById('reg-username').value.trim();
    const confirmUsername = document.getElementById('reg-username-confirm').value.trim();
    const displayName = document.getElementById('reg-display-name').value.trim();
    const department = document.getElementById('reg-department').value.trim();
    const password = document.getElementById('reg-password').value;
    const confirmPassword = document.getElementById('reg-password-confirm').value;

    if (!isValidEmail(username)) {
      return showAuthError('请输入有效的邮箱地址作为账号');
    }
    if (username.toLowerCase() !== confirmUsername.toLowerCase()) {
      return showAuthError('两次输入的邮箱账号不一致，请检查');
    }
    if (!department) {
      return showAuthError('请选择所属部门');
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return showAuthError(`密码长度至少为 ${MIN_PASSWORD_LENGTH} 位`);
    }
    if (password.length > 128) {
      return showAuthError('密码长度不能超过 128 位');
    }
    if (password !== confirmPassword) {
      return showAuthError('两次输入的密码不一致，请检查');
    }

    const btn = document.getElementById('btn-register-submit');
    btn.disabled = true;
    try {
      const data = await authPost('/api/auth/register', async () => {
        // Each ciphertext carries its own anti-replay nonce
        const encPwd = await encryptPassword(password);
        const encConfirm = await encryptPassword(confirmPassword);
        return {
          username,
          confirmUsername,
          displayName,
          department,
          encryptedPassword: encPwd.encryptedPassword,
          encryptedConfirmPassword: encConfirm.encryptedPassword,
          keyId: encPwd.keyId
        };
      });
      document.getElementById('form-register').reset();
      state.user = data.user;
      showToast('注册成功，已自动登录', 'success');
      enterLobby();
    } catch (err) {
      showAuthError(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {}
    state.user = null;
    state.activeExam = null;
    showView('view-auth');
    showToast('已退出登录');
  }

  // Lobby Logic
  function enterLobby(tab = 'exams') {
    document.getElementById('user-display-name').textContent = state.user.displayName || state.user.username;
    document.getElementById('user-department').textContent = `${state.user.department || '未分组'} · ${state.user.username}`;
    showView('view-lobby');
    switchLobbyTab(tab);
  }

  function switchLobbyTab(tab) {
    state.lobbyTab = tab;
    document.getElementById('lobby-tab-exams').classList.toggle('active', tab === 'exams');
    document.getElementById('lobby-tab-history').classList.toggle('active', tab === 'history');
    document.getElementById('panel-exams').classList.toggle('hidden', tab !== 'exams');
    document.getElementById('panel-history').classList.toggle('hidden', tab !== 'history');
    if (tab === 'exams') {
      loadExams();
    } else {
      loadHistory();
    }
  }

  async function loadExams() {
    try {
      const data = await apiFetch('/api/exam/exams');
      state.exams = data.exams || [];
      renderExams();
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        showView('view-auth');
      } else {
        showToast(err.message, 'error');
      }
    }
  }

  function renderExams() {
    const grid = document.getElementById('exam-list-grid');
    if (state.exams.length === 0) {
      grid.innerHTML = `<div class="card empty-state" style="grid-column:1/-1;"><h3>暂无已发布的试卷</h3><p>请联系管理员在后台上传试卷后再来作答。</p></div>`;
      return;
    }

    grid.innerHTML = state.exams.map((exam) => {
      let badge = '<span class="badge badge-neutral">未作答</span>';
      let actionLabel = '开始答题';
      let btnClass = 'btn-primary';
      let restartFlag = false;

      const maxAttempts = Number(exam.maxAttempts) || 0;
      const usedAttempts = Number(exam.usedAttempts) || 0;
      const isClosed = Boolean(exam.isClosed);
      const canStart = exam.canStart !== undefined
        ? Boolean(exam.canStart)
        : (!isClosed && (exam.hasDraft || exam.allowRetake || exam.attemptCount === 0));

      if (exam.hasDraft && !isClosed) {
        badge = '<span class="badge badge-warning">答题中</span>';
        actionLabel = '继续答题';
      } else if (isClosed && exam.attemptCount === 0) {
        // After open deadline, unattempted exams stay visible with "未作答" badge and disabled button
        badge = '<span class="badge badge-neutral">未作答</span>';
        actionLabel = '已截止';
        btnClass = 'btn-secondary';
      } else if (!canStart) {
        badge = exam.everPassed
          ? '<span class="badge badge-success">已通过</span>'
          : '<span class="badge badge-danger">未通过</span>';
        actionLabel = exam.latestRecordId ? '查看成绩' : (isClosed ? '已截止' : '已达上限');
        btnClass = 'btn-secondary';
      } else if (exam.attemptCount > 0) {
        badge = exam.everPassed
          ? '<span class="badge badge-success">已通过</span>'
          : '<span class="badge badge-danger">未通过</span>';
        actionLabel = '重新作答';
        btnClass = 'btn-secondary';
        restartFlag = true;
      }

      const limitHint = maxAttempts > 0
        ? (canStart ? `限 ${maxAttempts} 次 · 剩余 ${Math.max(0, maxAttempts - usedAttempts)} 次` : `已达 ${maxAttempts} 次上限`)
        : '不限次数';
      const lastText = isClosed
        ? (exam.attemptCount > 0 ? `最高 ${exam.bestScore} 分 · 已过截止时间` : '已过开放截止时间')
        : (exam.attemptCount > 0 ? `最高 ${exam.bestScore} 分 · ${limitHint}` : `尚未提交 · ${limitHint}`);
      const deadlineLine = exam.closeAt
        ? `<div class="tabular" style="font-size:12px;color:${isClosed ? 'var(--danger)' : 'var(--text-muted)'};margin:-6px 0 12px;">${isClosed ? '已于 ' : '开放截止：'}${escapeHtml(formatDateTime(exam.closeAt))}${isClosed ? ' 截止' : ''}</div>`
        : '';

      return `
        <article class="card exam-card">
          <div class="exam-card-head">
            <h2 class="exam-card-title">${escapeHtml(exam.title)}</h2>
            ${badge}
          </div>
          <p class="exam-card-desc">${escapeHtml(exam.description || '点击开始作答，交卷后自动评分并记录成绩。')}</p>
          ${deadlineLine}
          <div class="exam-meta tabular">
            <div class="exam-meta-item">
              <div class="exam-meta-val">${exam.questionCount} 题</div>
              <div class="exam-meta-lbl">题目数量</div>
            </div>
            <div class="exam-meta-item">
              <div class="exam-meta-val">${exam.durationMinutes} 分钟</div>
              <div class="exam-meta-lbl">考试时长</div>
            </div>
            <div class="exam-meta-item">
              <div class="exam-meta-val">${exam.passingScore}/${exam.totalScore}</div>
              <div class="exam-meta-lbl">及格/总分</div>
            </div>
          </div>
          <div class="exam-card-foot">
            <span class="exam-last-score tabular">${escapeHtml(lastText)}</span>
            <div style="display:flex;gap:8px;">
              ${exam.latestRecordId && !exam.hasDraft ? `<button type="button" class="btn btn-ghost btn-sm" data-view-record="${escapeHtml(exam.latestRecordId)}">查看解析</button>` : ''}
              <button type="button" class="btn ${btnClass} btn-sm" data-start-exam="${escapeHtml(exam.id)}" data-can-start="${canStart ? '1' : '0'}" data-latest="${escapeHtml(exam.latestRecordId || '')}" data-restart="${restartFlag ? '1' : '0'}" ${!canStart && !exam.latestRecordId ? 'disabled' : ''}>${actionLabel}</button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  async function loadHistory() {
    try {
      const data = await apiFetch('/api/exam/records');
      state.history = data.records || [];
      renderHistory();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderHistory() {
    const tbody = document.getElementById('history-tbody');
    const empty = document.getElementById('history-empty');
    if (state.history.length === 0) {
      tbody.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    tbody.innerHTML = state.history.map((r) => `
      <tr>
        <td style="font-weight:500;">${escapeHtml(r.examTitle)}</td>
        <td class="tabular"><strong>${r.score}</strong> / ${r.totalScore}</td>
        <td class="tabular">${r.passingScore} 分</td>
        <td>${r.passed ? '<span class="badge badge-success">通过</span>' : '<span class="badge badge-danger">未通过</span>'}</td>
        <td class="tabular">${r.accuracy}%</td>
        <td class="tabular">${escapeHtml(formatDuration(r.durationSeconds))}</td>
        <td class="tabular">${escapeHtml(formatDateTime(r.submittedAt))}</td>
        <td>
          ${r.canReview === false
            ? '<button type="button" class="btn btn-secondary btn-sm" disabled title="该试卷正在作答中，交卷后可查看解析">作答中不可查看</button>'
            : `<button type="button" class="btn btn-secondary btn-sm" data-view-record="${escapeHtml(r.recordId)}">查看解析</button>`}
        </td>
      </tr>
    `).join('');
  }

  // Exam Room Logic
  async function startExam(examId) {
    try {
      const data = await apiFetch(`/api/exam/exams/${encodeURIComponent(examId)}/start`, {
        method: 'POST'
      });
      if (data.autoSubmitted && data.record) {
        showToast('该场考试已到时间，系统已按已答内容自动交卷', 'warning');
        showResult(data.record);
        return;
      }
      state.currentRecord = null;
      document.getElementById('review-list').innerHTML = '';
      state.activeExam = data.exam;
      state.draftStartedAt = data.draft.startedAt || null;
      state.answers = data.draft.answers || {};
      state.flagged = new Set(data.draft.flagged || []);
      state.currentIndex = Math.min(
        Math.max(0, Number(data.draft.currentIndex) || 0),
        Math.max(0, state.activeExam.questions.length - 1)
      );
      state.navFilter = 'all';
      state.submitting = false;

      const serverNowMs = new Date(data.serverNow).getTime();
      state.clockOffsetMs = serverNowMs - Date.now();
      state.expiresAtMs = new Date(data.draft.expiresAt).getTime();

      document.getElementById('exam-room-title').textContent = state.activeExam.title;
      document.querySelectorAll('[data-nav-filter]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.navFilter === 'all');
      });

      showView('view-exam');
      renderExamQuestion();
      renderNavigator();
      startCountdown();
      document.getElementById('autosave-status').textContent = '草稿自动保存已开启';
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function startCountdown() {
    stopTimer();
    const timerBox = document.getElementById('exam-timer');
    const timerText = document.getElementById('exam-timer-text');

    function tick() {
      const nowServerMs = Date.now() + state.clockOffsetMs;
      const remainMs = Math.max(0, state.expiresAtMs - nowServerMs);
      const totalSec = Math.ceil(remainMs / 1000);
      const mm = Math.floor(totalSec / 60);
      const ss = totalSec % 60;
      timerText.textContent = `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;

      timerBox.classList.toggle('warning', totalSec <= 300 && totalSec > 60);
      timerBox.classList.toggle('urgent', totalSec <= 60);

      if (remainMs <= 0 && !state.submitting) {
        stopTimer();
        showToast('考试时间到，系统正在自动交卷...', 'warning');
        submitExam('timeout');
      }
    }

    tick();
    state.timerId = setInterval(tick, 1000);
  }

  function isQuestionAnswered(q) {
    const val = state.answers[q.id];
    if (q.type === 'multiple') {
      return Array.isArray(val) && val.length > 0;
    }
    return Boolean(val && String(val).trim() !== '');
  }

  function countAnswered() {
    return state.activeExam.questions.filter(isQuestionAnswered).length;
  }

  function flushDraftKeepalive() {
    if (!state.activeExam || state.submitting || !state.draftTimerId) return;
    clearTimeout(state.draftTimerId);
    state.draftTimerId = null;
    try {
      fetch(`/api/exam/exams/${encodeURIComponent(state.activeExam.id)}/draft`, {
        method: 'PUT',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          answers: state.answers,
          flagged: [...state.flagged],
          currentIndex: state.currentIndex,
          startedAt: state.draftStartedAt
        })
      }).catch(() => {});
    } catch {}
  }

  function scheduleDraftSave() {
    document.getElementById('autosave-status').textContent = '保存中...';
    if (state.draftTimerId) clearTimeout(state.draftTimerId);
    state.draftTimerId = setTimeout(async () => {
      state.draftTimerId = null;
      if (!state.activeExam || state.submitting) return;
      try {
        await apiFetch(`/api/exam/exams/${encodeURIComponent(state.activeExam.id)}/draft`, {
          method: 'PUT',
          body: {
            answers: state.answers,
            flagged: [...state.flagged],
            currentIndex: state.currentIndex,
            startedAt: state.draftStartedAt
          }
        });
        document.getElementById('autosave-status').textContent = '已自动保存';
      } catch (err) {
        if (err && err.status === 409 && err.data && err.data.autoSubmitted && err.data.record) {
          stopTimer();
          state.activeExam = null;
          state.draftStartedAt = null;
          showToast('考试时间已到，系统已按已答内容自动交卷', 'warning');
          showResult(err.data.record);
          return;
        }
        if (err && err.status === 409 && err.data && err.data.sessionReset) {
          stopTimer();
          state.activeExam = null;
          state.draftStartedAt = null;
          showToast(err.message || '答题次数已被管理员重置，请重新开始', 'warning');
          enterLobby('exams');
          return;
        }
        document.getElementById('autosave-status').textContent = '保存失败，将重试';
      }
    }, 350);
  }

  function renderExamQuestion() {
    const questions = state.activeExam.questions;
    const q = questions[state.currentIndex];
    const isFlagged = state.flagged.has(q.id);
    const total = questions.length;
    const answered = countAnswered();

    document.getElementById('exam-progress-text').textContent = `已答 ${answered} / ${total}`;
    document.getElementById('q-index-label').textContent = `第 ${state.currentIndex + 1} / ${total} 题`;
    document.getElementById('q-type-badge').textContent = typeLabel(q.type);
    document.getElementById('q-score-badge').textContent = `${q.score} 分`;
    document.getElementById('q-stem').textContent = q.stem;

    const topFlagBtn = document.getElementById('btn-toggle-flag');
    const midFlagBtn = document.getElementById('btn-mid-flag');
    topFlagBtn.className = `btn btn-sm ${isFlagged ? 'btn-warning-active' : 'btn-warning-outline'}`;
    midFlagBtn.className = `btn ${isFlagged ? 'btn-warning-active' : 'btn-warning-outline'}`;
    document.getElementById('flag-text').textContent = isFlagged ? '已标记' : '标记本题';
    midFlagBtn.textContent = isFlagged ? '⚑ 已标记本题' : '⚑ 标记本题';

    const currentVal = state.answers[q.id];
    const selectedSet = new Set(
      q.type === 'multiple'
        ? (Array.isArray(currentVal) ? currentVal : [])
        : (currentVal ? [currentVal] : [])
    );

    const optHtml = q.options.map((opt) => {
      const selected = selectedSet.has(opt.key);
      return `
        <button type="button" class="option-item ${selected ? 'selected' : ''}" data-opt-key="${escapeHtml(opt.key)}" aria-pressed="${selected}">
          <span class="option-key">${escapeHtml(opt.key)}</span>
          <span class="option-text">${escapeHtml(opt.text)}</span>
        </button>
      `;
    }).join('');
    document.getElementById('q-options').innerHTML = optHtml;

    const prevBtn = document.getElementById('btn-prev-q');
    const nextBtn = document.getElementById('btn-next-q');
    prevBtn.disabled = state.currentIndex === 0;
    if (state.currentIndex === total - 1) {
      nextBtn.textContent = '交卷预览';
      nextBtn.className = 'btn btn-success';
    } else {
      nextBtn.textContent = '下一题 →';
      nextBtn.className = 'btn btn-primary';
    }
  }

  function renderNavigator() {
    const container = document.getElementById('navigator-grid');
    const questions = state.activeExam.questions;
    const typeOrder = ['single', 'multiple', 'judge'];
    const grouped = new Map();

    questions.forEach((q, idx) => {
      const key = q.type || 'single';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({ q, idx });
    });

    const orderedTypes = [
      ...typeOrder.filter((t) => grouped.has(t)),
      ...[...grouped.keys()].filter((t) => !typeOrder.includes(t))
    ];

    const sections = [];
    for (const type of orderedTypes) {
      const allInGroup = grouped.get(type);
      const answeredInGroup = allInGroup.filter(({ q }) => isQuestionAnswered(q)).length;
      const visibleItems = allInGroup.filter(({ q }) => {
        const answered = isQuestionAnswered(q);
        const flagged = state.flagged.has(q.id);
        if (state.navFilter === 'unanswered' && answered) return false;
        if (state.navFilter === 'flagged' && !flagged) return false;
        return true;
      });
      if (visibleItems.length === 0) continue;

      const btnsHtml = visibleItems.map(({ q, idx }) => {
        const answered = isQuestionAnswered(q);
        const flagged = state.flagged.has(q.id);
        const classes = ['q-num-btn'];
        if (idx === state.currentIndex) classes.push('current');
        else if (answered) classes.push('answered');
        if (flagged) classes.push('flagged');
        return `<button type="button" class="${classes.join(' ')}" data-jump-idx="${idx}" title="第 ${idx + 1} 题 · ${typeLabel(q.type)}">${idx + 1}</button>`;
      }).join('');

      sections.push(`
        <div class="nav-group">
          <div class="nav-group-header">
            <span class="nav-group-title">${escapeHtml(typeLabel(type))}</span>
            <span class="nav-group-count tabular">${answeredInGroup} / ${allInGroup.length}</span>
          </div>
          <div class="nav-group-grid">${btnsHtml}</div>
        </div>
      `);
    }

    if (sections.length === 0) {
      container.innerHTML = `<div style="text-align:center;color:var(--text-muted);font-size:12.5px;padding:14px 0;">当前筛选下无题目</div>`;
    } else {
      container.innerHTML = sections.join('');
    }
  }

  function selectOption(key) {
    const q = state.activeExam.questions[state.currentIndex];
    if (!q) return;
    if (q.type === 'multiple') {
      const list = Array.isArray(state.answers[q.id]) ? [...state.answers[q.id]] : [];
      const pos = list.indexOf(key);
      if (pos === -1) list.push(key);
      else list.splice(pos, 1);
      state.answers[q.id] = list.sort();
    } else {
      state.answers[q.id] = key;
    }
    renderExamQuestion();
    renderNavigator();
    scheduleDraftSave();
  }

  function toggleFlag() {
    const q = state.activeExam.questions[state.currentIndex];
    if (!q) return;
    if (state.flagged.has(q.id)) {
      state.flagged.delete(q.id);
    } else {
      state.flagged.add(q.id);
    }
    renderExamQuestion();
    renderNavigator();
    scheduleDraftSave();
  }

  function jumpToQuestion(idx) {
    if (!state.activeExam) return;
    if (idx < 0 || idx >= state.activeExam.questions.length) return;
    state.currentIndex = idx;
    renderExamQuestion();
    renderNavigator();
    closeDrawer();
    scheduleDraftSave();
  }

  function openDrawer() {
    document.getElementById('navigator-panel').classList.add('open');
    document.getElementById('drawer-backdrop').classList.add('open');
  }
  function closeDrawer() {
    document.getElementById('navigator-panel').classList.remove('open');
    document.getElementById('drawer-backdrop').classList.remove('open');
  }

  function openSubmitModal() {
    const total = state.activeExam.questions.length;
    const answered = countAnswered();
    const unanswered = total - answered;
    const flaggedCount = state.flagged.size;

    document.getElementById('submit-summary-text').textContent =
      `共 ${total} 题，已作答 ${answered} 题，未作答 ${unanswered} 题，已标记 ${flaggedCount} 题。`;

    document.getElementById('btn-jump-unanswered').classList.toggle('hidden', unanswered === 0);
    document.getElementById('btn-jump-flagged').classList.toggle('hidden', flaggedCount === 0);
    document.getElementById('submit-modal').classList.remove('hidden');
  }

  function closeSubmitModal() {
    document.getElementById('submit-modal').classList.add('hidden');
  }

  async function submitExam(submitReason = 'manual') {
    if (state.submitting || !state.activeExam) return;
    state.submitting = true;
    const confirmBtn = document.getElementById('btn-confirm-submit');
    confirmBtn.disabled = true;
    confirmBtn.textContent = '提交中...';
    closeSubmitModal();
    stopTimer();

    try {
      const data = await apiFetch(`/api/exam/exams/${encodeURIComponent(state.activeExam.id)}/submit`, {
        method: 'POST',
        body: {
          answers: state.answers,
          flagged: [...state.flagged],
          submitReason,
          startedAt: state.draftStartedAt
        }
      });
      state.activeExam = null;
      state.draftStartedAt = null;
      showToast('交卷成功，成绩已保存', 'success');
      showResult(data.record);
    } catch (err) {
      if (err && err.status === 409 && err.data && err.data.sessionReset) {
        stopTimer();
        state.activeExam = null;
        state.draftStartedAt = null;
        state.submitting = false;
        showToast(err.message || '本次答题已被管理员重置，请重新开始', 'warning');
        enterLobby('exams');
        return;
      }
      showToast(err.message, 'error');
      state.submitting = false;
      if (state.activeExam) startCountdown();
    } finally {
      confirmBtn.disabled = false;
      confirmBtn.textContent = '确认提交并查看分数';
    }
  }

  // Result View
  async function loadAndShowRecord(recordId) {
    try {
      const data = await apiFetch(`/api/exam/records/${encodeURIComponent(recordId)}`);
      showResult(data.record);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function showResult(record) {
    state.currentRecord = record;
    state.reviewFilter = 'all';

    const hero = document.getElementById('result-hero');
    hero.className = `card result-hero ${record.passed ? 'passed' : 'failed'}`;
    const badge = document.getElementById('result-badge');
    badge.className = `badge ${record.passed ? 'badge-success' : 'badge-danger'}`;
    badge.textContent = record.passed ? '考核通过' : '未达分数线';

    document.getElementById('result-exam-title').textContent = record.examTitle;
    document.getElementById('result-meta-line').textContent =
      `考生：${record.displayName}（${record.username}） · 用时 ${formatDuration(record.durationSeconds)} · 提交于 ${formatDateTime(record.submittedAt)}`;
    document.getElementById('result-score').textContent = record.score;
    document.getElementById('result-total').textContent = `/ ${record.totalScore} 分`;

    const pct = record.totalScore > 0 ? Math.min(100, Math.max(0, (record.score / record.totalScore) * 100)) : 0;
    const passPct = record.totalScore > 0 ? Math.min(100, Math.max(0, (record.passingScore / record.totalScore) * 100)) : 60;
    const fill = document.getElementById('score-bar-fill');
    fill.className = `score-bar-fill ${record.passed ? 'passed' : 'failed'}`;
    fill.style.width = `${pct}%`;

    const marker = document.getElementById('score-threshold-marker');
    marker.style.left = `${passPct}%`;
    const lbl = document.getElementById('score-threshold-label');
    lbl.style.left = `${Math.min(90, Math.max(10, passPct))}%`;
    lbl.textContent = `分数线 ${record.passingScore} 分`;

    document.getElementById('res-correct').textContent = record.correctCount;
    document.getElementById('res-wrong').textContent = record.wrongCount;
    document.getElementById('res-unanswered').textContent = record.unansweredCount;
    document.getElementById('res-accuracy').textContent = `${record.accuracy}%`;

    document.querySelectorAll('[data-review-filter]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.reviewFilter === 'all');
    });

    renderReviewList();
    showView('view-result');
  }

  function renderReviewList() {
    const container = document.getElementById('review-list');
    const details = state.currentRecord?.details || [];
    const filtered = details.filter((d) => {
      if (state.reviewFilter === 'wrong') return !d.isCorrect;
      if (state.reviewFilter === 'flagged') return d.flagged;
      return true;
    });

    if (filtered.length === 0) {
      container.innerHTML = `<div class="card empty-state"><h3>当前筛选下没有题目</h3><p>切换上方筛选条件查看全部解析。</p></div>`;
      return;
    }

    container.innerHTML = filtered.map((d) => {
      const userSet = new Set(Array.isArray(d.userAnswer) ? d.userAnswer : (d.userAnswer ? [d.userAnswer] : []));
      const correctSet = new Set(Array.isArray(d.correctAnswer) ? d.correctAnswer : [d.correctAnswer]);

      const statusBadge = d.isCorrect
        ? '<span class="badge badge-success">回答正确</span>'
        : d.isUnanswered
          ? '<span class="badge badge-neutral">未作答</span>'
          : '<span class="badge badge-danger">回答错误</span>';

      const optsHtml = (d.options || []).map((opt) => {
        const isCorrectOpt = correctSet.has(opt.key);
        const isUserOpt = userSet.has(opt.key);
        let cls = 'review-option';
        if (isCorrectOpt) cls += ' correct';
        else if (isUserOpt && !isCorrectOpt) cls += ' wrong';
        return `
          <div class="${cls}">
            <strong>${escapeHtml(opt.key)}.</strong>
            <span>${escapeHtml(opt.text)}</span>
            ${isCorrectOpt ? '<span style="margin-left:auto;font-size:12px;font-weight:600;">正确答案</span>' : (isUserOpt ? '<span style="margin-left:auto;font-size:12px;font-weight:600;">你的选择</span>' : '')}
          </div>
        `;
      }).join('');

      return `
        <article class="card review-item">
          <div class="review-item-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong class="tabular">第 ${d.index} 题</strong>
              <span class="badge badge-primary">${typeLabel(d.type)}</span>
              ${d.flagged ? '<span class="badge badge-warning">⚑ 已标记</span>' : ''}
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="tabular" style="font-size:13px;color:var(--text-secondary);">得分：${d.earnedScore} / ${d.maxScore}</span>
              ${statusBadge}
            </div>
          </div>
          <div class="review-stem">${escapeHtml(d.stem)}</div>
          <div class="review-options">${optsHtml}</div>
          <div class="review-meta">
            <div>你的答案：<strong>${escapeHtml(formatAnswerText(d.userAnswer, d.type, d.options))}</strong> · 正确答案：<strong style="color:var(--success);">${escapeHtml(formatAnswerText(d.correctAnswer, d.type, d.options))}</strong></div>
            ${d.explanation ? `<div class="review-explanation">解析：${escapeHtml(d.explanation)}</div>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }

  // Event Wiring
  document.getElementById('tab-login').addEventListener('click', () => switchAuthTab('login'));
  document.getElementById('tab-register').addEventListener('click', () => switchAuthTab('register'));
  document.getElementById('form-login').addEventListener('submit', handleLogin);
  document.getElementById('form-register').addEventListener('submit', handleRegister);

  // Instant client-side email format & confirmation feedback
  document.getElementById('reg-username').addEventListener('blur', () => {
    const val = document.getElementById('reg-username').value.trim();
    if (val && !isValidEmail(val)) {
      showAuthError('请输入有效的邮箱地址作为账号');
    } else {
      hideAuthError();
    }
  });
  document.getElementById('reg-username-confirm').addEventListener('blur', () => {
    const email = document.getElementById('reg-username').value.trim();
    const confirmEmail = document.getElementById('reg-username-confirm').value.trim();
    if (confirmEmail && email.toLowerCase() !== confirmEmail.toLowerCase()) {
      showAuthError('两次输入的邮箱账号不一致，请检查');
    } else if (!email || isValidEmail(email)) {
      hideAuthError();
    }
  });

  document.getElementById('btn-logout').addEventListener('click', handleLogout);
  document.getElementById('lobby-tab-exams').addEventListener('click', () => switchLobbyTab('exams'));
  document.getElementById('lobby-tab-history').addEventListener('click', () => switchLobbyTab('history'));
  document.getElementById('btn-refresh-exams').addEventListener('click', loadExams);
  document.getElementById('btn-refresh-history').addEventListener('click', loadHistory);

  document.getElementById('exam-list-grid').addEventListener('click', (e) => {
    const startBtn = e.target.closest('[data-start-exam]');
    if (startBtn) {
      if (startBtn.dataset.canStart === '0' && startBtn.dataset.latest) {
        loadAndShowRecord(startBtn.dataset.latest);
      } else if (startBtn.dataset.canStart !== '0') {
        startExam(startBtn.dataset.startExam);
      }
      return;
    }
    const recBtn = e.target.closest('[data-view-record]');
    if (recBtn) {
      loadAndShowRecord(recBtn.dataset.viewRecord);
    }
  });

  document.getElementById('history-tbody').addEventListener('click', (e) => {
    const recBtn = e.target.closest('[data-view-record]');
    if (recBtn) loadAndShowRecord(recBtn.dataset.viewRecord);
  });

  document.getElementById('btn-exit-exam').addEventListener('click', () => {
    if (state.activeExam) {
      scheduleDraftSave();
      showToast('已保留当前答题草稿，可随时回来继续');
    }
    state.activeExam = null;
    enterLobby('exams');
  });

  document.getElementById('q-options').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-opt-key]');
    if (btn) selectOption(btn.dataset.optKey);
  });

  document.getElementById('btn-toggle-flag').addEventListener('click', toggleFlag);
  document.getElementById('btn-mid-flag').addEventListener('click', toggleFlag);
  document.getElementById('btn-prev-q').addEventListener('click', () => jumpToQuestion(state.currentIndex - 1));
  document.getElementById('btn-next-q').addEventListener('click', () => {
    if (state.currentIndex >= state.activeExam.questions.length - 1) {
      openSubmitModal();
    } else {
      jumpToQuestion(state.currentIndex + 1);
    }
  });

  document.getElementById('navigator-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump-idx]');
    if (btn) jumpToQuestion(Number(btn.dataset.jumpIdx));
  });

  document.querySelectorAll('[data-nav-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.navFilter = btn.dataset.navFilter;
      document.querySelectorAll('[data-nav-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderNavigator();
    });
  });

  document.getElementById('btn-open-drawer').addEventListener('click', openDrawer);
  document.getElementById('btn-close-drawer').addEventListener('click', closeDrawer);
  document.getElementById('drawer-backdrop').addEventListener('click', closeDrawer);

  document.getElementById('btn-open-submit').addEventListener('click', openSubmitModal);
  document.getElementById('btn-sidebar-submit').addEventListener('click', () => {
    closeDrawer();
    openSubmitModal();
  });
  document.getElementById('btn-close-submit-modal').addEventListener('click', closeSubmitModal);
  document.getElementById('btn-cancel-submit').addEventListener('click', closeSubmitModal);
  document.getElementById('btn-confirm-submit').addEventListener('click', () => submitExam('manual'));

  document.getElementById('btn-jump-unanswered').addEventListener('click', () => {
    const idx = state.activeExam.questions.findIndex((q) => !isQuestionAnswered(q));
    closeSubmitModal();
    if (idx !== -1) jumpToQuestion(idx);
  });
  document.getElementById('btn-jump-flagged').addEventListener('click', () => {
    const idx = state.activeExam.questions.findIndex((q) => state.flagged.has(q.id));
    closeSubmitModal();
    if (idx !== -1) jumpToQuestion(idx);
  });

  document.getElementById('btn-result-back').addEventListener('click', () => enterLobby('exams'));

  document.querySelectorAll('[data-review-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reviewFilter = btn.dataset.reviewFilter;
      document.querySelectorAll('[data-review-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderReviewList();
    });
  });

  // Keyboard shortcuts: Enter submits active login/register form; exam shortcuts during exam
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      const authView = document.getElementById('view-auth');
      if (authView && !authView.classList.contains('hidden')) {
        const target = e.target;
        const tag = (target && target.tagName || '').toLowerCase();
        // Let links and non-submit buttons (e.g. tab switch, password eye toggle) keep their native Enter action
        if (tag === 'a' || (tag === 'button' && target.type !== 'submit')) return;
        const loginForm = document.getElementById('form-login');
        const regForm = document.getElementById('form-register');
        const activeForm = !loginForm.classList.contains('hidden') ? loginForm : regForm;
        const submitBtn = activeForm.querySelector('button[type="submit"]');
        if (submitBtn && !submitBtn.disabled) {
          e.preventDefault();
          if (typeof activeForm.requestSubmit === 'function') {
            activeForm.requestSubmit(submitBtn);
          } else {
            submitBtn.click();
          }
        }
        return;
      }
    }

    if (!state.activeExam) return;
    if (document.getElementById('view-exam').classList.contains('hidden')) return;
    if (!document.getElementById('submit-modal').classList.contains('hidden')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      jumpToQuestion(state.currentIndex - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (state.currentIndex < state.activeExam.questions.length - 1) {
        jumpToQuestion(state.currentIndex + 1);
      }
    } else if (e.key.toLowerCase() === 'm') {
      e.preventDefault();
      toggleFlag();
    } else if (/^[1-9]$/.test(e.key)) {
      const q = state.activeExam.questions[state.currentIndex];
      const optIdx = Number(e.key) - 1;
      if (q && q.options[optIdx]) {
        e.preventDefault();
        selectOption(q.options[optIdx].key);
      }
    }
  });

  window.addEventListener('pagehide', flushDraftKeepalive);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushDraftKeepalive();
  });

  loadRegisterDepartments();
  initSession();
})();
