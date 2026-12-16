'use strict';
// 阶段3 报告：数据拼装 -> GLM 生成 -> 钉钉推送（失败兜底推原始数据）
// 日报 22:30 / 周报周日 22:30 / 晨间建议 7:00；日报周报附带趋势图卡片
const crypto = require('node:crypto');
const db = require('./db');
const config = require('./config');
const glm = require('./glm');
const push = require('./push');
const chart = require('./chart');

function chartUrl(dateStr, metric) {
  const sig = crypto.createHmac('sha256', config.accessToken || 'fit').update(`${dateStr}|${metric}`).digest('hex').slice(0, 24);
  return `${config.publicBaseUrl}/api/chart?date=${dateStr}&metric=${metric}&sig=${sig}`;
}

const TIME_GUARD = '硬性约束：只提供一般性饮食/运动/作息建议，不做任何医疗诊断或治疗方案；尿酸、血压等数值只做趋势描述与生活习惯建议，异常值建议咨询医生。输出简体中文 markdown，语气友好但直接，允许适度批评。';

const DAILY_SYSTEM = `你是用户的私人饮食与健康教练，负责每晚生成当日回顾。
${TIME_GUARD}
你每晚都会生成报告，近期历史会提供给你：必须与之前的建议衔接（之前建议了什么、执行得如何可点评），不要重复前几天说过的话，也不要自相矛盾。
结构（总长 ≤ 320 字）：
**总览** —— 2~3 句，必须引用具体数字（总热量 vs 目标、蛋白/脂肪/碳水、运动/睡眠/体重等当天有的数据）
**问题与批评** —— 点出 1~2 个具体问题（没数据支撑就不要编造）；全天记录规范就明确表扬
**明日建议** —— 1~3 条具体可执行的小事，不写空话`;

const WEEKLY_SYSTEM = `你是用户的私人饮食与健康教练，负责每周日晚生成本周回顾与下周计划。
${TIME_GUARD}
你每周都会生成周报，历史记录会提供给你：趋势判断要与上周周报结论衔接，上周计划的执行情况要点评，下周计划不要照抄上周。
结构（总长 ≤ 480 字）：
**本周总览** —— 有记录的天数、平均热量 vs 目标、达标天数、宏量结构倾向（引用数字）
**趋势与批评** —— 体重/尿酸/步数/睡眠等指标的首尾变化方向（用数字说话，没有数据或沿用旧值过多要明确指出）
**下周计划** —— 2~3 条具体可执行动作（含热量目标区间、运动频次、需补测的指标）`;

// 报告连续性记忆：拼装近期历史文本块（供 prompt 注入，衔接不重复）
function historyBlock(entries) {
  if (!entries || !entries.length) return '';
  const lines = entries.map((r) => `【${r.date}】\n${r.markdown}`).join('\n---\n');
  return `\n\n你的近期报告历史（供衔接参考，不要照抄）：\n${lines}`;
}

function localDateStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function shiftDate(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  return localDateStr(d);
}

// ---------- 数据拼装（也是 /api/report/data 的透明输出） ----------
function buildDailyData(dateStr) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : localDateStr();
  const meals = db.listMealsByDate(date).map((m) => ({
    type: m.meal_type,
    time: m.eaten_at.slice(11, 16),
    kcal: m.total_kcal,
    protein_g: m.total_protein,
    fat_g: m.total_fat,
    carbs_g: m.total_carbs,
    items: (m.items || []).map((it) => `${it.name} ${it.portion_g}g`),
  }));
  const totals = db.dayTotals(date);
  const metrics = db.getEffectiveValues(date)
    .filter((m) => m.value !== null)
    .map((m) => ({
      name: m.name,
      value: m.value,
      unit: m.unit,
      carry_forward: m.carry_forward,
      stale_days: m.stale_days,
    }));
  const notes = db.getDailyNotes(date);
  const exercise = notes && (notes.exercise_notes || notes.photos.length) ? {
    notes: notes.exercise_notes || '',
    photo_summaries: notes.photos.map((p) => p.summary).filter(Boolean),
  } : null;
  return {
    date,
    diet: {
      meals,
      totals: { kcal: totals.kcal, protein_g: totals.protein, fat_g: totals.fat, carbs_g: totals.carbs },
      target_kcal: config.dailyKcalTarget,
    },
    exercise,
    metrics,
  };
}

function buildWeeklyData() {
  const today = localDateStr();
  const from = shiftDate(today, -6);
  const days = db.db.prepare(`
    SELECT date(eaten_at) AS d, COUNT(*) AS meals,
           ROUND(SUM(total_kcal),1) AS kcal, ROUND(SUM(total_protein),1) AS protein,
           ROUND(SUM(total_fat),1) AS fat, ROUND(SUM(total_carbs),1) AS carbs
    FROM meals WHERE eaten_at >= ?
    GROUP BY d ORDER BY d
  `).all(`${from} 00:00:00`);
  const rows = db.db.prepare(`
    SELECT metric_key, date, value FROM metric_values WHERE date >= ? ORDER BY metric_key, date
  `).all(from);
  const defs = new Map(db.listMetricDefs().map((d) => [d.key, d]));
  const metrics = {};
  for (const r of rows) {
    const def = defs.get(r.metric_key);
    const name = def ? def.name : r.metric_key;
    if (!metrics[name]) metrics[name] = { unit: def ? def.unit : '', points: [] };
    metrics[name].points.push({ date: r.date, value: r.value });
  }
  // 简单统计供 LLM 引用，减少其算错的可能
  const kcalDays = days.filter((d) => d.kcal > 0);
  const withinTarget = kcalDays.filter((d) => d.kcal <= config.dailyKcalTarget).length;
  const stats = {
    days_recorded: kcalDays.length,
    avg_kcal: kcalDays.length ? Math.round((kcalDays.reduce((s, d) => s + d.kcal, 0) / kcalDays.length) * 10) / 10 : 0,
    days_within_target: withinTarget,
    target_kcal: config.dailyKcalTarget,
  };
  return { range: `${from} ~ ${today}`, stats, days, metrics };
}

// ---------- 报告生成 ----------
async function generateDailyReport(dateStr) {
  const data = buildDailyData(dateStr);
  const history = historyBlock(db.recentReports('daily', 2, 350).concat(db.recentReports('morning', 1, 250)));
  const user = `今天是 ${data.date}。用户当天数据(JSON)：
${JSON.stringify(data)}${history}
请按系统要求生成今日回顾。注意：metrics 中 carry_forward=true 表示该值是沿用旧值（stale_days=距今天数），不要当成今天的成就或问题来点评。`;
  const text = await glm.chatText(DAILY_SYSTEM, user);
  return { markdown: `## 🌙 今日回顾（日报）\n\n${text}`, data };
}

async function generateWeeklyReport() {
  const data = buildWeeklyData();
  const history = historyBlock(db.recentReports('weekly', 1, 500).concat(db.recentReports('daily', 2, 300)));
  const user = `本周（${data.range}）数据(JSON)：
${JSON.stringify(data)}${history}
请按系统要求生成周报。stats 里已算好平均热量/达标天数可直接引用；metrics 中各指标的 points 若不足 3 个数据点，说明记录太少，要在趋势部分明确指出并要求补测。`;
  const text = await glm.chatText(WEEKLY_SYSTEM, user);
  return { markdown: `## 📊 饮食周报（${data.range}）\n\n${text}`, data };
}

// ---------- 晨间建议（每天 7:00） ----------
const MORNING_SYSTEM = `你是用户的私人饮食与健康教练，负责每天早上给出"今天怎么做"的建议。
硬性约束：只提供一般性饮食/运动/作息建议，不做任何医疗诊断或治疗方案；尿酸、血压等数值只做趋势描述与生活习惯建议，异常值建议咨询医生。输出简体中文 markdown，总长 ≤ 260 字，语气积极、直接。
你每天早上都会生成晨间建议，昨晚日报也会提供给你：今天的建议要与昨晚回顾衔接（昨晚批评的问题今天给出具体做法；昨晚的"明日建议"今天落实得如何，用数据说话），不要与昨晚内容机械重复。
结构：
**今日运动建议** —— 结合最近 3 天运动记录：连续力量/高强度则建议今天有氧或主动恢复；完全没记录则给 15~30 分钟的入门建议并提醒当晚记录
**饮食注意** —— 结合尿酸/体重/睡眠等指标，给 1~2 条具体到"今天吃什么、少碰什么"的建议
**一条生活提醒** —— 睡眠/喝水/补测指标（stale_days 大于 3 的指标点名提醒今天测）`;

function buildMorningData() {
  const today = localDateStr();
  const weekday = `周${'日一二三四五六'[new Date().getDay()]}`;
  const last3days = [];
  for (let i = 1; i <= 3; i++) {
    const ds = shiftDate(today, -i);
    const t = db.dayTotals(ds);
    last3days.push({ date: ds, kcal: t.kcal, meals: t.meal_count });
  }
  const exercise = db.recentDailyNotes(shiftDate(today, -3), today)
    .map((n) => ({
      date: n.date,
      notes: n.exercise_notes || '',
      photo_summaries: n.photos.map((p) => p.summary).filter(Boolean),
    }));
  const metrics = db.getEffectiveValues(today)
    .filter((m) => m.value !== null)
    .map((m) => ({ name: m.name, value: m.value, unit: m.unit, carry_forward: m.carry_forward, stale_days: m.stale_days }));
  return { date: today, weekday, last3days, exercise, metrics, target_kcal: config.dailyKcalTarget };
}

async function generateMorningReport() {
  const data = buildMorningData();
  const history = historyBlock(db.recentReports('daily', 1, 350).concat(db.recentReports('morning', 1, 200)));
  const user = `今天是 ${data.date}（${data.weekday}）。用户数据(JSON)：
${JSON.stringify(data)}${history}
请生成今日晨间建议。重点不是评价昨天，而是回答"今天该怎么练、怎么吃"；exercise 为空说明最近没有运动记录；metrics 中 carry_forward=true 表示沿用旧值，stale_days 大则提醒补测。`;
  const text = await glm.chatText(MORNING_SYSTEM, user);
  return { markdown: `## ☀️ 今日建议（晨间）\n\n${text}`, data };
}

async function pushMorningReport() {
  if (busy) return { ok: false, error: '上一份报告还在生成中' };
  busy = true;
  try {
    let md;
    let source = 'AI 生成';
    try {
      md = (await generateMorningReport()).markdown;
    } catch (err) {
      console.error('[report] 晨间建议 AI 生成失败，推原始数据兜底:', err.message);
      source = '原始数据（AI 生成失败）';
      const d = buildMorningData();
      md = `## ☀️ 今日建议（晨间）\n\n> ⚠️ AI 生成暂不可用（${String(err.message).slice(0, 80)}），以下是参考数据。\n\n`
        + `- 近 3 天热量：${d.last3days.map((x) => `${x.date.slice(5)} ${x.kcal}千卡`).join('、')}\n`
        + (d.exercise.length ? `- 运动记录：${d.exercise.map((x) => `${x.date.slice(5)} ${x.notes || x.photo_summaries.join(';')}`).join('、')}\n` : '- 最近 3 天没有运动记录\n')
        + (d.metrics.length ? `- 指标：${d.metrics.map((m) => `${m.name} ${m.value}${m.unit}${m.carry_forward ? `（沿用${m.stale_days}天前）` : ''}`).join('、')}\n` : '');
    }
    db.saveReport('morning', localDateStr(), md, source); // 存档：支撑报告连续性记忆
    const r = await push.sendMarkdown(md);
    console.log(`[report] 晨间建议推送（${source}）：${r.ok ? '成功' : `失败 ${r.error}`}`);
    return { ok: r.ok, error: r.error, source };
  } finally {
    busy = false;
  }
}

// ---------- 推送（含 LLM 失败兜底） ----------
let busy = false;

async function pushDailyReport(dateStr) {
  if (busy) return { ok: false, error: '上一份报告还在生成中' };
  busy = true;
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : localDateStr();
    let md;
    let source = 'AI 生成';
    try {
      md = (await generateDailyReport(date)).markdown;
    } catch (err) {
      console.error('[report] 日报 AI 生成失败，推原始数据兜底:', err.message);
      source = '原始数据（AI 生成失败）';
      const d = buildDailyData(date);
      md = `## 🌙 今日回顾（日报）\n\n> ⚠️ AI 生成暂不可用（${String(err.message).slice(0, 80)}），以下是原始数据。\n\n`
        + `- 总热量：**${d.diet.totals.kcal} / ${d.diet.target_kcal} 千卡**，蛋白 ${d.diet.totals.protein_g}g · 脂肪 ${d.diet.totals.fat_g}g · 碳水 ${d.diet.totals.carbs_g}g\n`
        + `- 记录 ${d.diet.meals.length} 餐：${d.diet.meals.map((m) => `${m.type} ${m.kcal}千卡`).join('、') || '今天还没有记录'}\n`
        + (d.metrics.length ? `- 指标：${d.metrics.map((m) => `${m.name} ${m.value}${m.unit}${m.carry_forward ? `（沿用${m.stale_days}天前）` : ''}`).join('、')}\n` : '');
    }
    db.saveReport('daily', date, md, source); // 存档：支撑报告连续性记忆
    const r = await push.sendMarkdown(md);
    console.log(`[report] 日报推送（${date}，${source}）：${r.ok ? '成功' : `失败 ${r.error}`}`);
    // 附：近 7 日热量趋势图卡片（虚线=目标，红色柱=超标）
    if (r.ok) {
      try {
        await push.sendLinkCard(
          '📈 近7日热量趋势（日报）',
          `今日 ${buildDailyData(date).diet.totals.kcal} 千卡 / 目标 ${config.dailyKcalTarget} 千卡 · 蓝色虚线为目标，红色柱为超标日`,
          config.publicBaseUrl,
          chartUrl(date, 'kcal'),
        );
      } catch (err) {
        console.error('[report] 日报趋势图推送失败:', err.message);
      }
    }
    return { ok: r.ok, error: r.error, source };
  } finally {
    busy = false;
  }
}

async function pushWeeklyReport() {
  if (busy) return { ok: false, error: '上一份报告还在生成中' };
  busy = true;
  try {
    let md;
    let source = 'AI 生成';
    try {
      md = (await generateWeeklyReport()).markdown;
    } catch (err) {
      console.error('[report] 周报 AI 生成失败，推原始数据兜底:', err.message);
      source = '原始数据（AI 生成失败）';
      const d = buildWeeklyData();
      const lines = d.days.map((x) => `- ${x.d}：${x.kcal} 千卡（${x.meals} 餐）蛋白${x.protein}g`).join('\n');
      md = `## 📊 饮食周报\n\n> ⚠️ AI 生成暂不可用（${String(err.message).slice(0, 80)}），以下是原始数据。\n\n`
        + `- 统计：记录 ${d.stats.days_recorded} 天，平均 ${d.stats.avg_kcal} 千卡，达标 ${d.stats.days_within_target} 天\n`
        + lines;
    }
    db.saveReport('weekly', localDateStr(), md, source); // 存档：支撑报告连续性记忆
    const r = await push.sendMarkdown(md);
    console.log(`[report] 周报推送（${source}）：${r.ok ? '成功' : `失败 ${r.error}`}`);
    // 附：热量趋势 + 有足够数据点的指标折线（优先体重、尿酸），最多 2 张
    if (r.ok) {
      const today = localDateStr();
      try {
        await push.sendLinkCard('📈 本周热量趋势（周报）', `平均 ${buildWeeklyData().stats.avg_kcal} 千卡 · 蓝色虚线为目标（${config.dailyKcalTarget} 千卡）`, config.publicBaseUrl, chartUrl(today, 'kcal'));
      } catch (err) {
        console.error('[report] 周报热量图推送失败:', err.message);
      }
      try {
        const prefer = ['weight', 'uric_acid'];
        const defs = db.listMetricDefs();
        const candidates = [];
        for (const key of prefer.concat(defs.map((d) => d.key))) {
          if (candidates.includes(key) || !/^[a-z0-9_]{1,60}$/.test(key)) continue;
          const row = db.db.prepare('SELECT COUNT(*) AS c FROM metric_values WHERE metric_key = ? AND date >= ?').get(key, shiftDate(today, -6));
          if (row.c >= 2) candidates.push(key);
          if (candidates.length >= 2) break;
        }
        for (const key of candidates) {
          const def = defs.find((d) => d.key === key);
          await push.sendLinkCard(
            `📉 本周${def ? def.name : key}趋势（周报）`,
            `数据点来自最近 7 天${def && def.unit ? `（单位 ${def.unit}）` : ''}`,
            config.publicBaseUrl,
            chartUrl(today, key),
          );
        }
      } catch (err) {
        console.error('[report] 周报指标图推送失败:', err.message);
      }
    }
    return { ok: r.ok, error: r.error, source };
  } finally {
    busy = false;
  }
}

module.exports = {
  TIME_GUARD,
  buildDailyData,
  buildWeeklyData,
  buildMorningData,
  generateDailyReport,
  generateWeeklyReport,
  generateMorningReport,
  pushDailyReport,
  pushWeeklyReport,
  pushMorningReport,
};
