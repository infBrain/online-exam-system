# 在线答题与后台管理系统 (Online Exam System)

基于 **Node.js + Express + Vanilla HTML/CSS/JS + ECharts 5 + ExcelJS** 构建的轻量级全栈在线答题系统，零外部 CDN 依赖，开箱即可在本地部署运行。

## 核心功能

### 考生前台 (`/`)
- **分用户隔离登录 / 注册**：采用独立 Cookie 会话（`exam_candidate_sid`），与后台管理端（`exam_admin_sid`）相互隔离；支持考生注册与账号禁用拦截。
- **服务端校验防作弊**：考前接口自动剥离标准答案与解析，考生仅能查看本人的答题记录。
- **流畅答题体验**：
  - 实时**倒计时**（与服务端时间对齐，剩余 5 分钟黄灯警告、1 分钟红灯提醒，超时自动交卷）
  - **题目标记**（支持顶部与底部双处一键标记/取消标记）
  - **上一题 / 下一题** 与快捷键支持（`←`/`→` 切题、`1-4` 选择选项、`M` 标记本题）
  - **题目总览编号面板**（支持按 `全部 / 未答 / 已标记` 筛选，点击编号直接跳转；移动端自动切换为侧滑抽屉）
  - 草稿自动保存，刷新或返回后可继续答题
- **交卷即落盘与判分展示**：
  - 交卷后按用户独立目录将答题记录原子写入磁盘 **JSON** 文件
  - 前端直观展示总得分、**分数线标尺与通过/未通过状态**、正确率及逐题解析（支持筛选错题/标记题）

### 管理后台 (`/admin`)
- **动态可视化数据看板（ECharts 5）**：
  - 核心 KPI：总考生人数、已作答人数/作答率、通过人数/通过率、平均分/最高/最低分
  - 图表：作答参与环形图、分数段分布柱状图、各试卷平均分与通过率双轴对比图
- **JSON 试卷与答案上传**：支持拖拽/选择 `.json` 文件上传或直接粘贴 JSON 文本，内置严格格式校验与标准模板下载；支持在线编辑分数线、考试时长、发布状态与预览试题。
- **用户管理**：支持搜索筛选、新增用户、批量 JSON 导入、编辑信息、重置密码、启用/禁用与删除账号。
- **答题记录与 Excel 导出**：按试卷与通过状态筛选记录，查看详情及磁盘 JSON 路径，并一键导出带样式与汇总表（`成绩与通过情况` + `统计汇总`）的 `.xlsx` 报表（可选是否包含未作答考生）。

## 快速启动

```bash
# 1. 克隆仓库到指定目录
git clone https://github.com/infBrain/online-exam-system.git /Users/lzy/Storage/project/online-exam-system
cd /Users/lzy/Storage/project/online-exam-system

# 2. 安装依赖
npm install

# 3. 启动服务（默认端口 3000）
npm start
```

启动后在浏览器访问：
- **考生前台**：`http://localhost:3000`
- **管理后台**：`http://localhost:3000/admin`

也可通过环境变量自定义端口或数据目录：
```bash
PORT=8080 EXAM_DATA_DIR=/path/to/data npm start
```

## 默认测试账号

首次启动时，若 `data/users.json` 与 `data/exams.json` 不存在，系统会自动初始化默认账号与 2 套示例试卷：

| 角色 | 账号 | 密码 | 姓名 / 说明 |
| --- | --- | --- | --- |
| 管理员 | `admin` | `admin123` | 系统管理员（仅用于 `/admin` 登录） |
| 考生 | `alice` | `123456` | 林晓晴（研发一组） |
| 考生 | `bob` | `123456` | 陈志远（产品部） |
| 考生 | `charlie` | `123456` | 周思敏（测试部） |

> 生产/正式使用前请在后台修改管理员密码并删除或调整演示账号。

## 试卷 JSON 上传格式说明

仓库内已提供可直接上传测试的示例文件：[`sample/sample-exam.json`](sample/sample-exam.json)。

```json
{
  "title": "试卷标题",
  "description": "试卷说明（可选）",
  "durationMinutes": 20,
  "passingScore": 60,
  "allowRetake": true,
  "questions": [
    {
      "id": "q1",
      "type": "single",
      "stem": "题干内容",
      "options": [
        { "key": "A", "text": "选项 A" },
        { "key": "B", "text": "选项 B" }
      ],
      "answer": "A",
      "score": 10,
      "explanation": "答案解析（可选）"
    },
    {
      "id": "q2",
      "type": "multiple",
      "stem": "多选题干",
      "options": ["选项A", "选项B", "选项C"],
      "answer": ["A", "B"],
      "score": 15
    },
    {
      "id": "q3",
      "type": "judge",
      "stem": "判断题干",
      "answer": "A",
      "score": 10
    }
  ]
}
```

- `type` 支持 `single`（单选）、`multiple`（多选）、`judge`（判断，省略 `options` 时自动填充 A=正确 / B=错误）。
- `judge` 的 `answer` 兼容 `A`/`B`、`true`/`false`、`正确`/`错误`。
- `totalScore` 由各题 `score` 自动求和，系统会校验 `passingScore <= totalScore`。

## 答题记录落盘与 `.gitignore` 说明

每位考生交卷后，系统采用“先写临时文件再原子 `rename`”的方式将完整记录（用户信息、作答、标准答案、判分明细、标记题、用时、通过情况）保存至：

```text
data/
└── records/
    ├── .gitkeep
    └── <username>_<userIdPrefix>/
        └── <YYYYMMDD_HHMMSS>_<examId>_<recordId>.json
```

根目录 `.gitignore` 已默认忽略所有运行期数据与答题记录：
- `data/records/*.json`、`data/records/**/*.json`、`data/records/**/*.tmp`
- `data/drafts/`
- `data/sessions.json`、`data/users.json`、`data/exams.json`
- `node_modules/`

仅保留 `data/records/.gitkeep` 占位文件，确保个人答题记录与运行时数据不会被推送到 GitHub。

## 运行自动化测试

```bash
npm test
```

测试会在临时目录（`EXAM_DATA_DIR`）中隔离运行，完整验证用户隔离登录、权限拦截、草稿保存、交卷判分、磁盘 JSON 落盘、JSON/文件上传校验、用户 CRUD、看板统计聚合及导出的 Excel 工作簿内容。
