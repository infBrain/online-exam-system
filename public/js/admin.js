(function () {
  const { escapeHtml, showToast, apiFetch, formatDateTime, formatDuration, typeLabel, formatAnswerText, encryptPassword, authPost, enhancePasswordInputs } = window.ExamUI;

  const TAB_TITLES = {
    dashboard: '数据看板',
    exams: '试卷与题库管理',
    users: '用户管理',
    records: '答题记录与导出'
  };

  const state = {
    admin: null,
    activeTab: 'dashboard',
    exams: [],
    selectedFile: null,
    usersPage: 1,
    usersPageSize: 20,
    recordsPage: 1,
    recordsPageSize: 20,
    selectedExamIds: new Set(),
    selectedUserIds: new Set(),
    selectedRecordIds: new Set(),
    charts: {
      participation: null,
      distribution: null,
      comparison: null
    }
  };

  function syncSelectionUI(tbodyId, selectAllId, btnId, countId, selectedSet) {
    const tbody = document.getElementById(tbodyId);
    const selectAll = document.getElementById(selectAllId);
    const btn = document.getElementById(btnId);
    const countEl = document.getElementById(countId);
    const boxes = tbody ? [...tbody.querySelectorAll('input[data-select-id]:not(:disabled)')] : [];
    const checkedCount = boxes.filter((b) => selectedSet.has(b.dataset.selectId)).length;

    if (selectAll) {
      selectAll.disabled = boxes.length === 0;
      selectAll.checked = boxes.length > 0 && checkedCount === boxes.length;
      selectAll.indeterminate = checkedCount > 0 && checkedCount < boxes.length;
    }
    if (countEl) countEl.textContent = String(selectedSet.size);
    if (btn) btn.classList.toggle('hidden', selectedSet.size === 0);
  }

  function wireSelectionEvents({ tbodyId, selectAllId, btnId, countId, selectedSet, onBatchDelete }) {
    const tbody = document.getElementById(tbodyId);
    const selectAll = document.getElementById(selectAllId);
    const btn = document.getElementById(btnId);

    tbody.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-select-id]');
      if (!cb || cb.disabled) return;
      if (cb.checked) selectedSet.add(cb.dataset.selectId);
      else selectedSet.delete(cb.dataset.selectId);
      syncSelectionUI(tbodyId, selectAllId, btnId, countId, selectedSet);
    });

    selectAll.addEventListener('change', () => {
      const boxes = tbody.querySelectorAll('input[data-select-id]:not(:disabled)');
      boxes.forEach((cb) => {
        cb.checked = selectAll.checked;
        if (selectAll.checked) selectedSet.add(cb.dataset.selectId);
        else selectedSet.delete(cb.dataset.selectId);
      });
      syncSelectionUI(tbodyId, selectAllId, btnId, countId, selectedSet);
    });

    btn.addEventListener('click', () => {
      if (selectedSet.size > 0) onBatchDelete([...selectedSet]);
    });
  }

  function showAdminView(loggedIn) {
    document.getElementById('admin-login-view').classList.toggle('hidden', loggedIn);
    document.getElementById('admin-shell').classList.toggle('hidden', !loggedIn);
    if (!loggedIn) {
      const input = document.getElementById('admin-username');
      if (input) input.focus();
    }
  }

  function closeSidebar() {
    document.getElementById('admin-sidebar').classList.remove('open');
    document.getElementById('sidebar-backdrop').classList.remove('open');
  }

  function openModal({ title, bodyHtml, footerHtml, large = false }) {
    const box = document.getElementById('admin-modal-box');
    box.classList.toggle('modal-lg', large);
    document.getElementById('admin-modal-title').textContent = title;
    document.getElementById('admin-modal-body').innerHTML = bodyHtml;
    document.getElementById('admin-modal-footer').innerHTML = footerHtml || '';
    enhancePasswordInputs(document.getElementById('admin-modal-body'));
    document.getElementById('admin-modal').classList.remove('hidden');
  }

  function closeModal() {
    document.getElementById('admin-modal').classList.add('hidden');
  }

  // Auth
  async function checkSession() {
    try {
      const data = await apiFetch('/api/admin/auth/me');
      state.admin = data.user;
      document.getElementById('admin-user-label').textContent = `${state.admin.displayName} (${state.admin.username})`;
      showAdminView(true);
      await loadExamsCatalog();
      switchTab('dashboard');
    } catch {
      showAdminView(false);
    }
  }

  async function handleAdminLogin(e) {
    e.preventDefault();
    const errEl = document.getElementById('admin-auth-error');
    errEl.classList.add('hidden');
    const btn = document.getElementById('btn-admin-login');
    btn.disabled = true;
    try {
      const adminUsername = document.getElementById('admin-username').value.trim();
      const adminPassword = document.getElementById('admin-password').value;
      const data = await authPost('/api/admin/auth/login', async () => {
        const enc = await encryptPassword(adminPassword);
        return { username: adminUsername, encryptedPassword: enc.encryptedPassword, keyId: enc.keyId };
      });
      state.admin = data.user;
      document.getElementById('admin-user-label').textContent = `${state.admin.displayName} (${state.admin.username})`;
      showAdminView(true);
      showToast('已登录管理后台', 'success');
      await loadExamsCatalog();
      switchTab('dashboard');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleAdminLogout() {
    try {
      await apiFetch('/api/admin/auth/logout', { method: 'POST' });
    } catch {}
    state.admin = null;
    showAdminView(false);
    showToast('已退出管理后台');
  }

  // Navigation
  function switchTab(tab) {
    state.activeTab = tab;
    closeSidebar();
    document.getElementById('admin-view-title').textContent = TAB_TITLES[tab] || '';
    document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.adminTab === tab);
    });
    ['dashboard', 'exams', 'users', 'records'].forEach((t) => {
      document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== tab);
    });
    document.getElementById('btn-topbar-export').classList.toggle('hidden', tab !== 'dashboard' && tab !== 'records');

    if (tab === 'dashboard') {
      loadDashboard();
      setTimeout(resizeCharts, 60);
    } else if (tab === 'exams') {
      loadAdminExams();
    } else if (tab === 'users') {
      loadUsers();
    } else if (tab === 'records') {
      loadRecords();
    }
  }

  async function loadExamsCatalog() {
    try {
      const data = await apiFetch('/api/admin/exams');
      state.exams = data.exams || [];
      syncExamSelects();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function syncExamSelects() {
    const dashSelect = document.getElementById('dash-exam-filter');
    const recSelect = document.getElementById('rec-exam-filter');
    const optionsHtml = `<option value="all">全部试卷</option>` +
      state.exams.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.title)}</option>`).join('');

    const dashPrev = dashSelect.value || 'all';
    const recPrev = recSelect.value || 'all';
    dashSelect.innerHTML = optionsHtml;
    recSelect.innerHTML = optionsHtml;
    dashSelect.value = state.exams.some((e) => e.id === dashPrev) ? dashPrev : 'all';
    recSelect.value = state.exams.some((e) => e.id === recPrev) ? recPrev : 'all';
  }

  // Dashboard & ECharts
  function ensureChart(key, domId) {
    if (!window.echarts) return null;
    const dom = document.getElementById(domId);
    if (!dom) return null;
    if (!state.charts[key]) {
      state.charts[key] = window.echarts.init(dom);
    }
    return state.charts[key];
  }

  function resizeCharts() {
    Object.values(state.charts).forEach((chart) => {
      if (chart) chart.resize();
    });
  }

  async function loadDashboard() {
    const examId = document.getElementById('dash-exam-filter').value || 'all';
    try {
      const data = await apiFetch(`/api/admin/dashboard?examId=${encodeURIComponent(examId)}`);
      renderDashboard(data);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderDashboard(data) {
    const s = data.summary;
    document.getElementById('kpi-total-users').textContent = s.totalUsers;
    document.getElementById('kpi-total-sub').textContent = `共 ${s.totalExams} 套试卷 · 总交卷 ${s.totalSubmissions} 人次`;

    document.getElementById('kpi-participated').textContent = s.participatedUsers;
    document.getElementById('kpi-participation-rate').textContent = `作答率 ${s.participationRate}% · 未作答 ${s.unparticipatedUsers} 人`;

    document.getElementById('kpi-passed').textContent = s.passedUsers;
    document.getElementById('kpi-pass-rate').textContent = `通过率 ${s.passRate}% · 未通过 ${s.failedUsers} 人`;

    document.getElementById('kpi-avg-score').textContent = s.totalSubmissions > 0 ? s.avgScore : '-';
    document.getElementById('kpi-score-range').textContent =
      s.totalSubmissions > 0 ? `最高 ${s.maxScore} · 最低 ${s.minScore}` : '暂无交卷记录';

    renderParticipationChart(s);
    renderDistributionChart(data.scoreBuckets, data.scope);
    renderComparisonChart(data.examComparison);

    const tbody = document.getElementById('dash-recent-tbody');
    if (!data.recentRecords || data.recentRecords.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px;">暂无交卷记录</td></tr>`;
    } else {
      tbody.innerHTML = data.recentRecords.map((r) => `
        <tr>
          <td><strong>${escapeHtml(r.displayName)}</strong> <span style="color:var(--text-muted);font-size:12px;">(${escapeHtml(r.username)})</span></td>
          <td>${escapeHtml(r.department || '-')}</td>
          <td>${escapeHtml(r.examTitle)}</td>
          <td class="tabular"><strong>${r.score}</strong> / ${r.totalScore}</td>
          <td>${r.passed ? '<span class="badge badge-success">通过</span>' : '<span class="badge badge-danger">未通过</span>'}</td>
          <td class="tabular">${escapeHtml(formatDateTime(r.submittedAt))}</td>
        </tr>
      `).join('');
    }
  }

  function renderParticipationChart(s) {
    const chart = ensureChart('participation', 'chart-participation');
    if (!chart) return;
    chart.setOption({
      tooltip: {
        trigger: 'item',
        formatter: '{b}: {c} 人 ({d}%)'
      },
      legend: {
        bottom: 4,
        itemWidth: 12,
        itemHeight: 12,
        textStyle: { color: '#4b5563' }
      },
      color: ['#1d4ed8', '#e5e7eb'],
      series: [
        {
          name: '作答参与',
          type: 'pie',
          radius: ['52%', '74%'],
          center: ['50%', '46%'],
          avoidLabelOverlap: true,
          label: {
            show: true,
            position: 'center',
            formatter: () => `{rate|${s.participationRate}%}\n{lbl|作答率 (${s.participatedUsers}/${s.totalUsers})}`,
            rich: {
              rate: { fontSize: 26, fontWeight: 700, color: '#111827', lineHeight: 34 },
              lbl: { fontSize: 12, color: '#6b7280', lineHeight: 18 }
            }
          },
          labelLine: { show: false },
          itemStyle: { borderRadius: 6, borderColor: '#fff', borderWidth: 3 },
          data: [
            { value: s.participatedUsers, name: '已作答' },
            { value: s.unparticipatedUsers, name: '未作答' }
          ]
        }
      ]
    }, true);
  }

  function renderDistributionChart(buckets, scope) {
    const chart = ensureChart('distribution', 'chart-distribution');
    if (!chart) return;
    const passPct = scope && scope.totalScore > 0
      ? Math.round((scope.passingScore / scope.totalScore) * 100)
      : 60;

    chart.setOption({
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' }
      },
      grid: { left: 40, right: 20, top: 28, bottom: 38 },
      xAxis: {
        type: 'category',
        data: (buckets || []).map((b) => b.label),
        axisLine: { lineStyle: { color: '#d1d5db' } },
        axisLabel: { color: '#4b5563' }
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { color: '#6b7280' },
        splitLine: { lineStyle: { color: '#f0f2f5' } }
      },
      series: [
        {
          name: '交卷人次',
          type: 'bar',
          barMaxWidth: 42,
          data: (buckets || []).map((b, idx) => ({
            value: b.count,
            itemStyle: {
              borderRadius: [6, 6, 0, 0],
              color: idx === 0 && passPct >= 60 ? '#ef4444' : '#1d4ed8'
            }
          })),
          label: { show: true, position: 'top', color: '#374151' }
        }
      ]
    }, true);
  }

  function renderComparisonChart(comparison) {
    const chart = ensureChart('comparison', 'chart-comparison');
    if (!chart) return;
    const list = comparison || [];
    chart.setOption({
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'cross' }
      },
      legend: {
        top: 0,
        textStyle: { color: '#4b5563' }
      },
      grid: { left: 48, right: 54, top: 38, bottom: 42 },
      xAxis: {
        type: 'category',
        data: list.map((x) => x.shortTitle),
        axisLine: { lineStyle: { color: '#d1d5db' } },
        axisLabel: { color: '#4b5563' }
      },
      yAxis: [
        {
          type: 'value',
          name: '平均分',
          axisLabel: { color: '#6b7280' },
          splitLine: { lineStyle: { color: '#f0f2f5' } }
        },
        {
          type: 'value',
          name: '通过率(%)',
          min: 0,
          max: 100,
          axisLabel: { color: '#6b7280', formatter: '{value}%' },
          splitLine: { show: false }
        }
      ],
      series: [
        {
          name: '平均分',
          type: 'bar',
          barMaxWidth: 46,
          data: list.map((x) => x.avgScore),
          itemStyle: { color: '#1d4ed8', borderRadius: [6, 6, 0, 0] }
        },
        {
          name: '通过率(%)',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 8,
          data: list.map((x) => x.passRate),
          itemStyle: { color: '#059669' },
          lineStyle: { width: 3, color: '#059669' }
        }
      ]
    }, true);
  }

  // Exams & JSON Upload
  async function loadAdminExams() {
    await loadExamsCatalog();
    state.selectedExamIds.clear();
    const tbody = document.getElementById('admin-exams-tbody');
    if (state.exams.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:24px;">暂无试卷，请在上方上传 JSON 试卷</td></tr>`;
      syncSelectionUI('admin-exams-tbody', 'exams-select-all', 'btn-batch-delete-exams', 'exams-selected-count', state.selectedExamIds);
      return;
    }
    tbody.innerHTML = state.exams.map((exam) => `
      <tr>
        <td class="col-check"><input type="checkbox" data-select-id="${escapeHtml(exam.id)}" aria-label="选择试卷"></td>
        <td>
          <div style="font-weight:600;">${escapeHtml(exam.title)}</div>
          <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(exam.id)}</div>
        </td>
        <td class="tabular">${exam.questionCount} 题</td>
        <td class="tabular">${exam.totalScore} / <strong>${exam.passingScore}</strong></td>
        <td class="tabular">
          <div>${exam.durationMinutes} 分钟</div>
          <div style="font-size:12px;color:var(--text-muted);">${exam.maxAttempts > 0 ? `限 ${exam.maxAttempts} 次` : '不限次数'}</div>
        </td>
        <td class="tabular">${exam.participantCount} 人 / ${exam.submissionCount} 次</td>
        <td>${
          exam.publishStatus === 'disabled' || !exam.enabled
            ? '<span class="badge badge-neutral">已停用</span>'
            : exam.publishStatus === 'scheduled'
              ? `<span class="badge badge-warning">定时发布</span><div style="font-size:11.5px;color:var(--text-muted);margin-top:3px;" class="tabular">${escapeHtml(formatDateTime(exam.publishAt))}</div>${exam.closeAt ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;" class="tabular">截止：${escapeHtml(formatDateTime(exam.closeAt))}</div>` : ''}`
              : exam.publishStatus === 'closed'
                ? `<span class="badge badge-danger">已截止</span><div style="font-size:11.5px;color:var(--text-muted);margin-top:3px;" class="tabular">${escapeHtml(formatDateTime(exam.closeAt))}</div>`
                : `<span class="badge badge-success">已发布</span>${exam.closeAt ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:3px;" class="tabular">截止：${escapeHtml(formatDateTime(exam.closeAt))}</div>` : ''}`
        }</td>
        <td>
          <div class="table-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-preview-exam="${escapeHtml(exam.id)}">预览</button>
            <button type="button" class="btn btn-secondary btn-sm" data-edit-exam="${escapeHtml(exam.id)}">设置</button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-delete-exam="${escapeHtml(exam.id)}">删除</button>
          </div>
        </td>
      </tr>
    `).join('');
    syncSelectionUI('admin-exams-tbody', 'exams-select-all', 'btn-batch-delete-exams', 'exams-selected-count', state.selectedExamIds);
  }

  function showUploadError(msg) {
    const el = document.getElementById('upload-error');
    el.textContent = msg;
    el.classList.remove('hidden');
  }
  function hideUploadError() {
    document.getElementById('upload-error').classList.add('hidden');
  }

  function setSelectedFile(file) {
    hideUploadError();
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.json')) {
      showUploadError('请选择 .json 格式的文件');
      return;
    }
    state.selectedFile = file;
    document.getElementById('json-file-name').textContent = `已选择：${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
    document.getElementById('btn-submit-file-exam').disabled = false;
  }

  async function uploadFileExam() {
    hideUploadError();
    if (!state.selectedFile) return;
    const btn = document.getElementById('btn-submit-file-exam');
    btn.disabled = true;
    try {
      const formData = new FormData();
      formData.append('file', state.selectedFile);
      const data = await apiFetch('/api/admin/exams/upload', {
        method: 'POST',
        body: formData
      });
      state.selectedFile = null;
      document.getElementById('json-file-input').value = '';
      document.getElementById('json-file-name').textContent = '最大支持 200MB，自动校验题目、选项、分值与分数线';
      showToast(`试卷《${data.exam.title}》导入成功（${data.exam.questions.length} 题）`, 'success');
      await loadAdminExams();
    } catch (err) {
      showUploadError(err.message);
      btn.disabled = false;
    }
  }

  async function uploadPasteExam() {
    hideUploadError();
    const raw = document.getElementById('json-paste-input').value.trim();
    if (!raw) {
      showUploadError('请先粘贴试卷 JSON 内容');
      return;
    }
    const btn = document.getElementById('btn-submit-paste-exam');
    btn.disabled = true;
    try {
      const data = await apiFetch('/api/admin/exams/upload', {
        method: 'POST',
        body: { rawJson: raw }
      });
      document.getElementById('json-paste-input').value = '';
      showToast(`试卷《${data.exam.title}》导入成功（${data.exam.questions.length} 题）`, 'success');
      await loadAdminExams();
    } catch (err) {
      showUploadError(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function openJsonSchemaModal() {
    const bodyHtml = `
      <div class="schema-doc">
        <h4>一、顶层字段说明（试卷基本信息）</h4>
        <div class="table-wrap">
          <table class="schema-table">
            <thead>
              <tr>
                <th>字段名</th>
                <th>类型</th>
                <th>必填</th>
                <th>默认值</th>
                <th>说明与校验规则</th>
              </tr>
            </thead>
            <tbody>
              <tr><td><code>title</code></td><td>string</td><td><span class="req-tag">是</span></td><td>—</td><td>试卷标题，不能为空。</td></tr>
              <tr><td><code>questions</code></td><td>Array</td><td><span class="req-tag">是</span></td><td>—</td><td>题目数组，至少包含 1 道题。</td></tr>
              <tr><td><code>description</code></td><td>string</td><td>否</td><td><code>""</code></td><td>试卷简介/考试说明，展示在考生大厅卡片。</td></tr>
              <tr><td><code>durationMinutes</code></td><td>number</td><td>否</td><td><code>30</code></td><td>考试时长（分钟），范围 1 ~ 300。</td></tr>
              <tr><td><code>passingScore</code></td><td>number</td><td>否</td><td>总分 60%</td><td>及格分数线，须满足 <code>0 &lt;= passingScore &lt;= 总分</code>（总分由各题 <code>score</code> 自动求和）。</td></tr>
              <tr><td><code>maxAttempts</code></td><td>number</td><td>否</td><td><code>0</code></td><td>每人最多可作答次数（0 ~ 999）；<code>0</code> 表示不限次数，<code>1</code> 表示仅限 1 次，<code>3</code> 表示最多作答 3 次。</td></tr>
              <tr><td><code>allowRetake</code></td><td>boolean</td><td>否</td><td><code>true</code></td><td>兼容旧字段：未填 <code>maxAttempts</code> 时生效（<code>false</code> 等价于 <code>maxAttempts: 1</code>）。</td></tr>
              <tr><td><code>enabled</code></td><td>boolean</td><td>否</td><td><code>true</code></td><td>是否启用发布；<code>false</code> 时考生完全不可见。</td></tr>
              <tr><td><code>publishAt</code></td><td>string</td><td>否</td><td><code>null</code></td><td>定时发布时间（ISO 8601 格式，如 <code>2026-12-30T14:00:00+08:00</code>）；留空表示立即发布，填写未来时间则到点后自动对考生可见。</td></tr>
              <tr><td><code>closeAt</code></td><td>string</td><td>否</td><td><code>null</code></td><td>开放截止时间（ISO 8601 格式，如 <code>2026-12-31T23:59:00+08:00</code>）；留空表示长期开放。截止后考生仍可见试卷信息（未作答保持“未作答”），但无法开始作答；若与 <code>publishAt</code> 同时填写则必须晚于发布时间。</td></tr>
              <tr><td><code>id</code></td><td>string</td><td>否</td><td>自动生成</td><td>试卷 ID（仅限字母/数字/下划线/短横线）；若重复会自动加随机后缀防覆盖。</td></tr>
            </tbody>
          </table>
        </div>

        <h4>二、题目对象字段说明（<code>questions[]</code>）</h4>
        <div class="table-wrap">
          <table class="schema-table">
            <thead>
              <tr>
                <th>字段名</th>
                <th>类型</th>
                <th>必填</th>
                <th>默认值</th>
                <th>说明与校验规则</th>
              </tr>
            </thead>
            <tbody>
              <tr><td><code>stem</code></td><td>string</td><td><span class="req-tag">是</span></td><td>—</td><td>题干文本，支持 <code>\\n</code> 换行（兼容别名 <code>question</code>）。</td></tr>
              <tr><td><code>type</code></td><td>string</td><td>否</td><td>自动推断</td><td><code>single</code>（单选）、<code>multiple</code>（多选）、<code>judge</code>（判断）。省略时按 <code>answer</code> 是否为数组自动判断。</td></tr>
              <tr><td><code>options</code></td><td>Array</td><td>单/多选<span class="req-tag">必填</span></td><td>判断默认 A/B</td><td>至少 2 项；支持对象数组 <code>[{"key":"A","text":"..."}]</code> 或简写字符串数组 <code>["选项A","选项B"]</code>；判断题可省略（自动生成 A=正确 / B=错误）。</td></tr>
              <tr><td><code>answer</code></td><td>string / Array / boolean</td><td><span class="req-tag">是</span></td><td>—</td><td>标准答案（考前自动剥离）：<br>• 单选：如 <code>"A"</code><br>• 多选：数组 <code>["A","B"]</code> 或 <code>"A,B"</code>（全对才得分）<br>• 判断：支持 <code>A/B</code>、<code>true/false</code>、<code>正确/错误</code>、<code>对/错</code></td></tr>
              <tr><td><code>score</code></td><td>number</td><td>否</td><td><code>10</code></td><td>本题分值，必须大于 0（支持小数）。</td></tr>
              <tr><td><code>explanation</code></td><td>string</td><td>否</td><td><code>""</code></td><td>答案解析，交卷后在「逐题解析」中展示。</td></tr>
              <tr><td><code>id</code></td><td>string</td><td>否</td><td><code>q1, q2...</code></td><td>题目编号；同卷重复时自动追加随机后缀去重。</td></tr>
            </tbody>
          </table>
        </div>

        <h4>三、上传限制与注意事项</h4>
        <ul>
          <li>单次上传文件最大 <strong>200 MB</strong>，需使用 <strong>UTF-8</strong> 编码（兼容 UTF-8 BOM）。</li>
          <li>需符合标准 JSON 语法：键名必须双引号包裹，不支持注释及末尾多余逗号。</li>
          <li>选项中 <code>key</code> 兼容别名 <code>label</code>，<code>text</code> 兼容 <code>value</code> / <code>content</code>；同题内选项编号不可重复。</li>
        </ul>
      </div>
    `;
    openModal({
      title: '标准 JSON 试卷模板字段说明',
      bodyHtml,
      footerHtml: `
        <a href="/api/admin/exams/template" class="btn btn-secondary btn-sm" download="sample-exam.json">下载标准 JSON 模板</a>
        <button type="button" class="btn btn-primary btn-sm" data-modal-close="1">我知道了</button>
      `,
      large: true
    });
  }

  async function openPreviewExamModal(examId) {
    try {
      const data = await apiFetch(`/api/admin/exams/${encodeURIComponent(examId)}`);
      const exam = data.exam;
      const bodyHtml = `
        <div style="margin-bottom:14px;color:var(--text-secondary);font-size:13.5px;">
          总分 <strong>${exam.totalScore}</strong> · 分数线 <strong>${exam.passingScore}</strong> · 时长 <strong>${exam.durationMinutes} 分钟</strong> · 共 <strong>${exam.questions.length}</strong> 题
        </div>
        ${exam.questions.map((q, idx) => `
          <div class="preview-q-item">
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
              <strong>第 ${idx + 1} 题</strong>
              <span class="badge badge-primary">${typeLabel(q.type)}</span>
              <span class="badge badge-neutral tabular">${q.score} 分</span>
            </div>
            <div style="margin-bottom:8px;font-weight:500;">${escapeHtml(q.stem)}</div>
            <div style="font-size:13px;color:var(--text-secondary);margin-bottom:6px;">
              ${q.options.map((o) => `<div>${escapeHtml(o.key)}. ${escapeHtml(o.text)}</div>`).join('')}
            </div>
            <div style="font-size:12.5px;color:var(--success);font-weight:600;">标准答案：${escapeHtml(formatAnswerText(q.answer, q.type, q.options))}</div>
            ${q.explanation ? `<div style="font-size:12px;color:var(--text-muted);margin-top:4px;">解析：${escapeHtml(q.explanation)}</div>` : ''}
          </div>
        `).join('')}
      `;
      openModal({
        title: `试卷预览：${exam.title}`,
        bodyHtml,
        footerHtml: `<button type="button" class="btn btn-secondary" data-modal-close="1">关闭</button>`,
        large: true
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function toDateTimeLocalValue(iso) {
    const d = iso ? new Date(iso) : new Date(Date.now() + 60 * 60 * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function openEditExamModal(examId) {
    const exam = state.exams.find((e) => e.id === examId);
    if (!exam) return;
    const initialMode = !exam.enabled
      ? 'disabled'
      : (exam.publishStatus === 'scheduled' ? 'scheduled' : 'immediate');
    const initialPublishVal = initialMode === 'scheduled'
      ? toDateTimeLocalValue(exam.publishAt)
      : toDateTimeLocalValue(null);
    const initialCloseVal = exam.closeAt ? toDateTimeLocalValue(exam.closeAt) : '';

    openModal({
      title: '编辑试卷设置',
      bodyHtml: `
        <div id="modal-form-error" class="form-error hidden"></div>
        <div class="form-group">
          <label class="form-label">试卷标题</label>
          <input id="edit-exam-title" class="form-input" value="${escapeHtml(exam.title)}">
        </div>
        <div class="form-group">
          <label class="form-label">试卷简介</label>
          <input id="edit-exam-desc" class="form-input" value="${escapeHtml(exam.description || '')}">
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">及格分数线 (满分 ${exam.totalScore})</label>
            <input id="edit-exam-pass" class="form-input" type="number" min="0" max="${exam.totalScore}" step="0.5" value="${exam.passingScore}">
          </div>
          <div class="form-group">
            <label class="form-label">考试时长 (分钟)</label>
            <input id="edit-exam-duration" class="form-input" type="number" min="1" max="300" value="${exam.durationMinutes}">
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">最多作答次数（0 表示不限次数）</label>
          <input id="edit-exam-max-attempts" class="form-input" type="number" min="0" max="999" step="1" value="${Number(exam.maxAttempts) || 0}">
          <span class="form-hint">填 0 表示不限次数；填 1 表示仅限 1 次；填 2 表示每人最多作答 2 次。可在“用户管理”中为单个用户重置次数。</span>
        </div>
        <div class="form-group">
          <label class="form-label" for="edit-exam-publish-mode">发布方式（考生可见性）</label>
          <select id="edit-exam-publish-mode" class="form-select">
            <option value="immediate" ${initialMode === 'immediate' ? 'selected' : ''}>立即发布（考生立即可见）</option>
            <option value="scheduled" ${initialMode === 'scheduled' ? 'selected' : ''}>定时发布（到达设定时间后自动对考生可见）</option>
            <option value="disabled" ${initialMode === 'disabled' ? 'selected' : ''}>已停用 / 暂不发布（考生不可见）</option>
          </select>
        </div>
        <div id="edit-exam-publish-at-wrap" class="form-group ${initialMode === 'scheduled' ? '' : 'hidden'}">
          <label class="form-label" for="edit-exam-publish-at">定时发布时间</label>
          <input id="edit-exam-publish-at" class="form-input" type="datetime-local" value="${escapeHtml(initialPublishVal)}">
          <span class="form-hint">到达该时间前，考生大厅不展示该试卷且无法开考；到点后自动对考生可见，无需人工操作。</span>
        </div>
        <div class="form-group">
          <label class="form-label" for="edit-exam-close-at">开放截止时间（留空表示长期开放）</label>
          <div style="display:flex;gap:8px;align-items:center;">
            <input id="edit-exam-close-at" class="form-input" type="datetime-local" value="${escapeHtml(initialCloseVal)}" style="flex:1;">
            <button type="button" id="btn-clear-close-at" class="btn btn-secondary btn-sm">清空</button>
          </div>
          <span class="form-hint">截止后，考生大厅仍展示试卷信息（未作答保持“未作答”状态），但无法再点击开始答题；已提交成绩仍可查看解析。</span>
        </div>
        <div style="margin-top:4px;padding:8px 10px;border:1px solid var(--border-color);border-radius:var(--radius-sm);background:var(--bg-canvas);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-secondary);">
          <span id="edit-exam-time-status" class="tabular">正在获取服务端校时状态...</span>
          <button type="button" id="btn-sync-server-time" class="btn btn-secondary btn-sm" style="padding:3px 9px;font-size:12px;">立即在线校时</button>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close="1">取消</button>
        <button type="button" class="btn btn-primary" id="btn-save-exam-edit">保存设置</button>
      `
    });

    const modeSelect = document.getElementById('edit-exam-publish-mode');
    const publishWrap = document.getElementById('edit-exam-publish-at-wrap');
    const publishInput = document.getElementById('edit-exam-publish-at');
    const closeInput = document.getElementById('edit-exam-close-at');
    const clearCloseBtn = document.getElementById('btn-clear-close-at');
    const timeStatusEl = document.getElementById('edit-exam-time-status');
    const syncTimeBtn = document.getElementById('btn-sync-server-time');

    clearCloseBtn.addEventListener('click', () => {
      closeInput.value = '';
    });

    function renderTimeSyncInfo(st) {
      if (!timeStatusEl) return;
      const nowStr = formatDateTime(st.serverNowIso);
      const offsetSec = (Number(st.offsetMs || 0) / 1000).toFixed(1);
      if (st.synced) {
        timeStatusEl.textContent = `校准时间：${nowStr}（在线校时已同步，偏差 ${offsetSec}s）`;
      } else {
        const reason = st.lastError ? `：${st.lastError}` : '';
        timeStatusEl.textContent = `当前时间：${nowStr}（本机时钟${reason}）`;
      }
    }

    apiFetch('/api/admin/time').then(renderTimeSyncInfo).catch(() => {
      if (timeStatusEl) timeStatusEl.textContent = '无法获取校时状态';
    });

    syncTimeBtn.addEventListener('click', async () => {
      syncTimeBtn.disabled = true;
      syncTimeBtn.textContent = '校时中...';
      try {
        const st = await apiFetch('/api/admin/time/sync', { method: 'POST' });
        renderTimeSyncInfo(st);
        if (st.synced) {
          showToast(`在线校时成功（偏差 ${(st.offsetMs / 1000).toFixed(1)} 秒）`, 'success');
        } else {
          showToast(st.lastError ? `在线校时失败（${st.lastError}），继续使用本机时钟` : '当前未启用在线校时', 'warning');
        }
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        syncTimeBtn.disabled = false;
        syncTimeBtn.textContent = '立即在线校时';
      }
    });

    modeSelect.addEventListener('change', () => {
      const isScheduled = modeSelect.value === 'scheduled';
      publishWrap.classList.toggle('hidden', !isScheduled);
      if (isScheduled && !publishInput.value) {
        publishInput.value = toDateTimeLocalValue(null);
      }
    });

    document.getElementById('btn-save-exam-edit').addEventListener('click', async () => {
      const errEl = document.getElementById('modal-form-error');
      errEl.classList.add('hidden');
      const mode = modeSelect.value;
      let enabled = true;
      let publishAt = null;
      if (mode === 'disabled') {
        enabled = false;
        publishAt = null;
      } else if (mode === 'scheduled') {
        if (!publishInput.value) {
          errEl.textContent = '请选择定时发布时间';
          errEl.classList.remove('hidden');
          return;
        }
        const parsed = new Date(publishInput.value);
        if (Number.isNaN(parsed.getTime())) {
          errEl.textContent = '定时发布时间格式无效';
          errEl.classList.remove('hidden');
          return;
        }
        enabled = true;
        publishAt = parsed.toISOString();
      }

      let closeAt = null;
      if (closeInput.value) {
        const parsedClose = new Date(closeInput.value);
        if (Number.isNaN(parsedClose.getTime())) {
          errEl.textContent = '开放截止时间格式无效';
          errEl.classList.remove('hidden');
          return;
        }
        if (publishAt && parsedClose.getTime() <= new Date(publishAt).getTime()) {
          errEl.textContent = '开放截止时间必须晚于定时发布时间';
          errEl.classList.remove('hidden');
          return;
        }
        closeAt = parsedClose.toISOString();
      }

      try {
        await apiFetch(`/api/admin/exams/${encodeURIComponent(exam.id)}`, {
          method: 'PATCH',
          body: {
            title: document.getElementById('edit-exam-title').value.trim(),
            description: document.getElementById('edit-exam-desc').value.trim(),
            passingScore: Number(document.getElementById('edit-exam-pass').value),
            durationMinutes: Number(document.getElementById('edit-exam-duration').value),
            maxAttempts: Number(document.getElementById('edit-exam-max-attempts').value),
            enabled,
            publishAt,
            closeAt
          }
        });
        closeModal();
        showToast('试卷设置已更新', 'success');
        await loadAdminExams();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });
  }

  async function deleteExam(examId) {
    const exam = state.exams.find((e) => e.id === examId);
    if (!exam) return;
    if (!window.confirm(`确认删除试卷《${exam.title}》吗？已有历史答题记录仍会保留。`)) return;
    try {
      await apiFetch(`/api/admin/exams/${encodeURIComponent(examId)}`, { method: 'DELETE' });
      showToast('试卷已删除', 'success');
      await loadAdminExams();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderPagination(containerId, { page, pageSize, total, totalPages }, onChange) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (total === 0) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    el.classList.remove('hidden');

    const pages = [];
    if (totalPages <= 7) {
      for (let i = 1; i <= totalPages; i++) pages.push(i);
    } else {
      pages.push(1);
      if (page > 3) pages.push('...');
      const start = Math.max(2, page - 1);
      const end = Math.min(totalPages - 1, page + 1);
      for (let i = start; i <= end; i++) pages.push(i);
      if (page < totalPages - 2) pages.push('...');
      pages.push(totalPages);
    }

    const sizes = [10, 20, 50, 100];
    el.innerHTML = `
      <div class="pagination-info tabular">
        <span>共 <strong>${total}</strong> 条 · 第 <strong>${page}</strong> / ${totalPages} 页</span>
        <select class="pagination-size" data-page-size-select>
          ${sizes.map((s) => `<option value="${s}" ${s === pageSize ? 'selected' : ''}>${s} 条/页</option>`).join('')}
        </select>
      </div>
      <div class="pagination-controls tabular">
        <button type="button" class="page-btn" data-goto-page="1" ${page <= 1 ? 'disabled' : ''}>首页</button>
        <button type="button" class="page-btn" data-goto-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
        ${pages.map((p) => p === '...'
          ? '<span class="page-ellipsis">…</span>'
          : `<button type="button" class="page-btn ${p === page ? 'active' : ''}" data-goto-page="${p}">${p}</button>`
        ).join('')}
        <button type="button" class="page-btn" data-goto-page="${page + 1}" ${page >= totalPages ? 'disabled' : ''}>下一页</button>
        <button type="button" class="page-btn" data-goto-page="${totalPages}" ${page >= totalPages ? 'disabled' : ''}>末页</button>
      </div>
    `;

    el.querySelectorAll('[data-goto-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextPage = Number(btn.dataset.gotoPage);
        if (nextPage >= 1 && nextPage <= totalPages && nextPage !== page) {
          onChange(nextPage, pageSize);
        }
      });
    });
    const sizeSelect = el.querySelector('[data-page-size-select]');
    if (sizeSelect) {
      sizeSelect.addEventListener('change', () => {
        onChange(1, Number(sizeSelect.value) || 20);
      });
    }
  }

  // Users Management
  async function loadUsers() {
    const q = document.getElementById('user-search-input').value.trim();
    const role = document.getElementById('user-role-filter').value;
    try {
      const data = await apiFetch(
        `/api/admin/users?q=${encodeURIComponent(q)}&role=${encodeURIComponent(role)}&page=${state.usersPage}&pageSize=${state.usersPageSize}`
      );
      state.usersPage = data.page || 1;
      state.usersPageSize = data.pageSize || state.usersPageSize;
      renderUsers(data.users || []);
      renderPagination('users-pagination', {
        page: state.usersPage,
        pageSize: state.usersPageSize,
        total: data.total || 0,
        totalPages: data.totalPages || 1
      }, (nextPage, nextSize) => {
        state.usersPage = nextPage;
        state.usersPageSize = nextSize;
        loadUsers();
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderUsers(users) {
    state.selectedUserIds.clear();
    const tbody = document.getElementById('admin-users-tbody');
    if (users.length === 0) {
      tbody.innerHTML = `<tr><td colspan="10" style="text-align:center;color:var(--text-muted);padding:24px;">未找到匹配用户</td></tr>`;
      syncSelectionUI('admin-users-tbody', 'users-select-all', 'btn-batch-delete-users', 'users-selected-count', state.selectedUserIds);
      return;
    }
    tbody.innerHTML = users.map((u) => {
      const isSelf = state.admin && u.id === state.admin.id;
      return `
      <tr>
        <td class="col-check"><input type="checkbox" data-select-id="${escapeHtml(u.id)}" ${isSelf ? 'disabled title="当前登录管理员不可删除"' : ''} aria-label="选择用户"></td>
        <td style="font-weight:600;">${escapeHtml(u.username)}</td>
        <td>${escapeHtml(u.displayName || '-')}</td>
        <td>${escapeHtml(u.department || '-')}</td>
        <td>${u.role === 'admin' ? '<span class="badge badge-primary">管理员</span>' : '<span class="badge badge-neutral">考生</span>'}</td>
        <td>${u.status === 'active' ? '<span class="badge badge-success">正常</span>' : '<span class="badge badge-danger">已禁用</span>'}</td>
        <td class="tabular">${u.submissionCount} 次</td>
        <td class="tabular">${u.bestScore !== null ? `${u.bestScore} 分` : '-'}</td>
        <td class="tabular">${u.lastSubmittedAt ? escapeHtml(formatDateTime(u.lastSubmittedAt)) : '-'}</td>
        <td>
          <div class="table-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-edit-user='${escapeHtml(JSON.stringify({ id: u.id, username: u.username, displayName: u.displayName, department: u.department, role: u.role, status: u.status }))}'>编辑</button>
            ${u.role === 'user' ? `<button type="button" class="btn btn-secondary btn-sm" data-reset-user-attempts="${escapeHtml(u.id)}">重置次数</button>` : ''}
            <button type="button" class="btn btn-ghost btn-sm" data-toggle-user-status="${escapeHtml(u.id)}" data-next-status="${u.status === 'active' ? 'disabled' : 'active'}">${u.status === 'active' ? '禁用' : '启用'}</button>
            ${!isSelf ? `<button type="button" class="btn btn-danger-outline btn-sm" data-delete-user="${escapeHtml(u.id)}" data-username="${escapeHtml(u.username)}">删除</button>` : ''}
          </div>
        </td>
      </tr>
    `;
    }).join('');
    syncSelectionUI('admin-users-tbody', 'users-select-all', 'btn-batch-delete-users', 'users-selected-count', state.selectedUserIds);
  }

  async function openResetUserAttemptsModal(userId) {
    try {
      const data = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/attempts`);
      const u = data.user;
      const exams = data.exams || [];

      const examOptionsHtml = `<option value="all">全部试卷（清空全部答题记录与草稿，彻底恢复未作答）</option>` +
        exams.map((e) => {
          const limitText = e.maxAttempts > 0 ? `已考 ${e.usedAttempts}/${e.maxAttempts} 次` : `已考 ${e.usedAttempts} 次 · 不限`;
          const draftTag = e.hasDraft ? ' · 答题中' : '';
          return `<option value="${escapeHtml(e.examId)}">${escapeHtml(e.examTitle)}（${limitText}${draftTag}）</option>`;
        }).join('');

      const rowsHtml = exams.length === 0
        ? '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);padding:14px;">暂无试卷</td></tr>'
        : exams.map((e) => `
          <tr>
            <td style="font-weight:500;">${escapeHtml(e.examTitle)}</td>
            <td class="tabular">${e.maxAttempts > 0 ? `${e.usedAttempts} / ${e.maxAttempts} 次` : `${e.usedAttempts} 次（不限）`}</td>
            <td>${e.hasDraft ? '<span class="badge badge-warning">答题中</span>' : (e.maxAttempts > 0 && e.usedAttempts >= e.maxAttempts ? '<span class="badge badge-danger">已达上限</span>' : (e.usedAttempts === 0 ? '<span class="badge badge-neutral">未作答</span>' : '<span class="badge badge-success">可继续作答</span>'))}</td>
            <td class="tabular" style="font-size:12px;color:var(--text-muted);">${e.resetAt ? escapeHtml(formatDateTime(e.resetAt)) : '-'}</td>
          </tr>
        `).join('');

      openModal({
        title: `重置答题次数：${u.displayName || u.username}`,
        bodyHtml: `
          <div id="modal-form-error" class="form-error hidden"></div>
          <p style="font-size:13px;color:var(--text-secondary);margin-bottom:14px;">
            账号：<strong>${escapeHtml(u.username)}</strong>（${escapeHtml(u.department || '未分组')}）
          </p>
          <div class="form-group">
            <label class="form-label" for="reset-attempts-exam">选择需要重置的试卷</label>
            <select id="reset-attempts-exam" class="form-select">${examOptionsHtml}</select>
            <span class="form-hint">重置后将彻底清除该用户对应试卷的历史答题记录、未交卷草稿及自动收卷定时器，使前台、看板与 Excel 报表均恢复为「未作答」状态并重新拥有完整作答次数。</span>
          </div>
          <div class="table-wrap" style="border:1px solid var(--border-color);border-radius:var(--radius-sm);">
            <table class="data-table" style="min-width:0;">
              <thead>
                <tr>
                  <th>试卷</th>
                  <th>已考 / 上限</th>
                  <th>状态</th>
                  <th>上次重置</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        `,
        footerHtml: `
          <button type="button" class="btn btn-secondary" data-modal-close="1">取消</button>
          <button type="button" class="btn btn-danger" id="btn-confirm-reset-attempts">确认彻底重置</button>
        `,
        large: true
      });

      document.getElementById('btn-confirm-reset-attempts').addEventListener('click', async () => {
        const examSelect = document.getElementById('reset-attempts-exam');
        const examId = examSelect.value || 'all';
        const scopeLabel = examId === 'all' ? '全部试卷' : examSelect.options[examSelect.selectedIndex].text;
        if (!window.confirm(`确认将「${u.displayName || u.username}」在「${scopeLabel}」的答题记录与进度彻底重置为未作答吗？此操作不可恢复。`)) {
          return;
        }
        try {
          const res = await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}/reset-attempts`, {
            method: 'POST',
            body: { examId }
          });
          closeModal();
          showToast(`已重置为未作答（清除 ${res.clearedRecords} 条成绩记录、${res.clearedDrafts} 份草稿）`, 'success');
          loadUsers();
        } catch (err) {
          const el = document.getElementById('modal-form-error');
          el.textContent = err.message;
          el.classList.remove('hidden');
        }
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function openAddUserModal() {
    openModal({
      title: '新增用户',
      bodyHtml: `
        <div id="modal-form-error" class="form-error hidden"></div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">账号</label>
            <input id="new-user-username" class="form-input" placeholder="如：zhangsan">
          </div>
          <div class="form-group">
            <label class="form-label">初始密码</label>
            <input id="new-user-password" class="form-input" type="password" placeholder="至少 6 位" value="123456">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">姓名</label>
            <input id="new-user-name" class="form-input" placeholder="如：张三">
          </div>
          <div class="form-group">
            <label class="form-label">部门/班级</label>
            <input id="new-user-dept" class="form-input" placeholder="如：研发二组">
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">角色</label>
          <select id="new-user-role" class="form-select">
            <option value="user">普通考生</option>
            <option value="admin">管理员</option>
          </select>
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close="1">取消</button>
        <button type="button" class="btn btn-primary" id="btn-create-user-confirm">创建用户</button>
      `
    });
    document.getElementById('btn-create-user-confirm').addEventListener('click', async () => {
      try {
        const newUserPassword = document.getElementById('new-user-password').value;
        const newUserBody = {
          username: document.getElementById('new-user-username').value.trim(),
          displayName: document.getElementById('new-user-name').value.trim(),
          department: document.getElementById('new-user-dept').value.trim(),
          role: document.getElementById('new-user-role').value
        };
        await authPost('/api/admin/users', async () => {
          const enc = await encryptPassword(newUserPassword);
          return { ...newUserBody, encryptedPassword: enc.encryptedPassword, keyId: enc.keyId };
        });
        closeModal();
        showToast('用户创建成功', 'success');
        loadUsers();
      } catch (err) {
        const el = document.getElementById('modal-form-error');
        el.textContent = err.message;
        el.classList.remove('hidden');
      }
    });
  }

  function openBatchUserModal() {
    openModal({
      title: '批量导入用户（JSON 数组）',
      bodyHtml: `
        <div id="modal-form-error" class="form-error hidden"></div>
        <p class="form-hint" style="margin-bottom:10px;">每项支持 username、displayName、department、password（默认 123456）、role。</p>
        <textarea id="batch-users-json" class="form-textarea" rows="8">[
  { "username": "dave", "displayName": "赵明", "department": "运维部", "password": "123456" },
  { "username": "emma", "displayName": "孙雨桐", "department": "设计部", "password": "123456" }
]</textarea>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close="1">取消</button>
        <button type="button" class="btn btn-primary" id="btn-batch-user-confirm">开始导入</button>
      `
    });
    document.getElementById('btn-batch-user-confirm').addEventListener('click', async () => {
      try {
        const parsed = JSON.parse(document.getElementById('batch-users-json').value);
        if (!Array.isArray(parsed) || parsed.length === 0) {
          throw new Error('请提供非空的用户 JSON 数组');
        }
        const res = await authPost('/api/admin/users/batch', async () => {
          const encryptedUsers = await Promise.all(
            parsed.map(async (item) => {
              const { password, ...rest } = item || {};
              const enc = await encryptPassword(password !== undefined ? String(password) : '123456');
              return { ...rest, encryptedPassword: enc.encryptedPassword, keyId: enc.keyId };
            })
          );
          return { users: encryptedUsers };
        });
        closeModal();
        showToast(`成功导入 ${res.createdCount} 人，跳过 ${res.skippedCount} 人`, 'success');
        loadUsers();
      } catch (err) {
        const el = document.getElementById('modal-form-error');
        el.textContent = err.message;
        el.classList.remove('hidden');
      }
    });
  }

  function openEditUserModal(u) {
    openModal({
      title: `编辑用户：${u.username}`,
      bodyHtml: `
        <div id="modal-form-error" class="form-error hidden"></div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">姓名</label>
            <input id="edit-user-name" class="form-input" value="${escapeHtml(u.displayName || '')}">
          </div>
          <div class="form-group">
            <label class="form-label">部门/班级</label>
            <input id="edit-user-dept" class="form-input" value="${escapeHtml(u.department || '')}">
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label class="form-label">角色</label>
            <select id="edit-user-role" class="form-select">
              <option value="user" ${u.role === 'user' ? 'selected' : ''}>普通考生</option>
              <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理员</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">状态</label>
            <select id="edit-user-status" class="form-select">
              <option value="active" ${u.status === 'active' ? 'selected' : ''}>正常</option>
              <option value="disabled" ${u.status === 'disabled' ? 'selected' : ''}>已禁用</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">重置密码（留空则不修改）</label>
          <input id="edit-user-password" class="form-input" type="password" placeholder="至少 6 位新密码">
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close="1">取消</button>
        <button type="button" class="btn btn-primary" id="btn-save-user-edit">保存修改</button>
      `
    });
    document.getElementById('btn-save-user-edit').addEventListener('click', async () => {
      try {
        const resetPassword = document.getElementById('edit-user-password').value;
        const editBody = {
          displayName: document.getElementById('edit-user-name').value.trim(),
          department: document.getElementById('edit-user-dept').value.trim(),
          role: document.getElementById('edit-user-role').value,
          status: document.getElementById('edit-user-status').value
        };
        if (resetPassword) {
          const enc = await encryptPassword(resetPassword);
          editBody.encryptedPassword = enc.encryptedPassword;
          editBody.keyId = enc.keyId;
        }
        await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, {
          method: 'PATCH',
          body: editBody
        });
        closeModal();
        showToast('用户信息已更新', 'success');
        loadUsers();
      } catch (err) {
        const el = document.getElementById('modal-form-error');
        el.textContent = err.message;
        el.classList.remove('hidden');
      }
    });
  }

  // Records & Excel Export
  async function loadRecords() {
    const examId = document.getElementById('rec-exam-filter').value || 'all';
    const passed = document.getElementById('rec-passed-filter').value || 'all';
    const q = document.getElementById('rec-search-input').value.trim();
    try {
      const data = await apiFetch(
        `/api/admin/records?examId=${encodeURIComponent(examId)}&passed=${encodeURIComponent(passed)}&q=${encodeURIComponent(q)}&page=${state.recordsPage}&pageSize=${state.recordsPageSize}`
      );
      state.recordsPage = data.page || 1;
      state.recordsPageSize = data.pageSize || state.recordsPageSize;
      renderRecords(data.records || []);
      renderPagination('records-pagination', {
        page: state.recordsPage,
        pageSize: state.recordsPageSize,
        total: data.total || 0,
        totalPages: data.totalPages || 1
      }, (nextPage, nextSize) => {
        state.recordsPage = nextPage;
        state.recordsPageSize = nextSize;
        loadRecords();
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderRecords(records) {
    state.selectedRecordIds.clear();
    const tbody = document.getElementById('admin-records-tbody');
    const empty = document.getElementById('admin-records-empty');
    if (records.length === 0) {
      tbody.innerHTML = '';
      empty.classList.remove('hidden');
      syncSelectionUI('admin-records-tbody', 'records-select-all', 'btn-batch-delete-records', 'records-selected-count', state.selectedRecordIds);
      return;
    }
    empty.classList.add('hidden');
    tbody.innerHTML = records.map((r) => `
      <tr>
        <td class="col-check"><input type="checkbox" data-select-id="${escapeHtml(r.recordId)}" aria-label="选择答题记录"></td>
        <td><strong>${escapeHtml(r.displayName)}</strong><div style="font-size:12px;color:var(--text-muted);">${escapeHtml(r.username)}</div></td>
        <td>${escapeHtml(r.department || '-')}</td>
        <td>${escapeHtml(r.examTitle)}</td>
        <td class="tabular"><strong>${r.score}</strong> / ${r.totalScore}</td>
        <td class="tabular">${r.passingScore}</td>
        <td>${r.passed ? '<span class="badge badge-success">通过</span>' : '<span class="badge badge-danger">未通过</span>'}</td>
        <td class="tabular">${r.accuracy}%</td>
        <td class="tabular">${escapeHtml(formatDuration(r.durationSeconds))}</td>
        <td class="tabular">${escapeHtml(formatDateTime(r.submittedAt))}</td>
        <td>
          <div class="table-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-view-admin-rec="${escapeHtml(r.recordId)}">详情</button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-del-admin-rec="${escapeHtml(r.recordId)}">删除</button>
          </div>
        </td>
      </tr>
    `).join('');
    syncSelectionUI('admin-records-tbody', 'records-select-all', 'btn-batch-delete-records', 'records-selected-count', state.selectedRecordIds);
  }

  async function openRecordDetailModal(recordId) {
    try {
      const data = await apiFetch(`/api/admin/records/${encodeURIComponent(recordId)}`);
      const r = data.record;
      const bodyHtml = `
        <div style="display:flex;flex-wrap:wrap;gap:12px;margin-bottom:16px;font-size:13.5px;">
          <span>考生：<strong>${escapeHtml(r.displayName)} (${escapeHtml(r.username)})</strong></span>
          <span>得分：<strong style="color:${r.passed ? 'var(--success)' : 'var(--danger)'}">${r.score} / ${r.totalScore}</strong></span>
          <span>分数线：<strong>${r.passingScore}</strong></span>
          <span>状态：${r.passed ? '<span class="badge badge-success">通过</span>' : '<span class="badge badge-danger">未通过</span>'}</span>
        </div>
        ${(r.details || []).map((d) => `
          <div class="preview-q-item">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
              <span><strong>第 ${d.index} 题</strong> · ${typeLabel(d.type)} ${d.flagged ? '<span class="badge badge-warning">⚑ 已标记</span>' : ''}</span>
              ${d.isCorrect ? '<span class="badge badge-success">正确</span>' : (d.isUnanswered ? '<span class="badge badge-neutral">未答</span>' : '<span class="badge badge-danger">错误</span>')}
            </div>
            <div style="margin-bottom:6px;font-weight:500;">${escapeHtml(d.stem)}</div>
            <div style="font-size:12.5px;color:var(--text-secondary);">
              作答：<strong>${escapeHtml(formatAnswerText(d.userAnswer, d.type, d.options))}</strong> · 标准答案：<strong style="color:var(--success);">${escapeHtml(formatAnswerText(d.correctAnswer, d.type, d.options))}</strong> · 得分：${d.earnedScore}/${d.maxScore}
            </div>
          </div>
        `).join('')}
      `;
      openModal({
        title: `答题详情：${r.examTitle}`,
        bodyHtml,
        footerHtml: `<button type="button" class="btn btn-secondary" data-modal-close="1">关闭</button>`,
        large: true
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function triggerExcelExport() {
    const url = '/api/admin/export/excel?examId=all&passed=all&includeUnsubmitted=true';
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast('正在导出个人最高成绩 Excel...', 'success');
  }

  // Event Wiring
  document.getElementById('form-admin-login').addEventListener('submit', handleAdminLogin);
  document.getElementById('btn-admin-logout').addEventListener('click', handleAdminLogout);

  document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.adminTab));
  });
  document.getElementById('btn-goto-records').addEventListener('click', () => switchTab('records'));

  document.getElementById('btn-open-sidebar').addEventListener('click', () => {
    document.getElementById('admin-sidebar').classList.add('open');
    document.getElementById('sidebar-backdrop').classList.add('open');
  });
  document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebar);

  document.getElementById('dash-exam-filter').addEventListener('change', loadDashboard);
  document.getElementById('btn-dash-refresh').addEventListener('click', loadDashboard);
  document.getElementById('btn-topbar-export').addEventListener('click', triggerExcelExport);

  // Upload tabs & dropzone
  document.getElementById('upload-mode-file').addEventListener('click', () => {
    document.getElementById('upload-mode-file').classList.add('active');
    document.getElementById('upload-mode-paste').classList.remove('active');
    document.getElementById('upload-file-panel').classList.remove('hidden');
    document.getElementById('upload-paste-panel').classList.add('hidden');
    hideUploadError();
  });
  document.getElementById('upload-mode-paste').addEventListener('click', () => {
    document.getElementById('upload-mode-paste').classList.add('active');
    document.getElementById('upload-mode-file').classList.remove('active');
    document.getElementById('upload-paste-panel').classList.remove('hidden');
    document.getElementById('upload-file-panel').classList.add('hidden');
    hideUploadError();
  });

  const dropzone = document.getElementById('json-dropzone');
  const fileInput = document.getElementById('json-file-input');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      setSelectedFile(e.dataTransfer.files[0]);
    }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) {
      setSelectedFile(fileInput.files[0]);
    }
  });

  document.getElementById('btn-open-json-schema').addEventListener('click', openJsonSchemaModal);
  document.getElementById('btn-submit-file-exam').addEventListener('click', uploadFileExam);
  document.getElementById('btn-submit-paste-exam').addEventListener('click', uploadPasteExam);
  document.getElementById('btn-load-sample-paste').addEventListener('click', () => {
    document.getElementById('json-paste-input').value = JSON.stringify({
      title: '快速测试卷',
      description: '通过后台粘贴 JSON 创建',
      durationMinutes: 10,
      passingScore: 60,
      allowRetake: true,
      questions: [
        {
          id: 't1',
          type: 'single',
          stem: '1 + 1 等于？',
          options: [
            { key: 'A', text: '1' },
            { key: 'B', text: '2' },
            { key: 'C', text: '3' }
          ],
          answer: 'B',
          score: 50,
          explanation: '基础算术。'
        },
        {
          id: 't2',
          type: 'judge',
          stem: '地球围绕太阳公转。',
          answer: 'A',
          score: 50,
          explanation: '正确。'
        }
      ]
    }, null, 2);
  });

  document.getElementById('btn-refresh-admin-exams').addEventListener('click', loadAdminExams);
  document.getElementById('admin-exams-tbody').addEventListener('click', (e) => {
    const p = e.target.closest('[data-preview-exam]');
    if (p) return openPreviewExamModal(p.dataset.previewExam);
    const ed = e.target.closest('[data-edit-exam]');
    if (ed) return openEditExamModal(ed.dataset.editExam);
    const del = e.target.closest('[data-delete-exam]');
    if (del) return deleteExam(del.dataset.deleteExam);
  });

  let userSearchTimer = null;
  let recSearchTimer = null;

  // Users events
  document.getElementById('user-search-input').addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(() => {
      state.usersPage = 1;
      loadUsers();
    }, 200);
  });
  document.getElementById('user-role-filter').addEventListener('change', () => {
    state.usersPage = 1;
    loadUsers();
  });
  document.getElementById('btn-open-add-user').addEventListener('click', openAddUserModal);
  document.getElementById('btn-open-batch-user').addEventListener('click', openBatchUserModal);
  document.getElementById('admin-users-tbody').addEventListener('click', async (e) => {
    const ed = e.target.closest('[data-edit-user]');
    if (ed) return openEditUserModal(JSON.parse(ed.dataset.editUser));

    const rst = e.target.closest('[data-reset-user-attempts]');
    if (rst) return openResetUserAttemptsModal(rst.dataset.resetUserAttempts);

    const tog = e.target.closest('[data-toggle-user-status]');
    if (tog) {
      try {
        await apiFetch(`/api/admin/users/${encodeURIComponent(tog.dataset.toggleUserStatus)}`, {
          method: 'PATCH',
          body: { status: tog.dataset.nextStatus }
        });
        showToast('账号状态已更新', 'success');
        loadUsers();
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const del = e.target.closest('[data-delete-user]');
    if (del) {
      if (!window.confirm(`确认删除账号 "${del.dataset.username}" 吗？删除后该用户的答题记录、草稿与在线会话将一并清除。`)) return;
      try {
        await apiFetch(`/api/admin/users/${encodeURIComponent(del.dataset.deleteUser)}`, { method: 'DELETE' });
        showToast('账号已删除', 'success');
        loadUsers();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  // Records events
  document.getElementById('rec-exam-filter').addEventListener('change', () => {
    state.recordsPage = 1;
    loadRecords();
  });
  document.getElementById('rec-passed-filter').addEventListener('change', () => {
    state.recordsPage = 1;
    loadRecords();
  });
  document.getElementById('rec-search-input').addEventListener('input', () => {
    clearTimeout(recSearchTimer);
    recSearchTimer = setTimeout(() => {
      state.recordsPage = 1;
      loadRecords();
    }, 200);
  });
  document.getElementById('admin-records-tbody').addEventListener('click', async (e) => {
    const v = e.target.closest('[data-view-admin-rec]');
    if (v) return openRecordDetailModal(v.dataset.viewAdminRec);

    const d = e.target.closest('[data-del-admin-rec]');
    if (d) {
      if (!window.confirm('确认删除该条答题记录吗？')) return;
      try {
        await apiFetch(`/api/admin/records/${encodeURIComponent(d.dataset.delAdminRec)}`, { method: 'DELETE' });
        showToast('记录已删除', 'success');
        loadRecords();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  // Batch selection & deletion wiring
  wireSelectionEvents({
    tbodyId: 'admin-exams-tbody',
    selectAllId: 'exams-select-all',
    btnId: 'btn-batch-delete-exams',
    countId: 'exams-selected-count',
    selectedSet: state.selectedExamIds,
    onBatchDelete: async (ids) => {
      if (!window.confirm(`确认批量删除选中的 ${ids.length} 套试卷吗？已有历史答题记录仍会保留。`)) return;
      try {
        const res = await apiFetch('/api/admin/exams/batch-delete', { method: 'POST', body: { ids } });
        showToast(`已批量删除 ${res.deletedCount} 套试卷`, 'success');
        await loadAdminExams();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  wireSelectionEvents({
    tbodyId: 'admin-users-tbody',
    selectAllId: 'users-select-all',
    btnId: 'btn-batch-delete-users',
    countId: 'users-selected-count',
    selectedSet: state.selectedUserIds,
    onBatchDelete: async (ids) => {
      if (!window.confirm(`确认批量删除选中的 ${ids.length} 个用户账号吗？删除后这些用户的答题记录、草稿与在线会话将一并清除，此操作不可恢复。`)) return;
      try {
        const res = await apiFetch('/api/admin/users/batch-delete', { method: 'POST', body: { ids } });
        const extra = res.skippedCount ? `，跳过 ${res.skippedCount} 个` : '';
        showToast(`已批量删除 ${res.deletedCount} 个账号${extra}`, 'success');
        loadUsers();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  wireSelectionEvents({
    tbodyId: 'admin-records-tbody',
    selectAllId: 'records-select-all',
    btnId: 'btn-batch-delete-records',
    countId: 'records-selected-count',
    selectedSet: state.selectedRecordIds,
    onBatchDelete: async (ids) => {
      if (!window.confirm(`确认批量删除选中的 ${ids.length} 条答题记录吗？此操作不可恢复。`)) return;
      try {
        const res = await apiFetch('/api/admin/records/batch-delete', { method: 'POST', body: { ids } });
        showToast(`已批量删除 ${res.deletedCount} 条答题记录`, 'success');
        loadRecords();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  // Modal close handlers
  document.getElementById('btn-close-admin-modal').addEventListener('click', closeModal);
  document.getElementById('admin-modal').addEventListener('click', (e) => {
    if (e.target.id === 'admin-modal' || e.target.closest('[data-modal-close]')) {
      closeModal();
    }
  });

  // Enter key submits admin login form from anywhere on the login page
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const loginView = document.getElementById('admin-login-view');
    if (!loginView || loginView.classList.contains('hidden')) return;
    const target = e.target;
    const tag = (target && target.tagName || '').toLowerCase();
    if (tag === 'a' || (tag === 'button' && target.type !== 'submit')) return;
    const form = document.getElementById('form-admin-login');
    const submitBtn = document.getElementById('btn-admin-login');
    if (form && submitBtn && !submitBtn.disabled) {
      e.preventDefault();
      if (typeof form.requestSubmit === 'function') {
        form.requestSubmit(submitBtn);
      } else {
        submitBtn.click();
      }
    }
  });

  window.addEventListener('resize', resizeCharts);

  checkSession();
})();
