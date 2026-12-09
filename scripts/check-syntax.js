'use strict';
// 语法检查：node --check 所有 JS（交接文档教训 #1：一个语法错误杀死整个文件）
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const targets = [];
function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      if (name === 'node_modules' || name === 'photos' || name === 'data') continue;
      walk(p);
    } else if (name.endsWith('.js')) {
      targets.push(p);
    }
  }
}
walk(path.join(ROOT, 'server'));
walk(path.join(ROOT, 'scripts'));
walk(path.join(ROOT, 'public'));

let fail = 0;
for (const f of targets) {
  try {
    execFileSync('node', ['--check', f], { stdio: 'pipe' });
    console.log(`OK   ${path.relative(ROOT, f)}`);
  } catch (e) {
    fail++;
    console.error(`FAIL ${path.relative(ROOT, f)}\n${e.stderr}`);
  }
}
if (fail) {
  console.error(`\n${fail} 个文件语法错误`);
  process.exit(1);
}
console.log(`\n全部 ${targets.length} 个文件语法检查通过`);
