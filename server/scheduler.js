'use strict';
// 定时任务注册：每日 22:30 日报、每周日 22:30 周报（阶段3）
const cron = require('node-cron');
const config = require('./config');
const report = require('./report');

function initScheduler() {
  if (!config.reportEnabled) {
    console.log('[report] REPORT_ENABLED=false，定时报告未启用');
    return;
  }
  if (!config.dingWebhook) {
    console.log('[report] DING_WEBHOOK 未配置，定时报告未启用');
    return;
  }
  if (!cron.validate(config.reportCronDaily) || !cron.validate(config.reportCronWeekly) || !cron.validate(config.reportCronMorning)) {
    console.error(`[report] cron 表达式非法: daily=${config.reportCronDaily} weekly=${config.reportCronWeekly} morning=${config.reportCronMorning}，定时报告未启用`);
    return;
  }
  cron.schedule(config.reportCronDaily, () => {
    report.pushDailyReport().catch((e) => console.error('[report] 日报任务异常:', e.message));
  }, { timezone: config.reportTimezone });
  cron.schedule(config.reportCronWeekly, () => {
    report.pushWeeklyReport().catch((e) => console.error('[report] 周报任务异常:', e.message));
  }, { timezone: config.reportTimezone });
  cron.schedule(config.reportCronMorning, () => {
    report.pushMorningReport().catch((e) => console.error('[report] 晨间任务异常:', e.message));
  }, { timezone: config.reportTimezone });
  console.log(`[report] 定时报告已注册：晨间 ${config.reportCronMorning} / 日报 ${config.reportCronDaily} / 周报 ${config.reportCronWeekly}（${config.reportTimezone}）`);
}

module.exports = { initScheduler };
