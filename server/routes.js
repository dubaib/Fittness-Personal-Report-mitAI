'use strict';
// API 路由：登录 / 识别 / 入库 / 今日视图 / 照片访问 / 报告 / 图表
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const config = require('./config');
const auth = require('./auth');
const db = require('./db');
const { authenticate } = auth;
const vision = require('./vision');
const nutri = require('./nutri');
const chart = require('./chart');
const foodTable = require('./foodtable');
const glm = require('./glm');

const router = express.Router();

// ---------- 登录 ----------
router.post('/login', express.json({ limit: '4kb' }), auth.login);
router.post('/logout', auth.logout);
router.get('/me', auth.me);

// 健康检查（无需鉴权，供 systemd/运维探测）
router.get('/health', async (req, res) => {
  res.json({
    ok: true,
    vision: config.visionEffective,
    nutri: await nutri.health(),
    time: new Date().toISOString(),
  });
});

// 趋势图 PNG：无需登录，但 URL 带 HMAC 签名（日报/周报推给钉钉后由钉钉服务器抓取）
// sig = HMAC-SHA256(ACCESS_TOKEN, `${date}|${metric}`) 前 24 位
router.get('/chart', async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : null;
  const metric = String(req.query.metric || 'kcal');
  const sig = String(req.query.sig || '');
  if (!date || !sig) return res.status(400).end();
  const expected = crypto.createHmac('sha256', config.accessToken || 'fit').update(`${date}|${metric}`).digest('hex').slice(0, 24);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return res.status(403).end();
  }
  let png = null;
  try {
    if (metric === 'kcal') {
      const days = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(`${date}T00:00:00`);
        d.setDate(d.getDate() - i);
        const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        days.push({ date: ds, kcal: db.dayTotals(ds).kcal });
      }
      png = chart.kcalChart(days, config.dailyKcalTarget);
    } else if (/^[a-z0-9_]{1,60}$/.test(metric)) {
      const from = new Date(`${date}T00:00:00`);
      from.setDate(from.getDate() - 6);
      const fromStr = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
      const row = db.db.prepare(`SELECT value, date FROM metric_values WHERE metric_key = ? AND date >= ? AND date <= ? ORDER BY date`).all(metric, fromStr, date);
      const def = db.listMetricDefs({ includeDisabled: true }).find((d) => d.key === metric);
      png = chart.metricChart(row.map((r) => ({ date: r.date, value: r.value })), def ? def.name : metric, def ? def.unit : '');
    }
  } catch (err) {
    console.error('[chart] 生成失败:', err.message);
  }
  if (!png) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=600');
  res.end(png);
});

// 以下全部需要口令
router.use(auth.requireAuth);

// 写操作 scope 守卫工厂：read 令牌只读，read_write / 主凭证全权
// requireScope('meals')=录餐改餐，requireScope('metrics')=写指标/运动，requireScope('plan')=发布计划帖
function requireScope(needed) {
  return (req, res, next) => {
    const a = authenticate(req);
    if (!auth.hasScope(a, needed)) {
      const current = a.method === 'api' ? (a.scopes || 'read') : '主凭证';
      return res.status(403).json({ ok: false, error: `令牌权限不足：需要 ${needed} scope（当前 ${current}）` });
    }
    next();
  };
}
const requireWriteScope = requireScope('meals'); // 兼容旧名：录餐/改餐

// 令牌管理与报告触发只认主凭证（Cookie / 主 Bearer）——API 令牌不得签发新令牌、不得触发推送
function requireMaster(req, res, next) {
  const a = authenticate(req);
  if (a.authed && a.method !== 'api') return next();
  res.status(403).json({ ok: false, error: '该操作仅限主口令（浏览器登录或主 Bearer）' });
}

// ---------- 拍照识别：保存照片 -> 视觉识别 -> nutri-mcp 逐项查热量 ----------
router.post('/analyze', requireWriteScope, express.raw({ type: () => true, limit: '12mb' }), async (req, res) => {
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || buf.length < 100) {
    return res.status(400).json({ ok: false, error: '缺少图片数据' });
  }
  if (buf.length > 12 * 1024 * 1024) {
    return res.status(413).json({ ok: false, error: '图片过大（应在前端压缩到 ≤1920px）' });
  }
  const mime = vision.detectMime(buf);
  if (mime === 'image/jpeg' && !(buf[0] === 0xff && buf[1] === 0xd8)) {
    return res.status(400).json({ ok: false, error: '仅支持 JPEG/PNG/WebP 图片' });
  }

  // 1. 保存照片（先落盘：保存餐记录时直接引用，避免二次上传）
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}`;
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 8);
  const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
  const relPath = `photos/${day}/${stamp}-${rand}${ext}`;
  const absPath = path.join(config.root, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, buf);

  try {
    // 2. 视觉识别
    const v = await vision.analyzeImage(buf, mime);
    // 3. 逐项并行查 nutri-mcp：中文名优先，英文名兜底（国际数据库英文覆盖更好）；
    //    都搜不到时回退视觉估计，并把整份估计值反推为每100g基准使宏量营养素可随分量缩放
    //    修正反哺：该菜名有足够历史修正样本时，先把视觉估计按历史比例缩放
    const enriched = await Promise.all(v.items.map(async (rawItem) => {
      const cal = db.getCalibration(rawItem.name);
      const ratio = cal ? cal.ratio : 1;
      const item = ratio !== 1 ? {
        ...rawItem,
        portion_g: Math.round(rawItem.portion_g * ratio),
        kcal_estimate: Math.round((rawItem.kcal_estimate || 0) * ratio),
        protein_g: Math.round((rawItem.protein_g || 0) * ratio),
        fat_g: Math.round((rawItem.fat_g || 0) * ratio),
        carb_g: Math.round((rawItem.carb_g || 0) * ratio),
      } : rawItem;
      let hit = await nutri.lookupFood(item.name).catch(() => ({ ok: false }));
      if (!(hit.ok && hit.product) && item.name_en) {
        const hitEn = await nutri.lookupFood(item.name_en).catch(() => ({ ok: false }));
        if (hitEn.ok && hitEn.product) hit = hitEn;
      }
      if (hit.ok && hit.product) {
        const pr = hit.product;
        return {
          name: item.name,
          matched_name: pr.name,
          portion_g: item.portion_g,
          kcal_per_100g: pr.kcal100,
          protein_per_100g: pr.protein100,
          fat_per_100g: pr.fat100,
          carb_per_100g: pr.carb100,
          kcal: Math.round(((pr.kcal100 * item.portion_g) / 100) * 10) / 10,
          source: 'off',
          source_detail: `${pr.name}${pr.brand ? ` (${pr.brand})` : ''} #${pr.barcode}`,
          confidence: item.confidence,
          note: item.note,
          calibration: cal,
        };
      }
      const r100 = (x) => (item.portion_g > 0 ? Math.round((((x || 0) * 100) / item.portion_g) * 10) / 10 : 0);
      return {
        name: item.name,
        portion_g: item.portion_g,
        kcal_per_100g: r100(item.kcal_estimate),
        protein_per_100g: r100(item.protein_g),
        fat_per_100g: r100(item.fat_g),
        carb_per_100g: r100(item.carb_g),
        kcal: item.kcal_estimate, // 视觉整份估计
        source: 'vision',
        source_detail: '',
        confidence: item.confidence,
        note: item.note,
        calibration: cal,
      };
    }));

    const totals = enriched.reduce(
      (acc, it) => ({
        kcal: Math.round((acc.kcal + (Number(it.kcal) || 0)) * 10) / 10,
        protein: Math.round((acc.protein + ((Number(it.protein_per_100g) || 0) * it.portion_g / 100)) * 10) / 10,
        fat: Math.round((acc.fat + ((Number(it.fat_per_100g) || 0) * it.portion_g / 100)) * 10) / 10,
        carbs: Math.round((acc.carbs + ((Number(it.carb_per_100g) || 0) * it.portion_g / 100)) * 10) / 10,
      }),
      { kcal: 0, protein: 0, fat: 0, carbs: 0 },
    );

    res.json({
      ok: true,
      photo_token: relPath,
      meal_type_guess: v.meal_type_guess,
      items: enriched,
      totals,
    });
  } catch (err) {
    fs.unlink(absPath, () => {}); // 识别失败不留孤儿照片
    res.status(500).json({ ok: false, error: `识别失败: ${err.message}` });
  }
});

// ---------- 保存餐记录（含用户修正后的分量） ----------
router.post('/meals', requireWriteScope, express.json({ limit: '256kb' }), (req, res) => {
  const b = req.body || {};
  if (!Array.isArray(b.items) || b.items.length === 0) {
    return res.status(400).json({ ok: false, error: 'items 不能为空' });
  }
  // photo_token 只允许 photos/ 下的安全相对路径，且文件须真实存在
  let photoPath = null;
  if (typeof b.photo_token === 'string' && /^photos\/\d{4}-\d{2}\/[\w.-]+\.(jpg|png|webp)$/.test(b.photo_token)) {
    const abs = path.join(config.root, b.photo_token);
    if (abs.startsWith(path.join(config.root, 'photos')) && fs.existsSync(abs)) {
      photoPath = b.photo_token;
    }
  }
  const id = db.createMeal({
    eaten_at: b.eaten_at,
    meal_type: b.meal_type,
    photo_path: photoPath,
    vision_json: b.vision_json ? String(b.vision_json).slice(0, 20000) : null,
    notes: b.notes,
    items: b.items,
  });
  // 修正反哺：采集"AI 原始估计 vs 用户修正"样本（前端随条目带 ai_portion_g）
  for (const it of b.items) {
    if (it && it.user_adjusted && Number(it.ai_portion_g) > 0) {
      db.recordCalibration(it.name, Number(it.ai_portion_g), Number(it.portion_g));
    }
  }
  res.json({ ok: true, id, totals: (() => { const m = db.getMeal(id); return { kcal: m.total_kcal, protein: m.total_protein, fat: m.total_fat, carbs: m.total_carbs }; })() });
});

// ---------- 修正反哺透明接口 ----------
router.delete('/calibrations/:name', (req, res) => {
  res.json({ ok: db.resetCalibration(decodeURIComponent(req.params.name)) });
});
router.get('/calibrations', (req, res) => {
  res.json({ ok: true, calibrations: db.listCalibrations() });
});

// ---------- 今日视图 ----------
router.get('/today', (req, res) => {
  let date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : null;
  if (!date) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; // 服务器本地日期
  }
  const meals = db.listMealsByDate(date).map((m) => {
    const items = db.mealItemsFor(m.id).map((it) => ({
      name: it.name, portion_g: it.portion_g, kcal: it.kcal, source: it.source, user_adjusted: !!it.user_adjusted,
    }));
    return {
      id: m.id,
      eaten_at: m.eaten_at,
      meal_type: m.meal_type,
      photo_path: m.photo_path,
      notes: m.notes,
      total_kcal: m.total_kcal,
      total_protein: m.total_protein,
      total_fat: m.total_fat,
      total_carbs: m.total_carbs,
      items,
    };
  });
  const totals = db.dayTotals(date);
  res.json({ ok: true, date, meals, totals, target: { kcal: config.dailyKcalTarget } });
});

// ---------- 单餐详情 / 分量修正 / 删除 ----------
router.get('/meals/:id', (req, res) => {
  const meal = db.getMeal(Number(req.params.id));
  if (!meal) return res.status(404).json({ ok: false, error: '记录不存在' });
  res.json({ ok: true, meal });
});

router.patch('/meals/:id/items/:itemId', requireWriteScope, express.json({ limit: '8kb' }), (req, res) => {
  const portion = Number(req.body && req.body.portion_g);
  if (!Number.isFinite(portion) || portion < 0 || portion > 10000) {
    return res.status(400).json({ ok: false, error: 'portion_g 需为 0~10000 的数字' });
  }
  const updated = db.updateItemPortion(Number(req.params.itemId), portion);
  if (!updated) return res.status(404).json({ ok: false, error: '条目不存在' });
  const meal = db.getMeal(updated.meal_id);
  res.json({
    ok: true,
    item: updated,
    totals: { kcal: meal.total_kcal, protein: meal.total_protein, fat: meal.total_fat, carbs: meal.total_carbs },
  });
});

router.delete('/meals/:id', requireWriteScope, (req, res) => {
  const photoPath = db.deleteMeal(Number(req.params.id));
  // db.deleteMeal: 找不到返回 false；找到返回 photo_path（可能为 null=无照片）
  if (photoPath === false) return res.status(404).json({ ok: false, error: '记录不存在' });
  if (photoPath) {
    const abs = path.join(config.root, photoPath);
    if (abs.startsWith(path.join(config.root, 'photos'))) fs.unlink(abs, () => {});
  }
  res.json({ ok: true });
});

// ---------- 运动/健康指标（自定义类型 + 每日数值 + 沿用规则） ----------
router.get('/metrics', (req, res) => {
  const date = localDateStr();
  const includeDisabled = req.query.include_disabled === '1';
  const defs = db.listMetricDefs({ includeDisabled });
  const today = db.getDayValues(date);
  // 各指标最近一次历史值（供"上次值"提示）
  const latestStmt = db.db.prepare(`SELECT date, value FROM metric_values
                                    WHERE metric_key = ? AND date <= ? ORDER BY date DESC LIMIT 1`);
  const metrics = defs.map((d) => {
    const latest = latestStmt.get(d.key, date);
    return {
      key: d.key, name: d.name, unit: d.unit, category: d.category,
      decimals: d.decimals, sort_order: d.sort_order, enabled: !!d.enabled,
      today_value: today[d.key] !== undefined ? today[d.key] : null,
      latest: latest ? { date: latest.date, value: latest.value } : null,
    };
  });
  res.json({ ok: true, date, metrics });
});

router.post('/metrics/defs', express.json({ limit: '8kb' }), (req, res) => {
  const { name, unit, category } = req.body || {};
  const created = db.createMetricDef({ name, unit, category });
  if (!created) return res.status(400).json({ ok: false, error: '指标名不能为空' });
  res.json({ ok: true, metric: created });
});

router.patch('/metrics/defs/:key', express.json({ limit: '8kb' }), (req, res) => {
  const { name, unit, enabled } = req.body || {};
  const updated = db.updateMetricDef(String(req.params.key), { name, unit, enabled });
  if (!updated) return res.status(404).json({ ok: false, error: '指标不存在' });
  res.json({ ok: true, metric: updated });
});

router.delete('/metrics/defs/:key', (req, res) => {
  const removed = db.deleteMetricDef(String(req.params.key)); // 级联删除历史数值
  if (!removed) return res.status(404).json({ ok: false, error: '指标不存在' });
  res.json({ ok: true });
});

// 批量保存某日数值（重复保存 = 覆盖）
router.post('/metrics/values', requireScope('metrics'), express.json({ limit: '64kb' }), (req, res) => {
  const { date, values } = req.body || {};
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : null;
  if (!d) return res.status(400).json({ ok: false, error: 'date 需为 YYYY-MM-DD' });
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return res.status(400).json({ ok: false, error: 'values 需为 {指标key: 数值} 对象' });
  }
  const r = db.upsertMetricValues(d, values);
  res.json({ ok: true, date: d, saved: r.saved });
});

// 某日原始值 + 各指标当日有效值（含沿用）
router.get('/metrics/day', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : localDateStr();
  res.json({ ok: true, date, values: db.getDayValues(date), effective: db.getEffectiveValues(date) });
});

// 分析口径（阶段3 日报/周报直接消费）：每指标当日有效值 + 是否沿用 + 距今天数
router.get('/metrics/summary', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : localDateStr();
  res.json({ ok: true, date, metrics: db.getEffectiveValues(date) });
});

function localDateStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---------- 运动详情（自由文本 + 截图） ----------
// 上传运动截图/照片：仅存储 + 视觉提取运动信息（不入餐库）
router.post('/exercise/photo', express.raw({ type: () => true, limit: '12mb' }), async (req, res) => {
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!buf || buf.length < 100) return res.status(400).json({ ok: false, error: '缺少图片数据' });
  const mime = vision.detectMime(buf);
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}`;
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 8);
  const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
  const relPath = `photos/exercise/${day}/${stamp}-${rand}${ext}`;
  const absPath = path.join(config.root, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, buf);
  try {
    const info = await vision.analyzeExerciseImage(buf, mime);
    res.json({ ok: true, photo_token: relPath, summary: info.summary, minutes: info.minutes, kcal: info.kcal });
  } catch (err) {
    fs.unlink(absPath, () => {});
    res.status(500).json({ ok: false, error: `运动截图识别失败: ${err.message}` });
  }
});

// 保存某日运动详情（覆盖式）
router.post('/exercise/log', requireScope('metrics'), express.json({ limit: '32kb' }), (req, res) => {
  const b = req.body || {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? String(b.date) : null;
  if (!date) return res.status(400).json({ ok: false, error: 'date 需为 YYYY-MM-DD' });
  const photos = (Array.isArray(b.photos) ? b.photos : []).filter((p) =>
    p && typeof p.token === 'string' && /^photos\/exercise\/\d{4}-\d{2}\/[\w.-]+\.(jpg|png|webp)$/.test(p.token)
    && fs.existsSync(path.join(config.root, p.token)));
  const saved = db.saveDailyNotes(date, { exercise_notes: b.notes, photos });
  res.json({ ok: true, log: saved });
});

router.get('/exercise/log', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : localDateStr();
  res.json({ ok: true, log: db.getDailyNotes(date) });
});

// ---------- 报告（阶段3）：数据透明输出 + 手动触发 ----------
const report = require('./report');

// 报告用的数据拼装（与日报同源，便于核对"AI 看到了什么"）
router.get('/report/data', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : null;
  res.json({ ok: true, daily: report.buildDailyData(date), weekly: report.buildWeeklyData() });
});

// 手动推送今日日报（可选 date，供补发/测试）
router.post('/report/daily', requireMaster, express.json({ limit: '4kb' }), async (req, res) => {
  const r = await report.pushDailyReport(req.body && req.body.date);
  res.json(r);
});

// 手动推送本周周报
router.post('/report/weekly', requireMaster, async (req, res) => {
  const r = await report.pushWeeklyReport();
  res.json(r);
});

// 手动推送晨间建议（测试用；定时任务每天 7:00 自动执行）
router.post('/report/morning', requireMaster, async (req, res) => {
  const r = await report.pushMorningReport();
  res.json(r);
});

// ---------- 手动搜索录入：本地营养表 + Open Food Facts 合并 ----------
router.get('/foods/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 40);
  if (!q) return res.json({ ok: true, results: [] });

  // 本地表优先（中式食物覆盖好、零延迟）
  const local = foodTable.searchFoodTable(q, 8).map((x) => ({
    name: x.name,
    portion_g: 100,
    kcal_per_100g: x.kcal,
    protein_per_100g: x.protein,
    fat_per_100g: x.fat,
    carb_per_100g: x.carb,
    source: 'local',
    source_detail: '本地营养表（估计值）',
    confidence: 0.8,
  }));

  // 本地命中足够多则不再查 OFF（中文词 OFF 覆盖差，省 2~5 秒延迟）
  let off = [];
  if (local.length < 5) {
    off = await nutri.searchFoodsOff(q, 5).catch(() => []);
  }
  const offItems = off.map((x) => ({
    name: x.name,
    portion_g: 100,
    kcal_per_100g: x.kcal100,
    protein_per_100g: x.protein100,
    fat_per_100g: x.fat100,
    carb_per_100g: x.carb100,
    source: 'off',
    source_detail: `${x.name}${x.brand ? ` (${x.brand})` : ''} #${x.barcode}`,
    confidence: 0.9,
  }));
  // 按名称去重（本地优先）
  const seen = new Set(local.map((x) => x.name.toLowerCase()));
  const results = local.concat(offItems.filter((x) => !seen.has(x.name.toLowerCase()))).slice(0, 12);
  res.json({
    ok: true,
    results,
    // 前端据此决定是否渐进追加 GLM 智能估算卡（结果太少时补一张，保证"搜什么都有"）
    ai_estimate: results.length < 3 ? { endpoint: `/api/foods/ai-estimate?q=${encodeURIComponent(q)}` } : null,
  });
});

// GLM 智能估算：任意中文食物名 → 每100g营养（本地表精确同名命中时直接复用，不调 LLM）
const aiEstimateCache = new Map();
router.get('/foods/ai-estimate', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 40);
  if (!q) return res.status(400).json({ ok: false, error: 'q 不能为空' });
  if (aiEstimateCache.has(q)) return res.json({ ok: true, result: aiEstimateCache.get(q), cached: true });

  // 本地表精确同名命中：直接复用，不花钱
  const exact = foodTable.searchFoodTable(q, 1)[0];
  if (exact && exact.name === q) {
    const result = {
      name: exact.name, kcal_per_100g: exact.kcal, protein_per_100g: exact.protein,
      fat_per_100g: exact.fat, carb_per_100g: exact.carb, confidence: 'high',
      source_detail: '本地营养表（估计值）',
    };
    aiEstimateCache.set(q, result);
    return res.json({ ok: true, result, cached: false });
  }

  const est = await glm.estimateFoodMacros(q);
  if (est) {
    const result = { ...est, source_detail: `GLM 智能估算（${est.confidence === 'high' ? '高' : est.confidence === 'medium' ? '中' : '低'}确信度）` };
    aiEstimateCache.set(q, result);
    return res.json({ ok: true, result, cached: false });
  }
  res.json({ ok: true, result: null }); // 非食物或估算失败
});

// ---------- 条码快速通道（预包装食品直查，比拍照准） ----------
router.get('/barcode/:code', async (req, res) => {
  const code = String(req.params.code || '').replace(/\D/g, '');
  if (!/^\d{6,14}$/.test(code)) {
    return res.status(400).json({ ok: false, error: '条码应为 6~14 位数字' });
  }
  const r = await nutri.getByBarcode(code).catch((err) => ({ ok: false, error: err.message }));
  if (r.ok === false) return res.status(500).json({ ok: false, error: r.error || '查询失败' });
  if (!r.found) return res.json({ ok: true, found: false, code });
  const pr = r.product;
  res.json({
    ok: true,
    found: true,
    code,
    item: {
      name: pr.name,
      matched_name: pr.name,
      portion_g: 100, // 默认按 100g，用户在编辑器里改成实际食用量
      kcal_per_100g: pr.kcal100,
      protein_per_100g: pr.protein100,
      fat_per_100g: pr.fat100,
      carb_per_100g: pr.carb100,
      kcal: pr.kcal100,
      source: 'off',
      source_detail: `${pr.name}${pr.brand ? ` (${pr.brand})` : ''} #${pr.barcode}`,
      confidence: 1,
      note: '条码直查',
      calibration: null,
    },
  });
});

// ---------- API 令牌管理（主凭证专属；服务端只存哈希，明文只返回一次） ----------
router.get('/tokens', requireMaster, (req, res) => {
  res.json({ ok: true, tokens: db.listApiTokens() });
});

router.post('/tokens', requireMaster, express.json({ limit: '8kb' }), (req, res) => {
  const { name, scopes } = req.body || {};
  const created = db.createApiToken(name, scopes);
  if (!created) return res.status(400).json({ ok: false, error: '令牌名称不能为空' });
  res.json({
    ok: true,
    id: created.id,
    name: created.name,
    scopes: created.scopes,
    prefix: created.prefix,
    token: created.token, // ⚠️ 明文只返回这一次，服务端只存 sha256 哈希
  });
});

router.delete('/tokens/:id', requireMaster, (req, res) => {
  const r = db.revokeApiToken(Number(req.params.id));
  if (r === null) return res.status(404).json({ ok: false, error: '令牌不存在' });
  res.json({ ok: true, ...r }); // {revoked:true} 或 {purged:true}（彻底删除已吊销行）
});

// ---------- Muse 协作接口（外部 AI 助手：录入 + 数据接地对话） ----------
// 认证同全站（Bearer 口令）；每日限额防 LLM 成本失控
const museRate = { day: '', counts: {} };

function museGate(res, kind, limit) {
  const today = localDateStr();
  if (museRate.day !== today) {
    museRate.day = today;
    museRate.counts = {};
  }
  museRate.counts[kind] = (museRate.counts[kind] || 0) + 1;
  if (museRate.counts[kind] > limit) {
    res.status(429).json({ ok: false, error: `Muse ${kind} 超出每日限额 ${limit} 次` });
    return false;
  }
  return true;
}

// 三级营养解析：本地表精确 → OFF（lookupFood，含英文名兜底）→ GLM 估算
async function resolveFoodItem(name, portionG) {
  const portion = Math.min(5000, Math.max(0, Number(portionG) || 0));
  const exact = foodTable.searchFoodTable(name, 1)[0];
  if (exact && exact.name === String(name).trim()) {
    return {
      name: exact.name,
      portion_g: portion,
      kcal_per_100g: exact.kcal, protein_per_100g: exact.protein,
      fat_per_100g: exact.fat, carb_per_100g: exact.carb,
      source: 'local', source_detail: '本地营养表（估计值）', confidence: 0.8,
    };
  }
  const lk = await nutri.lookupFood(name).catch(() => ({ ok: false }));
  if (lk.ok && lk.product) {
    const pr = lk.product;
    return {
      name,
      portion_g: portion,
      kcal_per_100g: pr.kcal100, protein_per_100g: pr.protein100,
      fat_per_100g: pr.fat100, carb_per_100g: pr.carb100,
      source: 'off', source_detail: `${pr.name}${pr.brand ? ` (${pr.brand})` : ''} #${pr.barcode}`, confidence: 0.9,
    };
  }
  const est = await glm.estimateFoodMacros(name).catch(() => null);
  if (est) {
    return {
      name: est.name || name,
      portion_g: portion,
      kcal_per_100g: est.kcal_per_100g, protein_per_100g: est.protein_per_100g,
      fat_per_100g: est.fat_per_100g, carb_per_100g: est.carb_per_100g,
      source: 'ai', source_detail: `GLM 智能估算（${est.confidence === 'high' ? '高' : est.confidence === 'medium' ? '中' : '低'}确信度）`, confidence: 0.7,
    };
  }
  return null; // 无法解析
}

// 自描述接口清单：Muse 拉一次即知全貌
router.get('/muse', (req, res) => {
  res.json({
    ok: true,
    name: 'fit-app Muse 协作接口',
    auth: '所有请求带请求头 Authorization: Bearer <ACCESS_TOKEN>（与登录口令相同）',
    endpoints: {
      read: {
        'GET /api/today?date=YYYY-MM-DD': '当日饮食（餐次/条目/合计/目标），默认今天',
        'GET /api/metrics/summary?date=': '健康指标有效值（含沿用标记 carry_forward / stale_days）',
        'GET /api/report/data?date=': '报告视角的完整数据拼装（日报同源）',
        'GET /api/exercise/log?date=': '当日运动详情（自由文本 + 截图提取摘要）',
        'GET /api/reports': '历史 AI 报告存档列表',
      },
      write: {
        'POST /api/metrics/values': '{date, values:{key:数值}} 健康指标批量打卡（覆盖式）',
        'POST /api/exercise/log': '{date, notes, photos:[]} 运动详情（覆盖式）',
        'POST /api/muse/meal': '录入一餐，限额 50 次/天。items 每项三种形态：① {name, portion_g} —— 营养由后端三级解析（本地表→OFF→GLM）② {name, portion_g, kcal_per_100g, protein_per_100g, fat_per_100g, carb_per_100g} —— Muse 自带每100g营养（跳过解析、零 GLM 费用）③ {name, portion_g, kcal, protein, fat, carb} —— Muse 给整份营养值（自动换算每100g）。三种形态可混用',
        'POST /api/muse/chat': '{message} 数据接地对话：基于当日数据+近期报告回答 Muse 的问题/请求，限额 20 次/天',
      },
    },
    meal_item_fields: '必填 name+portion_g；营养可选（自带则用 Muse 的分析，缺省自动解析）；meal_type: breakfast/lunch/dinner/snack/other；自带营养条目 source=muse',
    chat_note: '回答 ≤300 字，引用具体数字，不做医疗诊断；历史报告会作为上下文注入以保持连贯',
    plan_note: 'POST /api/muse/plan {date?, title?, markdown} 发布周计划/建议帖 → 展示在网站"📋 Muse 计划"卡片；限额 10/天。建议结构：本周复盘 → 下周饮食计划 → 下周运动计划 → 健康目标跟进（引用具体数字）',
    rate_limits: { meal: '50/天', chat: '20/天', plan: '10/天', others: '与前端共用同一接口，无额外限制' },
    tokens_note: '多 AI 协作为每个助手签发独立 API 令牌：可命名、细粒度 scope（read=只读 / meals=录餐 / metrics=写健康指标运动 / 空格组合；read_write=超集）、独立吊销，服务端只存哈希、明文只显示一次。管理员用主凭证 POST /api/tokens {name, scopes:"read meals"} 创建，GET /api/tokens 列表，DELETE /api/tokens/:id 吊销（再 DELETE 彻底清除）。写端点所需 scope：/muse/meal 与 /meals=meals，/metrics/values 与 /exercise/log=metrics，/muse/plan=仅 read_write',
  });
});

// Muse 计划/建议帖：发布到网站展示
router.post('/muse/plan', requireScope('plan'), express.json({ limit: '32kb' }), (req, res) => {
  if (!museGate(res, 'plan', 10)) return;
  const b = req.body || {};
  try {
    const post = db.saveMusePost({
      date: b.date || localDateStr(),
      kind: b.kind,
      title: b.title,
      markdown: b.markdown,
    });
    res.json({ ok: true, id: post.id, date: post.date, title: post.title });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// 计划帖列表（前端卡片读这里，markdown 全文带上）
router.get('/muse/posts', (req, res) => {
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  res.json({ ok: true, posts: db.listMusePosts(limit) });
});

// 删除计划帖（发错/清理用）
router.delete('/muse/posts/:id', requireScope('plan'), (req, res) => {
  res.json({ ok: db.deleteMusePost(Number(req.params.id)) });
});

// Muse 录入一餐：name+portion_g 必填；可选自带营养（Muse 自己分析，跳过服务端解析、零 GLM 费用）
// 自带营养两种形态：① per100g 字段（kcal_per_100g 等）② 整份值（kcal/protein/fat/carb，按 portion 换算）
router.post('/muse/meal', requireWriteScope, express.json({ limit: '64kb' }), async (req, res) => {
  if (!museGate(res, 'meal', 50)) return;
  const b = req.body || {};
  const itemsIn = Array.isArray(b.items) ? b.items.slice(0, 15) : [];
  if (!itemsIn.length) {
    return res.status(400).json({ ok: false, error: 'items 不能为空，格式 [{name:"牛肉面", portion_g:500}]' });
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? String(b.date) : localDateStr();
  const time = /^\d{2}:\d{2}$/.test(String(b.time || '')) ? String(b.time)
    : new Date().toTimeString().slice(0, 5);

  const sane = (v, max = 1000) => (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= max ? Number(v) : null);

  const resolved = [];
  const failed = [];
  await Promise.all(itemsIn.map(async (raw, i) => {
    const name = String((raw && raw.name) || '').trim().slice(0, 60);
    if (!name) return;
    const portion = sane(raw && raw.portion_g, 5000);
    if (portion === null || portion <= 0) { failed.push(`${name}(分量非法)`); return; }

    // 自带营养形态①：每100g 全套
    const p100 = sane(raw.kcal_per_100g);
    if (p100 !== null && p100 > 0) {
      resolved[i] = {
        name,
        portion_g: portion,
        kcal_per_100g: p100,
        protein_per_100g: sane(raw.protein_per_100g) ?? 0,
        fat_per_100g: sane(raw.fat_per_100g) ?? 0,
        carb_per_100g: sane(raw.carb_per_100g) ?? 0,
        kcal: db.round1((p100 * portion) / 100),
        source: 'muse',
        source_detail: 'Muse 自带营养分析',
        confidence: 1,
        note: 'Muse 录入（自带营养）',
        user_adjusted: false,
      };
      return;
    }
    // 自带营养形态②：整份值 → 换算每100g
    const totKcal = sane(raw.kcal);
    if (totKcal !== null && totKcal > 0) {
      const per = (v) => (portion > 0 ? Math.round((((Number(v) || 0) * 100) / portion) * 10) / 10 : 0);
      resolved[i] = {
        name,
        portion_g: portion,
        kcal_per_100g: per(totKcal),
        protein_per_100g: per(sane(raw.protein) ?? 0),
        fat_per_100g: per(sane(raw.fat) ?? 0),
        carb_per_100g: per(sane(raw.carb) ?? 0),
        kcal: db.round1(totKcal),
        source: 'muse',
        source_detail: 'Muse 自带营养分析',
        confidence: 1,
        note: 'Muse 录入（自带营养）',
        user_adjusted: false,
      };
      return;
    }

    // 未带营养：走三级解析
    const it = await resolveFoodItem(name, portion).catch(() => null);
    if (!it) { failed.push(name); return; }
    resolved[i] = {
      name,
      portion_g: it.portion_g,
      kcal_per_100g: it.kcal_per_100g,
      protein_per_100g: it.protein_per_100g,
      fat_per_100g: it.fat_per_100g,
      carb_per_100g: it.carb_per_100g,
      kcal: db.round1((it.kcal_per_100g * it.portion_g) / 100),
      source: it.source === 'off' ? 'off' : 'vision', // db 层只认 off/muse/vision
      source_detail: it.source_detail,
      confidence: it.confidence,
      note: 'Muse 录入',
      user_adjusted: false,
    };
  }));
  const items = resolved.filter(Boolean);
  if (!items.length) {
    return res.status(400).json({ ok: false, error: `所有条目都无法解析营养：${failed.join('、') || '空'}` });
  }
  const id = db.createMeal({
    eaten_at: `${date}T${time}`,
    meal_type: b.meal_type,
    photo_path: null,
    notes: 'Muse 录入',
    items,
  });
  const meal = db.getMeal(id);
  res.json({
    ok: true,
    id,
    date,
    time,
    items: items.map((it) => ({ name: it.name, portion_g: it.portion_g, kcal: it.kcal, kcal_per_100g: it.kcal_per_100g, protein_per_100g: it.protein_per_100g, fat_per_100g: it.fat_per_100g, carb_per_100g: it.carb_per_100g, source: it.source, resolved_from: it.source_detail })),
    totals: { kcal: meal.total_kcal, protein_g: meal.total_protein, fat_g: meal.total_fat, carbs_g: meal.total_carbs },
    failed,
  });
});

// Muse 数据接地对话：基于当日数据 + 近期报告回答问题/请求建议
router.post('/muse/chat', express.json({ limit: '16kb' }), async (req, res) => {
  if (!museGate(res, 'chat', 20)) return;
  const message = String((req.body && req.body.message) || '').trim().slice(0, 500);
  if (!message) return res.status(400).json({ ok: false, error: 'message 不能为空' });

  const today = localDateStr();
  const data = report.buildDailyData(today);
  const history = db.recentReports('daily', 1, 350).concat(db.recentReports('morning', 1, 250));
  const historyText = history.map((r) => `【${r.date}】${r.markdown}`).join('\n---\n');
  const system = `Muse 是用户的另一位 AI 助手，与你（饮食健康教练）协作监督用户。现在 Muse 向你提问/请求，请结合数据回答。
${report.TIME_GUARD}
输出简体中文，≤300 字，引用具体数字，给出 Muse 可直接转达给用户的可执行建议；与近期报告衔接，不要重复。
另外：如果 Muse 的请求涉及"推送/提醒用户"，告诉它直接把你的回复转达即可（你无法触达用户，Muse 可以）。`;
  const user = `Muse 的消息：${message}

当前数据（${today}）：
${JSON.stringify(data)}

近期报告：
${historyText || '（暂无）'}`;

  try {
    const reply = await glm.chatText(system, user, { temperature: 0.4, timeoutMs: 60000 });
    res.json({ ok: true, reply });
  } catch (err) {
    res.status(502).json({ ok: false, error: `GLM 调用失败: ${err.message}` });
  }
});

// ---------- 报告存档与趋势（透明 + 前端历史页用） ----------
router.get('/reports', (req, res) => {
  res.json({ ok: true, reports: db.listReports(30) });
});

router.get('/reports/:id', (req, res) => {
  const r = db.getReport(Number(req.params.id));
  if (!r) return res.status(404).json({ ok: false, error: '报告不存在' });
  res.json({ ok: true, report: r });
});

// 前端历史页：返回签名图表 URL + 数据点（7 日窗口）
router.get('/trend', (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : localDateStr();
  const metric = String(req.query.metric || 'kcal');
  let name = '热量'; let unit = '千卡'; let points = [];
  if (metric === 'kcal') {
    for (let i = 6; i >= 0; i--) {
      const d = new Date(`${date}T00:00:00`);
      d.setDate(d.getDate() - i);
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      points.push({ date: ds, value: db.dayTotals(ds).kcal });
    }
  } else if (/^[a-z0-9_]{1,60}$/.test(metric)) {
    const def = db.listMetricDefs({ includeDisabled: true }).find((d) => d.key === metric);
    if (!def) return res.status(404).json({ ok: false, error: '指标不存在' });
    name = def.name; unit = def.unit;
    const from = new Date(`${date}T00:00:00`);
    from.setDate(from.getDate() - 6);
    const fromStr = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
    points = db.db.prepare('SELECT date, value FROM metric_values WHERE metric_key = ? AND date >= ? AND date <= ? ORDER BY date')
      .all(metric, fromStr, date)
      .map((r) => ({ date: r.date, value: r.value }));
  } else {
    return res.status(400).json({ ok: false, error: 'metric 非法' });
  }
  const sig = crypto.createHmac('sha256', config.accessToken || 'fit').update(`${date}|${metric}`).digest('hex').slice(0, 24);
  res.json({
    ok: true, metric, name, unit, date, points,
    url: `${config.publicBaseUrl}/api/chart?date=${date}&metric=${metric}&sig=${sig}`,
  });
});

// ---------- 照片访问（鉴权 + 不可变缓存；含运动截图 photos/exercise/） ----------
router.get(/^\/photos\/(exercise\/)?(\d{4}-\d{2})\/([\w.-]+)$/, (req, res) => {
  const segs = req.params[0] ? ['exercise', req.params[1], req.params[2]] : [req.params[1], req.params[2]];
  const abs = path.join(config.photoDir, ...segs);
  if (!abs.startsWith(config.photoDir) || !fs.existsSync(abs)) {
    return res.status(404).end();
  }
  const ext = path.extname(abs).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'private, max-age=2592000, immutable');
  res.sendFile(abs);
});

module.exports = router;
