# 本地网关路由归因（magpie / CC Switch）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Go 采集端按 `message.id` / `request_id` 精确 join 本地路由网关账本，在定价前把被映射的模型名改为真实上游模型，并用 TokenBoard 自己的目录重算费用与 `unpriced` 标记；服务端协议与 D1 schema 零改动。

**Architecture:** 前置修复先把全量链与 hook 链的 `-fast`/别名规整统一（含旧游标 pending 快照迁移），再建 `clients/go/internal/collect/routing` 包，分两阶段落地：阶段 1 只读检测与诊断（旁挂、不改数据），阶段 2 在解析层 dedupe 之后按 dedupe 类做轮级定案，经 `routing.json` 在 pre-upload 一次原子写持久化 `deliveredByEndpoint`/`decisionsByEndpoint`/`sharedIds`/`ledgerState`，并以 `routing.enabled` 的机器全局 `frozenThrough` 与保键动作守住「已交付 `(usageDate, model)` 键不得消失」。

**Tech Stack:** Go 1.27（`clients/go`，内嵌 modernc SQLite + 既有 `collect/sqlite` 接缝）、Node 22+（`skills/tokenboard/scripts`）、现有 `nativepricing` 目录与 `contract` 金样本体系；不新增第三方依赖。

**Spec:** `docs/superpowers/specs/2026-12-22-gateway-routing-attribution-design.md`（已提交 `f004d3bf`；本计划逐任务引用其行号与原文口径，执行时以 spec 为准）。

## Global Constraints

- 默认 `TOKENBOARD_ROUTING=off`（只停产生新改名，已有决定照常复现、已交付键照常记）；`TOKENBOARD_ROUTING_DIAGNOSTICS=on`（默认）；未知/大小写错值按安全默认并打一行 stderr warning；`TOKENBOARD_ROUTING_DECISIONS_MAX` 默认 500,000；`TOKENBOARD_COLLECTOR_LOCK_TOKEN` 与盘上 `collector-run.lock` 的 `Owner.Token` 比对。
- 价格一律取自 TokenBoard 自己的 `nativepricing` 目录（本轮 prepared 目录），**不采用网关自报成本**；两侧都命中且比较字段全等才 `noop-same-price`，任一侧 miss 或命中不同行即改名，`group/`/`auto/` 前缀优先改名计 `group-name`。
- 不变量：**已交付过的 `(usageDate, model)` 键不得从负载里消失**；`orphan-skipped` 是无安全候选时的唯一例外，诊断可见。
- 隐私：不读/不记/不上传 magpie 的 `host`、`providerAccount`、`client_ip`、`err`、`session`/`native_session`、`rid`、凭据文件与 `usage-others/`，不读 CC Switch 的 `error_message`/`total_cost_usd`/`config`/`providers`；落盘诊断 `routing-diagnostics.json` 只含白名单字段（计数、日期、endpoint 分区键、状态枚举与状态布尔、已过名字校验的 top 20 模型名），错误文本剥路径只留类别枚举；`agent` 分布、`top-unpriced` 完整名单、配置根候选枚举名、阶段 1 `ids` 只进终端。终端与诊断均不出现 `session id`、`message id`、绝对路径。
- 状态位置 `<stateDir>/routing.json`、`routing.enabled`、`routing-diagnostics.json`，走 `state.ResolveDir` + `EnsurePrivateDir`，文件 0600；不新增锁文件，跨进程靠既有 `collector-run.lock`。
- 不新增 usage 来源，不改服务端协议/D1 schema；与 ccusage 的 parity 要求新增 `Options`/`ParseInput` 字段默认 nil 时输出逐字节不变；白天只跑定向 Go 单包测试，不全量重跑。
- 交流用简体中文；改代码前说明修改文件与意图；禁静默降级、mock 成功、吞错继续；测试先红后绿；每个任务完成后两路独立只读评审（subagent 分面 + codex headless `< /dev/null -c project_doc_max_bytes=0`）P0–P2 清零并复评。

## Review Focus

以下五类 spec 隐含但单任务测试最容易漏的输入/失败模式，各由对应任务的测试钉住：

1. **环与键空间分叉**：`routing` 不得 import `adapters/claude`，且 `displayOf` 的 `-fast`/别名规整必须与全量链同源；两链身份串（含无行内 `sessionId` 的行、非 `msg_` 前缀、毫秒时间戳）必须一致 → Task 1 的 `TestDisplayNameSharedBetweenChains`、Task 2 的 `TestExactIdentityMatchesDedupeExactKey` 与 Task 11 的全量/hook parity 验收（断言具体目标名）。
2. **状态损坏与双计方向**：`routing.enabled`/`routing.json` 缺失、解析不出、桶一半丢失、跨表不一致各自的分流（首次启用 / 等同首次启用 / 重建 / `state-lost` / `state-unreadable`）与「先主表后标记」写序 → Task 9 的 `TestStateLossAndRecoveryMatrix`。
3. **保键动作压过预算闸门**：`state-full` 与 `ledger-budget` 下 `pinned`/`pinned-orphan`/类内冲突统一/回填照常（含 `pinned` 可越过上限），而新改名与新 no-op 停止 → Task 10 的 `TestKeyPreservationUnderStateFullAndLedgerBudget`。
4. **写失败与并发让位边界**：主表写失败只让 claude-code 单源让位（退出 75、不提交 hook 游标、不 ack、不进 `upload-backoff`），标记写失败不让位，暂停分支根本到不了写点，`TOKENBOARD_COLLECTOR_LOCK_HELD=1` 无有效 token 时 claude-code 根本不跑 → Task 10 的 `TestWriteFailureAndLockTokenYield` 与 Task 11 的 `TestLockTokenGateSkipsClaudeProvider`。
5. **隐私与跨端一致**：账本字段白名单、错误文本剥路径、诊断 top 20 截断、CC Switch 属主校验与两条 SQLite 路径（内嵌 / `TOKENBOARD_SQLITE_BIN`）在脏 WAL 下同结果 → Task 3 的 `TestLedgerPrivacyAndOwnerGuard`、Task 4 的 `TestCCSwitchEmbeddedAndExternalSQLiteParity`。

---

## File Structure

| 文件 | 职责 |
| --- | --- |
| `clients/go/internal/collect/claudedisplay`（新） | 共享 `-fast` 后缀 + `resolveModelName` 展示名规整；被 `adapters/claude` 与 `sessionfile` 共同调用，消除两链分叉与 import 环 |
| `clients/go/internal/collect/routing/identity.go`（新） | 精确身份串、Anthropic `msg_` 判定、模型名校验（≤160、可打印） |
| `clients/go/internal/collect/routing/ledger_magpie.go`（新） | magpie 分卷/活动文件只读流、字段白名单、轮转空窗/半行、过滤、`ledgerState` 行起点与前缀哈希 |
| `clients/go/internal/collect/routing/ledger_ccswitch.go`（新） | CC Switch SQLite 只读（走 `collect/sqlite`）、属主守卫、`PRAGMA table_info` 按列降级、列白名单、窗口查询 |
| `clients/go/internal/collect/routing/catalogue.go`（新） | 同价比较（prepared 目录行逐字段）、目标选择、链式网关冲突、三值 no-op 判定 |
| `clients/go/internal/collect/routing/diagnostics.go`（新） | 计数器全集、白名单落盘、merge-on-write、7 天分桶、60s hook 节流、剥路径 |
| `clients/go/internal/collect/routing/state.go`（新） | `routing.json` / `routing.enabled` 读写、endpoint 桶物化、`state-lost`/`state-unreadable`/下界重建、merge-on-write、原子 rename |
| `clients/go/internal/collect/routing/resolve.go`（新） | `ResolveRound`、`Class`/`Resolved`、轮级定案步骤 1–3、保键动作、开关四形态、预算闸门 |
| `clients/go/internal/collect/routing/detect.go`（新） | 阶段 1 只读假想 join 与计数、终端输出、`routing-status` 入口 |
| `clients/go/internal/collect/adapters/claude/*` | `Entry` 加 `DisplayOverride`；`Dedupe` 记录成员身份集；`Collect` 注入 `ResolveRound` 并重算 `Cost`/`MissingPricing` |
| `clients/go/internal/collect/sessionfile/*`、`sessioncursor/hook.go` | `metricRow` 加身份字段；`ParseInput.PathSessionID`；两段式增量入口、推迟游标提交 |
| `clients/go/internal/collect/collect.go`、`providers/claudecode/native.go`、`cli/cli.go` | `Options.EndpointOrigin`/`HomeDir`/`RoutingCommit` 透传；pre-upload 一次原子写；让位剔除；`routing-status` 子命令 |
| `skills/tokenboard/scripts/status.mjs`、`preview_goldens_test.go` | 白名单读诊断、停用与重建提示；sealed env 与临时家目录注入 |

---

## Task 1: 前置修复——展示名规整两层同源与旧游标 pending 迁移

**Files:**
- Create: `clients/go/internal/collect/claudedisplay/display.go`, `clients/go/internal/collect/claudedisplay/display_test.go`
- Modify: `clients/go/internal/collect/adapters/claude/report.go:57-79`, `clients/go/internal/collect/sessionfile/parser.go:37-48,355-381`, `clients/go/internal/collect/sessioncursor/hook.go:459`
- Test: `clients/go/internal/collect/claudedisplay/display_test.go`, `clients/go/internal/collect/adapters/claude/collect_test.go`, `clients/go/internal/collect/sessioncursor/hook_test.go`

**Interfaces:**
- Consumes: `nativepricing.ResolveModelNameWithSuffix`, `nativepricing.ModelAliases`, `claude.speedFast`/`fastSuffix`
- Produces: `claudedisplay.DisplayName(model string, fast bool) (string, bool)`（空模型/`<synthetic>` 返回 `("", false)`；advisor 由调用方先处理）；`claudedisplay.RawDisplayName(model string, fast bool) string`（不做 synthetic 过滤，供 `displayOf` 用）

- [ ] **Step 1: Write the failing test**

```go
func TestDisplayNameSharedBetweenChains(t *testing.T) {
    t.Setenv("CCUSAGE_MODEL_ALIASES", "claude-fable-5=alias-fable")
    // fast + alias: both chains produce alias-fable-fast
    got, ok := claudedisplay.DisplayName("claude-fable-5", true)
    if !ok || got != "alias-fable-fast" { t.Fatalf("got %q, %v", got, ok) }
    if _, ok := claudedisplay.DisplayName("<synthetic>", false); ok { t.Fatal("synthetic must be dropped") }
    if _, ok := claudedisplay.DisplayName("", false); ok { t.Fatal("empty model must be dropped") }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/claudedisplay/... -count=1`
Expected: FAIL（包不存在）

- [ ] **Step 3: Implement `claudedisplay` and wire both chains**

把 `adapters/claude/report.go:57-79` 的 `-fast` 后缀 + `resolveModelName` 抽进 `claudedisplay`；`displayModel` 保留 advisor 分支后委托它。`sessionfile.readClaudeMetric` 提取 `usage.speed` 并在输出 `metricRow.model` 前走同一函数；`sessioncursor` 的 pending 快照恢复路径按 `DisplayName` 归一已落盘旧裸名（或清空并记录诊断计数），并加前置修复前游标夹具的回归用例（spec L252）。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/claudedisplay/... ./internal/collect/adapters/claude/... ./internal/collect/sessionfile/... ./internal/collect/sessioncursor/... -race -count=1 && go test ./internal/cli -run TestPreviewGoldensMatchFixtures -count=1`
Expected: PASS（金样本逐字节不变）

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/claudedisplay clients/go/internal/collect/adapters/claude clients/go/internal/collect/sessionfile clients/go/internal/collect/sessioncursor
git commit -m "fix(collect): unify model display normalization across full and hook chains"
```

---

## Task 2: routing 包基础——身份串、名字校验、msg_ 判定与同价判据

**Files:**
- Create: `clients/go/internal/collect/routing/identity.go`, `clients/go/internal/collect/routing/catalogue.go`, `clients/go/internal/collect/routing/identity_test.go`, `clients/go/internal/collect/routing/catalogue_test.go`
- Test: `clients/go/internal/collect/routing/identity_test.go`, `clients/go/internal/collect/routing/catalogue_test.go`

**Interfaces:**
- Consumes: `nativepricing.Corpus.FindAt`, `nativepricing.CorpusModel`, `clients/go/internal/collect/adapters/claude` 的 `exactKey` 口径（spec L155）
- Produces: `routing.ExactIdentity(messageID, requestID, sessionID string, timestampMs int64) string`; `routing.IsAnthropicMessageID(string) bool`; `routing.ValidModelName(name string) (trimmed string, ok bool)`（返回可直接落盘/入快照的 trim 名，spec L96/L98）; `routing.IsGroupName(name string) bool`（`group/`、`auto/` 为包内常量，不导出可变切片）; `routing.SamePrice(corpus *nativepricing.Corpus, lhs, rhs string, atMillis int64, fast bool) (same bool, lhsHit, rhsHit bool)`; `routing.PickTarget(corpus *nativepricing.Corpus, model, served string, atMillis int64) (target string, priced bool)`（Task 6 接线时须只接受已校验的 trim 名）

- [ ] **Step 1: Write the failing test**

```go
func TestExactIdentityMatchesDedupeExactKey(t *testing.T) {
    // 有 requestId、无 requestId + msg_、无 requestId + 非 msg_ 加时间戳、空 messageID
    if got := routing.ExactIdentity("msg_1", "req_1", "sess", 0); got != "msg_1\x00req_1" { t.Fatal(got) }
    if got := routing.ExactIdentity("msg_1", "", "sess", 123); got != "msg_1\x00sess" { t.Fatal(got) }
    if got := routing.ExactIdentity("other", "", "sess", 123); got != "other\x00sess\x00123" { t.Fatal(got) }
}
func TestSamePriceTrivalent(t *testing.T) {
    // 两侧都命中且比较字段全等 -> (true, true, true)
    // 任一侧 miss（含两侧都 miss）或不同行/字段不等 -> same=false
    // 比较字段含 Above 四档、LongContextThreshold、仅 fast 时 FastMultiplier；
    // 不含 FlexMultiplier/ExactOnly/Source/CacheReadExplicit/CacheCreateExplicit
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/routing/... -count=1`
Expected: FAIL（函数未定义）

- [ ] **Step 3: Implement identity and catalogue helpers**

按 spec L87（独立 `msg_` 判定 + 与 `adapters/claude/dedupe.go:294` 的等价性测试）、L92（判价目录作用域与字段比较集）、L94（目标选择）、L96（前缀常量）、L98（≤160、无非可打印字符）实现；`routing` 不 import `adapters/claude`。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/routing/... -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/routing
git commit -m "feat(routing): add exact identity, name validation and catalogue same-price helpers"
```

---

## Task 3: 阶段 1——magpie 账本只读加载与诊断计数

**Files:**
- Create: `clients/go/internal/collect/routing/ledger_magpie.go`, `clients/go/internal/collect/routing/ledger_magpie_test.go`, `clients/go/internal/collect/routing/diagnostics.go`, `clients/go/internal/collect/routing/diagnostics_test.go`
- Test: `clients/go/internal/collect/routing/ledger_magpie_test.go`, `clients/go/internal/collect/routing/diagnostics_test.go`

**Interfaces:**
- Consumes: spec L79–L98 的字段白名单与过滤规则、spec L195 的计数器全集
- Produces: `routing.LoadOptions{HomeDir, Env func(string)string, EndpointOrigin, StateDir, Since, Until, Now time.Time, LedgerBudget time.Duration}`；`routing.Presence`（`absent`/`unreadable`/`ok`）；`routing.MagpieIndex{ByResponseID map[string][]MagpieCandidate, State LedgerState, RootName string, Presence Presence}`; `routing.LoadMagpie(opts LoadOptions) (MagpieIndex, error)`; `routing.Diagnostics` 与 `routing.WriteDiagnostics(stateDir, endpoint string, d Diagnostics, hook bool, now time.Time) error`

- [ ] **Step 1: Write the failing test**

构造夹具：gz 分卷 + 轮转空窗 + 半行 + `via`/`reported`/`status=0`/`status=4xx`/非 `msg_` id + 别名 `agent` + 超长模型名 + 歧义 `response_id` + `req` 缺失；断言候选集与 `name-invalid`/`ambiguous`/`req-missing`/`ledger-absent`/`ledger-unreadable` 计数，并断言 `host`/`providerAccount`/`client_ip`/`err` 的值均不出现在返回值与诊断 JSON 中。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/routing/... -run 'TestMagpie|TestDiagnostics' -count=1`
Expected: FAIL（函数未定义）

- [ ] **Step 3: Implement magpie loader and diagnostics writer**

按 spec L81–L90 实现候选目录探测（POSIX `$XDG_CONFIG_HOME/magpie` 或 `~/.config/magpie`；Windows `%APPDATA%`/`%LOCALAPPDATA%`/`%USERPROFILE%\.config\magpie` 存在性探测，枚举名只进终端）、按编号合并分卷（明文优先于 `.gz`）、半行丢弃、`t`/`agent`/`provider`/`req`/`model`/`served`/`response_id`/`source`/`via`/四桶/`status` 白名单读取、过滤与歧义判定；诊断实现白名单落盘、merge-on-write、7 天 endpoint+日期分桶、hook 60s 节流与 <60s 新类别放行、错误文本剥路径留 `not-found`/`permission`/`parse`/`schema-old`/`busy` 枚举、top 20 模型名写侧截断；写失败只 stderr 一行。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/routing/... -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/routing
git commit -m "feat(routing): add read-only magpie ledger loader and whitelisted diagnostics"
```

---

## Task 4: 阶段 1——CC Switch 账本只读加载与双 SQLite 路径一致性

**Files:**
- Create: `clients/go/internal/collect/routing/ledger_ccswitch.go`, `clients/go/internal/collect/routing/ledger_ccswitch_test.go`
- Test: `clients/go/internal/collect/routing/ledger_ccswitch_test.go`

**Interfaces:**
- Consumes: `clients/go/internal/collect/sqlite.QueryJSONRows`、`LookupFromString`、spec L100–L115
- Produces: `routing.CCSwitchIndex{ByRequestID map[string]string, Rows int, Presence Presence}`; `routing.LoadCCSwitch(opts LoadOptions) (CCSwitchIndex, error)`

- [ ] **Step 1: Write the failing test**

用 `schema.rs:259-292` 等价的 fixture 库覆盖：`data_source` 白名单 `proxy`、`provider_id='_session'` 排除、3xx 参与 join、四桶全零排除、`:collision:`/`scoped-skipped`/`semantics-mismatch`、缺列降级（`data_source`→`'proxy'`；缺 `provider_id`/`status_code`/`input_token_semantics` 跳过条件并计 `columns-missing`；缺 `request_id`/`model` 判不可用；缺 `request_model` 按 `model`）、`LIMIT 50,000` 截断计 `ledger-truncated`、属主/权限不符计 `ledger-owner-mismatch` 且不打开库；`error_message` 与 `provider_id` 哨兵不出现在任何输出；内嵌现代驱动与 `TOKENBOARD_SQLITE_BIN` 在「脏 -wal 无 -shm」夹具下同结果。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/routing/... -run TestCCSwitch -count=1`
Expected: FAIL（函数未定义）

- [ ] **Step 3: Implement CC Switch loader**

按 spec L102–L115 实现属主 uid/权限守卫（`Stat` 后断言，不满足直接 `unreadable`）、默认路径 + `app_paths.json` 的 `app_config_dir_override` 探测、走 `collect/sqlite` 只读查询、`PRAGMA table_info(proxy_request_logs)` 按列降级、显式列白名单（绝不 `SELECT *`）、`request_id = "session:" + message_id` 规范串与窗口过滤、`created_at` Unix 秒、每轮重建索引不做水位。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/routing/... -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/routing
git commit -m "feat(routing): add read-only CC Switch SQLite ledger loader"
```

---

## Task 5: 阶段 1——假想 join、计数器全集、`routing-status` 与诊断挂载

**Files:**
- Create: `clients/go/internal/collect/routing/detect.go`, `clients/go/internal/collect/routing/detect_test.go`
- Modify: `clients/go/internal/cli/cli.go`（新增 `routing-status` 子命令与 sync 末尾低频挂载）, `skills/tokenboard/scripts/status.mjs`, `skills/tokenboard/scripts/status.test.mjs`
- Test: `clients/go/internal/collect/routing/detect_test.go`, `skills/tokenboard/scripts/status.test.mjs`

**Interfaces:**
- Consumes: Task 3/4 的 `LoadMagpie`/`LoadCCSwitch` 与 `Diagnostics`
- Produces: `routing.DetectOptions{LoadOptions, DetectTerminal bool}`；`routing.Detect(ctx, opts DetectOptions) (Diagnostics, DetectTerminal, error)`（只读，不改上传数据，任何账本错误只落诊断）；`tokenboard routing-status` 只打印不落盘

- [ ] **Step 1: Write the failing test**

覆盖：阶段 1 示例行计数器全集与单位、三态 `absent`/`unreadable`/`ok`（含 `enable_logging=0` 时 `proxy-rows=0`）、`conflict`/`target-choice-price-delta`/`group-name`/`req-missing`/`name-invalid`/`semantics-mismatch`/`collision-skipped`/`scoped-skipped`/`ledger-truncated`、注入账本读失败仍成功、`preview` stdout 与金样本不变；`status.mjs` 增「诊断文件不存在→未检测不创建目录」与「含带路径自由文本→输出不出现该路径」。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/routing/... -run TestDetect -count=1 && node --test skills/tokenboard/scripts/status.test.mjs`
Expected: FAIL（函数未定义）

- [ ] **Step 3: Implement detection, CLI wiring and status reader**

按 spec L51–L71、L195、L238–L242 实现；阶段 1 与阶段 2 共用同一组计数器常量与同一个判价函数；`preview` stdout 与快照零改动；计划同步每日一次旁挂，hook 路径不挂；`status.mjs` 白名单读诊断并显式打印「改名已因状态触顶停止」与「下界是重建的」。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/routing/... -race -count=1 && go test ./internal/cli -run TestPreviewGoldensMatchFixtures -count=1 && node --test skills/tokenboard/scripts/status.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/routing clients/go/internal/cli/cli.go skills/tokenboard/scripts/status.mjs skills/tokenboard/scripts/status.test.mjs
git commit -m "feat(routing): add phase 1 detection, diagnostics and routing-status"
```

---

## Task 6: 阶段 2——routing.json 状态层、endpoint 桶与下界重建

**Files:**
- Create: `clients/go/internal/collect/routing/state.go`, `clients/go/internal/collect/routing/state_test.go`

**Interfaces:**
- Consumes: `state.ResolveDir` / `state.EnsurePrivateDir`, `watermark.Load`
- Produces: `routing.State{Version int, DeliveredByEndpoint map[string]map[string]DeliveredDay, DecisionsByEndpoint map[string]map[string]map[string]Decision, SharedIDs []string, LedgerState LedgerState}`; `routing.EnabledMarker{Version int, ActivatedAt string, FrozenThrough string, Endpoints []string, BoundsReconstructed bool}`; `routing.LoadState(stateDir, endpointOrigin string) (State, EnabledMarker, StateReadOutcome, error)`; `routing.WriteStateAtomic(stateDir string, s State, m *EnabledMarker) (bool, error)`（`bool` = changed，相等则不写盘）

- [ ] **Step 1: Write the failing test**

覆盖：`routing.json` 缺失 + 无标记 = 首次启用（写今天 `frozenThrough`、物化空桶、`state-missing`、`watermark-hint`）；标记缺失但主表有决定条目 = 重建 R（最小决定日期减一天、`boundsReconstructed: true`、并回全部桶键到 `endpoints[]`）；无决定条目 = 等同首次启用（R=当天、不置重建标记）；`endpoints[]` 有而桶缺任一张表 / 跨表 `display` 不一致 = `state-lost`；文件解析不出 = `state-unreadable`；只有 `delivered` 缺 `decisions` 补空，反过来 `state-lost`；merge-on-write 保留另一 resolver 的新键；集合相等时短路不写盘但调用方仍执行游标提交；`frozenThrough` 一经写下不可改晚也不可改早。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/routing/... -run 'TestState|TestMarker' -count=1`
Expected: FAIL（类型/函数未定义）

- [ ] **Step 3: Implement state layer**

按 spec L149–L166、L202–L212 实现四部分同一次原子写（tmp+rename，0600）、先主表后标记写序、merge-on-write 重读只合并不参与判定、`delivered`/`decisions` 按 endpoint 分桶、`sharedIds` 全局、`ledgerState` 顶层按日期合并、裁剪只删 `D ≤ frozenThrough` 且整日期跨全部桶一起删并保留空 `{}` 桶、上限按 `decisionsByEndpoint` 全 endpoint `(endpoint,date,identity)` 条目总数计（`TOKENBOARD_ROUTING_DECISIONS_MAX`）。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/routing/... -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/routing
git commit -m "feat(routing): add endpoint-partitioned state, frozenThrough and recovery"
```

---

## Task 7: 阶段 2——轮级定案 resolver（`ResolveRound`）

**Files:**
- Create: `clients/go/internal/collect/routing/resolve.go`, `clients/go/internal/collect/routing/resolve_test.go`

**Interfaces:**
- Consumes: Task 2/3/4/6 全部接口与 spec L178–L189 的定案规则
- Produces:
  ```go
  type Class struct {
      RawModel        string
      Fast            bool
      Skippable       bool
      MemberIdentities []string
      DisplayName     string
      UsageDate       string
      TimestampMs     int64
  }
  type Resolved struct { Model *string; Display *string }
  func ResolveRound(classes []Class, displayOf func(raw string, fast bool) string, cfg RoundConfig) []Resolved
  ```
  以及 `cfg.ReadOnly bool`、`cfg.RoutingEnabled bool`、`cfg.FrozenThrough string`、`cfg.DecisionsMax int`、`cfg.LedgerAvailable bool`、`cfg.Counters *Diagnostics`、`cfg.State *State`

- [ ] **Step 1: Write the failing test**

先红用例覆盖：同价 no-op 写 `{model: 原名, display: 原 display}`；`D ≤ frozenThrough` 计 `below-bound` 不 pin 不写决定；锚离场 + 安全候选 `pinned`、无安全候选 `orphan-skipped`；`pinned-orphan`；类内成员决定冲突（含 `display` 同 `model` 异）按 `delivered[D]` 与类排序键收敛；`shared-id` 本轮撞号与全局 `sharedIds` 持久撞号；`retired` 仅窗口内按组每轮一次；`group-name`；`state-full`/`ledger-budget` 只停新改名与新 no-op、保键动作照常且 `pinned` 可越过上限；开关四形态（`off` 从未启用不读账本不写 `sharedIds` / 损坏态只复现与保键 / 曾启用 `off` 压新改名但 no-op 与保键照常 / `on` 写标记后按 R 当天 `below-bound`）。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/routing/... -run TestResolveRound -count=1`
Expected: FAIL（`ResolveRound` 未定义）

- [ ] **Step 3: Implement resolver**

按 spec L178–L189 三步定案与机制 3 实现；`Resolved.Display == nil` 表示跳过（不写决定、不改名）；决定 `{model, display}` 对类内全部成员身份各写一份；复现轮原样用 `display` 不再过 `displayOf`；`model` 只喂 `cost()`；保键动作统一定义含 `pinned`/`pinned-orphan`/类内冲突统一/回填新成员；`routing` 不 import `adapters/claude`。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/routing/... -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/routing
git commit -m "feat(routing): implement per-round class-level decision resolver"
```

---

## Task 8: 阶段 2——全量链注入（`adapters/claude`）

**Files:**
- Modify: `clients/go/internal/collect/adapters/claude/collect.go:241-322`, `dedupe.go:67-160`, `entry.go`（加 `DisplayOverride`）, `collect_test.go`
- Test: `clients/go/internal/collect/adapters/claude/collect_test.go`

**Interfaces:**
- Consumes: `routing.ResolveRound`, `routing.Class`, `routing.Resolved`, `claudedisplay.DisplayName`
- Produces: `claude.Options.Routing *routing.RoundConfig`（可选，nil 时不参与定案、输出不变）与 `claude.Options.RoutingDisplayOf func(raw string, fast bool) string`；`Dedupe.MemberIdentities(index int) []string`；`routing.RoundConfig` 含 `ReadOnly bool`、`RoutingEnabled bool`、`FrozenThrough string`、`DecisionsMax int`、`LedgerAvailable bool`、`Counters *Diagnostics`、`State *State`（由 `routing.LoadState` 在 collect 前装载，ReadOnly 时只复现盘上决定）

- [ ] **Step 1: Write the failing test**

构造 daily 链 wrapper 承载者 + 普通行改名语料、窗口外日期语料、`--until` 语料、空 `message.id` 与缺字段语料、fast 档与别名语料；断言 `ResolveRound` 被调用一次、幸存者 `Entry.Model`/`Cost`/`MissingPricing` 与 `DisplayOverride` 正确、session 链只复现不写新决定、deterministic 锚与扫描顺序无关。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/adapters/claude/... -run TestRouting -count=1`
Expected: FAIL（Options 无 Routing 字段）

- [ ] **Step 3: Implement full-chain injection**

`streamChain` 不动（解析 → 按当时名 `cost` → `Dedupe.Add`）；`Dedupe` 在替换/合并时累积成员身份集并暴露只读访问器；`Collect` 对 daily 幸存者按 `dateInRange` 构造 `[]routing.Class`，调一次 `ResolveRound`，写回 `Entry.Model`、重算 `Cost`/`MissingPricing`、冻 `DisplayOverride`；session 链用 `ReadOnly` 模式跑同一个 resolver 实例；`BuildDaily`/`BuildSessions` 读 `DisplayOverride`。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/adapters/claude/... -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect/adapters/claude
git commit -m "feat(routing): inject class-level resolver into claude full-chain parsing"
```

---

## Task 9: 阶段 2——hook 链两段式与 `Options` 透传

**Files:**
- Modify: `clients/go/internal/collect/collect.go:22-45`, `clients/go/internal/collect/sessionfile/parser.go:37-48,134-160,355-381,473-480`, `clients/go/internal/collect/sessioncursor/hook.go:190-255,417-475`, `clients/go/internal/collect/providers/claudecode/native.go:260-320,440-540`, `clients/go/internal/cli/cli.go:133,860-871`
- Test: `clients/go/internal/collect/sessioncursor/hook_test.go`, `clients/go/internal/collect/providers/claudecode/native_test.go`

**Interfaces:**
- Consumes: `claudedisplay.DisplayName`, `routing.ExactIdentity`, `claude.Options.Routing`
- Produces: `collect.Options.EndpointOrigin string`、`collect.Options.RoutingCommit func() error`；`sessioncursor.CollectHookRoutingIncremental(HookInput) (HookIncrementalHandle, error)`（不命名、不 Commit，返回改动行与扫描状态句柄和 `Commit func() error`）；`sessionfile.ParseInput.PathSessionID string`；`claude.Options` 的路由状态由 `providers/claudecode/native.go` 在调用 `claude.Collect` 前经 `routing.LoadState` 与账本 `LoadMagpie`/`LoadCCSwitch` 装载进 `RoundConfig`，pre-upload 写点再把同一 `State` 交给 `routing.WriteStateAtomic`

- [ ] **Step 1: Write the failing test**

覆盖：`metricRow` 提取 `message.id`/`requestId`/`sessionId`/`pathSessionID`/`timestampMs`/`usage.speed`；无改动日期/仅游标维护路径仍内联 `Write`；有 `changedDates` 时游标提交推迟到路由写成功之后；第二轮按类映射命名后 `mergeMetric`；`AssertHookReconciliationSnapshots` 在改名语料上通过且具体断言目标名；`message.id` 字段存在但为空的行两链都整行丢弃。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/collect/sessioncursor/... ./internal/collect/providers/claudecode/... -run TestHookRouting -count=1`
Expected: FAIL（入口不存在）

- [ ] **Step 3: Implement two-phase hook path and option plumbing**

按 spec L123–L127、L175–L176、L230 实现：CLI `dispatch` 填 `Options.HomeDir` 与 `EndpointOrigin`（`cursorScopeFromEndpoint`，内部用 `urlorigin.Origin`），`collectAll` 在 `cli.go:860-871` 字面量里一并透传 `HomeDir` 与 `EndpointOrigin`；provider 重算后按类映射（成员身份 → {类 display, 类 `UsageDate`}，仅改动行自身日期与类一致才套用）命名并 `mergeMetric`；ReadOnly 保持游标内联提交；`withRunLock` 的 owner token 经 `TOKENBOARD_COLLECTOR_LOCK_TOKEN` 传给子调用。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/collect/sessioncursor/... ./internal/collect/providers/claudecode/... -race -count=1 && go test ./internal/cli -run TestPreviewGoldensMatchFixtures -count=1`
Expected: PASS（金样本逐字节不变）

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/collect clients/go/internal/cli/cli.go
git commit -m "feat(routing): add two-phase hook incremental path and endpoint/home plumbing"
```

---

## Task 10: 阶段 2——pre-upload 原子写、让位、并发闸与预算

**Files:**
- Modify: `clients/go/internal/cli/cli.go:150-160,290-340,850-930,1140-1160,1740-1760`
- Test: `clients/go/internal/cli/routing_sync_test.go`（新增）

**Interfaces:**
- Consumes: `routing.LoadState`, `routing.WriteStateAtomic`, `routing.WriteDiagnostics`, `collect.Options.RoutingCommit`
- Produces: `syncLocked` 内的 `recordRoutingDelivered(...)` 写点与 `yielded` 来源剔除逻辑

- [ ] **Step 1: Write the failing test**

覆盖：主表任一部分写失败 → claude-code 单源让位、其余 20 源照传、退出 75、hook 游标与 pending 标记字节不变、`outcome.collectedSources` 移除 claude、`upload-backoff.json` 与 `last-failure.json` 都不写；主表成功而 `routing.enabled` 写失败 → claude 照常上传且记 `state-unwritable`；`collectAll` 出错/暂停分支 → 不写主表/标记/决定/`ledgerState`；claude provider 失败被记非致命时 `decisions`/`ledgerState` 不变；`TOKENBOARD_COLLECTOR_LOCK_HELD=1` 无有效 token → claude provider 不跑、其余 20 源照传、退出 75；`warm-hooks` 同样受闸；`state-full`/`ledger-budget` 保键照常。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/cli -run 'TestRoutingSync|TestLockTokenGate' -count=1`
Expected: FAIL（写点不存在）

- [ ] **Step 3: Implement pre-upload write gate**

按 spec L154、L203–L219 实现：在 `cli.go:323` 调 `UploadSnapshots` 之前一次原子写四部分（含 `delivered` 本批 claude 键乐观记账）；写成功后再调 `collect.Options.RoutingCommit`；写失败先不提交游标并由 `syncLocked` 剔除 claude 行与 `collectedSources`、记 `yielded`、退出 `ExitTransient`(75)；`collectAll` 开头探 `routing.enabled` 或决定条目，启用过且未持锁则在进入 provider 前剔除 `contract.SourceClaudeCode`；`preview`/`routing-status` ReadOnly 不因 `lockHeld` 让位。

- [ ] **Step 4: Run test to verify it passes**

Run: `cd clients/go && go test ./internal/cli -race -count=1`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add clients/go/internal/cli
git commit -m "feat(routing): wire pre-upload atomic state write, yield and lock gate"
```

---

## Task 11: 阶段 2——验收矩阵、金样本封存与文档收尾

**Files:**
- Modify: `clients/go/internal/cli/preview_goldens_test.go:65-79,99-104`, `docs/specs/go-client-spec.md`, `docs/superpowers/specs/2026-12-22-gateway-routing-attribution-design.md`（验收状态）
- Test: `clients/go/internal/cli/routing_sync_test.go`, `clients/go/internal/collect/routing/acceptance_test.go`

**Interfaces:**
- Consumes: Task 1–10 全部接口
- Produces: 阶段 2 全量/hook parity、开关四形态、隐私负向断言与 Windows 跨平台验证证据

- [ ] **Step 1: Write the failing acceptance test**

按 spec L287–L294 逐条补齐断言：全量与 hook 两链同一账本语料产出同一组 `(date, model)` 且改名确实发生（断言具体目标名）；fast + `CCUSAGE_MODEL_ALIASES`；改 env 后第二轮复现首轮 `display`；`TOKENBOARD_ROUTING=ON`/拼错 warning；`TOKENBOARD_ROUTING_DIAGNOSTICS=off`/未知值；`TOKENBOARD_ROUTING_DECISIONS_MAX` 非默认生效；链式网关两候选都 miss / 费率不同两例；`watermark-hint`；`unpriced` 贯通 `MergeSnapshots` 与 `snapshotHash`；`preview`/`routing-status` 字节不变。

- [ ] **Step 2: Run test to verify it fails**

Run: `cd clients/go && go test ./internal/cli ./internal/collect/routing -run 'TestAcceptance' -count=1`
Expected: FAIL（缺断言/用例）

- [ ] **Step 3: Seal env, inject HomeDir and update spec/notes**

`preview_goldens_test.go` 的 `sealed` 列表加 `TOKENBOARD_ROUTING`、`TOKENBOARD_ROUTING_DIAGNOSTICS`、`TOKENBOARD_ROUTING_DECISIONS_MAX`、`TOKENBOARD_COLLECTOR_LOCK_TOKEN`；claude-code 用例给 `Options.HomeDir` 注入临时目录；`docs/specs/go-client-spec.md` §3 写明跨键改名与冻结 v0.5.0 回滚代价；PR 描述附阶段 1 现场实测脱敏输出。

- [ ] **Step 4: Run verification**

Run: `cd clients/go && go test ./internal/collect/routing/... ./internal/collect/adapters/claude/... ./internal/collect/providers/claudecode/... ./internal/collect/sessioncursor/... ./internal/cli -race -count=1 && go vet ./... && GOOS=windows go build ./... && node --test skills/tokenboard/scripts/*.test.mjs && pnpm -r test && pnpm -r typecheck`
Expected: PASS；且 Windows 真机推送前跑一次 `node --test skills/tokenboard/scripts/*.test.mjs`

- [ ] **Step 5: Commit**

```bash
git add clients/go docs/specs/go-client-spec.md docs/superpowers/specs/2026-12-22-gateway-routing-attribution-design.md
git commit -m "test(routing): complete phase 1/2 acceptance matrix and seal golden env"
```

---

## Task 12: magpie 账本按 `ledgerState` 续读与冷启动跳过窗口外卷

补录原因（控制者裁定，2026-12-24）：设计 L267 的续读机制在 Task 1–10 的任何 brief 里都没有落点——`ledger_magpie.go` 只**记录**行起点（`MagpieIndex.State`），`providers/claudecode/routing.go:268-275` 只把它**写进** `routing.json`，下一轮从不带回；`LoadOptions.StateDir` 在生产代码里没有读取点，`LedgerState.Position()` 没有生产调用方。后果是每轮从最旧归档卷正向全扫，2s 预算死在窗口外的归档卷里，永远读不到装着窗口日期的活动文件：大账本机器上阶段 1 的 `join-hit` 恒 0、阶段 2 一旦开启就每轮 `ledger-budget` 且永不改名。Task 11 的验收条目（`ledgerState` 跨进程持久、第二次不重扫起点之前的分卷）因此无处可断。

**Files:**
- Modify: `clients/go/internal/collect/routing/ledger_magpie.go`, `clients/go/internal/collect/routing/detect.go`, `clients/go/internal/collect/providers/claudecode/routing.go`, `clients/go/internal/cli/cli.go`（`detectRouting` 构造 `LoadOptions` 处）
- Test: `clients/go/internal/collect/routing/ledger_magpie_test.go`, `clients/go/internal/collect/routing/detect_test.go`, `clients/go/internal/collect/providers/claudecode` 与 `internal/cli` 的相关用例
- Docs: `docs/superpowers/specs/2026-12-22-gateway-routing-attribution-design.md`（补记：续读落地 + 冷启动 mtime 跳过属控制者裁定的扩展）、`docs/specs/go-client-spec.md`

**Interfaces:**
- Consumes: 既有 `LedgerPosition{Volume, Offset, Base, PrefixHash}`、`LedgerState.Position`、`state.LedgerState`、`carriedFrozenThrough`、`routing.LoadState`
- Produces: `LoadOptions` 的续读输入（先前位置 + 可跳过下界）被两侧调用点真正使用；`routing-status` 终端块含 `ledger-budget`

- [ ] **Step 1: Write the failing tests**

六条：续读真的被用（第二轮把预算压到「全扫必超、续读不超」，断 `ledger-budget == 0` 且 `join-hit` 与首轮同值）；轮转/gzip 重写后位置失效并成功重定位（结果与全量重读一致）；`≤ frozenThrough` 的日期不建索引、不写位置、不占预算；冷启动按卷 mtime 整卷跳过窗口外归档卷（无位置也能在第二轮之前读到窗口内行）；`ledger-budget` 进终端块；`routing-status`/preview 仍逐字节只读。

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd clients/go && go test ./internal/collect/routing/... -count=1`
Expected: FAIL（缺续读行为，不是编译错）

- [ ] **Step 3: Implement resume, bound skip and cold-start skip**

按设计 L267 消费位置（含失效判据：卷不存在、offset 越界、`active.base` ≠ 当前分卷数、前缀哈希不符 → 从最近的更早有效起点或流头重定位）、续读与重定位共用同一 deadline、`≤ frozenThrough` 整段跳过；冷启动按归档卷 mtime（含 24h 余量，同 `claude.PruneByMTime` 口径）整卷跳过窗口外卷，活动文件永不跳过；`LoadOptions.StateDir` 要么被用上要么删除。不新增环境变量、不新增落盘计数器、不改状态文件格式、不动 CC Switch 侧与 resolver 判据。

- [ ] **Step 4: Run verification**

Run: `cd clients/go && go build ./... && GOOS=windows go build ./... && gofmt -l . && go test ./internal/collect/routing/... -race -count=1 && go test ./internal/cli ./internal/collect/providers/claudecode -count=1 && go test ./... -count=1`
Expected: PASS 且 `gofmt -l .` 为空

- [ ] **Step 5: Real-machine evidence**

用临时状态目录跑 `tokenboard routing-status --since <今天> --until <今天>`，记录 `ids=`、`join-hit`、`ledger-budget`、`claude scanned` 与墙钟。claude 语料全量重扫的耗时属另一条跟进项，不计入本任务成果。

- [ ] **Step 6: Commit**

```bash
git add clients/go docs/superpowers/specs/2026-12-22-gateway-routing-attribution-design.md docs/specs/go-client-spec.md
git commit -m "fix(routing): resume magpie ledger scans from persisted row starts"
```
