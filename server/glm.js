'use strict';
// GLM 文本模型客户端（bigmodel /chat/completions，与视觉共用 GLM_API_KEY）
const config = require('./config');

// 单轮对话：输入 system+user，返回文本；失败抛错由调用方兜底
async function chatText(systemPrompt, userPrompt, { temperature = 0.5, timeoutMs = 90000 } = {}) {
  if (!config.glmApiKey) throw new Error('GLM_API_KEY 未配置（.env）');
  const res = await fetch(`${config.glmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.glmApiKey}`,
    },
    body: JSON.stringify({
      model: config.glmTextModel,
      temperature,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`GLM 文本模型 HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const text = msg && typeof msg.content === 'string' ? msg.content : '';
  if (!text.trim()) throw new Error('GLM 文本模型返回空内容');
  return text.trim();
}

module.exports = { chatText };
