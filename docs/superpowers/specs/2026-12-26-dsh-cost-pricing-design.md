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
3. **token 桶互斥语义是分档计价的前提。** 官方 `docs/subsystems/llm-streaming.md` L344 与 L350-353
   （alpha 版 L353/L359）明确 counts 是 DISJOINT：`inputTokens` 只含未缓存输入，缓存读写单列，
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
5. **计价管道现成，但成本要经过 `sessionusage` 折叠层。** claudecode / codex / ccusagetool 三处已有
   `pricing.Prepare -> ResolveScope -> LoadEmbeddedCorpus -> WithCatalogueOverrides -> nativepricing.Cost`
   接线；DSH 与 Pi/Grok Build 共用 `sessionusage.Aggregate` 折叠 `(usage_date, model)`，该层当前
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
   - `apps/web/app/features/usage/source-format.ts`：`costUnavailableLabels`（`:9`）删除 dsh 行。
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

### 2. 存量标记回填：cron 通道内的有界分页阶段（PR-1）

**不新增 migration，也不走 worker-schema。** 第 1 轮评审把那条路证伪了，四条依据写死在此，避免以后重试：

- `worker-schema.ts:227` 是 `].map((step) => ({ ...step, probe: probeSql(step.targets) }))`——无条件覆盖，
  显式 probe 会被顶掉；而 `probeSql([])` 拼出的是 `SELECT () AS ok`（`:68-73`），SQLite 语法错误，
  探针抛错会把 `schema.ready` 永久变成 `null`，正好关掉 AGENTS.md 称作「这套机制命门」的那道告警器。
- `worker-schema.sqlite.test.ts:240` 断言每个步骤的迁移必须含 `ALTER TABLE ADD`（纯 UPDATE 文件必红），
  `:291-303` 的 probe-flips 用例在 `withoutWorkerSteps` 库上跑（`unpriced` 列不存在 → 探针抛错），
  `:322-329` 的 pending 是 `toEqual` 精确清单。放宽这些断言等于重开 PR #87 那个事故形状。
- 数据探针会把一条无索引可用的 `daily_usage` 全表扫挂到**请求入口**（`server.ts:50`）与**匿名健康端点**
  （`health.ts:32-33` 直调 `probeWorkerSchema`，无 memo 无退避）；`source` 不是任何索引的左缀。
- AGENTS.md 明确该机制只补「列」、补不回数据（`:644-645`），把数据修复塞进 schema 就绪通道会改变
  `schema.ready` 的语义。

**改法：给已有的日扫描 `runDailyUsageSelfHeal` 增一个前置阶段** `dshMarker`，照抄它自身的分页范式
（page + lookahead+1、cursor 落库、`runStatementBatches`、`completedAt`/跨天重启），
落在 `apps/web/app/features/ingest/repository/daily-self-heal.ts`：

- 状态仍写 `usage_summary_backfill_state` 的 `daily-self-heal` 行（`HealPhase` 增加 `'dshMarker'`，
  排在 `'summaries'` 前），**不加表、不加列、不加迁移**。
- 每 tick 取一页候选设备行（参数化，页大小沿用 `dailySelfHealKeyLimit = 200`）：

  ```sql
  SELECT user_id, device_id, usage_date, source, model
  FROM daily_usage
  WHERE source = 'deepseek-harness' AND unpriced = 0 AND usage_date < ?
    AND (input_tokens > 0 OR output_tokens > 0 OR cache_creation_tokens > 0
         OR cache_read_tokens > 0 OR total_tokens > 0)
    AND (user_id, device_id, usage_date, source, model) > (?, ?, ?, ?, ?)
  ORDER BY user_id, device_id, usage_date, source, model
  LIMIT ?
  ```

  逐行按主键 UPDATE 置 `unpriced = 1`。**不写 `cost_usd`**（金额留原值 0，只声明「这行不完整」）。
  谓词不用 `cost_usd = 0`：cutover 之前该来源根本不可能算出钱，条件多余且会把「四桶有量但 total 为 0」
  的行漏掉——usage-core 有意不强制 `total = 四桶之和`（`schema.test.ts:125-140` 钉住了这点）。
- **不直接写 `daily_usage_summary.unpriced`**：它是设备行取 OR 的派生列
  （`refresh.ts:84` `COALESCE(MAX(daily_usage.unpriced), 0)`，且
  `aggregate-write-guards.sqlite.test.ts:152` 已钉「只差 unpriced 也会重写」）。
  `dshMarker` 之后紧接的 `summaries` 阶段会把每张受影响摘要行推到派生值，这是唯一写入方的正确形状。
- **历史日报同样要标**（第 1 轮 B 路 P0）：`daily_report_history` 是当时口径的快照，
  0043 注释就写着「reports generated before this column read as 0」，而解析器把缺键读成 priced
  （`report-history-parser.ts:47-50`），展示只看 `unpriced`（`report-history-card.tsx:164-168`、
  `report-page.tsx:126,144-145`）。DSH 退出来源级不可用后，旧日报会把被排除的 DSH 用量显示成精确费用。
  因此再加一个阶段 `dshReportMarker`（排在 `summaries` 之后）：对 `source_split` 含
  `deepseek-harness`、`unpriced = 0` 且 `report_date < ?`（cutover）的历史行置 `unpriced = 1`。
  匹配用 `instr(source_split, 'deepseek-harness') > 0`，不用 LIKE——避开 D1 的 50 字节模式串上限。
  这是「当时这份报告的费用是下界」的正确语义，不是重算金额。
- **成本边界**：一次完整回填约等于对 `daily_usage` / `daily_report_history` 各走一遍键序扫描，
  分页摊在多个 15 分钟 tick 上；回填完成后谓词不再命中（`unpriced = 1`），日常每 tick 只多一条
  带 LIMIT 的空结果查询。`daily_usage` 没有 `source` 左缀索引，这是接受项；若上线后 D1 读配额吃紧，
  再加 `daily_usage_source_usage_date_idx`（单独一次加列迁移，属后续优化）。

**cutover 常量**：`apps/web/app/features/ingest/repository/daily-self-heal.ts` 导出
`dshPricingCutoverDate`。PR-1 落 `9999-12-31`（含义：还没有任何会计价的客户端，全部历史都该标）；
v0.10.0 的发版提交把它改成该 release 的 UTC 日期。一条测试钉住不变式：
`clientVersion < '0.10.0'` 时允许哨兵值，否则必须是真实日期——漏改会在 PR 上红，而不是静默多标。
回填只吃 `usage_date < cutover`，因此 cutover 之后新客户端算出的「真实免费价 0」永不被改判。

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
   带上 `contract.Snapshot.Unpriced`（否则 pi/grokbuild 会撞上 usage-core 对不可用来源打标记的 fail-closed）。
3. **计价接线**与 `ccusagetool/native.go:324-346` 同形，但错误一律向上抛，不吞：
   `pricing.Prepare(pricing.PrepareInput{Endpoint: env("TOKENBOARD_ENDPOINT"), StateDir,
   HookMode: env("TOKENBOARD_HOOK_MODE") == "1", ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"),
   Fetcher: options.PricingFetcher, Stderr})` → `ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})`
   → `LoadEmbeddedCorpus()` → `corpus.WithCatalogueOverrides(scope.Overrides,
   prepared.CatalogueExactOnlyModelIDs)` → `nativepricing.Cost(...)`。
   两处返回的 error 都要判（`corpus.go:186` / `overrides.go:56`），Prepare 失败让来源失败而不是回退 0。
   `WithCatalogueOverrides` 是 Corpus 的方法且无条件调用（三个现有点都无条件），不按「overrides 非空」短路。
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
   目录未发布 cache_write 率时该档取 `input * 1.25`（`corpus.go:614`），1h 档是 `input * 2.0`，
   所以这个口径是**下界方向**（偏低），与 `unpriced` 下界语义一致。本机实测 cache_write 为 0，方向性影响
   只存在于别的网关配置。`occurredAt` 进 `FindAt` 后自动吃 deepseek-v4 峰谷牌价
   （`pricing_at.go:34-40` 只认 `deepseek-v4-flash` / `-pro`；`deepseek-v4.1-flash` 不在表内 → 静态价）。
6. **计价用的模型名要与入库名一致**：传 `sessionusage.BoundedModel(event.Model)` 的结果
   （`Add` 内部也是这个名字，`sessionusage.go:92`）。`Cost` 对空名返回 `(0, false)` 不是 miss
   （`cost.go:158-160`），但 `BoundedModel` 永不为空（空/非字符串都归 `UnknownModel` = `unknown`，
   `sessionusage.go:306-316`），而目录里没有 `unknown` 键 → 走 miss → 打标。补用例：
   空名与被截断的长名都必须落 `unpriced: true`，不得静默记 0。
7. `missingPricing == true` -> 快照 `unpriced: true`、`costUsd` 取已定价部分。整行同一个 `(date, model)`，
   所以不存在 claude 那种「父行分摊」需求；跨天/跨峰谷由逐事件计价解决。
8. **wiring 补齐**（B 路 P1-4）：`collect.Options` 已有 `StateDir` / `EndpointOrigin` / `EnvValue`
   （`collect.go:24-42`），但 DSH 的 `register.go:16-24` 只往下传 Timezone/Since/Stderr/Env。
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
   与目录单价手算对得上（本机 25 个 session 的粗算量级约 660 美元：input 632.8 / output 8.4 /
   cache_read 25.1，未含 cache_write；用它做数量级对照，不做逐位对照）。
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
- 回填阶段用例（`daily-self-heal.sqlite.test.ts` 或新文件，先红后绿）：cutover 前的 DSH 设备行被标；
  cutover 之后的行不动；四桶有量但 `total_tokens = 0` 的行也要标（钉住谓词不依赖 total）；
  分页推进与游标续跑；跑完谓词不再命中；summaries 阶段把设备行的 OR 推到 `daily_usage_summary`；
  历史日报按 `instr(source_split, 'deepseek-harness')` 命中并打标、LIKE 长度不触发 D1 模式串限制。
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
  DSH 行，这些行会按精确 `$0.00` 显示。cutover 之前的 `usage_date` 会被 `dshMarker` 阶段补标
  （每天推进一页），所以「窗口结束后仍在精确 0」只剩 cutover 之后写入、且客户端始终没升级的那批。
  接受：不做服务端按来源特例（会硬编码来源列表），也不为此推迟宽化（会违反「先宽化后收紧」）。
- **服务端改 `unpriced` 会让行值与该行 `snapshot_hash` 的 payload 不再一致**，而 `/check` 只比哈希
  （`service.ts:35-42`），这条差异不会被任何修复路径发现或回滚。这是本设计有意造成的例外：
  动的是「完整性标记」而不是 token 或金额，`snapshotHash` 的用途仍是行身份，不改身份/金额语义。
  若将来有代码假设「行业务值 == 该 hash 的 payload」，这批行会绊倒它——写在这里作为该假设的例外清单。
- **cutover 边界上的真实免费价**：v0.10.0 客户端在发布后 7 天重扫窗口内重传 `usage_date < cutover`
  的行时，若该行模型牌价确实是 0，会被 `dshMarker` 误标成未定价下界。影响是「少报一个精确 0」，
  不是算错钱；接受，并在发版说明里写清 cutover 取值。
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

三路独立收敛、且我已回源码逐条复核成立的三条：

1. 计价结果会被 `sessionusage.Aggregate` 丢弃（`costAvailable=false` 不写成本，且该层无 `unpriced` 承载）。
2. `ModeDisplay` 在 `ReportedCost == nil` 时返回 `(0, false)`，不打标——配了 `mode: "display"` 的机器
   会产出本设计要消灭的伪精确 `$0.00`。
3. worker-schema 的数据步骤会把一个语法错误探针（`probeSql([])` = `SELECT () AS ok`）带进
   `schema.ready` 这条告警通道，并与 `worker-schema.sqlite.test.ts:240/291/322` 三道断言冲突。

原设计据此重写：§2 的载体从「迁移 + worker-schema 数据步骤」换成既有 cron 扫描的新阶段，
§3 的落点从「快照组装处」改到「折叠前逐事件计价 + 共享层承载标记」，并补上原稿漏掉的
历史日报标记、硬编码文案面与 provider wiring。B 路的 P1-5（`total_tokens > 0` 漏行）与
A1 的 P2-1（`lnSql` 应为 `billableCostSql`）等逐条修订见正文；A1 的 P3-2（"全包 0 命中"口径过宽）
与 B 的 P1-7（外部证据不可复核）通过收窄表述与在 §调研结论 1 写入包内文件 sha256 解决。
