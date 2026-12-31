# docs/research 索引

本目录是过程证据与研究记录（按日期编号），不是规范。规范见 `docs/specs/` 与根目录 `AGENTS.md`；
更早的生产演练与验证记录在 `docs/reviews/`。本索引给出每份文档的一句话定位，避免在 20+ 份记录里翻找。

## 客户端迁移（S1–S5：parity、基准与翻转）

- `2026-11-03-native-vs-ccusage-baseline.md` — S1 冻结基线（仅 ccusage 侧）。
- `2026-11-03-baseline-artifacts/` — 上述基线的原始输出（30d/full/single JSON 与运行脚本）。
- `2026-11-05-claude-native-parity.md` — Claude Code 原生适配器 parity 与性能证据。
- `2026-11-08-codex-native-parity.md` — Codex 原生适配器 parity 与性能证据。
- `2026-11-09-copilot-native-parity.md` — copilot 原生适配器（S4b）parity。
- `2026-11-09-tools-native-parity.md` — 12 个工具适配器（S4a）原生 parity；R6 的扫描上限边界已于 2026-12-31 转为可观测剪枝（原行按约定不改，追加更新行）。
- `2026-11-10-native-vs-ccusage-benchmark.md` — native vs ccusage 性能对比（S5 收尾）。
- `2026-11-10-bench-artifacts/` — 基准原始输出与复现说明（见目录内 README）。
- `2026-11-10-s5-flip-coverage.md` — 翻转前的费用覆盖复核。
- `2026-11-10-s5-post-flip-dual-run.md` — 翻转后的真实数据双跑。
- `2026-11-10-s5-release-notes.md` — S5 发布说明：不再下载或执行 ccusage。
- `2026-11-13-s5-migration-diff-ledger.md` — S5 迁移差异台账（D7「客户端重传覆盖历史成本」的依据）。

## 增量采集与平台验证

- `2026-11-10-hot-cursor-incremental.md` — hook 热 cursor 增量验证（S5 未覆盖项）。
- `2026-11-11-hot-cursor-rewrite.md` — compaction / 整体重写下的热 cursor 验证。
- `2026-11-11-windows-linux-verification.md` — Windows / Linux 真机验证（自更新换入、调度）。
- `2026-11-12-codex-inventory-drift.md` — Codex 会话清单漂移不再导致整源失败。

## 审查台账

- `audit-2026-10-27-ledger.md` — 2026-10-27 全维度审查（A1–A21 落地记录）。
- `audit-2026-10-30-ledger.md` — 2026-10-30 三平台客户端审查台账。
- `audit-2026-12-14-ledger.md` — 2026-12-14 全维度审查（v0.5.0..7ab8287e）：P2 collector 源部署校验、P3 全清零与 rulings。

更晚的多轮复核（2026-11-19 起）以提交信息与各设计文档内的台账段落为准，不再单独立卷。

## D1 读写优化（issue #29）

- `2026-11-25-client-server-throttle-audit.md` — 客户端 ↔ 服务端交互节流评估（全场景）。
- `2026-11-25-d1-read-optimization-research.md` — 读量优化调研（含三期探针执行记录）。
- `2026-11-25-upgrade-robustness-idempotency-audit.md` — 升级发版、端到端幂等与链路鲁棒性评估（v2）。
- `2026-11-25-d1-write-probe/` — 写路径探针脚本（delta 正确性、索引删除、写探针）。
- `2026-11-25-optimization-final-plan.md` — 汇总定稿；§五 全部结案（C1 strict 2026-12-05 由本仓库翻转、三期与冷却/C5 同日收口），详见该节 2026-12-05 状态。

## 客户端形态调研

- `client-binary-zig-gui-research.md` — Client 独立 + 二进制交付 + 语言迁移 + GUI 调研终稿（Go 方案依据）。

## 维护约定

- 新记录按 `YYYY-MM-DD-<主题>.md` 命名，原始产物放同名 `-artifacts/` 目录。
- 结论被后续事实推翻时，在原处追加「**YYYY-MM-DD 更新**」并同步本索引，不重写历史。
