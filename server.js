const path = require('path');
const express = require('express');
const { PORT } = require('./src/config');
const { ensureDataDirs } = require('./src/storage');
const { ensureSeedData } = require('./src/seed');
const authRoutes = require('./src/routes/authRoutes');
const examRoutes = require('./src/routes/examRoutes');
const adminRoutes = require('./src/routes/adminRoutes');

function createApp() {
  ensureDataDirs();
  ensureSeedData();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: false }));

  // Serve ECharts locally for 100% offline reliability
  const echartsPath = path.join(__dirname, 'node_modules', 'echarts', 'dist', 'echarts.min.js');
  app.get('/vendor/echarts.min.js', (req, res) => {
    res.sendFile(echartsPath);
  });

  // Static assets
  const publicDir = path.join(__dirname, 'public');
  app.use(express.static(publicDir));

  // Page routes
  app.get('/admin', (req, res) => {
    res.sendFile(path.join(publicDir, 'admin.html'));
  });

  app.get('/', (req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
  });

  // API routes
  app.use(authRoutes);
  app.use(examRoutes);
  app.use(adminRoutes);

  // Error handler (including multer file size errors & malformed JSON)
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: '请求体 JSON 格式错误' });
    }
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: '上传文件大小不能超过 5MB' });
    }
    console.error('[server error]', err);
    return res.status(500).json({ error: '服务器内部错误' });
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`在线答题系统已启动:`);
    console.log(`  考生前台: http://localhost:${PORT}`);
    console.log(`  管理后台: http://localhost:${PORT}/admin`);
  });
}

module.exports = { createApp };
