'use strict';
// 单用户访问口令鉴权：cookie（HttpOnly）或 Authorization: Bearer
const crypto = require('node:crypto');
const config = require('./config');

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

function isAuthed(req) {
  if (!config.accessToken) return true; // 未配置口令 = 鉴权关闭（仅限本机调试）
  const cookies = parseCookies(req);
  if (tokenEquals(cookies[COOKIE_NAME], config.accessToken)) return true;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return tokenEquals(auth.slice(7), config.accessToken);
  }
  return false;
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ ok: false, error: '未登录或口令无效' });
}

function login(req, res) {
  const { token } = req.body || {};
  if (!config.accessToken) {
    return res.status(400).json({ ok: false, error: '服务器未配置 ACCESS_TOKEN' });
  }
  if (!tokenEquals(token, config.accessToken)) {
    return res.status(401).json({ ok: false, error: '口令错误' });
  }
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

module.exports = { requireAuth, login, logout, me, COOKIE_NAME, isAuthed };
