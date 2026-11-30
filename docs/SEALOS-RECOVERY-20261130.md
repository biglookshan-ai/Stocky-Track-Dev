# Stock Track 功能恢复 · 2026-11-30

用户无法续费 Railway，明确同意先恢复功能、旧历史暂不恢复，并单独批准 Shopify 正式入口发布。

- 正式后台：https://admin.shopify.com/store/cinegearpro/apps/stock-track-cgp
- 后端：https://stock-track-cgp-hyizeqfa.cloud.sealos.io
- 新加坡 namespace ns-hyizeqfa，Deployment/Service stock-track 和 stock-track-db。
- 独立 PostgreSQL16，自管容器（不是 Sealos 数据库面板中的托管实例），仅内网，2Gi PVC；附件和缓存1Gi PVC。
- 两个容器分别0.25核/512Mi，单副本。配置密钥由集群Secret管理，不入仓库。
- 私有镜像 ghcr.io/biglookshan-ai/stock-track-sealos:recovery-20261130。
- 构建排除 data/，不自动导入旧Stocky CSV，不重放旧调整；从Shopify重新读取当前商品库存。
- 132项现有测试通过，21项迁移通过，后台授权成功，23种Webhook注册成功；未人为执行实际库存调整。
- Railway原库卷仍保留，未删除；旧调整单、员工自定义名称、附件未恢复。新调整编号从新库重新开始，日期部分区分旧单。
- 初始数据库基线备份保存在当前聊天私密work/stock-track-recovery/baseline.dump。
- 仍需安排定期数据库及附件异地备份，当前PVC不能代替备份。旧历史恢复和180天历史补录不属于本次紧急功能恢复。

商品同步已完成：8,281款式，2026-11-30 09:38（北京时间）。手动调整表单和商品搜索通过；新库调整单0，未做真实库存写入测试。同步后本机备份 after-sync.dump 已保存。
