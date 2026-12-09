'use strict';
// 推送通道层：钉钉自定义机器人（Webhook + 关键词校验）
// 设计为阶段3 通用入口：cron 日报/周报只需调 sendMarkdown(text)
const config = require('./config');

// 钉钉安全设置要求消息含任一关键词；缺失时自动补【饮食日报】前缀兜底
function ensureKeyword(text) {
  const kws = config.dingKeywords;
  if (!kws.length || kws.some((k) => text.includes(k))) return text;
  return `【饮食日报】\n${text}`;
}

async function sendMarkdown(text, { atAll = false } = {}) {
  if (!config.dingWebhook) {
    return { ok: false, error: 'DING_WEBHOOK 未配置（.env）' };
  }
  const body = {
    msgtype: 'markdown',
    markdown: { title: '饮食推送', text: ensureKeyword(text) },
    ...(atAll ? { at: { isAtAll: true } } : {}),
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(config.dingWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.errcode === 0) return { ok: true };
      const msg = data ? `${data.errcode}: ${data.errmsg}` : `HTTP ${res.status}`;
      // 关键词校验失败(310000)等参数类错误重试无意义，直接返回
      if (attempt === 2 || (data && data.errcode !== undefined && data.errcode !== -1)) {
        return { ok: false, error: msg };
      }
    } catch (err) {
      if (attempt === 2) return { ok: false, error: err.message };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { ok: false, error: '推送失败' };
}

// link 卡片（带图片）：用于趋势图推送，picUrl 需公网可访问
async function sendLinkCard(title, text, messageUrl, picUrl) {
  if (!config.dingWebhook) {
    return { ok: false, error: 'DING_WEBHOOK 未配置（.env）' };
  }
  const body = {
    msgtype: 'link',
    link: {
      title: ensureKeyword(title),
      text: `${ensureKeyword(text)}`,
      messageUrl: messageUrl || config.publicBaseUrl,
      picUrl: picUrl || '',
    },
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(config.dingWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.errcode === 0) return { ok: true };
      const msg = data ? `${data.errcode}: ${data.errmsg}` : `HTTP ${res.status}`;
      if (attempt === 2) return { ok: false, error: msg };
    } catch (err) {
      if (attempt === 2) return { ok: false, error: err.message };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { ok: false, error: '推送失败' };
}

module.exports = { sendMarkdown, ensureKeyword, sendLinkCard };
