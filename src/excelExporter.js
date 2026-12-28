const ExcelJS = require('exceljs');

function formatDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function generateScoreExcel({ records, users, exams, filter = {} }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '在线答题管理系统';
  workbook.created = new Date();

  const examIdFilter = filter.examId && filter.examId !== 'all' ? filter.examId : null;
  const passedFilter = filter.passed || 'all';
  const includeUnsubmitted = filter.includeUnsubmitted !== false && filter.includeUnsubmitted !== 'false';

  const targetExam = examIdFilter ? exams.find((e) => e.id === examIdFilter) : null;
  const candidateUsers = users.filter((u) => u.role === 'user');
  const userMap = new Map(users.map((u) => [u.id, u]));

  let filteredRecords = [...records];
  if (examIdFilter) {
    filteredRecords = filteredRecords.filter((r) => r.examId === examIdFilter);
  }
  if (passedFilter === 'passed') {
    filteredRecords = filteredRecords.filter((r) => r.passed === true);
  } else if (passedFilter === 'failed') {
    filteredRecords = filteredRecords.filter((r) => r.passed === false);
  }

  const sheet1 = workbook.addWorksheet('成绩与通过情况', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });

  sheet1.columns = [
    { header: '记录编号', key: 'recordId', width: 18 },
    { header: '考生账号', key: 'username', width: 15 },
    { header: '考生姓名', key: 'displayName', width: 14 },
    { header: '部门/班级', key: 'department', width: 16 },
    { header: '试卷名称', key: 'examTitle', width: 28 },
    { header: '状态', key: 'statusLabel', width: 12 },
    { header: '得分', key: 'score', width: 10 },
    { header: '总分', key: 'totalScore', width: 10 },
    { header: '分数线', key: 'passingScore', width: 10 },
    { header: '是否通过', key: 'passLabel', width: 12 },
    { header: '答对/总题数', key: 'ratio', width: 14 },
    { header: '正确率', key: 'accuracy', width: 11 },
    { header: '用时(秒)', key: 'durationSeconds', width: 11 },
    { header: '交卷方式', key: 'submitReason', width: 12 },
    { header: '提交时间', key: 'submittedAt', width: 21 }
  ];

  const headerRow = sheet1.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1D4ED8' }
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF1E40AF' } },
      left: { style: 'thin', color: { argb: 'FF1E40AF' } },
      bottom: { style: 'thin', color: { argb: 'FF1E40AF' } },
      right: { style: 'thin', color: { argb: 'FF1E40AF' } }
    };
  });

  const rowsToAdd = [];
  const participatedIds = new Set();

  for (const r of filteredRecords) {
    participatedIds.add(r.userId);
    const u = userMap.get(r.userId);
    rowsToAdd.push({
      recordId: r.recordId,
      username: r.username,
      displayName: r.displayName || (u ? u.displayName : r.username),
      department: r.department || (u ? u.department : '-'),
      examTitle: r.examTitle,
      statusLabel: '已作答',
      score: r.score,
      totalScore: r.totalScore,
      passingScore: r.passingScore,
      passLabel: r.passed ? '通过' : '未通过',
      ratio: `${r.correctCount}/${r.totalQuestions}`,
      accuracy: `${r.accuracy}%`,
      durationSeconds: r.durationSeconds ?? 0,
      submitReason: r.submitReason === 'timeout' ? '超时自动交卷' : '手动交卷',
      submittedAt: formatDateTime(r.submittedAt),
      _passedState: r.passed ? 'passed' : 'failed'
    });
  }

  if (includeUnsubmitted && passedFilter === 'all') {
    const scopeRecords = examIdFilter
      ? records.filter((r) => r.examId === examIdFilter)
      : records;
    const scopeParticipantIds = new Set(scopeRecords.map((r) => r.userId));
    for (const u of candidateUsers) {
      if (!scopeParticipantIds.has(u.id)) {
        rowsToAdd.push({
          recordId: '-',
          username: u.username,
          displayName: u.displayName || u.username,
          department: u.department || '-',
          examTitle: targetExam ? targetExam.title : '全部试卷',
          statusLabel: '未作答',
          score: '-',
          totalScore: targetExam ? targetExam.totalScore : '-',
          passingScore: targetExam ? targetExam.passingScore : '-',
          passLabel: '未作答',
          ratio: '-',
          accuracy: '-',
          durationSeconds: '-',
          submitReason: '-',
          submittedAt: '-',
          _passedState: 'none'
        });
      }
    }
  }

  rowsToAdd.forEach((item, index) => {
    const { _passedState, ...rowData } = item;
    const row = sheet1.addRow(rowData);
    row.height = 22;
    const isEven = index % 2 === 1;
    row.eachCell((cell, colNumber) => {
      cell.alignment = {
        vertical: 'middle',
        horizontal: [1, 2, 3, 4, 5].includes(colNumber) ? 'left' : 'center'
      };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
      };
      if (isEven) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF8FAFC' }
        };
      }
      if (colNumber === 10) {
        if (_passedState === 'passed') {
          cell.font = { bold: true, color: { argb: 'FF059669' } };
        } else if (_passedState === 'failed') {
          cell.font = { bold: true, color: { argb: 'FFDC2626' } };
        } else {
          cell.font = { color: { argb: 'FF6B7280' } };
        }
      } else if (colNumber === 6 && _passedState === 'none') {
        cell.font = { color: { argb: 'FF6B7280' } };
      }
    });
  });

  sheet1.autoFilter = {
    from: 'A1',
    to: `O${Math.max(1, rowsToAdd.length + 1)}`
  };

  // Sheet 2: Summary KPIs
  const scopeAllRecords = examIdFilter
    ? records.filter((r) => r.examId === examIdFilter)
    : records;
  const candidateIdSet = new Set(candidateUsers.map((u) => u.id));
  const candidateScopeRecords = scopeAllRecords.filter((r) => candidateIdSet.has(r.userId));
  const totalUsers = candidateUsers.length;
  const participatedUserIds = new Set(candidateScopeRecords.map((r) => r.userId));
  const participatedCount = participatedUserIds.size;
  const unparticipatedCount = Math.max(0, totalUsers - participatedCount);
  const participationRate = totalUsers > 0
    ? `${((participatedCount / totalUsers) * 100).toFixed(1)}%`
    : '0.0%';

  const userBestMap = new Map();
  for (const r of candidateScopeRecords) {
    const prev = userBestMap.get(r.userId);
    if (!prev || r.score > prev.score) {
      userBestMap.set(r.userId, r);
    }
  }
  const bestList = [...userBestMap.values()];
  const passedUsers = bestList.filter((r) => r.passed).length;
  const failedUsers = bestList.filter((r) => !r.passed).length;
  const passRate = participatedCount > 0
    ? `${((passedUsers / participatedCount) * 100).toFixed(1)}%`
    : '0.0%';

  const scores = scopeAllRecords.map((r) => Number(r.score) || 0);
  const avgScore = scores.length > 0
    ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1)
    : '-';
  const maxScore = scores.length > 0 ? Math.max(...scores) : '-';
  const minScore = scores.length > 0 ? Math.min(...scores) : '-';

  const sheet2 = workbook.addWorksheet('统计汇总');
  sheet2.columns = [
    { header: '统计指标', key: 'metric', width: 24 },
    { header: '数值', key: 'value', width: 32 }
  ];

  const h2 = sheet2.getRow(1);
  h2.height = 28;
  h2.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F172A' }
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
  });

  const summaryRows = [
    { metric: '筛选试卷范围', value: targetExam ? targetExam.title : '全部试卷' },
    { metric: '通过状态筛选', value: passedFilter === 'passed' ? '仅已通过' : passedFilter === 'failed' ? '仅未通过' : '全部' },
    { metric: '总考生人数', value: totalUsers },
    { metric: '已作答人数', value: participatedCount },
    { metric: '未作答人数', value: unparticipatedCount },
    { metric: '作答率', value: participationRate },
    { metric: '总交卷人次', value: scopeAllRecords.length },
    { metric: '通过人数（按考生最高分）', value: passedUsers },
    { metric: '未通过人数（按考生最高分）', value: failedUsers },
    { metric: '考生通过率', value: passRate },
    { metric: '平均分（全部交卷）', value: avgScore },
    { metric: '最高分', value: maxScore },
    { metric: '最低分', value: minScore },
    { metric: '导出时间', value: formatDateTime(new Date().toISOString()) }
  ];

  summaryRows.forEach((item, idx) => {
    const row = sheet2.addRow(item);
    row.height = 22;
    row.eachCell((cell) => {
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
        right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
      };
      if (idx % 2 === 1) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF8FAFC' }
        };
      }
    });
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

module.exports = {
  generateScoreExcel
};
