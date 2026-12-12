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

// 食物营养智能估算：任意中文食物名 → 每100g营养成分（本地表/OFF 查不到时的兜底数据源）
// 内存缓存：同名查询不重复花钱
const estimateCache = new Map(); // normName -> result | null（null 表示已试过但失败，避免反复烧钱重试）

const ESTIMATE_SYSTEM = `你是营养数据库查询接口。根据给出的中文食物名称，估算每 100 克可食部分的营养成分（按常见做法/常见品牌的平均水平）。
只输出一个 JSON 对象，不要输出任何其他文字：
{"name": "规范化中文名", "kcal": 数字, "protein": 数字, "fat": 数字, "carb": 数字, "confidence": "high|medium|low"}
要求：
1. kcal/protein/fat/carb 均为每 100g 的数值，保留 1 位小数
2. 复合菜品（如"鱼香肉丝"）按最常见做法估算；饮品按常见含糖版本，名称含"无糖/零"则按无糖
3. confidence：常见食物=high，做法差异大的菜品=medium，罕见/含义模糊=low
4. 如果名称根本不是食物（乱码、人名、物品），输出 {"name": "", "kcal": 0, "protein": 0, "fat": 0, "carb": 0, "confidence": "low"}`;

async function estimateFoodMacros(name) {
  const norm = String(name || '').trim().slice(0, 40);
  if (!norm) return null;
  if (estimateCache.has(norm)) return estimateCache.get(norm);
  let result = null;
  try {
    const text = await chatText(ESTIMATE_SYSTEM, `食物名称：${norm}`, { temperature: 0.2, timeoutMs: 45000 });
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      const kcal = Number(j.kcal);
      const protein = Number(j.protein);
      const fat = Number(j.fat);
      const carb = Number(j.carb);
      const allValid = [kcal, protein, fat, carb].every((v) => Number.isFinite(v) && v >= 0 && v <= 1000);
      if (j.name && allValid && kcal >= 0) {
        result = {
          name: String(j.name).slice(0, 60),
          kcal_per_100g: Math.round(kcal * 10) / 10,
          protein_per_100g: Math.round(protein * 10) / 10,
          fat_per_100g: Math.round(fat * 10) / 10,
          carb_per_100g: Math.round(carb * 10) / 10,
          confidence: ['high', 'medium', 'low'].includes(j.confidence) ? j.confidence : 'medium',
        };
      }
    }
  } catch (err) {
    console.error('[glm] 食物估算失败:', err.message);
  }
  estimateCache.set(norm, result);
  if (estimateCache.size > 200) {
    const firstKey = estimateCache.keys().next().value;
    estimateCache.delete(firstKey); // 简易 FIFO 上限，防无界增长
  }
  return result;
}

module.exports = { chatText, estimateFoodMacros };
