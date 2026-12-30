# 在线答题与后台管理系统 (Online Exam System)

基于 **Node.js + Express + SQLite（`better-sqlite3` WAL 模式）+ Vanilla HTML/CSS/JS + ECharts 5 + ExcelJS** 构建的轻量级全栈在线答题系统，零外部 CDN 与数据库服务依赖，支持 **200+ 人同时在线开考与交卷**，开箱即可本地或内网部署运行。

## 核心功能

### 考生前台 (`/`)
- **邮箱注册与安全登录**：
  - 考生注册强制校验**有效且唯一的邮箱地址**（前后端双重格式验证 + 数据库唯一索引），邮箱与密码均需**输入两次确认**，密码至少 6 位，所有密码输入框均带右侧“小眼睛”明文/密文切换。
  - 部门为下拉框选择（当前内置「科技云运行与技术发展部」，可在 `src/config.js` 的 `DEPARTMENTS` 中一键追加）。
  - 考生端与管理端使用独立 `HttpOnly` Cookie（`exam_candidate_sid` / `exam_admin_sid`）完全隔离。
- **全链路安全与加密**：
  - **密码传输加密**：浏览器端使用服务端下发的 2048 位 RSA 公钥（`RSA-OAEP-SHA256` + 时间戳 + 一次性 `nonce` 防重放）加密后提交，网络请求不传明文密码（支持内网纯 HTTP 自动回退本地 `node-forge`）。
  - **数据库密码哈希**：服务端采用异步 `scrypt (N=16384, r=8, p=1)` + 独立 16 字节随机盐落盘，数据库绝不存储明文密码；Session 仅存 SHA-256 哈希。
  - **防爆破与 Web 防护**：单账号连续 5 次登录失败锁定 15 分钟、NAT 友好 IP 防撞库限流、登录等时校验防账号枚举、同源 `Origin/Referer` CSRF 拦截、CSP/安全响应头与安全审计日志；管理员重置密码/禁用账号会立即吊销该用户所有在线会话。
- **流畅答题与防作弊机制**：
  - 考前接口严格剥离标准答案与解析；**重新作答开始后，在本次交卷前禁止查看该试卷的任何历史解析**（前后端双重拦截）；支持按试卷配置**最多作答次数**，达上限后自动拦截。
  - 实时**倒计时**（与服务端时间对齐，剩 5 分钟黄灯警告、1 分钟红灯提醒），页面自动防抖保存草稿，关闭标签页前通过 `keepalive` 强制补存最后一次点击。
  - **服务端按截止时间自动收卷（零轮询）**：采用事件驱动单定时器，仅在存在未交卷草稿时精准定时到最早截止时刻（无考试时零定时、零轮询）；即使考生中途关闭网页或断网，到点后服务端仍会自动按已存草稿完成判分并入库，绝不丢题、不重复交卷。
  - 支持**题目标记**、快捷键（`←`/`→` 切题、`1-4` 选选项、`M` 标记）、**右侧题目总览按题型（单选/多选/判断）分组展示**与筛选跳转（移动端侧滑抽屉）及交卷后逐题解析。

### 管理后台 (`/admin`)
- **动态可视化数据看板（ECharts 5）**：
  - 核心 KPI：总考生人数、已作答人数/作答率、通过人数/通过率、平均分/最高/最低分。
  - 图表：作答参与环形图、分数段分布柱状图、各试卷平均分与通过率双轴对比图、最新 10 条交卷动态。
  - 右上角支持一键**「导出全部 Excel」**。
- **JSON 试卷与答案上传**：支持拖拽/选择 `.json` 文件（单次最大 **200 MB**）或粘贴 JSON 文本导入，内置**「JSON 字段说明」**弹窗、标准模板下载与自动校验；支持在线预览试题、修改分数线/时长/**最多作答次数**（`0` 为不限）、设置**立即发布 / 定时发布 / 停用**以及**批量删除**试卷。
- **用户管理（支持分页与批量删除）**：支持搜索/角色筛选、分页浏览（10/20/50/100 条每页）、新增用户、批量 JSON 导入（密码端到端加密传输）、编辑信息、重置密码、启用/禁用、**重置单个用户答题次数**（可按单卷或全部试卷彻底重置为「未作答」，同步清空历史成绩、进行中草稿与自动收卷定时器）以及单个/批量删除账号（**删除用户时自动级联删除其答题记录、草稿与会话**）。
- **答题记录与 Excel 导出（支持分页与批量删除）**：支持按试卷/通过状态/关键词筛选、分页查看逐题详情与批量删除；右上角**「导出全部 Excel」**统一导出**个人最高成绩**（每人每套试卷仅保留最高分记录并附带作答次数，省略记录编号），含 `成绩与通过情况` 和 `统计汇总` 两个工作表。

## 快速启动（新设备从头部署）

> **数据库全自动初始化**：其他设备从头克隆部署时，**无需手动建库、建表或执行任何 SQL**。首次执行 `npm start` 时，系统会自动创建 `data/exam.db`（SQLite WAL 模式）、自动构建全部 8 张业务表和 15 个索引，并在空库时自动写入默认管理员、测试账号及 2 套示例试卷。

```bash
# 1. 克隆仓库
git clone https://github.com/infBrain/online-exam-system.git
cd online-exam-system

# 2. 安装依赖（Node.js 建议 v18 / v20 / v21 / v22）
npm install

# 3. 启动服务（默认端口 3000，自动建库建表）
npm start
```

> 正式部署建议将 Node 服务保留在应用级端口 `3000`，外层由 Nginx / Caddy 监听 80/443（HTTPS）反向代理转发，并在 Nginx 中配置 `client_max_body_size 200M;` 与 `proxy_set_header Host $http_host;`。

启动后访问：
- **考生前台**：`http://localhost:3000`
- **管理后台**：`http://localhost:3000/admin`

### 常用环境变量

```bash
# 自定义端口、数据目录或强制生产环境只允许加密密码传输
PORT=8080 \
EXAM_DATA_DIR=/path/to/data \
REQUIRE_ENCRYPTED_PASSWORD=true \
UV_THREADPOOL_SIZE=8 \
npm start
```

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 服务监听端口 |
| `EXAM_DATA_DIR` | `./data` | SQLite 数据库文件（`exam.db`）存放目录 |
| `REQUIRE_ENCRYPTED_PASSWORD` | `false` | 设为 `true` 后后端强制拒绝未走 RSA 加密的明文密码请求 |
| `COOKIE_SECURE` | 自动检测 HTTPS | 设为 `true` 强制 Cookie 带 `Secure` 标记 |
| `MAX_LOGIN_FAILURES` | `5` | 单账号连续失败锁定阈值（15 分钟） |
| `AUTO_SUBMIT_GRACE_MS` | `15000` | 后台收卷宽限时间（毫秒），避免与在线浏览器倒计时交卷撞车 |
| `TIME_SYNC_URL` | `http://quan.suning.com/getSysTime.do` | 启动时在线时间校准接口（设为 `off` 关闭，纯离线环境自动回退本机时钟） |
| `UV_THREADPOOL_SIZE` | `8` | 异步 `scrypt` 线程池大小（高并发登录建议设为 CPU 核数） |

## 默认测试账号

首次空库启动时自动初始化以下账号与 2 套示例试卷：

| 角色 | 账号 | 密码 | 姓名 / 说明 |
| --- | --- | --- | --- |
| 管理员 | `admin` | `admin123` | 系统管理员（仅用于 `/admin` 登录） |
| 考生 | `alice` | `123456` | 林晓晴（研发一组） |
| 考生 | `bob` | `123456` | 陈志远（产品部） |
| 考生 | `charlie` | `123456` | 周思敏（测试部） |

> 正式使用前请在后台修改管理员密码，并删除或禁用演示账号。

## 数据库结构与目录说明

所有业务数据统一存储在 `data/exam.db`（SQLite WAL 模式，单字段 `TEXT` 上限约 1 GB，完全无需担心试卷或答题记录过长存不下）：

| 表名 | 用途 |
| --- | --- |
| `users` | 用户账号、加盐 `scrypt` 哈希密码、姓名、部门、角色与状态（`username_lower` 唯一索引） |
| `exams` | 试卷元信息、`max_attempts`、`publish_at`（定时发布）、`question_count` 及 `questions_json` 题库内容 |
| `sessions` | 登录会话（仅存 Token 的 SHA-256 哈希，外键级联删除） |
| `drafts` | 进行中的考试草稿与截止时间 `expires_at`（带过期索引供服务端自动收卷，外键级联删除） |
| `records` | 交卷成绩汇总字段 + 标准化 `details_json` / `answers_json` / `flagged_json` 明细（外键级联删除） |
| `user_exam_resets` | 用户答题次数重置记录（记录重置时间戳，用于防止旧网页残留提交冲突） |
| `login_attempts` | 登录失败计数与防爆破锁定记录 |
| `security_audit` | 登录成功、失败、注册与重置次数安全审计日志 |

### 后端代码结构

- `server.js`：Express 入口、安全中间件、静态资源与后台自动收卷调度启动
- `src/config.js`：端口、数据库路径、可选部门列表（`DEPARTMENTS`）、邮箱/密码校验规则
- `src/storage.js`：SQLite 建表、自动增量迁移、索引与全部数据读写
- `src/auth.js`：异步 `scrypt` 密码哈希、Session 哈希存储与鉴权中间件
- `src/security.js`：RSA-OAEP-SHA256 传输加密解密、防重放、防爆破锁定、安全头与 CSRF 校验
- `src/grader.js`：试卷 JSON 校验标准化、剥离答案与客观题自动判分
- `src/autoSubmit.js`：事件驱动零轮询服务端自动收卷与判分调度
- `src/timeSync.js`：苏宁在线校时与时钟偏移缓存（断网自动回退本机时钟）
- `src/excelExporter.js`：按个人最高成绩生成带汇总表的 `.xlsx` 报表
- `src/routes/`：`authRoutes.js`、`examRoutes.js`、`adminRoutes.js`

`.gitignore` 已忽略整个 `data/` 运行期目录，确保个人成绩和数据库不会被提交到 Git 仓库。

## 试卷 JSON 上传格式说明

- 示例模板文件：[`sample/sample-exam.json`](sample/sample-exam.json)
- **完整字段说明与校验规则文档**：[`sample/EXAM_JSON_SCHEMA.md`](sample/EXAM_JSON_SCHEMA.md)（包含顶层字段、题目字段、选项写法、各题型答案格式及常见报错排查）

```json
{
  "title": "试卷标题",
  "description": "试卷说明（可选）",
  "durationMinutes": 20,
  "passingScore": 60,
  "maxAttempts": 0,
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

## 运行自动化测试

```bash
npm test
```

测试在临时目录（`EXAM_DATA_DIR`）中完全隔离运行，覆盖：
1. 完整考试流程、权限隔离、SQLite 标准化落盘、试卷上传、后台看板与**个人最高成绩** Excel 导出
2. 邮箱注册格式/唯一性校验、双次确认与部门下拉校验
3. RSA 加密登录/注册、防重放拦截、安全响应头、CSRF 拦截、5 次失败锁定、重置密码立即吊销会话、数据库无明文密码校验
4. **200 人并发压测**（同时登录、开考、保存草稿、拉列表、交卷与分页查询）
5. **服务端零轮询自动收卷**（模拟关闭浏览器超时自动判分、防重复交卷、超时拦截、重考期间禁止查看历史解析及空草稿零定时器验证）
6. **后台批量删除与级联清理**（试卷/用户/答题记录批量删除、管理员自删保护、删除用户级联清理答题记录）
7. **作答次数限制与用户重置**（限次拦截、彻底重置为未作答、中途重置即时撤销旧草稿与定时器、拦截旧页面残留提交）
8. **试卷定时发布与可见性控制**（未到发布时间隐藏且拦截开考/交卷、到点自动可见、停用状态强制隐藏与拦截）
