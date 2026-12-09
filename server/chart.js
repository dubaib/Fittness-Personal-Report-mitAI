'use strict';
// 零依赖 PNG 图表引擎：纯 JS 生成柱状/折线趋势图（服务器不装 canvas 原生包）
// 结构：RGB 编码器（node:zlib + CRC32） + 5x7 位图字体 + 基础绘图
const zlib = require('node:zlib');

// ---------- PNG 编码 ----------
let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePNG(width, height, rgb) {
  // rgb: Buffer，长度 = width*height*3，自上而下逐行
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const src = y * width * 3;
    const dst = y * (width * 3 + 1);
    raw[dst] = 0; // filter: None
    rgb.copy(raw, dst + 1, src, src + width * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 5x7 位图字体（0-9 与 . - / : 空格） ----------
const FONT = {
  '0': [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
  '1': [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
  '2': [0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F],
  '3': [0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E],
  '4': [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
  '5': [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
  '6': [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
  '7': [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
  '9': [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
  '-': [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
  '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  ':': [0x00, 0x00, 0x0C, 0x0C, 0x00, 0x00, 0x00],
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
};

// ---------- 画布 ----------
const C = {
  white: [255, 255, 255], bg: [248, 250, 252], grid: [229, 231, 235],
  text: [55, 65, 81], green: [22, 163, 74], red: [239, 68, 68],
  blue: [59, 130, 246], amber: [245, 158, 11], gray: [156, 163, 175],
};

class Canvas {
  constructor(w, h, bg = C.bg) {
    this.w = w;
    this.h = h;
    this.buf = Buffer.alloc(w * h * 3);
    this.fillRect(0, 0, w, h, bg);
  }
  setPx(x, y, [r, g, b]) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 3;
    this.buf[i] = r; this.buf[i + 1] = g; this.buf[i + 2] = b;
  }
  fillRect(x, y, w, h, color) {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) this.setPx(xx, yy, color);
    }
  }
  drawLine(x0, y0, x1, y1, color, w = 1) {
    // Bresenham + 简单粗细
    const dx = Math.abs(x1 - x0); const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1; const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy; let x = x0; let y = y0;
    for (;;) {
      const half = Math.floor(w / 2);
      for (let oy = -half; oy <= w - 1 - half; oy++) {
        for (let ox = -half; ox <= w - 1 - half; ox++) this.setPx(x + ox, y + oy, color);
      }
      if (x === x1 && y === y1) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x += sx; }
      if (e2 < dx) { err += dx; y += sy; }
    }
  }
  drawHLineDashed(y, x0, x1, color) {
    for (let x = x0; x <= x1; x += 6) {
      this.fillRect(x, y, 4, 1, color);
    }
  }
  drawText(x, y, str, scale = 2, color = C.text) {
    let cx = x;
    for (const ch of String(str)) {
      const glyph = FONT[ch];
      if (glyph) {
        for (let row = 0; row < 7; row++) {
          for (let col = 0; col < 5; col++) {
            if (glyph[row] & (0x10 >> col)) {
              this.fillRect(cx + col * scale, y + row * scale, scale, scale, color);
            }
          }
        }
      }
      cx += 6 * scale;
    }
  }
  textWidth(str, scale = 2) {
    return String(str).length * 6 * scale - scale;
  }
  toPNG() {
    return encodePNG(this.w, this.h, this.buf);
  }
}

// ---------- 通用绘图 ----------
function drawFrame(cv, plot) {
  // plot: {x, y, w, h}；画边框与横向网格（4 等分）
  cv.drawLine(plot.x, plot.y + plot.h, plot.x + plot.w, plot.y + plot.h, C.grid, 2);
  for (let i = 1; i <= 4; i++) {
    const gy = Math.round(plot.y + (plot.h * i) / 4);
    cv.drawHLineDashed(gy, plot.x, plot.x + plot.w, C.grid);
  }
}

function niceMax(v) {
  const steps = [50, 100, 150, 200, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000, 2500, 3000, 4000, 5000];
  for (const s of steps) if (v <= s) return s;
  return Math.ceil(v / 1000) * 1000;
}

// 折线图用细粒度取整（如 107.6 -> 110 而不是 150）
function niceCeilFine(v) {
  const step = Math.max(1, Math.pow(10, Math.floor(Math.log10(Math.max(v, 1)) - 1)));
  return Math.ceil(v / step) * step;
}

// 居中画标签并夹取到画布内（防止末点标签被裁）
function drawCentered(cv, cx, y, label, scale, color) {
  const w = cv.textWidth(label, scale);
  const x = Math.max(2, Math.min(cx - Math.floor(w / 2), cv.w - w - 2));
  cv.drawText(x, y, label, scale, color);
}

function fmtNum(v) {
  return String(Math.round(v * 10) / 10);
}

// 近 7 日热量柱状图：days = [{date, kcal}]（缺失日 kcal=0），target = 目标热量
function kcalChart(days, target) {
  const W = 720; const H = 360;
  const cv = new Canvas(W, H);
  const plot = { x: 56, y: 30, w: W - 72, h: H - 74 };
  const valid = days.map((d) => d.kcal).filter((v) => v > 0);
  const maxV = niceMax(Math.max(target, ...valid, 1) * 1.15);
  drawFrame(cv, plot);

  // y 轴刻度（0..maxV 4 等分）
  for (let i = 0; i <= 4; i++) {
    const v = Math.round((maxV * (4 - i)) / 4);
    const gy = Math.round(plot.y + (plot.h * i) / 4);
    cv.drawText(8, gy - 6, String(v), 1, C.gray);
  }

  // 目标虚线（含义在钉钉卡片文案中说明：蓝色虚线=目标）
  const ty = Math.round(plot.y + plot.h - (target / maxV) * plot.h);
  cv.drawHLineDashed(ty, plot.x, plot.x + plot.w, C.blue);

  // 柱子
  const slot = plot.w / days.length;
  const bw = Math.min(64, Math.floor(slot * 0.55));
  days.forEach((d, i) => {
    const cx = Math.round(plot.x + slot * i + slot / 2);
    const over = d.kcal > target;
    if (d.kcal > 0) {
      const bh = Math.max(3, Math.round((d.kcal / maxV) * plot.h));
      const bx = cx - Math.floor(bw / 2);
      cv.fillRect(bx, plot.y + plot.h - bh, bw, bh, over ? C.red : C.green);
      const label = fmtNum(d.kcal);
      cv.drawText(cx - Math.floor(cv.textWidth(label, 2) / 2), plot.y + plot.h - bh - 18, label, 2, over ? C.red : C.text);
    } else {
      cv.drawText(cx - cv.textWidth('0', 1) / 2, plot.y + plot.h - 12, '0', 1, C.gray);
    }
    const dl = d.date.slice(5).replace('-', '/');
    cv.drawText(cx - Math.floor(cv.textWidth(dl, 2) / 2), plot.y + plot.h + 8, dl, 2, C.text);
  });
  return cv.toPNG();
}

// 指标折线图：points = [{date, value}]（>=2 个）
function metricChart(points, name, unit) {
  if (!points || points.length < 2) return null;
  const W = 720; const H = 360;
  const cv = new Canvas(W, H);
  const plot = { x: 56, y: 30, w: W - 72, h: H - 74 };
  const values = points.map((p) => p.value);
  const lo = Math.min(...values); const hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.15, hi * 0.05, 1);
  const minV = lo - pad; const maxV = hi + pad;
  const maxVNice = niceCeilFine(maxV);
  drawFrame(cv, plot);
  for (let i = 0; i <= 4; i++) {
    const v = minV + ((maxVNice - minV) * (4 - i)) / 4;
    const gy = Math.round(plot.y + (plot.h * i) / 4);
    cv.drawText(8, gy - 6, fmtNum(v), 1, C.gray);
  }
  const n = points.length;
  const xs = points.map((_, i) => Math.round(plot.x + (plot.w * i) / Math.max(1, n - 1)));
  const ys = points.map((p) => Math.round(plot.y + plot.h - ((p.value - minV) / (maxVNice - minV)) * plot.h));
  // 折线与点
  for (let i = 0; i < n - 1; i++) {
    cv.drawLine(xs[i], ys[i], xs[i + 1], ys[i + 1], C.blue, 3);
  }
  points.forEach((p, i) => {
    cv.fillRect(xs[i] - 4, ys[i] - 4, 9, 9, C.blue);
    drawCentered(cv, xs[i], ys[i] - 20, fmtNum(p.value), 2, C.text);
    drawCentered(cv, xs[i], plot.y + plot.h + 8, p.date.slice(5).replace('-', '/'), 2, C.text);
  });
  return cv.toPNG();
}

module.exports = { kcalChart, metricChart, encodePNG, crc32 };
