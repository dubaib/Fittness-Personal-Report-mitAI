'use strict';
// PNG 裁切工具（配合 server/chart.js 的编码器；解码支持 8bit RGB/RGBA 全部 5 种滤波）
// 用法: node scripts/png-crop.js in.png out.png x y w h
const fs = require('node:fs');
const zlib = require('node:zlib');
const { encodePNG, crc32 } = require('../server/chart');

function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504E47) throw new Error('非 PNG 文件');
  let off = 8;
  let w = 0; let h = 0; let depth = 0; let ct = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ct = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || (ct !== 2 && ct !== 6)) throw new Error(`仅支持 8bit RGB/RGBA（got depth=${depth} ct=${ct}）`);
  const bpp = ct === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  // 逐行反滤波
  const out = Buffer.alloc(w * h * 3);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (f === 1) v = (v + a) & 0xFF;
      else if (f === 2) v = (v + b) & 0xFF;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xFF;
      else if (f === 4) {
        const pa = Math.abs(b - c); const pb = Math.abs(a - c); const pc = Math.abs(a + b - 2 * c);
        const pred = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
        v = (v + pred) & 0xFF;
      }
      line[i] = v;
    }
    prev = line;
    for (let x = 0; x < w; x++) {
      out[y * w * 3 + x * 3] = line[x * bpp];
      out[y * w * 3 + x * 3 + 1] = line[x * bpp + 1];
      out[y * w * 3 + x * 3 + 2] = line[x * bpp + 2];
    }
  }
  return { w, h, rgb: out };
}

function crop(inFile, outFile, x, y, cw, ch) {
  const img = decodePNG(fs.readFileSync(inFile));
  x = Math.max(0, Math.min(x, img.w - 1)); y = Math.max(0, Math.min(y, img.h - 1));
  cw = Math.min(cw, img.w - x); ch = Math.min(ch, img.h - y);
  const out = Buffer.alloc(cw * ch * 3);
  for (let yy = 0; yy < ch; yy++) {
    img.rgb.copy(out, yy * cw * 3, ((y + yy) * img.w + x) * 3, ((y + yy) * img.w + x + cw) * 3);
  }
  fs.writeFileSync(outFile, encodePNG(cw, ch, out));
  console.log(`crop -> ${outFile} (${cw}x${ch})`);
}

if (require.main === module) {
  const [inF, outF, x, y, w, h] = process.argv.slice(2);
  if (!inF || !outF || [x, y, w, h].some((v) => v === undefined)) {
    console.error('用法: node scripts/png-crop.js in.png out.png x y w h');
    process.exit(1);
  }
  crop(inF, outF, Number(x), Number(y), Number(w), Number(h));
}
module.exports = { decodePNG, crc32 };
