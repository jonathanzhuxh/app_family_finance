# Family Finance

Z & S 双人家庭财务管理 PWA，接入 `/family/` 独立鉴权底座与 `jonathanzhuxh/meta_family` 无冲突分片账本（SQLite WASM 本地水合 + GitHub Actions 自动编译归档）。

## 核心能力

- **移动端极速记账**：支持支出、收入、跨币种转账与账户余额校准（`balance_update`），内置高频备注快捷标签。
- **7 类多币种账户与 SGD 折算净资产**：借记卡、信用卡、电子钱包、现金、投资、企业年金、股权激励，支持按 Z / S / 共同视角查看。
- **流水筛选与月/年收支报表**：按月份、类型、账户、分类、成员、关键词组合筛选，提供月度与年度收支趋势、分类占比与成员对比。
- **固定收支模板与月度预算**：一键入账月度固定收支，支持总预算 / 大类 / 分类多级预算预警。
- **标准备份导出**：一键导出标准 SQLite 数据库（`.sqlite`）、UTF-8 CSV 流水与完整 JSON 快照。

## 安全与同步架构

- 仅通过 `/family/session.js` 与 `/family/write-token.js` 验证身份，PAT 严格限定为 `meta_family` 单仓库权限。
- Z 与 S 分别写入各自按月 JSONL 分片（`finance/ledger/YYYY-MM.<Z|S>.jsonl`），移动端并发记账零冲突。
- Service Worker 仅缓存本应用静态壳子，严禁缓存 `/family/`、`/private/` 或任何密文/令牌端点。
