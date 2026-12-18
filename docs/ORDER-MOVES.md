# Stock Track 调仓操作

订单改履约仓后，Stock Track 等 ShopifyQL 同步，按 Shopify 库存调整组生成一份调仓记录。普通调整仍用原通知。调仓通知发到现有 Lark 库存群，历史详情页保留完整商品行、组件、两仓的 Available 变化、后续人工调整链接和发送状态。

## 员工操作

- 收到「已完成」后无需再扣。Shopify 自动处理订单行。旧套装的组件另列，组件不计入订单商品总件数。
- 收到「待核对」时，打开 View full record，先看两仓流水和已有调整编号。若请求结果不明，确认未生效后才补缺失的仓位。新建人工调整单时在备注中写完整 #CGP 订单号和原因，详情页就能关联记录。手工纠正不改原流水。
- 同单再次改仓、反向改仓、共享或嵌套组件、部分履约、组件库存有其他变化、缺原始扣减等情况需要核对。通知较长时详情页提供全量明细。

## 技术边界

- 只在指定正式店设置 STOCK_TRACK_ORDER_MOVES=enabled。首次启用记录 sync_state.order_moves_enabled 的 ts。禁止为补发通知删除该时间或重放生产事件。
- 每分钟查一次，等待改仓满三分钟、入库满 45 秒、库存历史同步游标超过事件一分钟且同步结束。检测依据是 fulfillment_location_changed 订单流水。组件调账前核对 Shopify 订单时间线、改仓的行 ID 和 SKU、数量、源仓与目标仓、各仓 Available 与 Committed 的对称变化。时间线与流水允许两秒取整误差。
- 支持 UK 到 CN 的单次改仓。只补 Bundles.app 下单时已从 UK 直接扣除、下单及现行配方一致的组件。核对未发货状态、原扣减、实际调仓套数和每套用量。KitBundle 赠品和配件作为真实行处理。自动调整仅限调仓后一小时内，CN 不足、仓位不匹配或发生其他变动时停止。对有记录的调仓在数据库内先抢占，创建一张包含两仓的单据，以同一个幂等键和各仓实时数量条件提交。核对 Shopify 回执后标记完成。
- 同步中断、应用进程重启、补调拒绝或结果不明不会自动重扣。双仓单禁用单仓撤销和手动重试。Lark 发送不明不重发，检查 order_moves.send_error、send_started_at 和 sent_at。关闭群机器人时暂停新任务。
- 本机验证用独立、空的 PostgreSQL 数据库 stock_move_test（端口 56352）。仅在独立实例目录设置 MOVE_TEST_SOCKET 运行 node --test test/*.test.js。测试替换 Shopify 写入和 Lark 发送。保留组内正常人工调整流程。

## 2026-12-18 发布

广州现役 Stock Track 使用原镜像与不可变 ConfigMap stock-track-order-moves-ede06aa87e 挂载八个版本文件。下次打镜像须包含这些文件并同步移除对应挂载，保留功能开关。回退前先确认是否有 applying 或结果不明的单据，避免旧版单仓界面重新提交。暂停可关闭 STOCK_TRACK_ORDER_MOVES，保留数据库和启用时间。备份、原部署版本号、文件校验清单在本机 Backups/stock-track/moves-20261218。正式数据库迁移只新增调仓表、关联列、索引和专用原因。生产写入和发布遵循 AGENTS.md。
