const crypto = require('crypto');
const { ensureDataDirs, initDatabase, countUsers, countExams, createUsersBatch, createExam } = require('./storage');
const { hashPasswordSync: hashPassword } = require('./auth');

function buildSeedUsers() {
  const now = new Date().toISOString();
  return [
    {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username: 'admin',
      passwordHash: hashPassword('admin123'),
      displayName: '系统管理员',
      department: '管理中心',
      role: 'admin',
      status: 'active',
      createdAt: now
    },
    {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username: 'alice',
      passwordHash: hashPassword('123456'),
      displayName: '林晓晴',
      department: '研发一组',
      role: 'user',
      status: 'active',
      createdAt: now
    },
    {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username: 'bob',
      passwordHash: hashPassword('123456'),
      displayName: '陈志远',
      department: '产品部',
      role: 'user',
      status: 'active',
      createdAt: now
    },
    {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      username: 'charlie',
      passwordHash: hashPassword('123456'),
      displayName: '周思敏',
      department: '测试部',
      role: 'user',
      status: 'active',
      createdAt: now
    }
  ];
}

function buildSeedExams() {
  const now = new Date().toISOString();
  return [
    {
      id: 'exam-web-fullstack',
      title: 'Web 全栈开发基础测评',
      description: '涵盖 HTTP 协议、JavaScript 异步机制、前端渲染与后端安全基础，共 10 题，满分 100 分，60 分通过。',
      durationMinutes: 15,
      totalScore: 100,
      passingScore: 60,
      allowRetake: true,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      questions: [
        {
          id: 'web-q1',
          type: 'single',
          stem: '在 HTTP 协议中，哪一个状态码表示“未授权 / 需要身份认证”？',
          options: [
            { key: 'A', text: '200 OK' },
            { key: 'B', text: '304 Not Modified' },
            { key: 'C', text: '401 Unauthorized' },
            { key: 'D', text: '502 Bad Gateway' }
          ],
          answer: 'C',
          score: 10,
          explanation: '401 Unauthorized 表示请求缺乏有效的身份认证凭据。'
        },
        {
          id: 'web-q2',
          type: 'single',
          stem: '在浏览器事件循环中，以下哪一项属于微任务（Microtask）？',
          options: [
            { key: 'A', text: 'setTimeout 回调' },
            { key: 'B', text: 'Promise.then 回调' },
            { key: 'C', text: 'setInterval 回调' },
            { key: 'D', text: 'click 点击事件监听' }
          ],
          answer: 'B',
          score: 10,
          explanation: 'Promise.then / catch / finally 属于微任务，会在当前宏任务结束后优先清空执行。'
        },
        {
          id: 'web-q3',
          type: 'single',
          stem: '以下哪个 CSS 属性可以让数字列宽保持等宽对齐，避免倒计时跳动？',
          options: [
            { key: 'A', text: 'font-variant-numeric: tabular-nums' },
            { key: 'B', text: 'text-transform: uppercase' },
            { key: 'C', text: 'white-space: nowrap' },
            { key: 'D', text: 'vertical-align: middle' }
          ],
          answer: 'A',
          score: 10,
          explanation: 'tabular-nums 启用等宽表格数字，确保计时器与分数列垂直对齐、不抖动。'
        },
        {
          id: 'web-q4',
          type: 'single',
          stem: '将 Cookie 设置为哪个属性可以防止前端 JavaScript 通过 document.cookie 读取？',
          options: [
            { key: 'A', text: 'Path=/' },
            { key: 'B', text: 'HttpOnly' },
            { key: 'C', text: 'Domain' },
            { key: 'D', text: 'Max-Age' }
          ],
          answer: 'B',
          score: 10,
          explanation: 'HttpOnly 属性限制 Cookie 仅随 HTTP 请求发送，前端脚本无法读取，有效降低 XSS 窃取会话风险。'
        },
        {
          id: 'web-q5',
          type: 'single',
          stem: '在 Express 应用中，用于解析 application/json 请求体的内置中间件是？',
          options: [
            { key: 'A', text: 'express.static()' },
            { key: 'B', text: 'express.Router()' },
            { key: 'C', text: 'express.json()' },
            { key: 'D', text: 'express.rawText()' }
          ],
          answer: 'C',
          score: 10,
          explanation: 'express.json() 是 Express 4.16+ 内置的 JSON 请求体解析中间件。'
        },
        {
          id: 'web-q6',
          type: 'single',
          stem: '为了防御 XSS 跨站脚本攻击，将用户输入渲染到 HTML 页面时应当优先采用？',
          options: [
            { key: 'A', text: '直接拼接到 innerHTML' },
            { key: 'B', text: '使用 textContent 或对特殊字符进行 HTML 转义' },
            { key: 'C', text: '只限制前端文本框 maxlength' },
            { key: 'D', text: '使用 eval() 动态执行' }
          ],
          answer: 'B',
          score: 10,
          explanation: '使用 textContent 或对 <, >, &, ", \' 做 HTML 实体转义可避免恶意脚本被解析执行。'
        },
        {
          id: 'web-q7',
          type: 'multiple',
          stem: '以下哪些 HTTP 方法在语义上属于“幂等（Idempotent）”操作？',
          options: [
            { key: 'A', text: 'GET' },
            { key: 'B', text: 'PUT' },
            { key: 'C', text: 'DELETE' },
            { key: 'D', text: 'POST' }
          ],
          answer: ['A', 'B', 'C'],
          score: 10,
          explanation: 'GET、PUT、DELETE 在标准语义下多次执行产生相同的资源状态；POST 通常是非幂等的创建操作。'
        },
        {
          id: 'web-q8',
          type: 'multiple',
          stem: '关于响应式网页布局（Responsive Design），以下哪些做法是正确的？',
          options: [
            { key: 'A', text: '在 <head> 中声明 viewport meta 标签' },
            { key: 'B', text: '结合 Flexbox / CSS Grid 与媒体查询适配不同屏幕宽度' },
            { key: 'C', text: '将所有容器宽度写死为 1440px' },
            { key: 'D', text: '确保触控按钮在移动端具备足够的点击热区' }
          ],
          answer: ['A', 'B', 'D'],
          score: 10,
          explanation: '合理使用 viewport、弹性布局、媒体查询与舒适的触控热区是响应式设计的核心原则。'
        },
        {
          id: 'web-q9',
          type: 'judge',
          stem: '只要前端界面隐藏了“删除”按钮，普通用户在后端接口上就无法触发删除操作。',
          options: [
            { key: 'A', text: '正确' },
            { key: 'B', text: '错误' }
          ],
          answer: 'B',
          score: 10,
          explanation: '前端限制可被轻易绕过，所有权限与角色隔离必须在服务端接口层严格校验。'
        },
        {
          id: 'web-q10',
          type: 'judge',
          stem: 'JSON 格式要求对象属性名必须使用双引号包裹，且不支持末尾多余逗号。',
          options: [
            { key: 'A', text: '正确' },
            { key: 'B', text: '错误' }
          ],
          answer: 'A',
          score: 10,
          explanation: '标准 RFC 8259 JSON 严格要求双引号键名，不允许注释与尾随逗号。'
        }
      ]
    },
    {
      id: 'exam-security-compliance',
      title: '信息安全与合规意识考核',
      description: '检验账号口令管理、数据保护、防钓鱼意识与权限最小化原则，共 6 题，满分 100 分，70 分通过。',
      durationMinutes: 10,
      totalScore: 100,
      passingScore: 70,
      allowRetake: true,
      enabled: true,
      createdAt: now,
      updatedAt: now,
      questions: [
        {
          id: 'sec-q1',
          type: 'single',
          stem: '收到自称“IT 运维”发来的邮件，要求点击陌生链接并立即重新输入账号密码，最稳妥的处理方式是？',
          options: [
            { key: 'A', text: '立即点击链接按提示完成验证' },
            { key: 'B', text: '回复邮件询问对方姓名后输入密码' },
            { key: 'C', text: '拒绝点击链接，通过官方渠道核实并报告安全团队' },
            { key: 'D', text: '转发给同事请大家帮忙确认' }
          ],
          answer: 'C',
          score: 15,
          explanation: '面对疑似钓鱼邮件，切勿点击链接或泄密，应通过独立官方渠道核实。'
        },
        {
          id: 'sec-q2',
          type: 'single',
          stem: '关于密码安全存储，以下哪种方式是正确的工程实践？',
          options: [
            { key: 'A', text: '明文存入数据库或 JSON 文件' },
            { key: 'B', text: '仅使用 Base64 编码保存' },
            { key: 'C', text: '使用随机盐值配合 scrypt / bcrypt / Argon2 慢哈希算法' },
            { key: 'D', text: '使用全局固定密钥做简单 XOR 运算' }
          ],
          answer: 'C',
          score: 15,
          explanation: '随机盐 + 慢哈希算法（如 scrypt）能有效抵御彩虹表与暴力破解。'
        },
        {
          id: 'sec-q3',
          type: 'single',
          stem: '“最小权限原则（Principle of Least Privilege）”的核心含义是？',
          options: [
            { key: 'A', text: '所有用户默认赋予管理员权限方便协作' },
            { key: 'B', text: '仅授予用户或系统完成职责所必需的最小访问权限' },
            { key: 'C', text: '禁止一切内部数据访问请求' },
            { key: 'D', text: '只允许使用同一共享账号登录系统' }
          ],
          answer: 'B',
          score: 15,
          explanation: '最小权限原则可最大限度减少误操作或凭证泄露造成的破坏范围。'
        },
        {
          id: 'sec-q4',
          type: 'multiple',
          stem: '以下哪些文件或信息不应提交到公开的 GitHub 仓库？',
          options: [
            { key: 'A', text: '真实用户的考试作答记录与个人身份信息' },
            { key: 'B', text: 'API Secret / 数据库密码 / .env 生产配置' },
            { key: 'C', text: '开源项目的 README.md 与示例模板' },
            { key: 'D', text: '私钥文件（如 id_rsa / *.pem）' }
          ],
          answer: ['A', 'B', 'D'],
          score: 25,
          explanation: '用户隐私记录、密钥凭据和生产配置必须通过 .gitignore 排除，严禁推送到公开仓库。'
        },
        {
          id: 'sec-q5',
          type: 'judge',
          stem: '为了方便记忆，工作系统、个人邮箱与社交平台可以长期共用同一个简单密码。',
          options: [
            { key: 'A', text: '正确' },
            { key: 'B', text: '错误' }
          ],
          answer: 'B',
          score: 15,
          explanation: '多平台复用密码会导致撞库风险，一旦某个网站泄露，其他账号也将同时失守。'
        },
        {
          id: 'sec-q6',
          type: 'judge',
          stem: '定期导出包含考生个人成绩的 Excel 报表后，应妥善保管访问权限并避免随意传播。',
          options: [
            { key: 'A', text: '正确' },
            { key: 'B', text: '错误' }
          ],
          answer: 'A',
          score: 15,
          explanation: '成绩报表属于敏感业务数据，应按需导出、受控保存并注意脱敏共享。'
        }
      ]
    }
  ];
}

function ensureSeedData() {
  ensureDataDirs();
  initDatabase();
  if (countUsers() === 0) {
    createUsersBatch(buildSeedUsers());
  }
  if (countExams() === 0) {
    // createExam prepends each exam; insert in reverse to keep the original display order
    buildSeedExams().reverse().forEach((exam) => createExam(exam));
  }
}

module.exports = {
  ensureSeedData
};
