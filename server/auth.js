'use strict';
// 单用户认证：访问口令（Cookie 会话 / 主 Bearer）+ 可签发的 API 令牌（外部 AI 助手）
const crypto = require('node:crypto');
const config = require('./config');
const db = require('./db');

const COOKIE_NAME = 'fit_token';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function tokenEquals(a, b) {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

// 三态认证：① 浏览器 Cookie 会话（主口令）② Bearer = 主口令 ③ Bearer = 已签发的 API 令牌
// 返回 {authed, method, scopes?, tokenId?, name?}；scopes: read_write | read
function authenticate(req) {
  if (!config.accessToken) return { authed: true, method: 'none', scopes: 'read_write' }; // 未配置口令 = 鉴权关闭（仅限本机调试）
  const cookies = parseCookies(req);
  if (tokenEquals(cookies[COOKIE_NAME], config.accessToken)) {
    return { authed: true, method: 'cookie', scopes: 'read_write' };
  }
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const bearer = auth.slice(7);
    if (tokenEquals(bearer, config.accessToken)) {
      return { authed: true, method: 'master', scopes: 'read_write' };
    }
    // API 令牌：sha256 后查库（未命中 = 无效/已吊销）
    const hash = crypto.createHash('sha256').update(bearer).digest('hex');
    const t = db.verifyApiTokenByHash(hash);
    if (t) {
      return { authed: true, method: 'api', tokenId: t.id, name: t.name, scopes: t.scopes };
    }
  }
  return { authed: false };
}

function isAuthed(req) {
  return authenticate(req).authed;
}

// scope 判定：read_write 为超集；主凭证（cookie/master）全权
function hasScope(authInfo, needed) {
  if (!authInfo || !authInfo.authed) return false;
  if (authInfo.method === 'cookie' || authInfo.method === 'master' || authInfo.method === 'none') return true;
  const scopes = String(authInfo.scopes || '').split(/\s+/);
  return scopes.includes('read_write') || scopes.includes(needed);
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ ok: false, error: '未登录或口令无效' });
}

// 令牌管理只认主凭证（Cookie / 主 Bearer）——API 令牌不得签发新令牌
function requireMaster(req, res, next) {
  const a = authenticate(req);
  if (a.authed && (a.method === 'cookie' || a.method === 'master' || a.method === 'none')) return next();
  res.status(403).json({ ok: false, error: '令牌管理仅限主口令（浏览器登录或主 Bearer）' });
}

// ---------- 登录限速（公网防爆破） ----------
// 同 IP：10 分钟窗口内失败 ≥5 次 → 锁定 10 分钟
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const loginAttempts = new Map(); // ip -> {fails, firstFailAt, lockUntil}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.socket?.remoteAddress || 'unknown';
}

function loginGate(req) {
  const ip = clientIp(req);
  const rec = loginAttempts.get(ip);
  if (rec && rec.lockUntil && Date.now() < rec.lockUntil) {
    return { locked: true, retryAfterSec: Math.ceil((rec.lockUntil - Date.now()) / 1000) };
  }
  return { locked: false, ip, rec };
}

function recordLoginFail(ip) {
  const now = Date.now();
  let rec = loginAttempts.get(ip);
  if (!rec || now - rec.firstFailAt > LOGIN_WINDOW_MS) {
    rec = { fails: 0, firstFailAt: now, lockUntil: 0 };
  }
  rec.fails += 1;
  if (rec.fails >= LOGIN_MAX_FAILS) {
    rec.lockUntil = now + LOGIN_LOCK_MS;
    rec.fails = 0;
    rec.firstFailAt = now;
  }
  loginAttempts.set(ip, rec);
  // 顺手清理过期项，防 Map 无限增长
  for (const [k, v] of loginAttempts) {
    if (now - v.firstFailAt > LOGIN_WINDOW_MS && (!v.lockUntil || now >= v.lockUntil)) loginAttempts.delete(k);
  }
}

function login(req, res) {
  const gate = loginGate(req);
  if (gate.locked) {
    return res.status(429).json({ ok: false, error: `尝试次数过多，请 ${Math.ceil(gate.retryAfterSec / 60)} 分钟后再试` });
  }
  const { token } = req.body || {};
  if (!config.accessToken) {
    return res.status(400).json({ ok: false, error: '服务器未配置 ACCESS_TOKEN' });
  }
  if (!tokenEquals(token, config.accessToken)) {
    recordLoginFail(gate.ip);
    return res.status(401).json({ ok: false, error: '口令错误' });
  }
  loginAttempts.delete(gate.ip);
  // 30 天会话；HttpOnly 防脚本读取；SameSite=Lax 足够（无跨站需求）
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(String(token))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`);
  res.json({ ok: true });
}

function logout(req, res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
}

function me(req, res) {
  res.json({ ok: true, authed: isAuthed(req), needToken: !!config.accessToken });
}

module.exports = { requireAuth, requireMaster, authenticate, hasScope, login, logout, me, COOKIE_NAME, isAuthed };
