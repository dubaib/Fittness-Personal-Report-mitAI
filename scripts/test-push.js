'use strict';
// 推送通道测试：node scripts/test-push.js
const config = require('../server/config');
const push = require('../server/push');

async function main() {
  if (!config.dingWebhook) {
    console.error('未配置 DING_WEBHOOK（.env）');
    process.exit(1);
  }
  console.log(`webhook 已配置，关键词校验: ${config.dingKeywords.join(' / ')}`);
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const md = [
    '### ✅ 饮食日报推送通道已打通',
    '',
    `- 时间: ${now}`,
    `- 下一步: 每晚定时 AI 日报将从这里送达（含当天饮食 + 运动健康数值）`,
    '',
    '> 本条为通道测试消息',
  ].join('\n');
  const r = await push.sendMarkdown(md);
  if (r.ok) {
    console.log('推送成功 ✓  请查看钉钉群消息');
  } else {
    console.error('推送失败:', r.error);
    process.exit(1);
  }
}

main();
