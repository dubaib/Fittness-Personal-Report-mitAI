'use strict';
// 配置加载：.env 手工解析（避免额外依赖），真实环境变量优先于 .env
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function loadEnvFile() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || m[1].startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(m[1] in process.env)) process.env[m[1]] = v; // 进程真实环境变量优先
  }
}
loadEnvFile();

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

const config = {
  root: ROOT,
  port: num(process.env.PORT, 3010),
  // 单用户访问口令；为空则鉴权关闭（仅限本机调试，公网部署必须设置）
  accessToken: process.env.ACCESS_TOKEN || '',
  nutriUrl: (process.env.NUTRI_URL || 'http://127.0.0.1:24160').replace(/\/+$/, ''),
  // auto: 有 GLM_API_KEY 时用 GLM，否则 mock
  visionProvider: (process.env.VISION_PROVIDER || 'auto').toLowerCase(),
  glmApiKey: process.env.GLM_API_KEY || '',
  glmVisionModel: process.env.GLM_VISION_MODEL || 'glm-4.5v',
  glmBaseUrl: (process.env.GLM_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, ''),
  dailyKcalTarget: num(process.env.DAILY_KCAL_TARGET, 2000),
  // 钉钉群机器人推送（阶段3 日报/周报）
  dingWebhook: process.env.DING_WEBHOOK || '',
  dingKeywords: (process.env.DING_KEYWORDS || '日报,周报,DUBAI')
    .split(',').map((s) => s.trim()).filter(Boolean),
  // 定时报告（阶段3）：每日 22:30 日报（用户常运动到 22:00，数据到齐后推送）；每周日 22:30 周报
  reportEnabled: (process.env.REPORT_ENABLED || 'true').toLowerCase() !== 'false',
  reportCronDaily: process.env.REPORT_CRON_DAILY || '30 22 * * *',
  reportCronWeekly: process.env.REPORT_CRON_WEEKLY || '30 22 * * 0',
  reportTimezone: process.env.REPORT_TIMEZONE || 'Asia/Shanghai',
  glmTextModel: process.env.GLM_TEXT_MODEL || 'glm-4.6',
  // 图表签名 URL 的公网基地址（部署后必须改为你的公网地址/域名）
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'http://localhost:3010').replace(/\/+$/, ''),
  // 晨间建议（阶段3.5）：每天早上 7 点
  reportCronMorning: process.env.REPORT_CRON_MORNING || '0 7 * * *',
  dbPath: path.join(ROOT, process.env.DB_PATH || 'data', 'fit.db'),
  photoDir: path.join(ROOT, process.env.PHOTO_DIR || 'photos'),
  dataDir: path.join(ROOT, process.env.DB_PATH || 'data'),
};

// 有效视觉供应商：glm 需要密钥，否则回退 mock
config.visionEffective = (config.visionProvider === 'glm' || config.visionProvider === 'auto') && config.glmApiKey
  ? 'glm'
  : 'mock';

module.exports = config;
