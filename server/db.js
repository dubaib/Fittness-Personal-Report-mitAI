'use strict';
// SQLite 存取层（better-sqlite3，WAL 模式）
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const config = require('./config');

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS meals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  eaten_at      TEXT NOT NULL,             -- 'YYYY-MM-DD HH:MM:SS'（本地时间）
  meal_type     TEXT NOT NULL DEFAULT 'other',  -- breakfast|lunch|dinner|snack|other
  photo_path    TEXT,                      -- photos/ 下相对路径（含 photos/ 前缀）
  vision_json   TEXT,                      -- 视觉模型原始输出（JSON 文本）
  notes         TEXT,
  total_kcal    REAL NOT NULL DEFAULT 0,
  total_protein REAL NOT NULL DEFAULT 0,
  total_fat     REAL NOT NULL DEFAULT 0,
  total_carbs   REAL NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS meal_items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  meal_id         INTEGER NOT NULL REFERENCES meals(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  portion_g       REAL NOT NULL DEFAULT 0,
  kcal_per_100g   REAL NOT NULL DEFAULT 0,
  protein_per_100g REAL NOT NULL DEFAULT 0,
  fat_per_100g    REAL NOT NULL DEFAULT 0,
  carb_per_100g   REAL NOT NULL DEFAULT 0,
  kcal            REAL NOT NULL DEFAULT 0,
  protein         REAL NOT NULL DEFAULT 0,
  fat             REAL NOT NULL DEFAULT 0,
  carbs           REAL NOT NULL DEFAULT 0,
  source          TEXT NOT NULL DEFAULT 'vision',   -- off(Open Food Facts) | vision(模型估计)
  source_detail   TEXT,                             -- 条码或匹配到的商品名
  confidence      REAL,
  note            TEXT,
  user_adjusted   INTEGER NOT NULL DEFAULT 0,
  sort_order      INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_meals_eaten ON meals(eaten_at);
CREATE INDEX IF NOT EXISTS idx_items_meal ON meal_items(meal_id);

-- 运动/健康指标体系（用户自定义指标 + 每日数值；未更新的日期在分析时沿用最近一次值）
-- 取代原阶段4 预留的 weights 单表（该表从未写入过数据，直接退役）
DROP TABLE IF EXISTS weights;
CREATE TABLE IF NOT EXISTS metric_defs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  key        TEXT NOT NULL UNIQUE,      -- 稳定标识：预设用固定 key，自定义自动生成
  name       TEXT NOT NULL,             -- 显示名：体重 / 尿酸 / 步数 ...
  unit       TEXT NOT NULL DEFAULT '',  -- kg / μmol/L / 步 / 分钟 ...
  category   TEXT NOT NULL DEFAULT 'other', -- activity|body|sleep|blood|other
  decimals   INTEGER NOT NULL DEFAULT 1,    -- 显示小数位
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS metric_values (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  metric_key TEXT NOT NULL REFERENCES metric_defs(key) ON DELETE CASCADE,
  date       TEXT NOT NULL,             -- 'YYYY-MM-DD'
  value      REAL NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(metric_key, date)
);

CREATE INDEX IF NOT EXISTS idx_mvalues_key_date ON metric_values(metric_key, date);

-- 每日运动详情（自由文本 + 运动截图），一天一条，重复保存=覆盖
CREATE TABLE IF NOT EXISTS daily_notes (
  date            TEXT PRIMARY KEY,
  exercise_notes  TEXT NOT NULL DEFAULT '',
  photo_paths     TEXT NOT NULL DEFAULT '[]',    -- JSON 数组：photos/exercise/... 相对路径
  photo_summaries TEXT NOT NULL DEFAULT '[]',    -- JSON 数组：每张截图的视觉提取摘要
  updated_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 修正反哺：按菜名聚合"AI 原始估计 vs 用户修正"，识别时缩放新估计
CREATE TABLE IF NOT EXISTS calibrations (
  name       TEXT PRIMARY KEY,                -- 菜名（trim 后）
  samples    INTEGER NOT NULL DEFAULT 0,      -- 有效修正样本数
  sum_ai     REAL NOT NULL DEFAULT 0,         -- AI 原始克数累计
  sum_user   REAL NOT NULL DEFAULT 0,         -- 用户修正后克数累计
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 报告存档：支撑"报告连续性记忆"（新报告生成时注入近期报告，衔接不重复）
CREATE TABLE IF NOT EXISTS reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT NOT NULL,                   -- daily|weekly|morning
  date       TEXT NOT NULL,                   -- 'YYYY-MM-DD'
  markdown   TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'AI 生成', -- 'AI 生成' | '原始数据（AI 生成失败）'
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_reports_type_date ON reports(type, date);

-- API 令牌（给外部 AI 助手签发独立凭证）：服务端只存 sha256 哈希，明文只在创建时返回一次
CREATE TABLE IF NOT EXISTS api_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,                -- 令牌名称（如 "Muse"）
  token_hash   TEXT NOT NULL UNIQUE,         -- sha256(明文) hex
  prefix       TEXT NOT NULL,                -- 明文前缀（识别用，非敏感）
  scopes       TEXT NOT NULL DEFAULT 'read_write', -- read_write | read
  revoked      INTEGER NOT NULL DEFAULT 0,   -- 1=已吊销（保留行做审计）
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  last_used_at TEXT
);

-- Muse（外部 AI 助手）发布的计划/建议帖：展示在网站"📋 Muse 计划"卡片
CREATE TABLE IF NOT EXISTS muse_posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  date       TEXT NOT NULL,                -- 归属日期 YYYY-MM-DD
  kind       TEXT NOT NULL DEFAULT 'weekly-plan', -- weekly-plan | note
  title      TEXT NOT NULL,
  markdown   TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
`);

// ---- 数值清洗：任何非有限数都归 0，防 NaN 污染（交接文档教训 #3） ----
function fin(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function round1(v) {
  return Math.round(fin(v) * 10) / 10;
}

const MEAL_TYPES = new Set(['breakfast', 'lunch', 'dinner', 'snack', 'other']);

function cleanMealType(t) {
  return MEAL_TYPES.has(t) ? t : 'other';
}

// 'YYYY-MM-DDTHH:MM'（datetime-local）或带秒 -> 'YYYY-MM-DD HH:MM:SS'
function cleanEatenAt(s) {
  let str = String(s || '').trim().replace('T', ' ');
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}:00`;
  }
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] || '00'}`;
}

// 由 per-100g 值 + 分量计算单项营养；无 per100g 时回退提供的整体值（视觉估计）
// 视觉估计项：按"该份估计热量"反推每100g基准，使后续分量修正可正确缩放
function round2(v) {
  return Math.round(fin(v) * 100) / 100;
}

function computeItemTotals(item) {
  const g = Math.max(0, fin(item.portion_g));
  let p100 = fin(item.kcal_per_100g);
  const baseKcal = Math.max(0, fin(item.kcal));
  if (p100 <= 0 && baseKcal > 0 && g > 0) {
    p100 = round2((baseKcal * 100) / g);
  }
  const kcal = p100 > 0 ? round1((p100 * g) / 100) : round1(baseKcal);
  const prot100 = fin(item.protein_per_100g);
  const fat100 = fin(item.fat_per_100g);
  const carb100 = fin(item.carb_per_100g);
  return {
    portion_g: g,
    kcal_per_100g: p100,
    kcal,
    protein: prot100 > 0 ? round1((prot100 * g) / 100) : 0,
    fat: fat100 > 0 ? round1((fat100 * g) / 100) : 0,
    carbs: carb100 > 0 ? round1((carb100 * g) / 100) : 0,
  };
}

function recomputeTotals(items) {
  let kcal = 0; let protein = 0; let fat = 0; let carbs = 0;
  for (const it of items) {
    kcal += fin(it.kcal);
    protein += fin(it.protein);
    fat += fin(it.fat);
    carbs += fin(it.carbs);
  }
  return {
    total_kcal: round1(kcal),
    total_protein: round1(protein),
    total_fat: round1(fat),
    total_carbs: round1(carbs),
  };
}

const insertMealStmt = db.prepare(`
  INSERT INTO meals (eaten_at, meal_type, photo_path, vision_json, notes,
                     total_kcal, total_protein, total_fat, total_carbs)
  VALUES (@eaten_at, @meal_type, @photo_path, @vision_json, @notes,
          @total_kcal, @total_protein, @total_fat, @total_carbs)
`);

const insertItemStmt = db.prepare(`
  INSERT INTO meal_items (meal_id, name, portion_g, kcal_per_100g, protein_per_100g,
                          fat_per_100g, carb_per_100g, kcal, protein, fat, carbs,
                          source, source_detail, confidence, note, user_adjusted, sort_order)
  VALUES (@meal_id, @name, @portion_g, @kcal_per_100g, @protein_per_100g,
          @fat_per_100g, @carb_per_100g, @kcal, @protein, @fat, @carbs,
          @source, @source_detail, @confidence, @note, @user_adjusted, @sort_order)
`);

// 入餐：清洗 -> 事务写入（meal + items），营养合计在写入前重算，不信任前端传值
function createMeal({ eaten_at, meal_type, photo_path, vision_json, notes, items }) {
  const cleaned = items.map((raw, i) => {
    const it = {
      name: String(raw.name || '未命名食物').slice(0, 100),
      portion_g: Math.max(0, fin(raw.portion_g)),
      kcal_per_100g: Math.max(0, fin(raw.kcal_per_100g)),
      protein_per_100g: Math.max(0, fin(raw.protein_per_100g)),
      fat_per_100g: Math.max(0, fin(raw.fat_per_100g)),
      carb_per_100g: Math.max(0, fin(raw.carb_per_100g)),
      kcal: Math.max(0, fin(raw.kcal)),
      source: raw.source === 'off' ? 'off' : raw.source === 'muse' ? 'muse' : 'vision',
      source_detail: raw.source_detail ? String(raw.source_detail).slice(0, 200) : null,
      confidence: fin(raw.confidence, 0) > 0 ? Math.min(1, fin(raw.confidence)) : null,
      note: raw.note ? String(raw.note).slice(0, 200) : null,
      user_adjusted: raw.user_adjusted ? 1 : 0,
      sort_order: i,
    };
    return Object.assign(it, computeItemTotals(it));
  });
  const totals = recomputeTotals(cleaned);
  const mealRow = {
    eaten_at: cleanEatenAt(eaten_at),
    meal_type: cleanMealType(meal_type),
    photo_path: photo_path ? String(photo_path) : null,
    vision_json: vision_json || null,
    notes: notes ? String(notes).slice(0, 500) : null,
    ...totals,
  };
  const tx = db.transaction(() => {
    const info = insertMealStmt.run(mealRow);
    const mealId = info.lastInsertRowid;
    for (const it of cleaned) {
      insertItemStmt.run({ meal_id: mealId, ...it });
    }
    return mealId;
  });
  return tx();
}

function getMeal(id) {
  const meal = db.prepare('SELECT * FROM meals WHERE id = ?').get(id);
  if (!meal) return null;
  meal.items = db.prepare('SELECT * FROM meal_items WHERE meal_id = ? ORDER BY sort_order, id').all(id);
  return meal;
}

function listMealsByDate(date) {
  // date = 'YYYY-MM-DD'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  return db.prepare(`SELECT * FROM meals WHERE eaten_at LIKE ? ORDER BY eaten_at`).all(`${date}%`);
}

function mealItemsFor(mealId) {
  return db.prepare('SELECT * FROM meal_items WHERE meal_id = ? ORDER BY sort_order, id').all(mealId);
}

function dayTotals(date) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(total_kcal),0) AS kcal, COALESCE(SUM(total_protein),0) AS protein,
           COALESCE(SUM(total_fat),0) AS fat, COALESCE(SUM(total_carbs),0) AS carbs,
           COUNT(*) AS meal_count
    FROM meals WHERE eaten_at LIKE ?
  `).get(`${date}%`);
  return {
    kcal: round1(row.kcal),
    protein: round1(row.protein),
    fat: round1(row.fat),
    carbs: round1(row.carbs),
    meal_count: row.meal_count,
  };
}

function updateItemPortion(itemId, portionG) {
  const item = db.prepare('SELECT * FROM meal_items WHERE id = ?').get(itemId);
  if (!item) return null;
  const g = Math.max(0, fin(portionG));
  const t = computeItemTotals({ ...item, portion_g: g });
  db.prepare(`
    UPDATE meal_items SET portion_g = ?, kcal = ?, protein = ?, fat = ?, carbs = ?, user_adjusted = 1
    WHERE id = ?
  `).run(g, t.kcal, t.protein, t.fat, t.carbs, itemId);
  refreshMealTotals(item.meal_id);
  return db.prepare('SELECT * FROM meal_items WHERE id = ?').get(itemId);
}

function refreshMealTotals(mealId) {
  const items = db.prepare('SELECT * FROM meal_items WHERE meal_id = ?').all(mealId);
  const totals = recomputeTotals(items);
  db.prepare(`
    UPDATE meals SET total_kcal = ?, total_protein = ?, total_fat = ?, total_carbs = ?,
                     updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(totals.total_kcal, totals.total_protein, totals.total_fat, totals.total_carbs, mealId);
}

function deleteMeal(id) {
  const meal = db.prepare('SELECT photo_path FROM meals WHERE id = ?').get(id);
  if (!meal) return false;
  db.prepare('DELETE FROM meals WHERE id = ?').run(id);
  return meal.photo_path; // 供路由层删除照片文件
}

// ============ 运动/健康指标体系 ============


const METRIC_CATEGORIES = new Set(['activity', 'body', 'sleep', 'blood', 'other']);

// 首次启动预置常用指标（仅当表为空时写入；用户删除后不会复活）
const PRESET_METRICS = [
  { key: 'active_kcal', name: '活动卡路里', unit: '千卡', category: 'activity', decimals: 0, sort_order: 1 },
  { key: 'steps', name: '步数', unit: '步', category: 'activity', decimals: 0, sort_order: 2 },
  { key: 'hiit_minutes', name: '中高强度运动', unit: '分钟', category: 'activity', decimals: 0, sort_order: 3 },
  { key: 'sleep_hours', name: '睡眠时长', unit: '小时', category: 'sleep', decimals: 1, sort_order: 4 },
  { key: 'weight', name: '体重', unit: 'kg', category: 'body', decimals: 1, sort_order: 5 },
  { key: 'body_fat', name: '体脂率', unit: '%', category: 'body', decimals: 1, sort_order: 6 },
  { key: 'muscle_mass', name: '肌肉量', unit: 'kg', category: 'body', decimals: 1, sort_order: 7 },
  { key: 'resting_hr', name: '静息心率', unit: '次/分', category: 'body', decimals: 0, sort_order: 8 },
  { key: 'uric_acid', name: '尿酸', unit: 'μmol/L', category: 'blood', decimals: 0, sort_order: 9 },
];

function seedMetricDefs() {
  const n = db.prepare('SELECT COUNT(*) AS c FROM metric_defs').get().c;
  if (n > 0) return;
  const ins = db.prepare(`INSERT INTO metric_defs (key, name, unit, category, decimals, sort_order)
                          VALUES (@key, @name, @unit, @category, @decimals, @sort_order)`);
  const tx = db.transaction(() => {
    for (const m of PRESET_METRICS) ins.run(m);
  });
  tx();
  console.log(`[db] 预置 ${PRESET_METRICS.length} 个健康指标（metric_defs 首次初始化）`);
}

function listMetricDefs({ includeDisabled = false } = {}) {
  return includeDisabled
    ? db.prepare('SELECT * FROM metric_defs ORDER BY sort_order, id').all()
    : db.prepare('SELECT * FROM metric_defs WHERE enabled = 1 ORDER BY sort_order, id').all();
}

function genMetricKey(name) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const base = /^[a-z]/.test(slug) && slug.length >= 2 ? slug : `m_${Date.now().toString(36)}`;
  // 保证唯一
  let key = base;
  let i = 2;
  while (db.prepare('SELECT 1 FROM metric_defs WHERE key = ?').get(key)) {
    key = `${base}_${i++}`;
  }
  return key.slice(0, 60);
}

function createMetricDef({ name, unit, category, decimals }) {
  const cleanName = String(name || '').trim().slice(0, 30);
  if (!cleanName) return null;
  const def = {
    key: genMetricKey(cleanName),
    name: cleanName,
    unit: String(unit || '').trim().slice(0, 10),
    category: METRIC_CATEGORIES.has(category) ? category : 'other',
    decimals: Math.min(3, Math.max(0, Math.round(fin(decimals, 1)))),
    sort_order: 100, // 自定义指标排在预置之后
    enabled: 1,
  };
  const info = db.prepare(`INSERT INTO metric_defs (key, name, unit, category, decimals, sort_order, enabled)
                           VALUES (@key, @name, @unit, @category, @decimals, @sort_order, @enabled)`).run(def);
  return { id: info.lastInsertRowid, ...def };
}

function updateMetricDef(key, { name, unit, enabled } = {}) {
  const def = db.prepare('SELECT * FROM metric_defs WHERE key = ?').get(key);
  if (!def) return null;
  const next = {
    name: name !== undefined ? String(name).trim().slice(0, 30) || def.name : def.name,
    unit: unit !== undefined ? String(unit).trim().slice(0, 10) : def.unit,
    enabled: enabled !== undefined ? (enabled ? 1 : 0) : def.enabled,
  };
  db.prepare('UPDATE metric_defs SET name = ?, unit = ?, enabled = ? WHERE key = ?')
    .run(next.name, next.unit, next.enabled, key);
  return db.prepare('SELECT * FROM metric_defs WHERE key = ?').get(key);
}

function deleteMetricDef(key) {
  const info = db.prepare('DELETE FROM metric_defs WHERE key = ?').run(key); // 级联删除数值
  return info.changes > 0;
}

// 批量写入某日数值（一天一指标一条，重复保存=覆盖）
function upsertMetricValues(date, values) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
  const defs = new Map(listMetricDefs({ includeDisabled: false }).map((d) => [d.key, d]));
  const stmt = db.prepare(`INSERT INTO metric_values (metric_key, date, value)
                           VALUES (?, ?, ?)
                           ON CONFLICT(metric_key, date) DO UPDATE SET value = excluded.value,
                                       updated_at = datetime('now','localtime')`);
  let saved = 0;
  const tx = db.transaction(() => {
    for (const [key, raw] of Object.entries(values || {})) {
      const def = defs.get(String(key));
      if (!def) continue; // 未定义/已停用的指标忽略
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > 1000000) continue; // 非法值跳过
      stmt.run(def.key, date, v);
      saved++;
    }
  });
  tx();
  return { saved };
}

function getDayValues(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return {};
  const rows = db.prepare('SELECT metric_key, value FROM metric_values WHERE date = ?').all(date);
  return Object.fromEntries(rows.map((r) => [r.metric_key, r.value]));
}

// 分析口径：某日的有效值 = 当日值；没有则沿用最近一次历史值（carry_forward 标记 + 距今天数）
function getEffectiveValues(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const defs = listMetricDefs({ includeDisabled: false });
  const stmt = db.prepare(`SELECT date, value FROM metric_values
                           WHERE metric_key = ? AND date <= ?
                           ORDER BY date DESC LIMIT 1`);
  return defs.map((d) => {
    const row = stmt.get(d.key, date);
    if (!row) return { key: d.key, name: d.name, unit: d.unit, value: null, carry_forward: false, stale_days: null };
    const stale = Math.round((new Date(`${date}T00:00:00`) - new Date(`${row.date}T00:00:00`)) / 86400000);
    return { key: d.key, name: d.name, unit: d.unit, value: row.value, value_date: row.date, carry_forward: stale > 0, stale_days: stale };
  });
}

// 某日有效值（分析口径）之上，补充运动详情的存取
const upsertNotesStmt = db.prepare(`
  INSERT INTO daily_notes (date, exercise_notes, photo_paths, photo_summaries)
  VALUES (@date, @exercise_notes, @photo_paths, @photo_summaries)
  ON CONFLICT(date) DO UPDATE SET exercise_notes = excluded.exercise_notes,
      photo_paths = excluded.photo_paths, photo_summaries = excluded.photo_summaries,
      updated_at = datetime('now','localtime')
`);

function saveDailyNotes(date, { exercise_notes, photos }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日期格式应为 YYYY-MM-DD');
  const paths = Array.isArray(photos) ? photos.slice(0, 4).map((p) => String(p.token || '')).filter(Boolean) : [];
  const summaries = Array.isArray(photos) ? photos.slice(0, 4).map((p) => String(p.summary || '').slice(0, 200)) : [];
  upsertNotesStmt.run({
    date,
    exercise_notes: String(exercise_notes || '').slice(0, 1000),
    photo_paths: JSON.stringify(paths),
    photo_summaries: JSON.stringify(summaries),
  });
  return getDailyNotes(date);
}

function getDailyNotes(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const row = db.prepare('SELECT * FROM daily_notes WHERE date = ?').get(date);
  if (!row) return { date, exercise_notes: '', photos: [] };
  let paths = [];
  let summaries = [];
  try { paths = JSON.parse(row.photo_paths); } catch { paths = []; }
  try { summaries = JSON.parse(row.photo_summaries); } catch { summaries = []; }
  return {
    date: row.date,
    exercise_notes: row.exercise_notes,
    photos: paths.map((p, i) => ({ token: p, summary: summaries[i] || '' })),
  };
}

// 近 N 天的运动详情（晨间报告用）
function recentDailyNotes(fromDate, toDate) {
  const rows = db.prepare('SELECT date FROM daily_notes WHERE date >= ? AND date <= ? ORDER BY date DESC').all(fromDate, toDate);
  return rows.map((r) => getDailyNotes(r.date)).filter((n) => n && (n.exercise_notes || n.photos.length));
}

// ============ 修正反哺（校准） ============
const CALIB_MIN_SAMPLES = 3;   // 样本数下限，少于该值不应用
const CALIB_RATIO_MIN = 0.5;   // 比例夹取下限
const CALIB_RATIO_MAX = 2.0;   // 比例夹取上限

// 记录一次有效修正（用户改了分量且与 AI 原始估计差 ≥5%）
function recordCalibration(name, aiPortion, userPortion) {
  const norm = String(name || '').trim().slice(0, 60);
  const ai = fin(aiPortion); const user = fin(userPortion);
  if (!norm || ai <= 0 || user <= 0) return;
  if (Math.abs(user - ai) / ai < 0.05) return; // 微调不算
  db.prepare(`
    INSERT INTO calibrations (name, samples, sum_ai, sum_user)
    VALUES (?, 1, ?, ?)
    ON CONFLICT(name) DO UPDATE SET samples = samples + 1,
        sum_ai = sum_ai + excluded.sum_ai, sum_user = sum_user + excluded.sum_user,
        updated_at = datetime('now','localtime')
  `).run(norm, ai, user);
}

// 查询某菜名的校准比例（样本足够时返回 {ratio, samples}，否则 null）
function getCalibration(name) {
  const norm = String(name || '').trim().slice(0, 60);
  if (!norm) return null;
  const row = db.prepare('SELECT samples, sum_ai, sum_user FROM calibrations WHERE name = ?').get(norm);
  if (!row || row.samples < CALIB_MIN_SAMPLES || row.sum_ai <= 0) return null;
  const ratio = Math.min(CALIB_RATIO_MAX, Math.max(CALIB_RATIO_MIN, row.sum_user / row.sum_ai));
  return { ratio: Math.round(ratio * 100) / 100, samples: row.samples };
}

function listCalibrations() {
  return db.prepare(`
    SELECT name, samples, ROUND(sum_user / sum_ai, 2) AS ratio,
           ROUND(sum_ai / samples, 0) AS avg_ai_g, ROUND(sum_user / samples, 0) AS avg_user_g,
           updated_at
    FROM calibrations ORDER BY samples DESC
  `).all();
}

// 重置某菜名的校准（样本异常时可清除重新积累）
function resetCalibration(name) {
  const info = db.prepare('DELETE FROM calibrations WHERE name = ?').run(String(name || '').trim().slice(0, 60));
  return info.changes > 0;
}

// ============ 报告存档（连续性记忆） ============
function saveReport(type, date, markdown, source) {
  db.prepare('INSERT INTO reports (type, date, markdown, source) VALUES (?, ?, ?, ?)')
    .run(String(type).slice(0, 10), date, String(markdown).slice(0, 8000), String(source || 'AI 生成').slice(0, 40));
}

// 某类型最近 N 份"AI 生成"的报告（兜底文本不进 prompt，避免污染记忆）
function recentReports(type, limit = 2, maxChars = 400) {
  const rows = db.prepare(`
    SELECT date, markdown FROM reports
    WHERE type = ? AND source = 'AI 生成'
    ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(String(type).slice(0, 10), limit);
  return rows.map((r) => ({ date: r.date, markdown: String(r.markdown).slice(0, maxChars) }));
}

function listReports(limit = 30) {
  return db.prepare(`
    SELECT id, type, date, source, length(markdown) AS size, created_at
    FROM reports ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(limit);
}

function getReport(id) {
  return db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
}

// ============ API 令牌（外部 AI 助手独立凭证） ============
const crypto = require('node:crypto');

// 签发新令牌：明文只在这里生成并返回一次，服务端落库的是 sha256 哈希
function createApiToken(name, scopes = 'read_write') {
  const cleanName = String(name || '').trim().slice(0, 30);
  if (!cleanName) return null;
  // 多 scope：空格分隔子集（read / meals / metrics），read_write 为超集
  const SCOPES = new Set(['read', 'meals', 'metrics', 'plan']);
  let scope = 'read_write';
  if (scopes && scopes !== 'read_write') {
    const parts = String(scopes).trim().toLowerCase().split(/[\s,]+/).filter((s) => SCOPES.has(s));
    scope = parts.length ? [...new Set(parts)].sort().join(' ') : 'read';
  }
  const plaintext = 'fit_' + crypto.randomBytes(24).toString('base64url');
  const hash = crypto.createHash('sha256').update(plaintext).digest('hex');
  const prefix = plaintext.slice(0, 10);
  const info = db.prepare(`
    INSERT INTO api_tokens (name, token_hash, prefix, scopes) VALUES (?, ?, ?, ?)
  `).run(cleanName, hash, prefix, scope);
  return { id: info.lastInsertRowid, name: cleanName, prefix, scopes: scope, token: plaintext };
}

function listApiTokens() {
  return db.prepare(`
    SELECT id, name, prefix, scopes, revoked, created_at, last_used_at
    FROM api_tokens ORDER BY created_at DESC, id DESC
  `).all();
}

// 吊销（软删除，保留审计行）；再次吊销已吊销的 = 彻底清除该行
function revokeApiToken(id) {
  const row = db.prepare('SELECT id, revoked FROM api_tokens WHERE id = ?').get(id);
  if (!row) return null;
  if (row.revoked) {
    db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id);
    return { purged: true };
  }
  db.prepare('UPDATE api_tokens SET revoked = 1 WHERE id = ?').run(id);
  return { revoked: true };
}

// 按明文验证：命中且未吊销则返回令牌信息并节流更新 last_used_at（60 秒内不重复写库）
function verifyApiTokenByHash(hash) {
  const row = db.prepare('SELECT id, name, scopes, revoked, last_used_at FROM api_tokens WHERE token_hash = ?').get(hash);
  if (!row || row.revoked) return null;
  db.prepare(`
    UPDATE api_tokens SET last_used_at = datetime('now','localtime')
    WHERE id = ? AND (last_used_at IS NULL OR last_used_at < datetime('now','-60 seconds','localtime'))
  `).run(row.id);
  return { id: row.id, name: row.name, scopes: row.scopes };
}

// ============ Muse 计划帖 ============
function saveMusePost({ date, kind, title, markdown }) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : null;
  if (!d) throw new Error('日期格式应为 YYYY-MM-DD');
  const md = String(markdown || '').trim().slice(0, 8000);
  if (!md) throw new Error('markdown 不能为空');
  const k = kind === 'note' ? 'note' : 'weekly-plan'; // 缺省视为周计划（主用例）
  const titleClean = String(title || `${d} ${k === 'weekly-plan' ? '计划' : '笔记'}`).trim().slice(0, 120) || `${d} 计划`;
  const info = db.prepare(`
    INSERT INTO muse_posts (date, kind, title, markdown) VALUES (?, ?, ?, ?)
  `).run(d, k, titleClean, md);
  return { id: info.lastInsertRowid, date: d, kind: k, title: titleClean, markdown: md };
}

function listMusePosts(limit = 20) {
  return db.prepare('SELECT id, date, kind, title, markdown, created_at FROM muse_posts ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit);
}

function latestMusePost(kind = 'weekly-plan') {
  return db.prepare(`
    SELECT id, date, kind, title, markdown, created_at FROM muse_posts
    WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT 1
  `).get(kind) || null;
}

function deleteMusePost(id) {
  const info = db.prepare('DELETE FROM muse_posts WHERE id = ?').run(id);
  return info.changes > 0;
}

seedMetricDefs(); // 首次启动预置常用指标（表为空时才写入）

module.exports = {
  db,
  fin,
  round1,
  cleanMealType,
  cleanEatenAt,
  createMeal,
  getMeal,
  listMealsByDate,
  mealItemsFor,
  dayTotals,
  updateItemPortion,
  deleteMeal,
  listMetricDefs,
  createMetricDef,
  updateMetricDef,
  deleteMetricDef,
  upsertMetricValues,
  getDayValues,
  getEffectiveValues,
  saveDailyNotes,
  getDailyNotes,
  recentDailyNotes,
  recordCalibration,
  getCalibration,
  listCalibrations,
  resetCalibration,
  saveReport,
  recentReports,
  listReports,
  getReport,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  verifyApiTokenByHash,
  saveMusePost,
  listMusePosts,
  latestMusePost,
  deleteMusePost,
};
