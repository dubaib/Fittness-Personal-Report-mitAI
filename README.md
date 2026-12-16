# 📸 拍照记录饮食 fit-app

> 拍一张照片，AI 帮你记下这一餐 —— 识别菜品与分量、查营养数据库、每晚生成专属回顾与建议，还能接住你智能手表里的运动与健康数据。

<p align="center">
  <img src="docs/screenshots/app-meals.png" width="32%" alt="今日摄入">
  &nbsp;
  <img src="docs/screenshots/app-metrics.png" width="32%" alt="运动与健康数值">
  &nbsp;
  <img src="docs/screenshots/chart-kcal.png" width="32%" alt="7日热量趋势图">
</p>

![Node](https://img.shields.io/badge/node-%E2%89%A520-green) ![License](https://img.shields.io/badge/license-MIT-blue) ![Backend](https://img.shields.io/badge/backend-Express%20%2B%20SQLite-orange) ![AI](https://img.shields.io/badge/AI-GLM--4.5V%20%2F%20GLM--4.6-purple) ![PRs](https://img.shields.io/badge/PRs-welcome-brightgreen)

一个**单人自部署**的饮食记录 Web 应用：手机浏览器拍照上传 → 视觉模型识别菜品与分量 → 营养数据库核对热量 → SQLite 归档 → 定时用 LLM 生成**日报 / 周报 / 晨间建议**推送到钉钉群，附带自绘的**趋势图**。全程数据自持，不依赖任何第三方 SaaS。

## ✨ 核心特性

- 📷 **拍照 / 相册双入口**：移动端一键唤起相机；上传前自动压缩到 ≤1920px JPEG（3Mbps 小水管服务器也流畅）
- 🤖 **GLM-4.5V 视觉识别**：逐项识别菜品、估计克数与热量，输出推断依据与置信度
- 🔍 **营养数据库核对**：中文搜索 [Open Food Facts](https://world.openfoodfacts.org/)（400 万+ 商品，免 Key），搜不到时用英文名二次匹配，仍无命中则回退视觉估计
- 🏷️ **条码快速通道**：摄像头实时扫码（BarcodeDetector）或手动输入条码直查数据库，预包装食品零误差
- ✏️ **关键词搜索录入**：三级数据源保证搜什么都有——内置 150+ 项中式常见食物营养表（酸梅汤、牛肉面、麻辣烫…）→ Open Food Facts → **GLM 智能估算兜底**（任意中文菜名都能出结果，标注确信度）；支持无照片纯手动记一餐
- ✏️ **分量修正 + 校准反哺**：改克数实时重算；系统会记住你对每类菜的修正习惯，后续识别自动按历史比例校准（越用越准）
- 🏃 **自定义健康指标**：步数、体重、体脂率、尿酸……指标类型完全自定义（名称+单位），每天手填，**当天没测自动沿用最近一次值**并标记"几天没测"
- 📝 **运动详情**：自由文本 + 运动截图上传，截图由视觉模型自动提取运动类型/时长/消耗
- 🌙 **每晚 AI 日报**（默认 22:30）：总览 → 问题与批评 → 明日建议，引用具体数字；**报告有连续性记忆**，衔接昨晚的批评与建议，不重复不矛盾
- ☀️ **晨间建议**（默认 7:00）：今日运动轮换建议、饮食注意事项、补测指标提醒
- 📊 **每周 AI 周报**（周日 22:30）：本周总览 → 趋势与批评 → 下周计划
- 📈 **趋势图推送**：7 日热量柱状图、体重/尿酸折线图，**零依赖纯 JS 绘制 PNG**（无 canvas 原生依赖），经 HMAC 签名 URL 嵌入钉钉卡片
- 🔔 **钉钉群机器人推送**：自定义关键词校验，LLM 失败自动兜底推送原始数据，永不失联
- 🩺 **医疗边界写进提示词**：只做生活习惯建议，不做诊断；尿酸等异常值提示就医
- 🔐 **隐私优先**：单访问口令 + 登录限速防爆破 + HttpOnly Cookie，照片鉴权访问，图表签名 URL，数据全部存你自己的服务器
- 🔑 **API 令牌系统**：可为每个外部 AI 助手签发独立命名令牌（read / read_write 两种 scope、独立吊销、服务端只存哈希、明文只显示一次）
- 📈 **App 内历史趋势页**：任意指标近 7 天折线/柱状 + 任意日期的饮食回看
- 🤝 **Muse 协作接口**：`GET /api/muse` 自描述清单——任何外部 AI 助手用口令即可读数据、录餐（可自带营养分析走 `source=muse` 零服务端费用，也可走三级解析）、进行数据接地对话、**发布周计划帖到网站置顶展示**，支持"多 AI 共同监管"

## 🧭 工作原理

```
手机/浏览器（拍照，客户端压缩 ≤1920px JPEG 0.85）
        │  POST /api/analyze
        ▼
┌─────────────────────────────┐
│  fit-app (Express + SQLite)  │
│                             │
│  vision.js ──── GLM-4.5V ───┼── 识别菜品/分量/宏量估计（bigmodel API）
│  nutri.js  ──── nutri-mcp ──┼── searchProducts + analyzeNutrition
│  db.js     ──── SQLite ─────┼── meals / meal_items / metric_defs / metric_values
│  report.js ──── GLM-4.6 ────┼── 日报 / 周报 / 晨间建议
│  chart.js ───── 纯 JS PNG ──┼── 趋势图（零依赖，HMAC 签名 URL）
│  scheduler.js ─ node-cron ──┼── 7:00 晨间 / 22:30 日报 / 周日 22:30 周报
│  push.js   ──── 钉钉 Webhook┼── 推送送达
└─────────────────────────────┘
```

## 🚀 快速开始

### 0. 准备

- Node.js ≥ 20
- 一个 [bigmodel（智谱开放平台）](https://open.bigmodel.cn) API Key（GLM-4.5V 做识别、GLM-4.6 做报告）
- 钉钉群里的一个自定义机器人 Webhook（可选，用于定时推送；关键词安全设置任意，消息会自动补齐）

### 1. 启动营养数据服务（nutri-mcp）

```bash
git clone https://github.com/charliezstong/nutri-mcp.git
cd nutri-mcp
git apply /path/to/fit-app/patches/nutri-mcp-http-transport.patch   # 让 HTTP 模式真正可用（上游原版 /mcp 是占位桩）
cd packages/core
npm install
npm run build
TRANSPORT=http HTTP_PORT=24160 node dist/index.js
# 验证: curl http://127.0.0.1:24160/health
```

> 也可以不打补丁直接用 stdio 模式接入你的 MCP 客户端；但 fit-app 的 HTTP 调用方式依赖此补丁。

### 2. 启动 fit-app

```bash
git clone https://github.com/<you>/fit-app.git
cd fit-app
npm install
cp .env.example .env      # 填入 GLM_API_KEY、ACCESS_TOKEN（访问口令）、DING_WEBHOOK
npm start                 # http://localhost:3010
```

打开 `http://localhost:3010`，输入访问口令即可使用。手机与服务器同一局域网时直接访问 `http://<服务器IP>:3010`；记得"添加到主屏幕"，就是一个伪 App。

### 3. 验证

```bash
npm run check          # 语法检查（改代码后必跑）
npm run verify:nutri   # nutri-mcp 连通 + 真实条码查询
npm run test:e2e       # 全链路 47 项断言（鉴权/识别/入库/指标/图表）
npm run test:glm       # 真实视觉识别单测（花几厘钱）
npm run test:push      # 推送通道测试
```

## ☁️ 部署到云服务器

单机 1 核 1G 都够用（实测 2核2G/3Mbps 上运行良好）。要点：

```bash
# 1) 本地打白名单包（不含 node_modules / 数据 / 密钥）
npm run check && node scripts/test-e2e.js
tar -czf deploy.tar.gz package.json package-lock.json .env .env.example server public scripts

# 2) 服务器上（Linux x64）
tar -xzf deploy.tar.gz && npm install --ignore-scripts
npm run fetch:prebuilt -- 22            # 下载 Linux 预编译绑定（better-sqlite3 免编译，走 npmmirror 镜像）
cp prebuilt/better_sqlite3.node node_modules/better-sqlite3/build/Release/
node server/index.js                    # 或用 systemd 托管（Restart=always）
```

- `.env` 里把 `PUBLIC_BASE_URL` 改成你的公网地址（趋势图卡片需要）
- 建议两个 systemd 服务：`fit-app`（对公网开放端口）+ `nutri-mcp`（绑 127.0.0.1，仅内部调用）
- 备份：SQLite 是单文件，加照片目录一起 cron 打包即可

## ⚙️ 配置项（.env）

| 变量 | 说明 | 默认 |
| :--- | :--- | :--- |
| `PORT` | 服务端口 | `3010` |
| `ACCESS_TOKEN` | 访问口令（公网部署必须设置） | — |
| `NUTRI_URL` | nutri-mcp 地址 | `http://127.0.0.1:24160` |
| `GLM_API_KEY` | bigmodel API Key | — |
| `GLM_VISION_MODEL` / `GLM_TEXT_MODEL` | 视觉 / 文本模型 | `glm-4.5v` / `glm-4.6` |
| `VISION_PROVIDER` | `auto`（有 Key 用 GLM）/ `glm` / `mock` | `auto` |
| `DING_WEBHOOK` / `DING_KEYWORDS` | 钉钉机器人 Webhook / 关键词 | — / `日报,周报` |
| `REPORT_CRON_MORNING` / `REPORT_CRON_DAILY` / `REPORT_CRON_WEEKLY` | 晨间 / 日报 / 周报 cron | `0 7 * * *` / `30 22 * * *` / `30 22 * * 0` |
| `REPORT_ENABLED` | 定时报告开关 | `true` |
| `PUBLIC_BASE_URL` | 趋势图签名 URL 基地址 | `http://localhost:3010` |
| `DAILY_KCAL_TARGET` | 每日热量目标 | `2000` |

## 🗂 项目结构

```
server/
  index.js     Express 启动、静态资源、定时任务挂载
  config.js    .env 解析（零依赖）
  db.js        SQLite（WAL）：meals / meal_items / metric_defs / metric_values / daily_notes
  auth.js      单用户口令（HttpOnly Cookie + Bearer，timingSafeEqual）
  vision.js    GLM-4.5V 适配：菜品识别 + 运动截图提取 + mock
  nutri.js     MCP 客户端（Streamable HTTP，断线自动重握手）
  chart.js     零依赖 PNG 图表引擎（CRC32 + 5x7 位图字体 + 柱状/折线）
  report.js    日报 / 周报 / 晨间建议（数据拼装 + prompt + 失败兜底）
  scheduler.js node-cron 定时任务
  push.js      钉钉推送（markdown + link 卡片，关键词兜底）
public/        移动优先单页（拍照压缩 / 识别修正 / 今日视图 / 健康打卡）
scripts/       check-syntax / verify-nutri / test-e2e / test-glm / test-push / fetch-prebuilt / png-crop
patches/       nutri-mcp HTTP 传输补丁（Streamable HTTP，无状态 JSON 模式）
docs/          截图
```

## 🧩 技术亮点

- **零依赖 PNG 图表引擎**：手写 CRC32 + PNG 编码器 + 5×7 位图字体 + Bresenham 绘线，服务器上不装任何原生图像库
- **nutri-mcp HTTP 补丁**：上游 HTTP 模式的 `/mcp` 是占位桩，本仓库用 MCP SDK 的 `StreamableHTTPServerTransport` 实现了真正的无状态 JSON 模式；并采用**每请求独立 transport+server** 的官方模式（共享单实例在并发请求下会进入坏状态，实测复现过），详见 `patches/`
- **视觉估计反推每 100g 基准**：AI 估计的整份热量/宏量在入库时反推为每 100g 值，使分量修正可全链路正确缩放
- **数值一致性**：营养合计一律由服务端重算，不信任前端；任何非有限数归零，杜绝 NaN 污染
- **可测试性**：47 项 e2e 断言覆盖鉴权/上传/识别/入库/修正/指标/沿用/图表/权限，支持 mock 模式零成本回归

## 🔐 隐私与安全

- 全站单口令鉴权；照片仅鉴权后可访问，图表 URL 需 HMAC 签名
- 所有 Key 走 `.env`（不入库不入 git）
- 数据（SQLite + 照片）完全自持，不经过任何第三方图床
- LLM 输出渲染前统一 HTML 转义，防注入

## 🗺 路线图

- [x] 拍照识别 + 数据库核对 + 分量修正
- [x] 自定义健康指标 + 每日打卡 + 沿用规则
- [x] AI 日报 / 周报 / 晨间建议 + 钉钉推送
- [x] 趋势图卡片（纯后端绘制）
- [x] App 内历史趋势页
- [x] 修正习惯校准（越用越准）
- [x] 报告连续性记忆
- [ ] PWA Service Worker（离线查看历史）
- [ ] USDA FoodData 食材分解（家常菜宏量营养素更准）
- [ ] 米家体脂秤 CSV 导入
- [ ] 可选多用户（家庭模式）

## ⚠️ 免责声明

本项目所有热量与营养数据由 AI 视觉估算（误差 ±20–30%）或来自公开营养数据库，所有"建议"均为一般性生活习惯参考，**不构成任何医疗诊断或治疗方案**。如有健康问题（如高尿酸、高血压等），请遵医嘱。

## 🙏 致谢

- [nutri-mcp](https://github.com/charliezstong/nutri-mcp)（MIT）—— 营养数据 MCP 服务
- [Open Food Facts](https://world.openfoodfacts.org/) —— 开放营养数据库
- [bigmodel / 智谱开放平台](https://open.bigmodel.cn) —— GLM-4.5V / GLM-4.6

## License

[MIT](LICENSE)
