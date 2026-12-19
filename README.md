# inventory-app — CGP Inventory（Stocky 替代）

CineGearPro 自研库存管理 app。核心是**全生命周期库存账本**：
webhook 实时层（自算 delta）→ 归因层（订单/退款匹配 + 后续 ShopifyQL 补全）→
每日 Shopify 当前库存快照层。完整计划见 [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md)。

完整项目交接、架构、功能边界、数据口径、部署排障和开发时间线见
[HANDOFF.md](HANDOFF.md)。人工验收步骤见 [TEST_PLAN.md](TEST_PLAN.md)。

## 架构（M0 + M1 + M2 调整已实现）

- [调仓操作](docs/ORDER-MOVES.md) — 订单改仓核对、旧套装组件补调、整单飞书通知和异常处理

- `src/order-evidence.js` 为 Stock & Dispatch 提供内部只读接口 `GET /internal/order-evidence/:id/:name`。两服务从同一集群 Secret 引用 `STOCK_EVIDENCE_KEY`，密钥不进入扩展。调用方先向 Shopify 确认订单身份和版本。只核对订单扣减、调仓和组件流水，不触发库存修改或重试。流水不完整时返回空证据，调用方不得将它解释为已确认扣减。

- `src/server.js` — Express 入口 + 调度器（webhook 5s / 归因 2min / ShopifyQL 5min / 快照每日）
- `src/auth-embedded.js` — App Bridge session token → token exchange（同 search-panel）
- `src/webhooks.js` — HMAC 验证 → 原始落库（幂等）→ 后台处理；订阅注册
- `src/ledger.js` — 账本写入（append-only）+ current_levels 基线
- `src/attribution.js` — 待归因流水 ↔ 订单/退款匹配
- `src/inventory-history.js` — ShopifyQL 调整历史同步；员工/App/原因/引用/库存状态归并
- `src/sales-history.js` — 商品真实销售/退货/采购入库分类、周期统计与补货基础指标
- `src/references.js` — Order / Transfer 编号、客户、状态与 Shopify Admin 链接解析及缓存
- `src/snapshot.js` — 每日全量拉取 Shopify 当前库存，刷新本地基准并保存趋势检查点
- `src/catalog.js` — 商品目录同步及 8 个 Shopify 库存状态基线
- `src/adjustments.js` — 调整单 Draft / 提交 / 幂等重试 / 归档 / 原因与员工映射 / CSV
- `src/adjustment-attachments.js` — 调整证据附件校验、Volume 文件存储与访问控制
- `src/adjustment-core.js` — 调整输入校验、Shopify reason 映射和 mutation input 纯逻辑
- `public/navigation.js` — App Bridge 兼容的 clean URL、浏览历史、前进/后退与旧 hash 路由迁移
- `migrations/` — 全部表结构（含 M2/M3 的调整/盘点/虚拟库存/BOM，先建好）

当前业务界面支持 Brand、Collection、Available 和最近库存修改时间筛选/排序；
商品详情提供 Shopify 前台/后台入口、英文库存状态和长期保存的分页历史；首页可查看
最近 3 天修改商品（每页 10 个），并进入系统状态页查看实时接收与数据同步。商品信息以 Barcode
为第一识别字段，Barcode、SKU、Brand 紧凑显示在标题下方；商品列表重点展示
Unavailable、Committed、Available、On hand、Incoming。全店每条修改事件均可展开查看
涉及商品、仓位和各库存状态变化，多商品事件也会列出完整明细。
所有主要页面和详情都使用可直接打开的独立路径（如 `/items/123`、`/history/456`）；
列表筛选、排序和页码会保存在 URL 中，浏览器与页面顶栏的前进/后退可恢复原访问顺序和列表状态。
旧版 `#/...` 链接打开后会自动迁移到对应的新路径。

「库存调整」支持 Stocky 风格的多商品 Draft：按 Barcode / SKU / 标题搜索、选择仓位和
Adjustment reason，并分别记录 Shopify 登录账号、实际记录员工和一个或多个经手员工。
每张新调整单使用 `ADJ-YYYYMM-xxxxx` 稳定编号；详细备注配合明确的 `− / +` 方向与数量预览
Before / Change / After，再经二次确认写入 Shopify。Draft 可保存图片、视频、PDF 和常用
办公文件作为证据（文件存储在 `DATA_DIR` 对应 Volume，元数据存储在 Postgres）。提交使用
持久幂等键和 `changeFromQuantity` 原值校验，网络结果未知时可安全重试，并支持状态筛选、
归档及 CSV 导出。

顶栏全局搜索与修改记录筛选可按人员、商品名称、Brand、Barcode、SKU、订单/调拨引用和
调整编号查询。库存 webhook 到达后会先立即显示为「库存信息补全中」；ShopifyQL 后续会
在同一账本行补齐真实 Activity、员工/App 和业务单据，不会等几分钟后才首次出现。
Webhook 处理完成后会事件触发检查已到达的正式记录并自动合并占位；即使占位已经临时归因为
sale/refund 也仍可清理，不需要固定轮询或手动触发同步。

商品详情的「销售历史」按最近 7 天、30 天、3 个月、半年、一年或全部记录统计，并区分
下单占用、真实出货、待出货、取消/释放、退货和采购入库。`Order fulfilled` 导致的
On hand 减少才算已出货销量；订单导致的 Available 减少算下单需求，同一订单的
「下单 − 已出货 − 已释放」用于推算待出货。退货取重新入库的订单事件，采购入库只取
`Purchase order received`；内部调拨、人工调整和 App 修正均不计入销量。周均销量、
预计可售天数和补货依据仍只使用真实净出货，同时保留下单需求、周期图表和关联订单/客户明细。

## 部署（Railway）

1. Dev Dashboard 建 app：embedded=true、managed install、Custom distribution → cinegearpro
   Scopes: `read_products, read_locations, write_inventory, read_orders, read_reports, read_fulfillments, read_inventory_transfers, read_inventory_shipments, read_inventory_shipments_received_items`
   如需读取 60 天以前的订单客户信息，再申请 `read_all_orders`。
2. Railway: 新项目 → Deploy from GitHub → 加 **Postgres** 插件 → 加 **Volume** 挂 `/data`
3. 环境变量：见 `.env.example`（`APP_URL` 填 Railway 域名；`DATABASE_URL` 由 Railway 注入）
4. Dev Dashboard 把 App URL 指向 Railway 域名 → 商店安装 → 从 Shopify 后台打开 app
5. 修改 scope 后重新授权/安装应用；再在「首页 → 维护工具」依次运行：**同步商品目录** → **重新注册实时接收**
6. 在维护工具运行一次「同步 Shopify 最近 180 天」
7. 之后账本自动记录；每 5 分钟补充完整归因，每日 03:00 UTC 刷新 Shopify 当前库存快照（`SNAPSHOT_HOUR` 可调）
8. 如需调整单通知，在 Lark 目标群添加「自定义机器人」，把 Webhook 填入 Railway `LARK_ADJUSTMENT_WEBHOOK_URL`；机器人开启签名校验时再填 `LARK_ADJUSTMENT_WEBHOOK_SECRET`。只有成功执行为 Applied 的调整单会发送，Draft 不发送。

首次 180 天历史回填会受 ShopifyQL 分钟配额限制并在后台断点续传；默认每次查询间隔
16 秒（`SHOPIFYQL_PACE_MS` 可调），启动和恢复时会先补最近记录，再按最多 7 天一批向前读取，
超过单次行数上限时自动拆分。进程部署或重启后会从数据库游标
自动续跑；已写入本地的记录长期保留，因此随着应用运行可查询超过 180 天的历史。
重复运行会按 Shopify 变更编号幂等合并，并清理同一变更的实时占位记录。
日常增量会回看最近 30 分钟，以容纳 ShopifyQL 报表相对 Webhook 的延迟。
首次同步以前的 Stocky 历史不会自动出现，需要通过后续的 Stocky CSV 导入补齐。
调整附件也依赖 `/data` Volume；没有持久 Volume 时，重新部署后附件文件会丢失。

## 本地开发

```bash
npm install
cp .env.example .env   # 填 API key/secret
npm run dev            # 需要本地 Postgres：DATABASE_URL=postgres://localhost/inventory
npm test               # 纯逻辑单元测试（无需数据库）
```

## M0 验收清单

- [ ] 初始同步完成（~9500 变体，首页显示数量）
- [ ] 维护工具列出的 Webhooks 全部注册成功
- [ ] 团队在 Stocky/POS 里的真实操作出现在修改记录（Created by 和引用单据正确）
- [ ] 连续 3 天快照正常完成，当前库存与 Shopify 一致
- [ ] /healthz 返回 ok 且 backlog 不增长
- [ ] 抽查商品的 Available / On hand / Committed / Incoming 与 Shopify 一致
- [ ] 商品修改记录中的 Activity / Created by / 各状态变化与 Shopify 一致

详细人工验收步骤见 [TEST_PLAN.md](TEST_PLAN.md)。

## 关键设计约定（改代码前必读）

- **账本 append-only**：只保存 Shopify、员工或 App 返回的真实数量变化；快照检查点不伪装成业务操作。
- **我们自己的写操作**（M2 调整等）成功后只即时确认 Available 并直写对应账本；
  On hand 等其他状态以 Shopify webhook / ShopifyQL 回传为准，避免并发回声造成重复推算。
- **webhook 只落库就返回 200**，一切处理在后台 tick（appproxy 教训）。
- **ShopifyQL 是审计主数据源**：webhook 负责低延迟触发；ShopifyQL 负责员工/App、原因、引用单据和多状态归因，并按外部 change ID 幂等去重。
- **Shopify 当前值优先**：每日刷新 8 个库存状态到 `current_levels` 并写趋势检查点，不生成本地推算告警、操作人或业务单据。
- **业务记录与技术账本分离**：UI 按一次修改事件合并显示并分页；底层逐状态账本继续
  append-only 保存，不作为日常操作界面暴露。
- inventory mutations 必须带幂等 key（2026-04 强制）：`shopify.js → idempotencyKey()`。
