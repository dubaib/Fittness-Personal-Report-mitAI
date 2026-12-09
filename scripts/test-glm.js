'use strict';
// 真实视觉识别验证（走 app 全链路：/api/analyze -> GLM-4.5V -> nutri-mcp）
// 前置：.env 中 VISION_PROVIDER=glm(或 auto) 且 GLM_API_KEY 已填，app 与 nutri-mcp 在运行
// 用法: node scripts/test-glm.js <图片路径> [--save]
const fs = require('node:fs');
const path = require('node:path');
const config = require('../server/config');

const APP_URL = `http://127.0.0.1:${config.port}`;

async function main() {
  const imgPath = process.argv[2];
  const doSave = process.argv.includes('--save');
  if (!imgPath || !fs.existsSync(imgPath)) {
    console.error('用法: node scripts/test-glm.js <图片路径> [--save]');
    process.exit(1);
  }

  console.log(`视觉供应商: ${config.visionEffective}  模型: ${config.glmVisionModel}`);
  if (config.visionEffective !== 'glm') {
    console.error('\n未启用 GLM：请在 .env 填入 GLM_API_KEY（VISION_PROVIDER=auto 时自动启用），然后重启 app。');
    process.exit(1);
  }

  // 登录
  const login = await fetch(`${APP_URL}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: config.accessToken }),
  });
  if (!login.ok) throw new Error(`登录失败 HTTP ${login.status}`);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];

  // 上传识别
  const buf = fs.readFileSync(imgPath);
  console.log(`上传 ${path.basename(imgPath)}（${Math.round(buf.length / 1024)} KB）识别中...`);
  const t0 = Date.now();
  const res = await fetch(`${APP_URL}/api/analyze`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'image/png' },
    body: buf,
    signal: AbortSignal.timeout(120000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    console.error(`识别失败: HTTP ${res.status}`, data.error || '');
    process.exit(1);
  }
  console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s  餐次推测: ${data.meal_type_guess}\n`);

  for (const it of data.items) {
    const src = it.source === 'off'
      ? `[数据库] ${it.source_detail}`
      : '[AI估计]';
    console.log(`  • ${it.name}  ${it.portion_g}g  = ${it.kcal} 千卡  (置信度${(it.confidence * 100).toFixed(0)}%)`);
    console.log(`      ${src}${it.note ? `  | ${it.note}` : ''}`);
  }
  console.log(`\n合计: ${data.totals.kcal} 千卡  蛋白${data.totals.protein}g 脂肪${data.totals.fat}g 碳水${data.totals.carbs}g`);
  console.log(`照片: ${data.photo_token}`);

  if (doSave) {
    const save = await fetch(`${APP_URL}/api/meals`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        photo_token: data.photo_token,
        meal_type: data.meal_type_guess,
        notes: 'GLM 真实识别验证',
        items: data.items,
      }),
    });
    const sd = await save.json();
    console.log(`\n已保存餐记录 id=${sd.id}`);
  } else {
    console.log('\n（未落库；如需保存加 --save）');
  }
}

main().catch((e) => {
  console.error('异常:', e.message);
  process.exit(1);
});
