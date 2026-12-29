# docs/specs 索引

本目录存放跨端契约与实施规格（规范）。过程证据与研究记录见 `docs/research/`，
设计/评审记录见 `docs/superpowers/specs/`，评审台账见 `docs/reviews/`。

本索引给出每份 spec 的一句话定位、状态与关联链接，供新任务先查后写。

## 实施规格

| Spec | 状态 | 一句话定位 |
| --- | --- | --- |
| `go-client-spec.md` | implemented（上游已合并并发布；skill 资产通道自 v0.5.0 起随 release 提供；release provenance 自 v0.5.1 起签发；TS collector 三入口 fail-closed 自 v0.6.0 起，包主体随 v0.7.0 删除、墓碑与 ccusage 门禁随 v0.7.1 删除，shadow 双跑已退役） | Go 客户端（`clients/go`）M0–M7 实施契约：契约层、上传、状态锁、21 源采集、原生定价、自更新发布通道；S1–S5 原生采集取代 ccusage。 |

## 设计记录（`docs/superpowers/specs/`）

| 设计 | 状态 | 一句话定位 |
| --- | --- | --- |
| `2026-11-03-native-usage-sources-design.md` | draft（实现已按后续 spec/记录落地） | 用 Go 原生实现取代 ccusage 的总体设计（G1–G2 判据、D6–D8 决策）。 |
| `2026-11-26-batch-a-correctness-design.md` | 已评审并实现（PR #34 等） | 批次 A：可诊断的 400、skill 换装自愈、已投递水位（A1–A3）。 |
| `2026-11-27-batch-b-d1-optimization-design.md` | 已实现并上线生产（PR #32/#40，2026-12-04 部署 chaosyn；C1 strict 读模式随 2026-12-05 的合并部署切换） | 批次 B/C/D：D1 读写优化（增量 totals、行值核对、自愈、边缘限流、outcomes/counts、deferral 等）。 |
| `2026-12-22-gateway-routing-attribution-design.md` | 已实现（PR #98 随 v0.8.0 发布，第 38 轮循环评审 P0–P3 清零，另经三轮 Windows CI 修复；阶段 2 的两条 go/no-go 实现前提（账本预算证人条件、sharedIds 撞号判据）由 PR #100 随 v0.9.0 收口、三轮循环评审 P0–P3 清零；CC Switch 装载路径由 fixture 库契约测试钉住，但真机 join 命中率与 `data_source` 分布仍是默认开启的前置条件（§「兼容与风险」未解除项）；阶段 1 只读检测已生效，阶段 2 改名需显式开——配置文件 `gatewayRouting: "on"` 或 `TOKENBOARD_ROUTING=on`，缺省关闭） | 网关路由归因：读 magpie / CC Switch 账本按 `response_id` 精确 join，把别名改名成真正应答的模型并重算价（L1–L287 判据、补记 1–16 条含登记不修项）。 |
| `2026-12-26-dsh-cost-pricing-design.md` | 已实现（PR-1 #102 服务端宽化随 `serverVersion` 0.6.0 部署 chaosyn；PR-2 #103 客户端逐事件目录计价随 v0.10.0 发布，whole-branch 三席评审 + fix wave + 复评 P0–P3 清零；PR-1b 存量标记回填随 `serverVersion` 0.6.2 落地——定时 runner 把 `usage_date <= 2026-12-28`、所属键有 token 记录、且行本身 `cost_usd = 0` 且 `unpriced = 0` 的 DSH 设备行，以及顶层 `source_split` 含 DSH、`report_date <= 2026-12-28` 且 `unpriced = 0` 的历史日报快照标成 `unpriced` 下界显示，只写标记不改设备行金额（摘要行由设备行重算，既有漂移会顺带修平）；界之后由未升级客户端写下的行、以及整轮扫尽后才上传的界内行都不在回填范围内，重开靠一次改代次标签的代码提交、无自动重入） | DSH 费用计价改造：服务端宽化 + 客户端逐事件目录计价 + 存量标记回填（PR-1b）。 |

## 相关索引

- `docs/research/README.md` — 过程证据与研究记录索引。
- 根目录 `AGENTS.md` — 仓库级执行指南与跨端协议不变量。
