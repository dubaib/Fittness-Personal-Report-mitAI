'use strict';
// e2e 全链路测试：登录 -> 上传识别 -> 修正分量入库 -> 今日视图 -> 分量PATCH -> 删除
// 视觉感知：mock 模式断言 3 个条目；glm 模式下 1x1 白图应返回空 items（无食物），
// 入库/今日视图/PATCH 链路用合成条目继续验证。真实照片模式：E2E_PHOTO=<路径>
// 用法: node scripts/test-e2e.js [APP_URL]
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../server/config');

const APP_URL = process.env.APP_URL || `http://127.0.0.1:${config.port}`;
const TOKEN = config.accessToken;
const IS_GLM = config.visionEffective === 'glm';
const PHOTO_ARG = process.env.E2E_PHOTO || '';

// 最小合法 JPEG（1x1）——>100 字节且 FFD8 开头；glm 模式下模型应识别为"无食物"
const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
  'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
  'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

let cookie = '';
let pass = 0;
let failCount = 0;

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    failCount++;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function grabCookie(res) {
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of sc) {
    const pair = c.split(';')[0];
    if (pair.startsWith('fit_token=')) cookie = pair;
  }
}

async function req(method, url, body, headers = {}) {
  const res = await fetch(`${APP_URL}${url}`, {
    method,
    headers: Object.assign(
      cookie ? { Cookie: cookie } : {},
      body && !(body instanceof Buffer) ? { 'Content-Type': 'application/json' } : {},
      body instanceof Buffer ? { 'Content-Type': 'image/jpeg' } : {},
      headers,
    ),
    body: body instanceof Buffer ? body : (body ? JSON.stringify(body) : undefined),
    redirect: 'manual',
  });
  grabCookie(res);
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('json')) data = await res.json().catch(() => null);
  else data = await res.arrayBuffer().catch(() => null);
  return { status: res.status, headers: res.headers, data };
}

function round1(v) { return Math.round(v * 10) / 10; }

// 与服务端一致的合计口径
function expectedTotals(items) {
  let kcal = 0; let protein = 0; let fat = 0; let carbs = 0;
  for (const it of items) {
    kcal += it.kcal;
    protein += it.protein_per_100g > 0 ? (it.protein_per_100g * it.portion_g) / 100 : 0;
    fat += it.fat_per_100g > 0 ? (it.fat_per_100g * it.portion_g) / 100 : 0;
    carbs += it.carb_per_100g > 0 ? (it.carb_per_100g * it.portion_g) / 100 : 0;
  }
  return { kcal: round1(kcal), protein: round1(protein), fat: round1(fat), carbs: round1(carbs) };
}

// 合成条目（glm 模式下白图无食物时，用它们验证入库/宏量合计/PATCH 链路）
// 与新版视觉路径同构：每100g基准已反推好，宏量营养素应进入合计
function synthItems() {
  return [
    { name: '米饭', portion_g: 200, kcal_per_100g: 116, protein_per_100g: 2.6, fat_per_100g: 0.3, carb_per_100g: 25.9, kcal: 232, source: 'vision', source_detail: '', confidence: 0.8, note: 'e2e 合成条目' },
    { name: '可乐', portion_g: 330, kcal_per_100g: 42, protein_per_100g: 0, fat_per_100g: 0, carb_per_100g: 10.6, kcal: 138.6, source: 'vision', source_detail: '', confidence: 0.9, note: 'e2e 合成条目' },
  ];
}

function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function main() {
  let buf;
  if (PHOTO_ARG && fs.existsSync(PHOTO_ARG)) {
    buf = fs.readFileSync(PHOTO_ARG);
    console.log(`使用真实照片: ${PHOTO_ARG}（${Math.round(buf.length / 1024)} KB，vision=${config.visionEffective}）`);
  } else {
    buf = Buffer.from(TINY_JPEG_B64, 'base64');
  }
  if (!(buf[0] === 0xff && buf[1] === 0xd8) || buf.length < 100) {
    throw new Error('测试 JPEG 无效');
  }
  console.log(`测试目标: ${APP_URL}  (vision=${config.visionEffective})\n`);

  console.log('[A] 鉴权');
  let r = await req('GET', '/api/today');
  check('未登录访问 /api/today 应 401', r.status === 401, `got ${r.status}`);
  r = await req('POST', '/api/login', { token: 'wrong-token' });
  check('错误口令应 401', r.status === 401, `got ${r.status}`);
  r = await req('POST', '/api/login', { token: TOKEN });
  check('正确口令登录', r.status === 200 && r.data && r.data.ok);
  check('拿到会话 cookie', cookie.length > 0);

  console.log('\n[B] 上传识别');
  r = await req('POST', '/api/analyze', buf);
  check('/api/analyze 200', r.status === 200, r.data && r.data.error);
  check('返回 photo_token', !!(r.data && r.data.photo_token), JSON.stringify(r.data || {}).slice(0, 200));
  const analysis = r.data;
  const itemCount = analysis && Array.isArray(analysis.items) ? analysis.items.length : -1;
  if (IS_GLM && !PHOTO_ARG) {
    check('白图无食物 -> 返回空 items（真实视觉行为）', itemCount === 0, `got ${itemCount} items`);
  } else if (PHOTO_ARG) {
    check('真实照片识别出至少 1 个条目', itemCount >= 1, `got ${itemCount} items`);
  } else {
    check('识别出 3 个条目(mock)', itemCount === 3, `got ${itemCount} items`);
  }
  if (analysis && analysis.items && analysis.items.length) {
    console.log(`  识别: ${analysis.items.map((i) => `${i.name} ${i.portion_g}g/${i.kcal}kcal`).join(' | ')}`);
    console.log(`  photo_token=${analysis.photo_token}  totals=${JSON.stringify(analysis.totals)}`);
  }

  r = await req('POST', '/api/analyze', Buffer.alloc(50));
  check('过小图片应 400', r.status === 400, `got ${r.status}`);

  console.log('\n[C] 修正分量后入库');
  // 生产库可能有真实记录：先记当日基线，入库后做增量断言
  const dayBefore = ((await req('GET', `/api/today?date=${localDate()}`)).data.totals || {}).kcal || 0;
  // 真实识别条目 -> 模拟前端改分量；空识别（白图）-> 合成条目
  const items = analysis.items.length
    ? analysis.items.map((it, i) => {
        const copy = { ...it };
        if (i === 0) {
          copy.portion_g = 600;
          copy.kcal = copy.kcal_per_100g > 0
            ? round1((copy.kcal_per_100g * 600) / 100)
            : round1((copy.kcal / Math.max(1, it.portion_g)) * 600);
          copy.user_adjusted = true;
        }
        return copy;
      })
    : synthItems();
  r = await req('POST', '/api/meals', {
    photo_token: analysis.photo_token,
    meal_type: analysis.meal_type_guess,
    eaten_at: `${localDate()}T12:30`,
    notes: 'e2e 测试餐',
    items,
  });
  check('/api/meals 200', r.status === 200 && r.data && r.data.ok, JSON.stringify(r.data).slice(0, 200));
  const mealId = r.data && r.data.id;
  const savedTotals = expectedTotals(items);
  check('入库合计与前端口径一致',
    r.data && r.data.totals && Math.abs(r.data.totals.kcal - savedTotals.kcal) < 0.2,
    `db=${r.data && r.data.totals && r.data.totals.kcal} expect=${savedTotals.kcal}`);
  if (!analysis.items.length) {
    check('宏量营养素进入合计（蛋白>0）', r.data && r.data.totals && r.data.totals.protein > 0,
      `protein=${r.data && r.data.totals && r.data.totals.protein}`);
    check('宏量营养素进入合计（碳水>0）', r.data && r.data.totals && r.data.totals.carbs > 0,
      `carbs=${r.data && r.data.totals && r.data.totals.carbs}`);
  }

  console.log('\n[D] 今日视图');
  r = await req('GET', `/api/today?date=${localDate()}`);
  check('/api/today 200', r.status === 200 && r.data && r.data.ok);
  const meal = r.data && r.data.meals.find((m) => m.id === mealId);
  check('今日列表包含新餐', !!meal);
  check('餐记录含照片路径', !!(meal && meal.photo_path));
  check('当日合计增加该餐热量（增量口径）',
    r.data && Math.abs(r.data.totals.kcal - (dayBefore + savedTotals.kcal)) < 0.2,
    `day=${r.data && r.data.totals.kcal} before=${dayBefore} meal=${savedTotals.kcal}`);
  check('目标热量返回', !!(r.data && r.data.target && r.data.target.kcal > 0));

  r = await req('GET', `/api/${meal.photo_path}`);
  check('照片可鉴权访问 200', r.status === 200, `got ${r.status}`);
  check('照片 Content-Type 为图片', (r.headers.get('content-type') || '').startsWith('image/'));

  console.log('\n[E] 分量 PATCH');
  const itemIdRes = await req('GET', `/api/meals/${mealId}`);
  const itemId = itemIdRes.data && itemIdRes.data.meal && itemIdRes.data.meal.items[0].id;
  const before = itemIdRes.data.meal.items[0];
  r = await req('PATCH', `/api/meals/${mealId}/items/${itemId}`, { portion_g: 400 });
  check('PATCH 200 且标记 user_adjusted', r.status === 200 && r.data && r.data.item && r.data.item.user_adjusted === 1);
  // 入库后每100g基准必已存在（视觉估计项会反推），直接按基准缩放
  const expKcal = before.kcal_per_100g > 0
    ? round1((before.kcal_per_100g * 400) / 100)
    : round1((before.kcal / Math.max(1, before.portion_g)) * 400);
  check('PATCH 后单项 kcal 正确', r.data && Math.abs(r.data.item.kcal - expKcal) < 0.2,
    `got ${r.data && r.data.item.kcal} expect ${expKcal}`);

  console.log('\n[F] 删除清理');
  r = await req('DELETE', `/api/meals/${mealId}`);
  check('DELETE 200', r.status === 200 && r.data && r.data.ok);
  r = await req('GET', `/api/meals/${mealId}`);
  check('删除后 404', r.status === 404, `got ${r.status}`);
  r = await req('GET', `/api/${analysis.photo_token}`);
  check('照片文件一并删除', r.status === 404, `got ${r.status}`);

  console.log('\n[G] 运动/健康指标（仅用自定义指标，不污染生产预设数据）');
  r = await req('GET', '/api/metrics');
  check('/api/metrics 返回预置指标', r.status === 200 && r.data.ok
    && r.data.metrics.some((m) => m.key === 'weight') && r.data.metrics.some((m) => m.key === 'uric_acid'),
    `got ${(r.data && r.data.metrics && r.data.metrics.length) || 0} metrics`);

  r = await req('POST', '/api/metrics/defs', { name: 'e2e测试指标', unit: 'u' });
  check('创建自定义指标', r.status === 200 && r.data.ok && r.data.metric && r.data.metric.key,
    JSON.stringify(r.data).slice(0, 150));
  const mk = r.data.metric.key;
  const yest = localDate(new Date(Date.now() - 86400000));

  r = await req('POST', '/api/metrics/values', { date: yest, values: { [mk]: 3.5, _nonexistent_: 9 } });
  check('写入昨日数值（未定义指标被忽略）', r.status === 200 && r.data.saved === 1, JSON.stringify(r.data));
  r = await req('POST', '/api/metrics/values', { date: yest, values: { [mk]: 4.5 } });
  check('同日重复保存=覆盖', r.status === 200 && r.data.saved === 1);
  r = await req('GET', `/api/metrics/summary?date=${localDate()}`);
  const eff = r.data && r.data.metrics && r.data.metrics.find((m) => m.key === mk);
  check('未填日沿用最近值（carry_forward, stale=1天）',
    eff && eff.value === 4.5 && eff.carry_forward === true && eff.stale_days === 1,
    JSON.stringify(eff));
  r = await req('GET', `/api/metrics/day?date=${yest}`);
  check('day 原始值可查', r.status === 200 && r.data.values[mk] === 4.5);

  r = await req('POST', '/api/metrics/values', { date: 'bad-date', values: { [mk]: 1 } });
  check('非法日期 400', r.status === 400, `got ${r.status}`);
  r = await req('POST', '/api/metrics/defs', { name: '' });
  check('空指标名 400', r.status === 400, `got ${r.status}`);

  r = await req('PATCH', `/api/metrics/defs/${mk}`, { enabled: false });
  check('停用指标', r.status === 200 && r.data.metric && r.data.metric.enabled === 0);
  r = await req('GET', '/api/metrics');
  check('停用后不出现在默认列表', !(r.data.metrics || []).some((m) => m.key === mk));
  r = await req('DELETE', `/api/metrics/defs/${mk}`);
  check('删除自定义指标（级联数值）', r.status === 200 && r.data.ok);
  r = await req('GET', '/api/metrics');
  check('删除后指标与数值消失', !(r.data.metrics || []).some((m) => m.key === mk));

  console.log('\n[H] 报告数据接口（不触发 LLM/推送）');
  r = await req('GET', `/api/report/data?date=${localDate()}`);
  check('/api/report/data 200', r.status === 200 && r.data.ok, r.status);
  check('日报数据含饮食结构', !!(r.data && r.data.daily && r.data.daily.diet && Array.isArray(r.data.daily.diet.meals)
    && typeof r.data.daily.diet.totals.kcal === 'number' && r.data.daily.diet.target_kcal > 0),
    JSON.stringify(r.data && r.data.daily && r.data.daily.diet && r.data.daily.diet.totals || {}).slice(0, 120));
  check('日报数据含指标数组', !!(r.data && r.data.daily && Array.isArray(r.data.daily.metrics)),
    r.data && r.data.daily && typeof r.data.daily.metrics);
  check('周报数据含 7 天窗口与统计', !!(r.data && r.data.weekly && /^\d{4}-\d{2}-\d{2} ~ \d{4}-\d{2}-\d{2}$/.test(r.data.weekly.range)
    && typeof r.data.weekly.stats.avg_kcal === 'number' && Array.isArray(r.data.weekly.days)),
    r.data && r.data.weekly && r.data.weekly.range);
  r = await req('GET', `/api/metrics/day?date=${localDate()}`);
  check('指标数据接口正常', r.status === 200 && r.data.ok);
  // 手动推送接口（POST /api/report/daily|weekly）会真实打扰钉钉群，不在 e2e 中触发；服务器部署后人工触发一次验证

  console.log('\n[I] 运动详情（文本+截图）');
  r = await req('POST', '/api/exercise/photo', buf);
  check('运动截图上传+识别 200', r.status === 200 && r.data.ok && r.data.photo_token,
    JSON.stringify(r.data || {}).slice(0, 150));
  const exToken = r.data.photo_token;
  r = await req('POST', '/api/exercise/log', {
    date: localDate(), notes: '动感单车60分钟', photos: [{ token: exToken, summary: (r.data && r.data.summary) || '' }],
  });
  check('保存运动详情', r.status === 200 && r.data.ok);
  r = await req('GET', `/api/exercise/log?date=${localDate()}`);
  check('运动详情读回一致', r.status === 200 && r.data.log.exercise_notes === '动感单车60分钟'
    && r.data.log.photos.length === 1, JSON.stringify(r.data.log).slice(0, 150));
  r = await req('POST', '/api/exercise/log', { date: localDate(), notes: '', photos: [] });
  check('清理测试运动记录', r.status === 200 && r.data.ok);

  console.log('\n[J] 趋势图（签名 URL）');
  const sig = crypto.createHmac('sha256', TOKEN).update(`${localDate()}|kcal`).digest('hex').slice(0, 24);
  r = await req('GET', `/api/chart?date=${localDate()}&metric=kcal&sig=${sig}`);
  check('签名图表 200 PNG', r.status === 200
    && (r.headers.get('content-type') || '').includes('image/png')
    && r.data && r.data.byteLength > 500, `got ${r.status}`);
  r = await req('GET', `/api/chart?date=${localDate()}&metric=kcal&sig=badbadbad`);
  check('错误签名 403', r.status === 403, `got ${r.status}`);

  console.log('\n[K] 修正反哺（校准）');
  r = await req('POST', '/api/meals', {
    photo_token: '', meal_type: 'lunch', eaten_at: `${localDate()}T13:00`, notes: '校准测试',
    items: [{ name: '校准测试菜XYZ', portion_g: 700, ai_portion_g: 500, kcal_per_100g: 0, protein_per_100g: 0, fat_per_100g: 0, carb_per_100g: 0, kcal: 500, source: 'vision', source_detail: '', confidence: 0.8, note: '', user_adjusted: true }],
  });
  check('校准测试餐入库', r.status === 200 && r.data.ok);
  const calMealId = r.data.id;
  r = await req('GET', '/api/calibrations');
  const calEntry = r.data && r.data.calibrations && r.data.calibrations.find((c) => c.name === '校准测试菜XYZ');
  check('校准样本已采集', !!calEntry && calEntry.samples === 1, JSON.stringify(r.data).slice(0, 200));
  r = await req('DELETE', `/api/meals/${calMealId}`);
  check('清理校准测试餐', r.status === 200);
  r = await req('DELETE', '/api/calibrations/' + encodeURIComponent('校准测试菜XYZ'));
  check('清理校准样本', r.status === 200 && r.data.ok);
  r = await req('GET', '/api/calibrations');
  check('校准样本已清除', !(r.data.calibrations || []).some((c) => c.name === '校准测试菜XYZ'));

  console.log('\n[L] 报告存档');
  r = await req('GET', '/api/reports');
  check('/api/reports 200', r.status === 200 && r.data.ok && Array.isArray(r.data.reports));
  const firstReport = r.data && r.data.reports && r.data.reports[0];
  if (firstReport) {
    r = await req('GET', `/api/reports/${firstReport.id}`);
    check('报告全文可读', r.status === 200 && r.data.ok && typeof r.data.report.markdown === 'string'
      && r.data.report.markdown.length > 0);
    check('报告含类型与日期', ['daily', 'weekly', 'morning'].includes(r.data.report.type)
      && /^\d{4}-\d{2}-\d{2}$/.test(r.data.report.date));
  } else {
    console.log('  （尚无报告存档，跳过全文断言；今晚日报后会自动入库）');
  }

  console.log('\n[M] 条码快速通道');
  r = await req('GET', '/api/barcode/3017620422003'); // Nutella
  check('Nutella 条码直查命中', r.status === 200 && r.data.found === true
    && r.data.item && Math.abs(r.data.item.kcal_per_100g - 539) < 5
    && r.data.item.source === 'off', JSON.stringify(r.data).slice(0, 150));
  r = await req('GET', '/api/barcode/abc123');
  check('非法条码 400', r.status === 400, `got ${r.status}`);
  r = await req('GET', '/api/barcode/9999999999999');
  check('未收录条码 found:false', r.status === 200 && r.data.found === false, JSON.stringify(r.data).slice(0, 100));

  console.log('\n[N] 食物搜索录入');
  r = await req('GET', '/api/foods/search?q=' + encodeURIComponent('酸梅汤'));
  check('搜索酸梅汤命中本地表', r.status === 200 && r.data.results.some((x) => x.name === '酸梅汤' && x.source === 'local' && x.kcal_per_100g === 38),
    JSON.stringify(r.data.results || []).slice(0, 150));
  r = await req('GET', '/api/foods/search?q=' + encodeURIComponent('可乐'));
  check('搜索可乐命中', r.status === 200 && r.data.results.some((x) => x.name.includes('可乐')));
  r = await req('GET', '/api/foods/search?q=' + encodeURIComponent('zzz无此食物'));
  check('无匹配返回空数组', r.status === 200 && Array.isArray(r.data.results) && r.data.results.length === 0);
  r = await req('GET', '/api/foods/search?q=');
  check('空关键词空数组', r.status === 200 && r.data.results.length === 0);

  console.log('\n[O] GLM 智能估算（真调 LLM，花几厘钱）');
  r = await req('GET', '/api/foods/ai-estimate?q=' + encodeURIComponent('鸡蛋'));
  check('AI估算鸡蛋 200 且数值合理', r.status === 200 && r.data.ok && r.data.result
    && r.data.result.kcal_per_100g > 20 && r.data.result.kcal_per_100g < 300
    && r.data.result.protein_per_100g > 5, JSON.stringify(r.data.result || {}).slice(0, 150));
  r = await req('GET', '/api/foods/ai-estimate?q=' + encodeURIComponent('鸡蛋'));
  check('同名估算走缓存(cached)', r.status === 200 && r.data.cached === true, JSON.stringify(r.data).slice(0, 80));

  console.log('\n[P] Muse 协作接口');
  r = await req('GET', '/api/muse');
  check('接口清单 200 且含四类端点', r.status === 200 && r.data.ok
    && r.data.endpoints && r.data.endpoints.read && r.data.endpoints.write,
    JSON.stringify(r.data).slice(0, 120));
  r = await req('POST', '/api/muse/meal', {
    meal_type: 'dinner',
    items: [
      { name: '宫保鸡丁', portion_g: 300 },                                              // 无营养 → 自动解析
      { name: 'Muse自定义饮品A', portion_g: 250, kcal_per_100g: 45, protein_per_100g: 1.2, fat_per_100g: 0.5, carb_per_100g: 10 },  // 自带每100g
      { name: 'Muse自定义简餐B', portion_g: 400, kcal: 640, protein: 25, fat: 20, carb: 80 },                       // 自带整份值
    ],
  });
  check('Muse 录餐：解析/自带per100g/自带整份 三形态全过', r.status === 200 && r.data.ok && r.data.items.length === 3,
    JSON.stringify(r.data).slice(0, 300));
  check('自带 per100g 形态 source=muse 且 kcal 正确',
    r.data.items[1].source === 'muse' && Math.abs(r.data.items[1].kcal - 112.5) < 0.2,
    JSON.stringify(r.data.items[1]));
  check('自带整份值形态换算正确', r.data.items[2].source === 'muse' && r.data.items[2].kcal === 640
    && Math.abs(r.data.items[2].kcal_per_100g - 160) < 0.1,
    JSON.stringify(r.data.items[2]));
  const museMealId = r.data.id;
  check('当日合计已包含 Muse 餐', (await req('GET', `/api/today?date=${localDate()}`)).data.totals.kcal >= r.data.totals.kcal);
  r = await req('DELETE', `/api/meals/${museMealId}`);
  check('清理 Muse 测试餐', r.status === 200);
  r = await req('POST', '/api/muse/chat', { message: '用一句话告诉我今天中午该注意什么饮食' });
  check('数据接地对话有回复', r.status === 200 && r.data.ok && typeof r.data.reply === 'string' && r.data.reply.length > 10,
    JSON.stringify(r.data).slice(0, 150));

  console.log('\n[Q] API 令牌系统（全生命周期 + 细粒度 scope）');
  // 细粒度：meals-only 令牌（可录餐，写健康指标 403）
  r = await req('POST', '/api/tokens', { name: 'e2e录餐令牌', scopes: 'meals' });
  check('创建录餐令牌', r.status === 200 && r.data.ok && r.data.scopes === 'meals');
  const mealsTok = r.data.token; const mealsTokId = r.data.id;
  r = await req('POST', '/api/muse/meal', { meal_type: 'snack', items: [{ name: '米饭', portion_g: 100 }] },
    { Cookie: '', Authorization: 'Bearer ' + mealsTok });
  check('录餐令牌可录餐', r.status === 200 && r.data.ok, `got ${r.status}`);
  const mealsTestMealId = r.data && r.data.id;
  r = await req('POST', '/api/metrics/values', { date: new Date().toISOString().slice(0, 10), values: { steps: 1 } },
    { Cookie: '', Authorization: 'Bearer ' + mealsTok });
  check('录餐令牌写指标 403', r.status === 403, `got ${r.status}`);
  r = await req('DELETE', `/api/tokens/${mealsTokId}`);
  check('清理录餐令牌（连测试餐级联）', r.status === 200 && r.data.ok === true);
  r = await req('POST', '/api/tokens', { name: 'e2e读写令牌' });
  check('创建读写令牌（明文只返回一次）', r.status === 200 && r.data.ok && /^fit_/.test(r.data.token) && r.data.token.length > 30,
    JSON.stringify(r.data).slice(0, 150));
  const rwTok = r.data.token; const rwId = r.data.id;
  r = await req('GET', '/api/today', null, { Cookie: '', Authorization: 'Bearer ' + rwTok });
  check('API 令牌 Bearer 读数据 200', r.status === 200 && r.data.ok, `got ${r.status}`);
  r = await req('POST', '/api/muse/meal', { meal_type: 'snack', items: [{ name: '米饭', portion_g: 100 }] },
    { Cookie: '', Authorization: 'Bearer ' + rwTok });
  check('读写令牌可录餐', r.status === 200 && r.data.ok, `got ${r.status}`);
  const museMealId2 = r.data && r.data.id;
  r = await req('GET', '/api/tokens', null, { Cookie: '', Authorization: 'Bearer ' + rwTok });
  check('API 令牌访问令牌管理 403', r.status === 403, `got ${r.status}`);
  r = await req('GET', '/api/tokens');
  check('令牌列表含条目且无明文泄漏', r.status === 200 && (r.data.tokens || []).some((t) => t.id === rwId)
    && !JSON.stringify(r.data).includes(rwTok));
  r = await req('POST', '/api/tokens', { name: 'e2e只读令牌', scopes: 'read' });
  check('创建只读令牌', r.status === 200 && r.data.ok && r.data.scopes === 'read');
  const roTok = r.data.token; const roId = r.data.id;
  r = await req('GET', '/api/today', null, { Cookie: '', Authorization: 'Bearer ' + roTok });
  check('只读令牌可读数据 200', r.status === 200, `got ${r.status}`);
  r = await req('POST', '/api/muse/meal', { meal_type: 'snack', items: [{ name: '米饭', portion_g: 100 }] },
    { Cookie: '', Authorization: 'Bearer ' + roTok });
  check('只读令牌录餐 403', r.status === 403, `got ${r.status}`);
  r = await req('POST', '/api/metrics/values', { date: new Date().toISOString().slice(0, 10), values: { steps: 1 } },
    { Cookie: '', Authorization: 'Bearer ' + roTok });
  check('只读令牌写指标 403', r.status === 403, `got ${r.status}`);
  r = await req('DELETE', `/api/tokens/${rwId}`);
  check('吊销读写令牌', r.status === 200 && r.data.revoked === true);
  r = await req('GET', '/api/today', null, { Cookie: '', Authorization: 'Bearer ' + rwTok });
  check('吊销后 Bearer 401', r.status === 401, `got ${r.status}`);
  r = await req('DELETE', `/api/tokens/${rwId}`);
  check('再次吊销=彻底清除行', r.status === 200 && r.data.purged === true);
  r = await req('DELETE', `/api/tokens/${roId}`);
  check('清理只读令牌', r.status === 200);
  r = await req('DELETE', `/api/tokens/${roId}`);
  check('只读令牌彻底清除', r.status === 200 && r.data.purged === true);
  if (museMealId2) {
    r = await req('DELETE', `/api/meals/${museMealId2}`);
    check('清理令牌测试餐', r.status === 200);
  }

  console.log('\n[R] Muse 计划帖');
  const planMd = '**本周复盘**：饮食记录完整。\n**下周计划**：热量控制在 1800~2000 千卡，有氧 2 次。';
  r = await req('POST', '/api/muse/plan', {
    title: 'e2e 测试计划',
    markdown: planMd,
  });
  check('Muse 发布计划 200', r.status === 200 && r.data.ok, JSON.stringify(r.data).slice(0, 150));
  const planId = r.data.id;
  r = await req('POST', '/api/muse/plan', { markdown: '' });
  check('空 markdown 400', r.status === 400, `got ${r.status}`);
  r = await req('GET', '/api/muse/posts');
  const latest = (r.data.posts || [])[0];
  check('计划帖列表含最新发布', r.status === 200 && latest && latest.id === planId
    && latest.markdown.includes('下周计划') && latest.kind === 'weekly-plan',
    JSON.stringify(latest || {}).slice(0, 150));
  r = await req('DELETE', `/api/muse/posts/${planId}`);
  check('清理测试计划帖', r.status === 200 && r.data.ok === true);
  r = await req('GET', '/api/muse/posts');
  check('清理后列表已移除', !(r.data.posts || []).some((p) => p.id === planId));

  console.log(`\n结果: ${pass} PASS / ${failCount} FAIL`);
  process.exit(failCount ? 1 : 0);
}

main().catch((e) => {
  console.error('e2e 异常:', e);
  process.exit(1);
});
