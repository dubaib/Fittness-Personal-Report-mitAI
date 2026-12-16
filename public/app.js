'use strict';
/* 饮食记录前端：拍照压缩(≤1920px JPEG 0.85) → 识别 → 分量修正 → 保存 → 今日视图 */
/* global */

const $ = (id) => document.getElementById(id);

const state = {
  analysis: null,   // /api/analyze 的返回
  busy: false,      // 防重复提交
};

const MEAL_TYPE_ZH = {
  breakfast: '早餐', lunch: '午餐', dinner: '晚餐', snack: '加餐', other: '其他',
};

// ---------- 工具 ----------
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function localDateTimeInput(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...opts,
    headers: Object.assign({},
      opts.body instanceof Blob ? { 'Content-Type': 'image/jpeg' } : (opts.body ? { 'Content-Type': 'application/json' } : {}),
      opts.headers || {}),
    body: opts.body instanceof Blob ? opts.body : (opts.body ? JSON.stringify(opts.body) : undefined),
  });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
  if (res.status === 401 && !path.startsWith('/api/login')) showLogin();
  return { status: res.status, data };
}

// ---------- 登录 ----------
function showLogin() {
  $('loginCard').classList.remove('hidden');
  $('appBody').classList.add('hidden');
  $('tokenInput').focus();
}

function showApp() {
  $('loginCard').classList.add('hidden');
  $('appBody').classList.remove('hidden');
  loadToday();
  loadMetrics();
  loadExercise();
  initHistory();
  loadMusePlan();
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('loginBtn');
  btn.disabled = true;
  $('loginErr').textContent = '';
  const { status, data } = await api('/api/login', { method: 'POST', body: { token: $('tokenInput').value } });
  btn.disabled = false;
  if (status === 200) {
    $('tokenInput').value = '';
    showApp();
  } else {
    $('loginErr').textContent = (data && data.error) || '登录失败';
  }
});

// ---------- 拍照压缩 ----------
async function compressImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bitmap = await createImageBitmap(file);
  }
  const max = 1920;
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
  return blob;
}

// 拍照 / 相册 两个入口共用同一处理流程（都经 canvas 压缩）
async function handleImagePick(e) {
  const file = e.target.files && e.target.files[0];
  if (!file || state.busy) return;
  setStatus('压缩图片中…');
  let blob;
  try {
    blob = await compressImage(file);
  } catch (err) {
    setStatus(`图片处理失败: ${err.message}`, true);
    return;
  }
  const url = URL.createObjectURL(blob);
  $('preview').src = url;
  $('previewWrap').classList.remove('hidden');
  $('cameraActions').classList.add('hidden');
  await analyzeBlob(blob);
}

$('cameraInput').addEventListener('change', handleImagePick);
$('albumInput').addEventListener('change', handleImagePick);

function setStatus(text, isError) {
  const el = $('uploadStatus');
  el.textContent = text || '';
  el.classList.toggle('err-text', !!isError);
}

// ---------- 识别 ----------
function resetUpload() {
  state.analysis = null;
  state.busy = false;
  $('editorCard').classList.add('hidden');
  $('previewWrap').classList.add('hidden');
  $('cameraActions').classList.remove('hidden');
  $('cameraInput').value = '';
  $('albumInput').value = '';
  $('preview').src = '';
  $('foodSearchInput').value = '';
  $('foodSearchResults').classList.add('hidden');
}

async function analyzeBlob(blob) {
  state.busy = true;
  setStatus(`识别中…（${Math.round(blob.size / 1024)} KB）`);
  try {
    const { status, data } = await api('/api/analyze', { method: 'POST', body: blob });
    if (status !== 200 || !data || !data.ok) {
      setStatus((data && data.error) || `识别失败（HTTP ${status}），可重试或换一张`, true);
      $('previewWrap').classList.add('hidden');
      $('cameraActions').classList.remove('hidden'); // 失败也要恢复入口，避免卡死
      return;
    }
    state.analysis = data;
    renderEditor(data);
  } catch (err) {
    setStatus(`识别请求失败: ${err.message}`, true);
    $('previewWrap').classList.add('hidden');
    $('cameraActions').classList.remove('hidden');
  } finally {
    state.busy = false; // 无论成败都复位，杜绝"卡住只能重进"
  }
}

function renderEditor(data) {
  $('editorCard').classList.remove('hidden');
  $('editorTitle').textContent = data.manual ? '手动录入' : '识别结果';
  $('editorMode').textContent = data.manual ? '（搜索添加食物，可改分量）' : '（AI 识别，可修正分量后保存）';
  $('mealType').value = data.meal_type_guess || 'other';
  $('eatenAt').value = localDateTimeInput();
  $('notes').value = '';
  $('foodSearchInput').value = '';
  $('foodSearchResults').classList.add('hidden');
  const list = $('itemList');
  list.innerHTML = '';
  data.items.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'item-row';
    row.dataset.index = i;
    const srcLabel = item.source === 'off' ? '数据库' : item.source === 'local' ? '本地表' : item.source === 'ai' ? '🤖AI估算' : 'AI估计';
    const calBadge = item.calibration ? ` <span class="badge badge-cal">校准×${item.calibration.ratio}</span>` : '';
    const nameHtml = escapeHtml(item.name)
      + (item.matched_name && item.matched_name !== item.name
        ? ` <span class="muted small">≈${escapeHtml(item.matched_name)}</span>` : '')
      + ` <span class="badge ${item.source === 'off' ? 'badge-off' : item.source === 'local' ? 'badge-cal' : item.source === 'ai' ? 'badge-ai' : 'badge-vision'}">${srcLabel}</span>${calBadge}`;
    const noteHtml = item.note ? `<div class="muted small">${escapeHtml(item.note)}</div>` : '';
    row.innerHTML = `
      <div class="item-name">${nameHtml}${noteHtml}</div>
      <div class="item-ctrl">
        <input type="number" class="portion" min="0" max="5000" step="5" value="${item._inputG ?? item.portion_g}">
        <span class="unit">g</span>
        <span class="item-kcal" data-kcal="${item.kcal}">${item.kcal} 千卡</span>
      </div>`;
    list.appendChild(row);
  });
  list.querySelectorAll('.portion').forEach((inp) => inp.addEventListener('input', (e) => {
    const row = e.target.closest('.item-row');
    const idx = Number(row.dataset.index);
    if (state.analysis && state.analysis.items[idx]) {
      state.analysis.items[idx]._inputG = e.target.value; // 追加条目重渲染时保留已改克数
    }
    recomputeEditor();
  }));
  recomputeEditor();
}

// 分量变化 -> 重算该行与合计（NaN 防御：非法输入视为不变）
function recomputeEditor() {
  const data = state.analysis;
  if (!data) return;
  let total = 0;
  const rows = $('itemList').querySelectorAll('.item-row');
  rows.forEach((row) => {
    const i = Number(row.dataset.index);
    const item = data.items[i];
    const g = Number(row.querySelector('.portion').value);
    const span = row.querySelector('.item-kcal');
    if (!Number.isFinite(g) || g < 0 || g === item.portion_g) {
      span.textContent = `${item.kcal} 千卡`;
      total += item.kcal;
      return;
    }
    const kcal = item.source === 'off'
      ? Math.round(((item.kcal_per_100g || 0) * g / 100) * 10) / 10
      : Math.round(((item.kcal / Math.max(1, item.portion_g)) * g) * 10) / 10;
    span.textContent = `${kcal} 千卡`;
    total += kcal;
  });
  $('editorTotals').textContent = `合计：约 ${Math.round(total * 10) / 10} 千卡`;
}

// ---------- 保存 ----------
$('saveBtn').addEventListener('click', async () => {
  if (state.busy || !state.analysis) return;
  const btn = $('saveBtn');
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const items = [];
    const rows = $('itemList').querySelectorAll('.item-row');
    rows.forEach((row) => {
      const i = Number(row.dataset.index);
      const item = state.analysis.items[i];
      const g = Number(row.querySelector('.portion').value);
      const portion = Number.isFinite(g) && g >= 0 ? g : item.portion_g;
      const adjusted = portion !== item.portion_g;
      const kcal = adjusted
        ? (item.source === 'off'
          ? Math.round(((item.kcal_per_100g || 0) * portion / 100) * 10) / 10
          : Math.round(((item.kcal / Math.max(1, item.portion_g)) * portion) * 10) / 10)
        : item.kcal;
      items.push({
        name: item.name,
        portion_g: portion,
        ai_portion_g: item.manual ? undefined : item.portion_g, // 手动条目无 AI 估计，不进校准
        kcal_per_100g: item.kcal_per_100g || 0,
        protein_per_100g: item.protein_per_100g || 0,
        fat_per_100g: item.fat_per_100g || 0,
        carb_per_100g: item.carb_per_100g || 0,
        kcal,
        source: item.source === 'off' ? 'off' : 'vision',
        source_detail: item.source_detail || '',
        confidence: item.confidence,
        note: item.note || '',
        user_adjusted: adjusted,
      });
    });
    if (!items.length) {
      setStatus('请先拍照识别、扫码或用搜索添加至少一个食物', true);
      return;
    }
    const payload = {
      photo_token: state.analysis.photo_token,
      meal_type: $('mealType').value,
      eaten_at: $('eatenAt').value,
      notes: $('notes').value || '',
      items,
    };
    const { status, data } = await api('/api/meals', { method: 'POST', body: payload });
    if (status !== 200 || !data || !data.ok) {
      setStatus((data && data.error) || `保存失败（HTTP ${status}）`, true);
      return;
    }
    resetUpload();
    setStatus('已保存 ✓');
    setTimeout(() => setStatus(''), 2000);
    loadToday();
  } catch (err) {
    setStatus(`保存请求失败: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存这一餐';
  }
});

$('cancelBtn').addEventListener('click', () => {
  resetUpload();
  setStatus('');
});

// ---------- 今日视图 ----------
async function loadToday() {
  $('todayDate').textContent = localDate();
  const { status, data } = await api(`/api/today?date=${localDate()}`);
  if (status !== 200 || !data || !data.ok) return;
  renderToday(data);
}

function renderToday(data) {
  const t = data.totals;
  const target = data.target.kcal || 2000;
  const pct = Math.max(0, Math.min(100, Math.round((t.kcal / target) * 100)));
  $('kcalBar').style.width = `${pct}%`;
  $('kcalBar').classList.toggle('over', t.kcal > target);
  $('dayTotals').innerHTML =
    `<b>${t.kcal}</b> / ${target} 千卡（${pct}%） · 蛋白 ${t.protein}g · 脂肪 ${t.fat}g · 碳水 ${t.carbs}g`;

  const list = $('mealList');
  if (!data.meals.length) {
    list.innerHTML = '<p class="muted">今天还没有记录，拍一张吧。</p>';
    return;
  }
  list.innerHTML = data.meals.map((m) => {
    const thumb = m.photo_path
      ? `<img class="thumb" src="/api/${escapeHtml(m.photo_path)}" alt="餐照" loading="lazy">`
      : '<div class="thumb thumb-empty">无照片</div>';
    const itemsHtml = m.items.map((it) =>
      `<li>${escapeHtml(it.name)} ${it.portion_g}g · ${it.kcal}千卡${it.user_adjusted ? '（已修正）' : ''}</li>`).join('');
    return `
      <div class="meal-card" data-id="${m.id}">
        <div class="meal-head">
          ${thumb}
          <div class="meal-info">
            <b>${MEAL_TYPE_ZH[m.meal_type] || m.meal_type}</b> <span class="muted small">${escapeHtml(m.eaten_at.slice(5, 16))}</span>
            <div class="kcal-big">${m.total_kcal} 千卡</div>
            <div class="muted small">蛋白 ${m.total_protein}g · 脂肪 ${m.total_fat}g · 碳水 ${m.total_carbs}g</div>
          </div>
          <button class="del" data-id="${m.id}" title="删除">×</button>
        </div>
        <ul class="meal-items hidden">${itemsHtml}</ul>
      </div>`;
  }).join('');

  list.querySelectorAll('.meal-head').forEach((head) => {
    head.addEventListener('click', (e) => {
      if (e.target.classList.contains('del')) return;
      head.parentElement.querySelector('.meal-items').classList.toggle('hidden');
    });
  });
  list.querySelectorAll('.del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('删除这条记录？')) return;
      await api(`/api/meals/${btn.dataset.id}`, { method: 'DELETE' });
      loadToday();
    });
  });
}

// ---------- 运动/健康数值 ----------
let metricAll = []; // 含停用项，管理面板用

async function loadMetrics() {
  $('metricDate').textContent = localDate();
  const { status, data } = await api('/api/metrics?include_disabled=1');
  if (status !== 200 || !data || !data.ok) return;
  metricAll = data.metrics;
  renderMetrics(data.date);
}

function fmtMetric(v, decimals) {
  return Number(v).toFixed(decimals || 0);
}

function renderMetrics(todayDate) {
  const list = $('metricList');
  const enabled = metricAll.filter((m) => m.enabled);
  if (!enabled.length) {
    list.innerHTML = '<p class="muted">还没有启用的指标，展开下方"管理指标"添加。</p>';
  } else {
    list.innerHTML = enabled.map((m) => {
      const filled = m.today_value !== null;
      const val = filled ? fmtMetric(m.today_value, m.decimals) : '';
      const lastTxt = m.latest
        ? `上次 ${fmtMetric(m.latest.value, m.decimals)}${m.latest.date !== todayDate ? `（${m.latest.date.slice(5)}）` : '（今日）'}`
        : '暂无历史值';
      const hint = filled ? '今日已填 ✓' : (m.latest ? `未填写时沿用：${lastTxt}` : '尚未记录过');
      return `
        <div class="metric-row" data-key="${escapeHtml(m.key)}">
          <div class="m-label">
            <b>${escapeHtml(m.name)}</b> <span class="muted small">${escapeHtml(m.unit)}</span>
            <div class="m-hint">${hint}</div>
          </div>
          <input type="number" class="m-input" inputmode="decimal" step="any"
                 placeholder="${m.latest ? fmtMetric(m.latest.value, m.decimals) : '—'}"
                 value="${val}">
        </div>`;
    }).join('');
  }
  renderMetricManage(todayDate);
}

function setMetricStatus(text, isError) {
  const el = $('metricStatus');
  el.textContent = text || '';
  el.classList.toggle('err-text', !!isError);
}

$('metricSaveBtn').addEventListener('click', async () => {
  const btn = $('metricSaveBtn');
  const values = {};
  document.querySelectorAll('#metricList .metric-row').forEach((row) => {
    const inp = row.querySelector('.m-input');
    if (!inp || inp.value.trim() === '') return;
    const v = Number(inp.value);
    if (!Number.isFinite(v) || v < 0) return;
    values[row.dataset.key] = v;
  });
  if (!Object.keys(values).length) {
    setMetricStatus('没有填写任何数值', true);
    return;
  }
  btn.disabled = true;
  btn.textContent = '保存中…';
  try {
    const { status, data } = await api('/api/metrics/values', { method: 'POST', body: { date: localDate(), values } });
    if (status !== 200 || !data || !data.ok) {
      setMetricStatus((data && data.error) || `保存失败（HTTP ${status}）`, true);
      return;
    }
    // 运动详情随同一按钮保存（文本 + 截图引用）
    await api('/api/exercise/log', {
      method: 'POST',
      body: { date: localDate(), notes: $('exerciseNotes').value || '', photos: exercisePhotos },
    });
    setMetricStatus(`已保存 ${data.saved} 项 ✓`);
    setTimeout(() => setMetricStatus(''), 2000);
    loadMetrics();
  } catch (err) {
    setMetricStatus(`保存请求失败: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存今日数值';
  }
});

function renderMetricManage(todayDate) {
  const box = $('metricManage');
  if (!metricAll.length) {
    box.innerHTML = '<p class="muted small">暂无指标。</p>';
    return;
  }
  box.innerHTML = metricAll.map((m) => {
    const todayTxt = m.today_value !== null ? `今日 ${fmtMetric(m.today_value, m.decimals)}` : (m.latest ? `最近 ${fmtMetric(m.latest.value, m.decimals)}（${m.latest.date.slice(5)}）` : '无记录');
    return `
      <div class="manage-row ${m.enabled ? '' : 'm-disabled'}" data-key="${escapeHtml(m.key)}">
        <label class="m-check"><input type="checkbox" class="m-enabled" ${m.enabled ? 'checked' : ''}> ${escapeHtml(m.name)}</label>
        <span class="muted small">${escapeHtml(m.unit || '')} · ${todayTxt}</span>
        <button class="m-del" data-key="${escapeHtml(m.key)}" title="删除指标及其历史">×</button>
      </div>`;
  }).join('');
}

$('metricManage').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('m-enabled')) return;
  const row = e.target.closest('.manage-row');
  const key = row.dataset.key;
  const { status, data } = await api(`/api/metrics/defs/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    body: { enabled: e.target.checked },
  });
  if (status !== 200 || !data || !data.ok) {
    setMetricStatus((data && data.error) || '更新失败', true);
    return;
  }
  loadMetrics();
});

$('metricManage').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('m-del')) return;
  const key = e.target.dataset.key;
  const name = metricAll.find((m) => m.key === key);
  if (!confirm(`删除指标「${name ? name.name : key}」及其全部历史数值？`)) return;
  const { status } = await api(`/api/metrics/defs/${encodeURIComponent(key)}`, { method: 'DELETE' });
  if (status !== 200) {
    setMetricStatus('删除失败', true);
    return;
  }
  loadMetrics();
});

$('metricAddBtn').addEventListener('click', async () => {
  const btn = $('metricAddBtn');
  const name = $('newMetricName').value.trim();
  if (!name) {
    setMetricStatus('请先填指标名', true);
    return;
  }
  btn.disabled = true;
  try {
    const { status, data } = await api('/api/metrics/defs', {
      method: 'POST',
      body: { name, unit: $('newMetricUnit').value.trim() },
    });
    if (status !== 200 || !data || !data.ok) {
      setMetricStatus((data && data.error) || '添加失败', true);
      return;
    }
    $('newMetricName').value = '';
    $('newMetricUnit').value = '';
    setMetricStatus(`已添加「${name}」✓`);
    setTimeout(() => setMetricStatus(''), 2000);
    loadMetrics();
  } catch (err) {
    setMetricStatus(`添加失败: ${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- 运动详情（文本 + 截图，随"保存今日数值"一起提交） ----------
let exercisePhotos = []; // [{token, summary}]

async function loadExercise() {
  const { status, data } = await api('/api/exercise/log?date=' + localDate());
  if (status !== 200 || !data || !data.ok) return;
  $('exerciseNotes').value = (data.log && data.log.exercise_notes) || '';
  exercisePhotos = (data.log && data.log.photos) || [];
  renderExercisePhotos();
}

function renderExercisePhotos() {
  const box = $('exercisePhotoList');
  box.innerHTML = exercisePhotos.map((p, i) => `
    <div class="ex-photo-item">
      <img class="thumb" src="/api/${escapeHtml(p.token)}" alt="运动截图" loading="lazy">
      <div class="ex-photo-info">
        <div class="small">${escapeHtml(p.summary || '尚未识别')}</div>
        <button class="ex-photo-del" data-i="${i}" title="移除">×</button>
      </div>
    </div>`).join('');
  box.querySelectorAll('.ex-photo-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      exercisePhotos.splice(Number(btn.dataset.i), 1);
      renderExercisePhotos();
    });
  });
}

$('exercisePhotoInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const btnLabel = $('exercisePhotoInput');
  setMetricStatus('识别运动截图…');
  let blob;
  try {
    blob = await compressImage(file);
  } catch (err) {
    setMetricStatus(`图片处理失败: ${err.message}`, true);
    return;
  }
  try {
    const { status, data } = await api('/api/exercise/photo', { method: 'POST', body: blob });
    if (status !== 200 || !data || !data.ok) {
      setMetricStatus((data && data.error) || '上传失败', true);
      return;
    }
    exercisePhotos.push({ token: data.photo_token, summary: data.summary || '' });
    if (data.minutes || data.kcal) {
      $('exerciseNotes').value = ($('exerciseNotes').value ? $('exerciseNotes').value + '；' : '')
        + `截图记录：${data.summary}`;
    }
    renderExercisePhotos();
    setMetricStatus('截图已添加 ✓（保存后生效）');
    setTimeout(() => setMetricStatus(''), 2000);
  } catch (err) {
    setMetricStatus(`上传失败: ${err.message}`, true);
  } finally {
    btnLabel.value = '';
  }
});

// ---------- 条码快速通道 ----------
let scanStream = null;
let scanTimer = null;

function guessMealTypeByHour() {
  const h = new Date().getHours();
  if (h >= 5 && h < 10) return 'breakfast';
  if (h >= 10 && h < 14) return 'lunch';
  if (h >= 17 && h < 21) return 'dinner';
  return 'snack';
}

async function lookupBarcode(code) {
  code = String(code || '').replace(/\D/g, '');
  if (!/^\d{6,14}$/.test(code)) {
    setStatus('条码应为 6~14 位数字', true);
    return;
  }
  state.busy = true;
  setStatus(`查询条码 ${code}…`);
  try {
    const { status, data } = await api('/api/barcode/' + code);
    if (status === 400) {
      setStatus(data && data.error || '条码格式不正确', true);
      return;
    }
    if (status !== 200 || !data || !data.ok) {
      setStatus((data && data.error) || `查询失败（HTTP ${status}）`, true);
      return;
    }
    if (!data.found) {
      setStatus(`数据库未收录条码 ${code}，试试拍照识别`, true);
      return;
    }
    setStatus('');
    state.analysis = {
      photo_token: null,
      meal_type_guess: guessMealTypeByHour(),
      items: [data.item],
      totals: { kcal: data.item.kcal, protein: 0, fat: 0, carbs: 0 },
    };
    renderEditor(state.analysis);
    $('editorCard').scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    setStatus(`条码查询失败: ${err.message}`, true);
  } finally {
    state.busy = false;
  }
}

function stopScan() {
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
  if (scanStream) {
    scanStream.getTracks().forEach((t) => t.stop());
    scanStream = null;
  }
  $('scanOverlay').classList.add('hidden');
}

$('scanBtn').addEventListener('click', async () => {
  if (state.busy) return;
  const overlay = $('scanOverlay');
  const tip = $('scanTip');
  const supported = 'BarcodeDetector' in window;
  if (!window.isSecureContext) {
    tip.textContent = '当前是非 HTTPS 环境，浏览器不允许调用摄像头 —— 请手动输入条码数字（下方输入框），效果相同';
  } else if (supported) {
    tip.textContent = '对准商品条码，自动识别…';
  } else {
    tip.textContent = '此浏览器不支持实时扫码（iOS Safari 暂不支持），请手动输入条码数字';
  }
  overlay.classList.remove('hidden');
  $('barcodeInput').focus();
  if (!supported || !window.isSecureContext) return;

  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    $('scanVideo').srcObject = scanStream;
    const detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'] });
    scanTimer = setInterval(async () => {
      try {
        if (!scanStream) return;
        const codes = await detector.detect($('scanVideo'));
        if (codes && codes.length) {
          const code = codes[0].rawValue;
          stopScan();
          lookupBarcode(code);
        }
      } catch { /* 帧未就绪，下轮再试 */ }
    }, 400);
  } catch (err) {
    tip.textContent = `摄像头启动失败（${err.message}），请手动输入条码`;
  }
});

$('scanStopBtn').addEventListener('click', stopScan);

$('barcodeGoBtn').addEventListener('click', () => {
  stopScan();
  lookupBarcode($('barcodeInput').value);
});

$('barcodeInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    stopScan();
    lookupBarcode($('barcodeInput').value);
  }
});

// ---------- 手动搜索录入 ----------
async function searchFood() {
  if (!state.analysis) return;
  const q = $('foodSearchInput').value.trim();
  if (!q) return;
  const btn = $('foodSearchBtn');
  const box = $('foodSearchResults');
  btn.disabled = true;
  btn.textContent = '搜索中…';
  try {
    const { status, data } = await api('/api/foods/search?q=' + encodeURIComponent(q));
    box.classList.remove('hidden');
    if (status !== 200 || !data || !data.ok) {
      box.innerHTML = `<div class="fs-row muted">${escapeHtml((data && data.error) || '搜索失败')}</div>`;
      return;
    }
    if (!data.results.length) {
      // 不提前 return：结果为空时仍要走下方 AI 渐进估算流程
      box.innerHTML = '<div class="fs-row muted">没有现成匹配，等 AI 估算或试试更短的词</div>';
    }
    box.dataset.results = JSON.stringify(data.results);
    box.innerHTML = data.results.map((r, i) => `
      <div class="fs-row">
        <span class="fs-name">${escapeHtml(r.name)}
          <span class="muted small">${Math.round(r.kcal_per_100g)}千卡/100g</span>
          <span class="badge ${r.source === 'off' ? 'badge-off' : r.source === 'ai' ? 'badge-ai' : 'badge-cal'}">${r.source === 'off' ? '数据库' : r.source === 'ai' ? 'AI估算' : '本地表'}</span>
        </span>
        <button type="button" class="fs-add" data-i="${i}">添加</button>
      </div>`).join('');
    box.querySelectorAll('.fs-add').forEach((b) => b.addEventListener('click', () => {
      const results = JSON.parse(box.dataset.results);
      addFoodItem(results[Number(b.dataset.i)]);
      box.classList.add('hidden');
      $('foodSearchInput').value = '';
    }));

    // 结果太少（<3）：渐进追加 GLM 智能估算卡，保证"搜什么都有"
    if (data.ai_estimate && data.results.length < 3) {
      const aiRow = document.createElement('div');
      aiRow.className = 'fs-row';
      aiRow.id = 'fsAiRow';
      aiRow.innerHTML = '<span class="fs-name muted">🤖 AI 估算中…（约需数秒）</span>';
      box.appendChild(aiRow);
      try {
        const aiRes = await api(data.ai_estimate.endpoint);
        const r = aiRes.data && aiRes.data.result;
        aiRow.remove();
        if (r) {
          const results = JSON.parse(box.dataset.results);
          results.push({
            name: r.name, portion_g: 100,
            kcal_per_100g: r.kcal_per_100g, protein_per_100g: r.protein_per_100g,
            fat_per_100g: r.fat_per_100g, carb_per_100g: r.carb_per_100g,
            source: 'ai', source_detail: r.source_detail || 'GLM 智能估算', confidence: 0.7,
          });
          box.dataset.results = JSON.stringify(results);
          const idx = results.length - 1;
          const aiCard = document.createElement('div');
          aiCard.className = 'fs-row';
          aiCard.innerHTML = `
            <span class="fs-name">${escapeHtml(r.name)}
              <span class="muted small">${Math.round(r.kcal_per_100g)}千卡/100g</span>
              <span class="badge badge-ai">🤖 AI估算</span>
            </span>
            <button type="button" class="fs-add" data-i="${idx}">添加</button>`;
          box.appendChild(aiCard);
          aiCard.querySelector('.fs-add').addEventListener('click', () => {
            addFoodItem(JSON.parse(box.dataset.results)[idx]);
            box.classList.add('hidden');
            $('foodSearchInput').value = '';
          });
        }
      } catch { /* AI 卡失败不影响主结果 */ }
    }
  } catch (err) {
    box.innerHTML = `<div class="fs-row muted">搜索失败: ${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '搜索';
  }
}

function addFoodItem(r) {
  if (!state.analysis) return;
  const g = r.portion_g || 100;
  state.analysis.items.push({
    name: r.name,
    matched_name: '',
    portion_g: g,
    kcal_per_100g: r.kcal_per_100g || 0,
    protein_per_100g: r.protein_per_100g || 0,
    fat_per_100g: r.fat_per_100g || 0,
    carb_per_100g: r.carb_per_100g || 0,
    kcal: Math.round(((r.kcal_per_100g || 0) * g) / 100 * 10) / 10,
    source: r.source === 'off' ? 'off' : r.source === 'ai' ? 'ai' : 'local',
    source_detail: r.source_detail || '',
    confidence: r.confidence || 0.8,
    note: r.source === 'local' ? '本地营养表' : r.source === 'ai' ? 'GLM 估算' : '',
    manual: true,
  });
  renderEditor(state.analysis);
}

$('foodSearchBtn').addEventListener('click', searchFood);
$('foodSearchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); searchFood(); }
});

$('manualEntryBtn').addEventListener('click', () => {
  if (state.busy) return;
  state.analysis = {
    manual: true,
    photo_token: null,
    meal_type_guess: guessMealTypeByHour(),
    items: [],
    totals: { kcal: 0, protein: 0, fat: 0, carbs: 0 },
  };
  renderEditor(state.analysis);
  $('editorCard').scrollIntoView({ behavior: 'smooth' });
  $('foodSearchInput').focus();
});

// ---------- Muse 计划卡（折叠置底，展开状态记忆） ----------
let musePosts = [];

function renderMusePlan() {
  const sel = $('musePlanSelect');
  const box = $('musePlanContent');
  const sum = $('musePlanSummaryText');
  if (!musePosts.length) {
    sel.classList.add('hidden');
    sum.textContent = '（暂无——Muse 每周日会通过协作接口发布复盘与下周计划）';
    box.innerHTML = '';
    return;
  }
  sel.classList.remove('hidden');
  const prev = sel.value;
  sel.innerHTML = musePosts.map((p, i) =>
    `<option value="${p.id}">${escapeHtml(p.title)}（${p.date}）</option>`).join('');
  sel.value = prev && musePosts.some((p) => String(p.id) === prev) ? prev : String(musePosts[0].id);
  const post = musePosts.find((p) => String(p.id) === sel.value) || musePosts[0];
  sum.textContent = `最新：${post.title}（${post.date}）`;
  // 转义后做极简 markdown：**粗体**，其余原样保留换行
  const html = escapeHtml(post.markdown).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  box.innerHTML = html;
}

async function loadMusePlan() {
  const { status, data } = await api('/api/muse/posts');
  if (status !== 200 || !data || !data.ok) return;
  musePosts = data.posts || [];
  renderMusePlan();
}

$('musePlanSelect').addEventListener('change', renderMusePlan);
// 展开状态记忆：展开过一次后保持展开（localStorage）
$('musePlanCard').addEventListener('toggle', () => {
  try { localStorage.setItem('musePlanOpen', $('musePlanCard').open ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
});
try {
  if (localStorage.getItem('musePlanOpen') === '1') $('musePlanCard').setAttribute('open', '');
} catch { /* localStorage 不可用忽略 */ }

// ---------- 历史趋势 ----------
async function initHistory() {
  // 指标下拉：热量 + 已启用指标
  const sel = $('historyMetric');
  if (!sel.options.length) {
    sel.innerHTML = '<option value="kcal">热量</option>';
    metricAll.filter((m) => m.enabled).forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.key;
      opt.textContent = m.name;
      sel.appendChild(opt);
    });
  }
  if (!$('historyDate').value) $('historyDate').value = localDate();
  loadHistory();
}

async function loadHistory() {
  const metric = $('historyMetric').value || 'kcal';
  const date = $('historyDate').value || localDate();
  const { status, data } = await api(`/api/trend?metric=${metric}&date=${date}`);
  if (status !== 200 || !data || !data.ok) return;
  $('historyImg').src = data.url;
  $('historyImg').style.display = 'block';
  // 数据点摘要：首尾对比
  const pts = data.points.filter((p) => p.value > 0);
  let summary = `无数据点`;
  if (pts.length) {
    const first = pts[0]; const last = pts[pts.length - 1];
    const delta = Math.round((last.value - first.value) * 10) / 10;
    const arrow = delta > 0 ? '↑' : delta < 0 ? '↓' : '→';
    summary = `${data.name}：${pts.length} 个数据点，首 ${first.date.slice(5)} ${first.value}${data.unit} → 尾 ${last.date.slice(5)} ${last.value}${data.unit}（${arrow}${Math.abs(delta)}）`;
  }
  $('historySummary').textContent = summary;
  // 该日饮食简表
  const day = await api(`/api/today?date=${date}`);
  if (day.status === 200 && day.data && day.data.ok) {
    const t = day.data.totals;
    const mealsHtml = day.data.meals.map((m) =>
      `<div class="manage-row"><span>${MEAL_TYPE_ZH[m.meal_type] || m.meal_type} ${escapeHtml(m.eaten_at.slice(11, 16))}</span><span class="muted small">${m.items.map((it) => escapeHtml(it.name)).join('、') || '—'}</span><b>${m.total_kcal} 千卡</b></div>`).join('');
    $('historyDay').innerHTML =
      `<div class="muted small" style="margin:8px 0 4px">${date} 饮食：${t.kcal} 千卡 · 蛋白 ${t.protein}g · 脂肪 ${t.fat}g · 碳水 ${t.carbs}g</div>${mealsHtml || '<p class="muted small">该日没有饮食记录</p>'}`;
  }
}

$('historyMetric').addEventListener('change', loadHistory);
$('historyDate').addEventListener('change', loadHistory);

// ---------- 服务状态角标 ----------
async function refreshBadge() {
  try {
    const res = await fetch('/api/health');
    const j = await res.json();
    const ok = j.ok && j.nutri;
    $('connBadge').textContent = ok ? '●' : '◐';
    $('connBadge').style.color = ok ? '#22c55e' : '#f59e0b';
    $('connBadge').title = ok ? '服务正常' : 'nutri-mcp 未就绪';
  } catch {
    $('connBadge').textContent = '×';
    $('connBadge').style.color = '#ef4444';
  }
}

// ---------- 启动 ----------
(async function init() {
  refreshBadge();
  const { data } = await api('/api/me');
  if (data && (data.authed || !data.needToken)) showApp();
  else showLogin();
})();
