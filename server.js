// scrypt password hashing runs on the libuv thread pool; enlarge it for login bursts (must be set before first use)
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '8';
}

const path = require('path');
const express = require('express');
const { PORT } = require('./src/config');
const { ensureDataDirs, closeDatabase } = require('./src/storage');
const { ensureSeedData } = require('./src/seed');
const { startAutoSubmitScheduler, scheduleNextAutoSubmit } = require('./src/autoSubmit');
const { syncTimeNow, getNowDate } = require('./src/timeSync');
const { securityHeadersMiddleware, csrfOriginCheckMiddleware } = require('./src/security');
const authRoutes = require('./src/routes/authRoutes');
const examRoutes = require('./src/routes/examRoutes');
const adminRoutes = require('./src/routes/adminRoutes');

function createApp() {
  ensureDataDirs();
  ensureSeedData();

  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeadersMiddleware);
  app.use(csrfOriginCheckMiddleware);
  const defaultJsonParser = express.json({ limit: '5mb' });
  const examUploadJsonParser = express.json({ limit: '200mb' });
  app.use((req, res, next) => {
    if (req.path === '/api/admin/exams/upload') {
      return examUploadJsonParser(req, res, next);
    }
    return defaultJsonParser(req, res, next);
  });
  app.use(express.urlencoded({ extended: false }));

  // Serve ECharts locally for 100% offline reliability
  const echartsPath = path.join(__dirname, 'node_modules', 'echarts', 'dist', 'echarts.min.js');
  app.get('/vendor/echarts.min.js', (req, res) => {
    res.sendFile(echartsPath);
  });

  // node-forge: RSA-OAEP fallback for browsers without WebCrypto (e.g. plain-HTTP LAN access)
  const forgePath = path.join(__dirname, 'node_modules', 'node-forge', 'dist', 'forge.min.js');
  app.get('/vendor/forge.min.js', (req, res) => {
    res.sendFile(forgePath);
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
    res.json({ ok: true, time: getNowDate().toISOString() });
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
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: '请求体大小超出限制' });
    }
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: '上传文件大小不能超过 200MB' });
    }
    console.error('[server error]', err);
    return res.status(500).json({ error: '服务器内部错误' });
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  const stopAutoSubmit = startAutoSubmitScheduler();
  // One-time non-blocking online time calibration on boot (gracefully falls back to local clock if offline)
  syncTimeNow().then((st) => {
    if (st.synced) {
      console.log(`[time-sync] 在线校时成功（偏差 ${st.offsetMs}ms，RTT ${st.lastRttMs}ms，来源 ${st.source}）`);
      scheduleNextAutoSubmit();
    } else if (st.lastError) {
      console.log(`[time-sync] 在线校时不可用（${st.lastError}），已回退本机时钟`);
    }
  }).catch(() => {});
  const server = app.listen(PORT, () => {
    console.log(`在线答题系统已启动:`);
    console.log(`  考生前台: http://localhost:${PORT}`);
    console.log(`  管理后台: http://localhost:${PORT}/admin`);
  });

  const shutdown = () => {
    stopAutoSubmit();
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
    setTimeout(() => {
      closeDatabase();
      process.exit(0);
    }, 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp, closeDatabase };
