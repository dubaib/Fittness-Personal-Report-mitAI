'use strict';
// 视觉识别适配层：GLM-4.5V（bigmodel）+ mock 回退
// 输出统一为 { items: [{name, portion_g, kcal_estimate, confidence, note}], meal_type_guess }
const config = require('./config');

const VISION_PROMPT = `你是饮食记录助手的图像识别模块。请识别图片中的所有食物与饮品，逐项列出。
只输出一个 JSON 对象，不要输出任何其他文字，格式如下：
{
  "items": [
    {
      "name": "食物名称(中文)",
      "name_en": "英文/拼音名(用于查询国际营养数据库)",
      "portion_g": 350,
      "kcal_estimate": 500,
      "protein_g": 20,
      "fat_g": 15,
      "carb_g": 60,
      "confidence": 0.8,
      "note": "推断依据，简短"
    }
  ],
  "meal_type_guess": "lunch"
}
要求：
1. name 使用常见中文名（如"牛肉面"、"清炒西兰花"、"可乐"）；预包装食品若能看到品牌名或包装文字，写入 name 或 note
2. name_en 给出该食物的常用英文名（如 beef noodle soup / rice / apple），供国际数据库检索
3. portion_g 为该项可食用部分的总重量估计（克）
4. kcal_estimate 为该份总热量估计（千卡），允许 ±30% 误差
5. protein_g / fat_g / carb_g 为该份中蛋白质/脂肪/碳水的估计克数（与 kcal_estimate 同口径，指这一份的总量）
6. confidence 为识别确信度 0~1
7. meal_type_guess 从 breakfast/lunch/dinner/snack/other 中选一个
8. 图中若没有任何食物，items 返回空数组`;

function fin(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

const MEAL_TYPES = new Set(['breakfast', 'lunch', 'dinner', 'snack', 'other']);

function normalize(parsed) {
  const rawItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const items = rawItems.slice(0, 15).map((it) => ({
    name: String((it && it.name) || '未识别食物').slice(0, 80),
    name_en: String((it && it.name_en) || '').slice(0, 80),
    portion_g: Math.max(1, fin(it && it.portion_g, 0)),
    kcal_estimate: Math.max(0, fin(it && it.kcal_estimate, 0)),
    protein_g: Math.max(0, fin(it && it.protein_g, 0)),
    fat_g: Math.max(0, fin(it && it.fat_g, 0)),
    carb_g: Math.max(0, fin(it && it.carb_g, 0)),
    confidence: Math.min(1, Math.max(0, fin(it && it.confidence, 0.5))),
    note: String((it && it.note) || '').slice(0, 200),
  }));
  const guess = String((parsed && parsed.meal_type_guess) || 'other');
  return {
    items,
    meal_type_guess: MEAL_TYPES.has(guess) ? guess : 'other',
  };
}

// 从模型回复文本中提取 JSON（容忍 ```json 围栏与前后闲话）
function extractJson(text) {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fence ? fence[1] : text;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function detectMime(buffer) {
  if (!buffer || buffer.length < 12) return 'image/jpeg';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return 'image/jpeg';
}

async function analyzeWithGlm(buffer, mime) {
  if (!config.glmApiKey) throw new Error('GLM_API_KEY 未配置（.env）');
  const b64 = buffer.toString('base64');
  const res = await fetch(`${config.glmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.glmApiKey}`,
    },
    body: JSON.stringify({
      model: config.glmVisionModel,
      temperature: 0.2,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
          { type: 'text', text: VISION_PROMPT },
        ],
      }],
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`GLM HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const text = (msg && msg.content) || '';
  const parsed = extractJson(typeof text === 'string' ? text : JSON.stringify(text));
  if (!parsed) {
    throw new Error(`视觉模型返回无法解析: ${String(text).slice(0, 150)}`);
  }
  return normalize(parsed);
}

async function mockAnalyze(buffer) {
  if (!buffer || buffer.length < 100) throw new Error('图片数据过小');
  return normalize({
    items: [
      { name: '牛肉面', name_en: 'beef noodle soup', portion_g: 550, kcal_estimate: 620, protein_g: 28, fat_g: 18, carb_g: 85, confidence: 0.8, note: 'mock：一碗汤面' },
      { name: '凉拌黄瓜', name_en: 'cucumber salad', portion_g: 120, kcal_estimate: 40, protein_g: 1, fat_g: 2, carb_g: 5, confidence: 0.7, note: 'mock：小菜' },
      { name: '可乐', name_en: 'cola', portion_g: 330, kcal_estimate: 140, protein_g: 0, fat_g: 0, carb_g: 35, confidence: 0.9, note: 'mock：罐装 330ml' },
    ],
    meal_type_guess: 'lunch',
  });
}

async function analyzeImage(buffer, mime) {
  const m = mime || detectMime(buffer);
  if (config.visionEffective === 'glm') {
    return analyzeWithGlm(buffer, m);
  }
  return mockAnalyze(buffer);
}

const EXERCISE_PROMPT = `这是用户的运动记录截图或运动场景照片（可能来自智能手表/运动App）。提取其中的运动信息。
只输出一个 JSON 对象，不要输出任何其他文字：
{ "summary": "中文一句话总结，包含运动类型、时长、消耗千卡、平均心率/配速等图中可见的数字", "minutes": 0, "kcal": 0 }
要求：minutes/kcal 填图中可见的数字（取整数），看不到就填 0；summary 中把可见数字自然串起来。若图中完全没有运动信息，summary 写"未识别到运动信息"。`;

async function analyzeExerciseImage(buffer, mime) {
  if (config.visionEffective !== 'glm') {
    return { summary: 'mock：动感单车 60 分钟，消耗 480 千卡，平均心率 132', minutes: 60, kcal: 480 };
  }
  const b64 = buffer.toString('base64');
  const res = await fetch(`${config.glmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.glmApiKey}`,
    },
    body: JSON.stringify({
      model: config.glmVisionModel,
      temperature: 0.2,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
          { type: 'text', text: EXERCISE_PROMPT },
        ],
      }],
    }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`GLM HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const parsed = extractJson(typeof (msg && msg.content) === 'string' ? msg.content : '');
  if (!parsed || !parsed.summary) {
    return { summary: '未识别到运动信息', minutes: 0, kcal: 0 };
  }
  return {
    summary: String(parsed.summary).slice(0, 200),
    minutes: Math.max(0, fin(parsed.minutes, 0)),
    kcal: Math.max(0, fin(parsed.kcal, 0)),
  };
}

module.exports = { analyzeImage, detectMime, normalize, analyzeExerciseImage };
