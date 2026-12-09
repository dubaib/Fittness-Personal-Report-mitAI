'use strict';
// 入口：Express 启动、静态资源、路由挂载、定时报告
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const config = require('./config');
const routes = require('./routes');
const scheduler = require('./scheduler');

fs.mkdirSync(config.photoDir, { recursive: true });
fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// 静态资源：HTML 协商缓存，其他 1 小时（交接文档教训 #6）
app.use(express.static(path.join(config.root, 'public'), {
  index: false,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  },
}));

app.use('/api', routes);

// 入口页面
app.get('/', (req, res) => {
  res.sendFile(path.join(config.root, 'public', 'index.html'));
});

// 兜底错误处理（避免堆栈泄漏）
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[error]', err.message);
  if (!res.headersSent) {
    res.status(err.status || 500).json({ ok: false, error: err.type === 'entity.too.large' ? '请求体过大' : '服务器内部错误' });
  }
});

app.listen(config.port, () => {
  console.log(`[fit-app] listening on http://127.0.0.1:${config.port}`);
  console.log(`[fit-app] vision provider = ${config.visionEffective}${config.visionEffective === 'glm' ? ` (${config.glmVisionModel})` : ' (mock)'}`);
  console.log(`[fit-app] nutri-mcp = ${config.nutriUrl}`);
  if (!config.accessToken) {
    console.log('[fit-app] WARNING: ACCESS_TOKEN 未设置，鉴权已关闭 —— 公网部署前必须在 .env 设置');
  }
  scheduler.initScheduler(); // 阶段3：每日 22:30 日报 / 每周日 22:30 周报
});
