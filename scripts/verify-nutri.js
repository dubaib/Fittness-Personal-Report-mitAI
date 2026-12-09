'use strict';
// nutri-mcp 连通性验证：健康检查 -> MCP 握手 -> 真实条码查询（Nutella）
const path = require('node:path');
const config = require('../server/config');
const nutri = require('../server/nutri');

async function main() {
  console.log(`nutri-mcp 地址: ${config.nutriUrl}`);
  const healthy = await nutri.health();
  console.log(`health: ${healthy ? 'OK' : 'FAIL'}`);
  if (!healthy) process.exit(1);

  console.log('\n[1] MCP 握手 + tools/list ...');
  const list = await nutri.callTool('searchProducts', { query: 'yogurt', pageSize: 2 }, 30000);
  console.log(`searchProducts("yogurt"): ${list.ok ? 'OK' : 'FAIL'}`);
  if (list.ok && list.data && Array.isArray(list.data.items)) {
    for (const it of list.data.items) {
      console.log(`  - ${it.name} (${it.barcode}) ${it.brand || ''}`);
    }
  }

  console.log('\n[2] 真实条码查询 Nutella (3017620422003) ...');
  const n = await nutri.callTool('getProductByBarcode', { barcode: '3017620422003' }, 30000);
  if (n.ok && n.data) {
    console.log(`  name: ${n.data.name}`);
    console.log(`  PASS`);
  } else {
    console.log(`  FAIL: ${n.error}`);
    process.exit(1);
  }

  console.log('\n[3] lookupFood（搜索+营养组合查询）...');
  const lk = await nutri.lookupFood('Nutella');
  if (lk.ok && lk.product) {
    console.log(`  ${lk.product.name}: ${lk.product.kcal100} kcal/100g, P${lk.product.protein100} F${lk.product.fat100} C${lk.product.carb100}`);
    console.log(`  PASS`);
  } else {
    console.log(`  FAIL: ${lk.error || 'no product'}`);
    process.exit(1);
  }
  console.log('\n全部验证通过 ✓');
}

main().catch((e) => {
  console.error('验证异常:', e.message);
  process.exit(1);
});
