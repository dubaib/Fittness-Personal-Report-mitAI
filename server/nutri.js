'use strict';
// nutri-mcp 最小 MCP 客户端（Streamable HTTP / JSON 响应模式，无需 SDK 依赖）
const config = require('./config');

let initialized = false;
let nextId = 1;

function mcpHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
}

async function rpc(method, params, timeoutMs = 25000) {
  const res = await fetch(`${config.nutriUrl}/mcp`, {
    method: 'POST',
    headers: mcpHeaders(),
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`MCP ${method} -> HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  return res.json();
}

async function notifyInitialized(timeoutMs = 5000) {
  const res = await fetch(`${config.nutriUrl}/mcp`, {
    method: 'POST',
    headers: mcpHeaders(),
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`MCP initialized 通知 -> HTTP ${res.status}`);
}

async function handshake() {
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'fit-web', version: '0.1.0' },
  });
  await notifyInitialized();
  initialized = true;
}

// 工具调用；失败时重置会话并重试一次（无状态模式下握手很轻量）
async function callTool(name, args, timeoutMs = 25000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!initialized) await handshake();
      const reply = await rpc('tools/call', { name, arguments: args || {} }, timeoutMs);
      if (reply.error) {
        return { ok: false, error: reply.error.message || 'MCP 协议错误' };
      }
      const result = reply.result || {};
      if (result.isError) {
        const t = (result.content || []).map((c) => c.text || '').join(' ');
        return { ok: false, error: String(t).slice(0, 300) || '工具执行失败' };
      }
      const text = (result.content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('');
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      return { ok: true, data };
    } catch (err) {
      initialized = false;
      if (attempt === 1) {
        return { ok: false, error: `nutri-mcp 调用失败: ${err.message}` };
      }
    }
  }
  return { ok: false, error: 'nutri-mcp 调用失败' };
}

async function health() {
  try {
    const res = await fetch(`${config.nutriUrl}/health`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return false;
    const j = await res.json();
    return j.status === 'healthy';
  } catch {
    return false;
  }
}

function fin(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// 按名称搜索商品，取前几个候选逐个查营养，返回第一个有每100g数据的：
// { product: {barcode,name,brand,kcal100,protein100,fat100,carb100} | null }
async function lookupFood(name, { maxCandidates = 3 } = {}) {
  const q = String(name || '').trim().slice(0, 80);
  if (!q) return { ok: false, error: '空名称' };

  const s = await callTool('searchProducts', { query: q, pageSize: 5 }, 30000);
  if (!s.ok) return s;
  const items = (s.data && Array.isArray(s.data.items)) ? s.data.items : [];

  for (const it of items.slice(0, maxCandidates)) {
    const barcode = it && it.barcode ? String(it.barcode) : '';
    if (!barcode) continue;
    const a = await callTool('analyzeNutrition', { barcode }, 30000);
    if (!a.ok || !a.data) continue;
    const kcal100 = fin(a.data.calories);
    if (kcal100 <= 0) continue; // 无有效营养数据的商品跳过
    const m = a.data.macros || {};
    return {
      ok: true,
      product: {
        barcode,
        name: it.name || a.data.product || q,
        brand: it.brand || '',
        kcal100,
        protein100: fin(m.protein && m.protein.grams),
        fat100: fin(m.fat && m.fat.grams),
        carb100: fin(m.carbs && m.carbs.grams),
      },
    };
  }
  return { ok: true, product: null }; // 搜不到/无数据：走视觉估计回退
}

module.exports = { callTool, lookupFood, health };
