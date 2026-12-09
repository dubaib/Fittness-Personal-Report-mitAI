'use strict';
// 部署辅助：下载 Linux x64 的 better-sqlite3 预编译绑定（服务器上无需编译工具链与 GitHub 访问）
// 用法: node scripts/fetch-prebuilt.js [better-sqlite3版本] [Node大版本]
//   默认: package.json 中的版本 + Node 22（对应 ABI 127，与部署文档一致）
// 产物: prebuilt/better_sqlite3.node —— 随白名单包上传服务器后放入
//       node_modules/better-sqlite3/build/Release/
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pkg = require('../package.json');

// Node 主版本 -> NODE_MODULE_VERSION
const ABI_MAP = { 20: 115, 22: 127, 24: 137 };

async function main() {
  // 以 node_modules 里实际安装的版本为准（^ 范围安装的可能高于清单版本，绑定必须精确匹配）
  let version = '';
  const installedPkg = path.join(__dirname, '..', 'node_modules', 'better-sqlite3', 'package.json');
  if (fs.existsSync(installedPkg)) {
    version = JSON.parse(fs.readFileSync(installedPkg, 'utf8')).version;
  } else {
    version = (pkg.dependencies['better-sqlite3'] || '').replace(/[^0-9.]/g, '');
    console.warn(`警告: 本地未安装 better-sqlite3，退回清单版本 ${version}`);
  }
  const nodeMajor = Number(process.argv[3] || 22);
  const abi = ABI_MAP[nodeMajor];
  if (!version || !abi) {
    console.error('用法: node scripts/fetch-prebuilt.js [better-sqlite3版本] [Node大版本: 20|22|24]');
    process.exit(1);
  }
  const url = `https://registry.npmmirror.com/-/binary/better-sqlite3/v${version}/better-sqlite3-v${version}-node-v${abi}-linux-x64.tar.gz`;
  const outDir = path.join(__dirname, '..', 'prebuilt');
  const tgz = path.join(outDir, 'binding.tar.gz');
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`下载 ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} —— 检查版本号与 ABI 映射`);
  fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));

  // 整包解压（Windows 自带 bsdtar 对成员过滤支持不稳），再取出绑定文件
  // 注意：tar 会把 "G:\..." 中的盘符冒号当作远程主机，必须用 cwd + 相对路径
  execFileSync('tar', ['-xzf', 'binding.tar.gz', '-C', '.'], { cwd: outDir });
  const built = path.join(outDir, 'build', 'Release', 'better_sqlite3.node');
  if (!fs.existsSync(built)) throw new Error('解压后未找到 build/Release/better_sqlite3.node');
  fs.renameSync(built, path.join(outDir, 'better_sqlite3.node'));
  fs.rmSync(path.join(outDir, 'build'), { recursive: true, force: true });
  fs.rmSync(tgz, { force: true });
  console.log(`完成: prebuilt/better_sqlite3.node（better-sqlite3 ${version} / Node ${nodeMajor} / ABI v${abi} / linux-x64）`);
}

main().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});
