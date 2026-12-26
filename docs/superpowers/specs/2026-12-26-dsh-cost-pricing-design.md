# DeepSeek Harness 费用计价改造设计

日期：2026-12-26 · 状态：draft（已按第 1 轮三路评审修订，待复评）
需求来源：用户指令「deepseek harness 的价格不能再说不可用了，不管你用什么手段，注意要适配最新版本的情况」。
本指令覆盖仓库既有口径「Grok Build 和 DSH 不提供费用，costUsd 只能置 0」（用户当次指令优先于项目约定）。

## 问题

TokenBoard 把 `deepseek-harness`（DSH）列为费用不可用来源：采集端恒传 `costUsd: 0`，服务端 ingest 对该来源
`costUsd > 0` fail-closed（`contract.go:533`、`schema.ts:164-170`），Web/日报/排行榜/CSV/公开卡片统一显示
「DeepSeek Harness 费用不可用」。用户要求 DSH 的费用变成可用且准确。

## 调研结论（2026-12-26 实证）

1. **DSH 自报成本不存在。** npm `latest = 0.3.0-rc.5`、`alpha = 0.4.0-alpha.2`（实调 registry dist-tags）的官方
   持久化 schema 中 usage 类型只有 `inputTokens`（必填）、`outputTokens`（必填）、`cacheReadTokens`、
   `cacheWriteTokens`、`reasoningTokens`、`totalTokens`，**没有标识符形态的 cost/price/billing/quota 字段**；
   两包 `src/`、`lib/` 对 `cost` 零命中。文档散文里仍有 cost 字样（如 `docs/subsystems/token-meter.md`），
   但同文件自述 "a user-facing reference, not a billing or gating input"，属 token 计量口径而非成本字段。
   可复现证据（本机解包，`jq '.nodes|length'` 与 `shasum -a 256 docs/persistence-schema.json`）：
   `0.3.0-rc.5` = 690 节点，`4aac71549162cf0370ade1d3cdb1ae47e6fb8ef08b0a27265b4c4f3d72379981`；
   `0.4.0-alpha.2` = 695 节点，`e943f6446eeb5adb0bc941c0e11b856bf5297741a5db3de7fab3467cb7f285a6`。
   两版 `types` 中 `packages/core/session/src/types.ts#SessionHeader` 的 digest 相同：
   `41f2693ae216fdad8259fc0752d88d462a2d2de6f445fcf3694f6f8596d9b2c3`。自报路线被上游数据源本身堵死。
2. **最新版本已被现客户端支持。** 两版会话日志格式未变（上面 digest 相同）；本机实测写
   `~/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd`（2095 个文件），Go provider 的
   `maxSessionFormatVersion = 4`（`deepseekharness.go:47`）覆盖之，高于 4 继续 fail-closed。
3. **token 桶互斥语义是分档计价的前提。** 官方 `docs/subsystems/llm-streaming.md` 在 `:344` 的散文段
   与 `:350-353` 的代码块注释里各写了一次同一件事（alpha 版在 `:353` 与 `:359`）：counts are DISJOINT，`inputTokens` 只含未缓存输入，缓存读写单列，
   上游已把 DeepSeek `prompt_tokens` 里的缓存命中减出；`reasoningTokens` 已含在 `outputTokens` 内
   （provider 注释 `deepseekharness.go:576-577` 同口径）。本机 25 个 session 的 usage 对象求和佐证：
   input 约 20.4 亿、cache_read 约 25.1 亿、output 约 682 万、cache_write 为 0、reasoning 为 0
   （13106 个 usage 对象里 12490 个带 `cacheReadTokens` 键，0 个带 `cacheWriteTokens` 键）。
   这条语义必须写死：`cache_read` 目录价 0.01/百万、`input` 0.31/百万，把缓存读当输入计会把成本放大约 30 倍。
4. **当前模型名有牌价，但不是单一名字。** 本机日志以 `deepseek-v4.1-flash` 为主（60 个会话抽样：77984 次），
   另见 `gpt-5.6-luna` 等网关模型 7 次，故「目录 miss + unpriced 兜底」是常态路径而非理论路径。两个键在
   嵌入式目录都有精确条目（`internal/nativepricing/data/models-dev-pricing.json`，
   `deepseek-v4.1-flash` = `input 0.31 / output 1.23 / cache_read 0.01`，无 `cache_write`）；线上 models.dev
   的当前条目本轮未联网核，记为未覆盖。快照里的模型名经 `sessionusage.BoundedModel` 做 UTF-16 截断
   （`sessionusage.go:306-316`），截断可能把有价名变成 miss。
5. **进程内目录计价的先例现成，但成本要经过 `sessionusage` 折叠层。** `LoadEmbeddedCorpus()` +
   `WithCatalogueOverrides()` + `Cost()` 的组合见 `providers/codex/native.go:221-230`、
   `providers/ccusagetool/native.go:333-341`、`cli.go:1377-1381` 与 `providers/claudecode/routing.go:288-292`
   （`claudecode/native.go:200/224` 只做 `Prepare` + `ResolveScope`，目录交给 ccusage 兼容层）。
   DSH 与 Pi/Grok Build 共用 `sessionusage.Aggregate` 折叠 `(usage_date, model)`，该层当前
   **既不承载 unpriced 标记、也会在 `costAvailable=false` 时丢弃成本**（见改动面 §3）。
   DSH 不走 `sessioncursor`（全包无引用），本次不涉及 cursor 往返。
6. **每轮 sync 多一次 Prepare 的代价可接受。** 现有三个 provider 各自 `pricing.Prepare`
   （`claudecode/native.go:200`、`codex/provider.go:98`、`ccusagetool/ccusagetool.go:79`），DSH 是第四个。
   本机 sync 日志显示 `using cached catalogue (9909 models)`：命中 `StateDir` 缓存时不发网络请求，
   失败另有 `catalogue.go` 的退避标记。Prepare 失败按 fail-closed 让该来源失败。

## 目标

- 新采集的 DSH 行按动态定价目录逐事件计算 `costUsd`；目录 miss 的行落 `unpriced: true` 下界。
- 服务端与 Web 不再把 DSH 列为费用不可用来源；展示消费方由 `costUnavailableSources` 常量派生。
- **存量** DSH 行（历史上由采集端无条件写 0）与引用它们的历史日报标成 `unpriced`，让界面显示
  「未定价/下界」而不是伪造的精确 `$0.00`。
- 适配最新 dsh（0.3.0-rc.5 与 0.4.0-alpha.2 均已核实）；未来格式 >4 仍 fail-closed。

## 非目标

- Grok Build 维持费用不可用（本次只处理用户点名的 DSH）。
- 不做服务端按当前目录批量重算历史 `costUsd`（既有原则「动态定价只作用于新采集」）。
- 不改 12 个 ccusage 工具来源与 OpenCode/Pi 的自报费用口径。
- 不为 DSH 在 upsert 里开服务端特例分支（会硬编码来源列表，违反派生原则）。

## 方案对比

- **A（选定）：采集端逐事件目录计价 + `unpriced` 兜底 + cron 通道有界回填历史标记。** 计费面仍在采集端，
  与 `snapshotHash`、upsert、`/check` 的全部既有假设一致；miss 行不猜价；历史行只改「是否完整」这个标记。
- B（否决）：服务端在**读**侧按 token 桶现算成本。会造成第二个计价面：报表生成时刻的牌价与采集时刻不一致
  （历史日报随目录漂移），leaderboards/CSV/卡片/通知的 SQL 要再长一套计价分支，且与其余来源
  「客户端定价上报」的架构相悖。
- B2（否决，第 1 轮评审要求补的比较项）：服务端在 **ingest 时**按当前目录计价后落盘。避免读侧漂移，
  但仍有三处硬伤：`snapshotHash` 由客户端按自己的 `costUsd` 计算，服务端改值会让行值与自身哈希不一致
  （`/check` 只比哈希，`service.ts:35-42`，此后永不修复）；ingest 是 D1 写热路径，把 9909 条目录的
  解析放进 Worker CPU 预算；目录同步延迟会直接改变同一份上报的入账金额。
- C（否决）：等 DSH 上游自报成本。两版实证零字段，被动等待不满足需求；若上游将来加了 cost，
  `nativepricing` 的 ModeAuto 本就优先采信上报成本，届时接上 `ReportedCost` 另起变更。

## 设计

### 1. 服务端先行（先宽化，PR-1）

按版本兼容规则「服务端先宽化、后收紧」，以下改动先合入 master（Workers Builds 自动部署 chaosyn），客户端后发。

1. `packages/usage-core/src/schema.ts`：`costUnavailableSources` 移除 `'deepseek-harness'`，
   `costUnavailableMessages` 删除该条目；把该常量上方注释（`:69-73`）按原因分写两类——Antigravity 三类与
   Grok Build 是「本地记录里没有成本字段且政策禁止推算」，DSH 改后不属于任一（不再列举）。
   `schema.test.ts` 同步：dsh `costUsd > 0` 与 `unpriced: true` 合法，antigravity 三类与 grok-build 仍被拒。
2. `clients/go/internal/contract/contract.go`：`costUnavailableSources` 镜像 map 删除 dsh 条目并改写其上方
   注释（`:111-113`）；`contract_test.go` 的 `usageCoreCostUnavailableSources` 镜像同步；
   补「dsh costUsd>0 通过 Validate」用例。
3. Web 展示与文案：
   - `apps/web/app/features/usage/source-format.ts`：`costUnavailableLabels`（`:9`）删除 dsh 行，
     同文件 `source-format.test.ts:79,83` 的 DSH 断言一并改。
   - 首页说明 `apps/web/app/routes/index.tsx:252-253`、`README.md:46`、`skills/tokenboard/SKILL.md:128`
     三处硬编码文案点名 DSH 为「不提供费用」，必须改写（不派生自常量，是常量之外唯一的口径残留）。
   - **测试层三处展开的 SQL 字面量必须同步**，否则 `pnpm test` 直接红：
     `apps/web/app/lib/usage-cost.test.ts:7`、`apps/web/app/features/leaderboards/queries.test.ts:123,127`、
     `apps/web/app/features/public-card/service.test.ts:120,125,128,131`；
     另 `leaderboards/components/leaderboard-panel.test.tsx:168` 断言含 DSH 的整串文案。
   - 实现层的费用消费方确实全部由 `costUnavailableSourcesSql` / `billableCostSql`
     （`apps/web/app/lib/usage-cost.ts:4,8`）派生，无需逐处改：trend / summary / leaderboards /
     report-queries / public-card totals / deduped-daily-usage / usage service。
     `skills/tokenboard/scripts/usage-sources.mjs` 只镜像来源枚举、不含费用可用性，本次无需同步。
4. `apps/web/app/lib/version.ts`：`serverVersion` `0.5.0 -> 0.6.0`（新面 MINOR），README Server 徽章随动，
   `version.test.ts` 钉住。

### 2. 存量标记回填：独立的 cron 分页 runner（PR-1）

**不新增 migration、不进 worker-schema、也不改 `runDailyUsageSelfHeal` 的三阶段。**
第 1 轮评审否掉 worker-schema 的四条依据保留在 §附录；第 2 轮评审又否掉了「挂进日扫描」这个折中，
理由同样已在源码核实（写在下面，避免第三次反复）：

- `0018_usage_summary_backfill_state.sql:3-7` 的游标只有 `cursor_user_id / cursor_usage_date /
  cursor_source / cursor_model` 四列，**没有 `device_id`** → 五列键集游标存不下。
- `daily-self-heal.ts:68/91/112` 每个阶段各自 `return`：一个 tick 只推进一个阶段，
  所以「打完标记后紧接的 summaries 阶段会推到派生值」不成立。
- 跨天重启入口 `:57-60` 硬编码 `phase = 'summaries'`，`readState:146` 又把未知阶段静默退回
  `'summaries'` → 新增阶段跑完后永不重入。
- 现有 `apps/web/app/features/ingest/daily-self-heal.sqlite.test.ts:80-100` 明确断言
  「三阶段、三次调用后 done」，改阶段序要动的是别人已钉住的语义，不值。

**改法：新建同形兄弟 runner** `apps/web/app/features/ingest/repository/dsh-unpriced-backfill.ts`，
在 `runScheduledTasks` 的 `Promise.allSettled` 列表里加一路（`server.ts:257-282` 的形状，
自带错误隔离与 15 分钟节奏），照抄 `backfill.ts:34` 的 `completedAt` 短路 + `limit+lookahead`
分页 + `runStatementBatches` 范式：

- 状态行：`usage_summary_backfill_state` 里 `id = 'dsh-unpriced-backfill@' + dshPricingCutoverDate`。
  `id` 是自由文本主键，**零迁移**；cutover 常量一变就是新代次，自动重开一轮（这是唯一的再跑开关，
  不靠每天重扫）。
- **cutover 常量**：与 runner 同文件导出 `dshPricingCutoverDate`，PR-1 落哨兵值 `9999-12-31`
  （含义：还没有任何会计价的客户端，全部历史都该标），v0.10.0 发版提交改成该 release 的 UTC 日期。
  不变式测试**不能用字符串比版本号**（`'0.9.0' > '0.10.0'` 会反向判错）：同文件再放成对常量
  `dshPricingClientVersion = '0.10.0'`，测试断言 `clientVersion === dshPricingClientVersion` 时
  `dshPricingCutoverDate` 不得仍是哨兵值——发版提交同处改两个常量，漏改会在 PR 上红，而不是静默多标。
- 阶段 `usage` -> `report` -> `done`；`done` 之后每 30 天重开一次
  （`completed_at` 超 30 天则清游标重入），用来把旧客户端在窗口内反复覆回 `unpriced = 0` 的行重新标注。
- **`usage` 阶段按逻辑键分页**，游标正好用现有四列：

  ```sql
  SELECT user_id, usage_date, source, model
  FROM daily_usage
  WHERE source = 'deepseek-harness' AND unpriced = 0 AND cost_usd = 0 AND usage_date < ?
    AND (input_tokens > 0 OR output_tokens > 0 OR cache_creation_tokens > 0
         OR cache_read_tokens > 0 OR total_tokens > 0)
    AND (user_id, usage_date, source, model) > (?, ?, ?, ?)
  ORDER BY user_id, usage_date, source, model
  LIMIT ?
  ```

  键序与 `daily_usage_logical_key_device_idx(user_id, usage_date, source, model, device_id)` 的左缀一致，
  分页可走索引序（`source` 不是左缀这件事仍是接受项：整轮回填 = 一次索引序遍历，摊在多个 tick）。
  每个键一条按主键前缀的参数化 UPDATE（覆盖该键下所有 `device_id`），**只写 `unpriced`，不动金额**。
  `cost_usd = 0` 必须留在谓词里：它是「这行从来没被算过钱」的判别位，去掉后会把 v0.10.0
  已经正确计价的历史行永久错标（`upsert.ts:266-268` 的 hash 守卫说明未变化行不会重写，
  错标不会被纠正）。
- **同一页里调用既有 `prepareSummaryRefresh(db, key)` 推摘要**，不手写 summary 的 UPDATE：
  该函数的键形状正是这四列，`unpriced` 取 `COALESCE(MAX(设备行), 0)`（`refresh.ts:84/220`），
  且「只差 unpriced 也会重写」已被 `aggregate-write-guards.sqlite.test.ts:152` 钉住。
  这样唯一写入方仍是派生链，回填只是提前触发它。
- **`report` 阶段标历史日报**（B 路 P0）：`daily_report_history` 是 point-in-time 快照，
  0043 注释写着「reports generated before this column read as 0」，解析器把缺键读成 priced
  （`report-history-parser.ts:47-50`），展示只看 `unpriced`（`report-history-card.tsx:164-168`、
  `report-page.tsx:126,144-145`）。按 `(user_id, report_date, id)` 分页（游标列映射写进注释并被测试钉住）：

  ```sql
  SELECT id, user_id, report_date
  FROM daily_report_history
  WHERE unpriced = 0 AND report_date < ? AND instr(source_split, 'deepseek-harness') > 0
    AND (user_id, report_date, id) > (?, ?, ?)
  ORDER BY user_id, report_date, id
  LIMIT ?
  ```

  匹配的列是 `daily_report_history.source_split`（顶层 JSON 数组，元素形如
  `{"source": …, "totalTokens": …}`，`report-queries.ts:162-180` 无截断），**不是** `top_models` 里
  每个模型自带的 `sourceSplit`（`:132-140`）——选错列会静默漏标。`deepseek-harness` 也不是其它 21 个
  slug 的子串（已核），不会误命中。
  用 `instr` 而不是 LIKE，绕开 D1 的 50 字节模式串上限；只置标记，不重算任何金额
  （语义是「当时这份报告的费用是下界」）。
  **只修聚合口径**：`report-page.tsx:126` 的行级费用会跟着变下界，但 `report-page.tsx:131-141` 与
  `report-history-card.tsx:155-157` 读的是 `top_models` JSON 里每个模型自己的 `unpriced`，本次不重写
  那份 JSON（改历史快照里的嵌套 JSON 属另一类风险，要单独论证），所以历史日报的 DSH 那一行模型明细
  仍以精确值列出。这是明确声明的边界，不是遗漏。

### 3. 客户端计价（PR-2，发版 v0.10.0）

改动面（第 1 轮评审 A1/A2/B 三路都指出原设计的落点不成立，现按实际数据通路改写）：

- `clients/go/internal/collect/providers/deepseekharness/deepseekharness.go`
- `clients/go/internal/collect/providers/deepseekharness/register.go`
- `clients/go/internal/collect/sessionusage/sessionusage.go`（共享层，Pi / Grok Build 同用）
- `clients/go/internal/collect/providers/deepseekharness/deepseekharness_test.go`、
  `sessionusage_test.go`、preview 夹具与金样本

1. **计价落点在折叠之前，逐事件计价。** DSH 的 usage 样本先经 `inheritedCut` 剔除、再按
   `foldUsage(events, cut, sessionID)` 结算成 `[]foldContribution`（每个 contribution 是一条最终
   `sessionusage.Event`，含自己的 `OccurredAt` 与 `Model`）。在两条 `aggregate.Add` 之前计价：
   v2+ 走 `foldUsage` 返回的 `contribution.event`（Add 在 `:401`），v0/v1 走 `logEvent.usageEvent`
   （Add 在 `:391`），两处都要接。按折叠后的行计价会拿单一时刻套全天量，对带峰谷牌价的模型误差可达 2 倍。
2. **`sessionusage` 必须能带标记。** 现在 `NewAggregate(..., false)` 使 `Add` 根本不写 `CostUSD`
   （`sessionusage.go:105-107/119`），且 `Event` / `aggregateRow` / 快照组装（`:150-167`）里
   **没有 `Unpriced` 字段**——按原设计只改 provider 会得到「DSH 费用恒 0 且无标记」，静默空转。
   四条改动：`Event` 加 `Unpriced bool`；`aggregateRow` 加同名字段并在 `Add` 里取 OR；
   DSH 的 `NewAggregate` 第 4 参改 `true`；`Snapshots()` 仅在 `costAvailable` 为真时把 `row.unpriced`
   带上 `contract.Snapshot.Unpriced`——只有 `costAvailable=false` 的来源会撞上 usage-core 对该标记的
   fail-closed（`contract.go:540-542`，即 Grok Build；Pi 是 `true`，发出标记本就合法）。
3. **计价接线**与 `ccusagetool/native.go:324-346` 同形，但错误一律向上抛，不吞：
   `pricing.Prepare(pricing.PrepareInput{Endpoint: env("TOKENBOARD_ENDPOINT"), StateDir,
   HookMode: env("TOKENBOARD_HOOK_MODE") == "1", ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"),
   Fetcher: options.PricingFetcher, Stderr})` → `ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})`
   → `LoadEmbeddedCorpus()` → `corpus.WithCatalogueOverrides(scope.Overrides,
   prepared.CatalogueExactOnlyModelIDs)` → `nativepricing.Cost(...)`。
   两处返回的 error 都要判（`corpus.go:189` / `overrides.go:56`），Prepare 失败让来源失败而不是回退 0。
   `WithCatalogueOverrides` 按 `codex/native.go:225` 与 `ccusagetool/native.go:336` 的写法加
   `len(scope.Overrides) > 0` 守卫（只有 `cli.go:1381` 无条件调用）：它是 Corpus 的方法，每次调用
   要深拷贝 9909 条目录，无 override 时没理由付这份钱。
   `Scope{Agent: "dsh"}` 未知 agent 命中 root defaults 层，用户仍可用 `commands["dsh daily"]`
   （`scope.go:107` 按 `Agent + " " + Report` 取键）单独给 DSH 配 overrides。
4. **mode 恒用 `nativepricing.ModeCalculate`，不沿用 `toolCostMode`。** 实现里 `ModeDisplay` 在
   `cost.go:146-149` 直接返回 `(reportedCost(u), false)`，而 DSH 的 `ReportedCost` 恒 nil——
   配了 root `defaults.mode: "display"` 的机器会把所有 DSH 行写成精确 `$0.00` 且不打标，
   正是本设计要消灭的形态。DSH 没有自报成本，display 对它无可承载语义，故强制走目录；
   补一条用例钉「config 里 mode=display 时 DSH 仍按目录计价」。
5. **`nativepricing.Usage` 映射**（`cost.go:34-41`）：`Input` / `Output` / `CacheCreate5m = cacheWriteTokens`
   / `CacheRead = cacheReadTokens` / `ReportedCost = nil`，`at = event.OccurredAt`，`fast/flex = false`。
   `reasoningTokens` 已在 `outputTokens` 内，不重复累加（`deepseekharness.go:574-581` 现有口径）。
   DSH 的 cache write 无 5m/1h 拆分，全记 5m 档（`cost.go:26-30` 规定的无拆分口径）；
   这个口径的方向**分两种情形**：目录未发布 `cache_write` 时 5m 档取 `input * 1.25`
   （`corpus.go:612`）、1h 档恒为 `input * 2.0`（`cost.go:51/70`），故全部记 5m 会偏低（下界方向）；
   目录**发布了** `cache_write` 时两个档没有大小关系，方向不确定，不能写成「下界」。
   本机实测 cache_write 为 0，两种情形今天都还是零流量分支，方向性影响只存在于别的网关配置。`occurredAt` 进 `FindAt` 后自动吃 deepseek-v4 峰谷牌价
   （`pricing_at.go:34-40` 只认 `deepseek-v4-flash` / `-pro`；`deepseek-v4.1-flash` 不在表内 → 静态价）。
6. **计价用的模型名要与入库名一致**：传 `sessionusage.BoundedModel(event.Model)` 的结果
   （`Add` 内部也是这个名字，`sessionusage.go:92`）。`Cost` 对空名返回 `(0, false)` 不是 miss
   （`cost.go:155-159`），但 `BoundedModel` 永不为空（空/非字符串都归 `UnknownModel` = `unknown`，
   `sessionusage.go:306-316`），而当前目录里没有任何含 `unknown` 的键（实测空集）→ 走 miss → 打标。
   这句是数据依赖的：`Cost` 守卫空名正因为 fuzzy 匹配会把通用词命中到 `@` 前缀键（`cost.go:155-159`），
   所以目录同步后要复核。补用例：
   空名与被截断的长名都必须落 `unpriced: true`，不得静默记 0。
7. `missingPricing == true` -> 快照 `unpriced: true`、`costUsd` 取已定价部分。整行同一个 `(date, model)`，
   所以不存在 claude 那种「父行分摊」需求；跨天/跨峰谷由逐事件计价解决。
8. **wiring 补齐**（B 路 P1-4）：`collect.Options` 已有 `StateDir` / `EndpointOrigin` / `EnvValue`
   `StateDir` 在 `collect.go:32`、`EndpointOrigin` 在 `:48-51`、`EnvValue` 是 `:122-124` 的方法，
   但 DSH 的 `register.go:16-24` 只往下传 Timezone/Since/Stderr/Env。两点必须照 claudecode 的形状补齐：
   `StateDir` 为空时要走同一回退（`claudecode/native.go:184-186` 的 `state.ResolveDir(env, homeDir)`），
   否则 preview 路径指向空目录、拿不到 catalogue 缓存；测试注入用的 `PricingFetcher` 也不在
   `collect.Options` 上（它是 `claudecode.go:37-38` 那种包内 Options 字段），DSH 同样要在自己的
   `Options` 里开注入口，不能指望从 `collect.Options` 拿到。
   本步把 `StateDir`、`Endpoint`、`PricingFetcher`（测试注入用）接进 DSH `Options`（`:77-95`），
   否则计价会用错状态目录、且隔离测试无法注入定价环境。
9. 快照 hash 自然随 `costUsd` / `unpriced` 变化（`HashPayload` 已含），服务端 upsert 覆盖是既有语义。
10. 每日未定价行的 stderr 提示沿用 claude `reportUnpriced` 口径（仅在 endpoint 配置存在时播报）。

### 4. 文档与版本面

- **PR-1 内**改 `AGENTS.md` 的两句（费用可用性那句 + DSH 约束小节那句）与
  `skills/tokenboard/SKILL.md:128`、`README.md:46`、`index.tsx:252` 三处文案为同时为真的措辞：
  「DSH 自 serverVersion 0.6.0 起接受上报成本；客户端自 v0.10.0 起按目录逐事件计价，
  更早客户端上报的 0 成本行按未定价下界显示」。Grok Build 维持费用不可用。
- **发版提交**再把它收紧成最终口径（「DSH 按目录计价，miss 落 unpriced」），同批改
  `docs/specs/go-client-spec.md` 的 DSH 段与 `docs/model-pricing.md`（新增一条：DSH 是第四个
  读嵌入式目录计价的采集端消费方，exact-only 与目录行选择规则同样适用），
  以及 `deepseekharness.go:6-8`、`contract.go:111-113`、`schema.ts:69-73` 三处注释与
  `TestNeverReportsCostForDeepSeekHarness`（`:398-408`）这条会随行为失效的测试。
- `docs/specs/README.md` 索引加本设计行（状态先 draft，实现完改 implemented）。
- CHANGELOG：PR-1 落 `[Unreleased]` 的服务端段（宽化 + 历史标记回填），发版提交落 `[0.10.0]`
  （客户端计价），同提交 `clientVersion = 0.10.0`、README Client 徽章、SKILL.md latest release 行。

### 5. 发布顺序与验收

1. PR-1（宽化 + 回填阶段 + serverVersion 0.6.0 + 文档）合 master -> Workers Builds 自动部署 chaosyn。
2. **先在私人 CF 上验回填**（`tokenboard.431695.xyz`，本机有 D1 权限）：`pnpm run deploy` 前后各跑一次
   `wrangler d1 execute ... --file` 的只读计数（DSH 设备行 `unpriced` 命中数、历史日报命中数），
   并等若干 tick 确认扫描推进到谓词不再命中。chaosyn 的 D1 本机账号够不到，不能拿它做 SQL 验收。
3. chaosyn 部署后验收（走可见面，不依赖 D1）：`/api/v1/health` 的 `schema.ready === true`
   （只作 schema 侧 sanity，回填不在其语义内）；本人账号打开 dashboard 与历史日报，
   确认 DSH 行的费用列变成「未定价 / 含未定价模型，未计入费用」而不是 `$0.00` 精确值，
   且月度费用仍为 0 时带下界注记。
4. PR-2（Go 逐事件计价 + 共享层标记 + 测试 + goldens 重铸）过全部门禁后合 master。
5. 发版提交（四处版本面 + `dshPricingCutoverDate` 改成真实发布日 + AGENTS.md 收紧）->
   annotated tag `v0.10.0` -> release -> 从 release 装一遍验证 -> Release Notes 回写 ->
   本机 `tokenboard self-update --tag v0.10.0` 实测一轮 sync：DSH 行 `costUsd > 0`，
   与目录单价手算对得上（本机 25 个 session 的粗算 = 632.8 + 8.4 + 25.1 = **666.3 美元**，
   cache_write 档贡献 0 是因为该桶本身为 0，不是「未计入」；只做数量级对照，不做逐位对照）。
6. 任何一步失败按发版规则回滚或修复重发，不留不可下载版本。

### 6. 测试与门禁清单

- Go：`cd clients/go && go test ./... -race -count=1`，另按客户端约定补
  `go vet ./...` 与 `GOOS=windows go build ./...`。
- DSH 新用例：可定价模型 -> `costUsd > 0`；目录 miss -> `unpriced: true`；
  root `defaults.mode: "display"` 下仍按目录计价；`overrides` 命中改价；exact-only 键不被别的键顶替；
  空名 / 超长被截断名 -> 打标不静默记 0；cacheWrite 全按 5m 档；Prepare / LoadEmbeddedCorpus /
  WithCatalogueOverrides 任一失败 -> 来源失败；跨峰谷窗口的同模型多事件 -> 各自按发生时刻计价。
- 共享层回归：`sessionusage` 的 pi（`costAvailable=true`，无 miss）与 grokbuild（`false`）行为不变，
  且 `costAvailable=false` 时绝不发出 `unpriced`（否则 `contract.Validate` 该拒绝）。
  同一 `(date, model)` 内一行 miss、一行有价 -> 快照打标且 `costUsd` 只是已定价部分。
- 回填用例（新文件 `apps/web/app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`，先红后绿）：
  cutover 前且 `cost_usd = 0` 的 DSH 设备行被标；cutover 之后、或 `cost_usd > 0`（v0.10.0 已计价）的行
  一律不动；四桶有量但 `total_tokens = 0` 的行也要标（钉住谓词不只依赖 total）；同键多设备行一次覆盖；
  分页推进与游标续跑（含 `report` 阶段的游标列映射）；`done` 后 30 天内不再重跑；未知 phase 不被静默
  退回（新 runner 自己解析状态，不复用 `daily-self-heal.ts` 的 `readState` 白名单）；
  同页调用 `prepareSummaryRefresh` 后 `daily_usage_summary.unpriced` 与派生值一致；
  历史日报按 `instr(source_split, 'deepseek-harness')` 命中并打标，且不使用 LIKE 模式串。
- **不改** `runDailyUsageSelfHeal` 的三阶段，也不动既有
  `apps/web/app/features/ingest/daily-self-heal.sqlite.test.ts:80-100`（那里写死「three phases over
  three calls」与多处 `toBe('done')`）；本设计只往 `runScheduledTasks` 的 `Promise.allSettled` 列表
  里加一路，跑完即返回，不与既有阶段争同一个状态行。
- preview goldens：`clients/go/internal/cli/testdata/preview-goldens/deepseek-harness.json` 必须重铸
  （`UPDATE_PREVIEW_GOLDENS=1 go test ./internal/cli -run TestPreviewGoldensMatchFixtures`）并逐行 diff 审查；
  夹具语料现在全部早于 `deepSeekV4PricingCutoffMillis = 1786896000000`（2026-08-16T16:00Z），
  要补一条 cutoff 之后、跨峰谷窗口的 `deepseek-v4-pro` 事件，否则金样本永远覆盖不到峰谷分支。
- TS：`pnpm --filter @tokenboard/usage-core test`；Web 侧
  `pnpm --filter @tokenboard/web test -- app/db/worker-schema.sqlite.test.ts`（本设计不该再改它，
  跑它是为了证明没有回归）与 `pnpm test`、`pnpm typecheck`、`version.test.ts`、`deploy-config.test.ts`。
- skill：`node --test skills/tokenboard/scripts/*.test.mjs`（SKILL.md 文案改动后跑一遍）。
- 真机：升级 v0.10.0 后跑一轮 `sync`，核 DSH 行费用与 `unpriced`，再抽查 dashboard / 排行榜 / CSV /
  公开卡片 / 历史日报的展示口径。

## 已知边界与接受项

- **服务端窗口**（PR-1 落地到客户端升级到 v0.10.0 之间）：旧客户端继续上传 `costUsd = 0` 且不带标记的
  DSH 行，这些行会按精确 `$0.00` 显示。cutover 之前的 `usage_date` 会被回填 runner 的 `usage` 阶段补标
  （每 tick 一页，整轮跑完进入 30 天空窗），所以「窗口结束后仍在精确 0」只剩 cutover 之后写入、
  且客户端始终没升级的那批。
  接受：不做服务端按来源特例（会硬编码来源列表），也不为此推迟宽化（会违反「先宽化后收紧」）。
- **服务端改 `unpriced` 会让行值与该行 `snapshot_hash` 的 payload 不再一致**，而 `/check` 只比哈希
  （`service.ts:35-42`），这条差异不会被任何修复路径发现或回滚。这是本设计有意造成的例外：
  动的是「完整性标记」而不是 token 或金额，`snapshotHash` 的用途仍是行身份，不改身份/金额语义。
  若将来有代码假设「行业务值 == 该 hash 的 payload」，这批行会绊倒它——写在这里作为该假设的例外清单。
- **哨兵期与发版后是两个方向**：PR-1 到发版之间谓词覆盖全部历史（宁多勿漏，这段时间确实没有任何
  计价客户端）；发版后按 cutover 收口，代价是「旧客户端在 cutover 之后写入的 pre-cutover 用量」
  不会被标——两个方向都写清，不能只承认误标那一边。
- **cutover 边界上的真实免费价**：谓词保留 `cost_usd = 0`，所以只有「目录牌价确为 0」的行可能与
  「从没算过钱」同形。v0.10.0 客户端在重扫窗口内重传 `usage_date < cutover` 的真 0 价行时会被误标；
  影响是把一个精确 0 说成下界（保守方向），不是算错钱。重扫窗口由 `--since` 决定并可配
  `--since all`，所以不能按固定 7 天承诺，只能按「发布后一个发版周期内」描述并写清 cutover 取值。
- **历史日报只补标记、不重算金额**：0043 已确立日报是 point-in-time 快照、标记无法事后重算，
  所以这里只把「当时这份报告的费用是下界」补上，报告里的金额保持当时的口径。
- **峰谷与 v4.1 静态价是待核项，不是结论**：`deepseek-v4.1-flash` 不在 schedule 表内 → 走静态目录价
  （`pricing_at.go:34-40/165-172`）。若 DeepSeek 官方对 v4.1 也有分时牌价，静态价会系统性偏。
  发版前对照官方价页核一次，结果写进发版说明；纠错走目录侧，不在 DSH provider 里做例外。
- **目录里 deepseek 系价格若有误**，本方案按目录面值入账，不在采集端打补丁。
- 未来 dsh 会话格式 >4：继续 fail-closed 报来源失败，发版周期跟 npm latest 核对。
- 未覆盖：线上 models.dev 当前条目、chaosyn 生产库行数与回填实际耗时、`mode: "display"` 的真实用户触达面。

## 附录：评审轮次记录

| 轮次 | 被评稿基线 | 行数 | 评审者 | 报告 | 结论计数 |
| --- | --- | --- | --- | --- | --- |
| 1 | `9622fd256bd8b4383512a39063dba02123a8e4ef` | 177 | A1 只读 subagent（事实与代码一致性） | `/tmp/dsh-design-review/round1-A1.md` | P0 1 / P1 3 / P2 5 / P3 3 |
| 1 | 同上 | 177 | A2 只读 subagent（机制与项目约定） | `/tmp/dsh-design-review/round1-A2.md` | P0 0 / P1 5 / P2 8 / P3 2 |
| 1 | 同上 | 177 | B codex 0.180.0 只读（`-c project_doc_max_bytes=0`，独立整份评审） | `/tmp/dsh-design-review/round1-B.out` | P0 2 / P1 8 / P2 3 / P3 1 |

| 2 | `e2c6f876e0e53833d4aa02c9b05533419d725f5f` | 327 | A1 原评审者续跑（只读 delta + 新内容） | `/tmp/dsh-design-review/round2-A1.md` | P0 2 / P1 4 / P2 5 / P3 3 |
| 2 | 同上 | 327 | A2 原评审者续跑（只读 delta + 新内容） | `/tmp/dsh-design-review/round2-A2.md` | P0 0 / P1 5 / P2 7 / P3 4 |
| 2 | 同上 | 327 | B codex 原会话 resume（只读） | `/tmp/dsh-design-review/round2-B.out` | 见该文件 |

第 2 轮的两条 P0 与 A2 的 P1 独立收敛在同一处：我第 1 轮改出来的 §2 载体仍不成立
（五元组游标装不进四列游标列；谓词丢掉 `cost_usd = 0` 会把已计价的历史行永久错标）。
A1 并撤回它自己第 1 轮的一条误报（`WithCatalogueOverrides` 并非三处都无条件调用），
我回源码确认 `codex/native.go:225`、`ccusagetool/native.go:336` 确有守卫。

三路独立收敛、且我已回源码逐条复核成立的三条：

1. 计价结果会被 `sessionusage.Aggregate` 丢弃（`costAvailable=false` 不写成本，且该层无 `unpriced` 承载）。
2. `ModeDisplay` 在 `ReportedCost == nil` 时返回 `(0, false)`，不打标——配了 `mode: "display"` 的机器
   会产出本设计要消灭的伪精确 `$0.00`。
3. worker-schema 的数据步骤会把一个语法错误探针（`probeSql([])` = `SELECT () AS ok`）带进
   `schema.ready` 这条告警通道，并与 `worker-schema.sqlite.test.ts:240/291/322` 三道断言冲突。

原设计据此重写：§3 的落点从「快照组装处」改到「折叠前逐事件计价 + 共享层承载标记」，
并补上原稿漏掉的历史日报标记、硬编码文案面与 provider wiring。
§2 的载体换了两次：第 1 轮后改成「挂进既有日扫描」，第 2 轮两路评审独立证明它也站不住
（状态表只有四列游标、每 tick 只推进一个阶段、跨天重启硬编码在 `summaries`、
新阶段前置于 `summaries` 会让全平台自愈停摆若干天），最终定为 §2 的独立 cron runner。B 路的 P1-5（`total_tokens > 0` 漏行）与
A1 的 P2-1（`lnSql` 应为 `billableCostSql`）等逐条修订见正文；A1 的 P3-2（"全包 0 命中"口径过宽）
与 B 的 P1-7（外部证据不可复核）通过收窄表述与在 §调研结论 1 写入包内文件 sha256 解决。
