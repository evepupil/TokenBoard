# DeepSeek Harness 费用计价改造设计

日期：2026-12-26 · 状态：draft（待循环评审）
需求来源：用户指令「deepseek harness 的价格不能再说不可用了，不管你用什么手段，注意要适配最新版本的情况」。

## 问题

TokenBoard 把 `deepseek-harness` 列为费用不可用来源：采集端恒传 `costUsd: 0`，服务端 ingest 对该来源的
`costUsd > 0` fail-closed，Web/日报/排行榜/CSV/公开卡片统一显示「DeepSeek Harness 费用不可用」。
用户要求 DSH 的费用变成可用且准确。

## 调研结论（全部实证，2026-12-26）

1. **DSH 自报成本不存在。** 最新 npm `latest = 0.3.0-rc.5` 与 `alpha = 0.4.0-alpha.2` 的官方持久化 schema
   （`docs/persistence-schema.json`，节点数 690 / 695）中，usage 类型只有
   `inputTokens`（必填）、`outputTokens`（必填）、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`、
   `totalTokens`，**没有任何 cost/price/billing/quota 字段**；两版全包对 cost 词表扫描均为 0 命中。
   自报路线被上游数据源本身堵死。
2. **最新版本的日志格式已被现客户端支持。** 两版 `SessionHeader` 的类型 digest 相同
   （`41f2693ae216…`），会话日志格式未变；本机 dsh 0.2.2-rc.5 实测写
   `~/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd`，Go provider 的 `maxSessionFormatVersion = 4`
   覆盖之，高于 4 继续 fail-closed。
3. **token 桶语义与 TokenBoard 快照模型一致。** 官方 `docs/subsystems/llm-streaming.md` L350-353 明确：
   counts 是 DISJOINT 的——`inputTokens` 只含未缓存输入，缓存读写单列（计费输入 = 三桶相加），
   上游把 DeepSeek `prompt_tokens` 里的缓存命中已减出。`reasoningTokens` 已含在 `outputTokens` 内
   （provider 注释同口径）。因此四个桶可直接映射到 `nativepricing.Usage`，无需差分或折算。
4. **当前实际模型名有牌价。** 本机日志模型全部为 `deepseek-v4.1-flash`；该键在嵌入式目录
   （`internal/nativepricing/data/models-dev-pricing.json`）有精确条目，线上 models.dev 也有同名键
   （多 owner 前缀变体）。未来新模型名靠目录同步 + `unpriced` 兜底，不猜价。
5. **`unpriced` 协议与计价管道都是现成的。** `unpriced: true` 标记（v0.7.x，migration 0042/0043）贯通
   采集、存储与展示，语义正是「本行部分用量无价，costUsd 只是已定价部分」；provider 侧
   `pricing.Prepare → ResolveScope → LoadEmbeddedCorpus → WithCatalogueOverrides → nativepricing.Cost`
   的接线在 claudecode（`native.go:190-350`）、codex、ccusagetool 三处已有完整先例。

## 目标

- 新采集的 DSH 行按动态定价目录计算 `costUsd`；目录 miss 的行落 `unpriced: true` 下界。
- 服务端与 Web 不再把 DSH 列为费用不可用来源；展示消费方由 `costUnavailableSources` 常量派生，自动传播。
- **存量** DSH 行（历史上以 0 成本入库）回填 `unpriced = 1`，让界面显示「未定价/下界」而不是伪造的 `$0.00` 精确值。
- 适配最新 dsh（0.3.0-rc.5 与 0.4.0-alpha.2 均已核实）；未来版本格式 bump 仍 fail-closed。

## 非目标

- Grok Build 维持费用不可用（本次只处理用户点名的 DSH）。
- 服务端不批量重算历史 `costUsd`（既有原则「动态定价只作用于新采集」；客户端重传在 rescan 窗口内覆盖是
  upsert 既有语义）。
- 不改 12 个 ccusage 工具来源与 OpenCode/Pi 的自报费用口径。

## 方案对比

- **A（选定）：采集端目录计价 + `unpriced` 兜底 + 存量回填。** 复用三条已验证管道，计费面仍在采集端
  （与 `snapshotHash`、upsert、/check 修复路径的全部既有假设一致）；miss 行不猜价。
- B（否决）：服务端按 token 桶现算成本。`daily_usage` 虽存有四个桶列，但这会造成第二个计价面：
  报表生成时刻的牌价与采集时刻不一致（历史日报会随目录变动漂移）、leaderboards/CSV/卡片/通知五处 SQL
  要再长一套计价分支、且与其余来源「客户端定价上报」的架构相悖。收益不比 A 多。
- C（否决）：等 DSH 上游自报成本。两版实证零字段，被动等待不满足需求；若上游将来加了 cost，
  `nativepricing` 的 ModeAuto 本来就优先采信上报成本，届时只需把 `ReportedCost` 接上，另起变更。

## 设计

### 1. 服务端先行（先宽化，PR-1）

按版本兼容规则「服务端先宽化、后收紧」，以下改动先合入 master（Workers Builds 自动部署 chaosyn），
客户端后发：

1. `packages/usage-core/src/schema.ts`：`costUnavailableSources` 移除 `'deepseek-harness'`，
   `costUnavailableMessages` 删除对应条目；`schema.test.ts` 同步（dsh `costUsd > 0` 合法、
   antigravity 三类与 grok-build 仍被拒）。
2. `clients/go/internal/contract/contract.go`：`costUnavailableSources` 镜像 map 移除 dsh 条目，
   `contract_test.go` 的 `usageCoreCostUnavailableSources` 镜像同步；补「dsh costUsd>0 通过 Validate」用例。
3. `apps/web/app/features/usage/source-format.ts`：`costUnavailableLabels` 删除 dsh 行；
   `source-format.test.ts` 同步。其余消费方（`usage-cost.ts` 的 `lnSql` → trend / summary /
   leaderboards / report-queries / public-card totals / deduped-daily-usage）全部由常量派生，无需逐处修改。
4. `apps/web/app/lib/version.ts`：`serverVersion` `0.5.0 → 0.6.0`（新面 MINOR），README Server 徽章随动，
   `version.test.ts` 钉住。

### 2. 存量回填：worker-schema 数据步骤（PR-1）

**迁移 `apps/web/db/migrations/0045_dsh_backfill_unpriced.sql`**（列名已对 `db/schema.ts` 核实）：

```sql
UPDATE daily_usage SET unpriced = 1
 WHERE source = 'deepseek-harness' AND cost_usd = 0 AND unpriced = 0 AND total_tokens > 0;
UPDATE daily_usage_summary SET unpriced = 1
 WHERE source = 'deepseek-harness' AND cost_usd = 0 AND unpriced = 0 AND total_tokens > 0;
```

- `total_tokens > 0` 排除全零占位行（那是合法的 0，不是「无价」）。
- `daily_report_history` 不回改：历史日报是当时口径的快照，按「先加后切不追改」保持原样。
- 两条 UPDATE 幂等（`unpriced = 0` 条件天然 once-only），私人部署路径 `pnpm run deploy` 先经
  wrangler 迁移执行；即使账本与 Worker 分叉重跑也只影响仍为 0 的行。

**`apps/web/app/db/worker-schema.ts` 扩展**：现有步骤的 probe 由 `probeSql(targets)` 按「目标列存在」生成，
数据回填没有新列可探——给 `WorkerSchemaStep` 增加可选的显式 `probe`（缺省仍自动生成）与 `dataStep: true`
标记；该步骤 probe 为「还有没有待回填的行」：

```sql
SELECT CASE WHEN EXISTS (SELECT 1 FROM daily_usage WHERE source = 'deepseek-harness'
       AND cost_usd = 0 AND unpriced = 0 AND total_tokens > 0) THEN 0 ELSE 1 END AS ok
```

（summary 表并入同一条 EXISTS 检查，避免两步互相遮蔽；两条 UPDATE 都在该步骤 `sql` 内。）

- 应用后 probe 即真、15 分钟重探一次保持幂等；若旧客户端当天重传把行覆回 `unpriced = 0`，
  下一个 tick 自动补回（自愈）。
- `verify-worker-schema.sql` 不加列探针（本迁移不增列）；`deploy-config.test.ts` 的列集合比对按数据步骤豁免，
  `worker-schema.sqlite.test.ts` 补数据步骤用例（旧行回填、全零行不动、已定价行不动、幂等重跑）。
- D1 模式串限制不涉及（精确等值，无 LIKE/GLOB）。

### 3. 客户端计价（PR-2，发版 v0.10.0）

`clients/go/internal/collect/providers/deepseekharness/deepseekharness.go` 的快照组装处（
`usageEvent` → 快照的现路径）接入与 claudecode 同形的计价：

1. `pricing.Prepare(pricing.PrepareInput{Endpoint: env("TOKENBOARD_ENDPOINT"), StateDir, HookMode: false,
   ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"), Fetcher, Stderr})`——DSH 不装 hook、不进 hook 采集，
   `HookMode` 恒 false；Prepare 失败让来源失败并报错，不静默回退 0。
2. `scope := prepared.ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})`——`dsh` 不是 ccusage 的
   agent，正常配置下命中的是 root defaults 层；用户若愿意仍可在 ccusage config 里按
   `commands["dsh daily"]` 这类层名单独给 DSH 配 overrides（与工具源命令名同构，ResolveScope 天然支持）。
3. `corpus, _ := nativepricing.LoadEmbeddedCorpus()`；`scope.Overrides` 非空时
   `WithCatalogueOverrides(scope.Overrides, prepared.CatalogueExactOnlyModelIDs)`。
4. 每条 usage 行：`nativepricing.Cost(corpus, model, nativepricing.Usage{Input: input, Output: output,
   CacheCreate5m: cacheCreation, CacheRead: cacheRead, ReportedCost: nil}, occurredAt, mode, false, false)`。
   - DSH 的 `cacheWriteTokens` 无 5m/1h 拆分，全部按 `CacheCreate5m` 入账（`cost.go` 文档注释规定的
     无拆分口径，与 ccusage 一致）。
   - `occurredAt` 进 `FindAt` 后自动吃 deepseek-v4 系峰谷牌价（`applyDeepSeekV4Schedule` 已有；
     `deepseek-v4.1-flash` 不在 schedule 表则用静态价，行为正确）。
   - mode 映射沿用 `toolCostMode`（auto/calculate/display）。DSH 行 `ReportedCost` 恒 nil，
     ModeAuto/ModeCalculate 都走目录；ModeDisplay 对无自报成本的行按目录 miss 同款处理
     （`unpriced: true`、成本记已定价部分），具体 ladder 行为以 `Cost` 现实现为准并写测试钉住。
   - `missingPricing == true` → 快照打 `unpriced: true`，`costUsd` 保留 0（该来源无「部分行有价、
     父行分摊」的需求，不像 claude 那样做分母扣减；跨桶整行要么有价要么无价，因为整行同一个模型名）。
5. 快照 hash 自然随 `costUsd`/`unpriced` 变化（`HashPayload` 已含），服务端 upsert 覆盖是既有语义。
6. 每日未定价行的 stderr 提示沿用 claude `reportUnpriced` 口径（endpoint 配置存在时才播报）。

### 4. 文档与版本面（PR-1 与发版提交）

- `AGENTS.md`：「费用可用性：OpenCode 和 Pi 自报费用……Grok Build 和 DSH 不提供费用」改为 DSH 按目录
  计价 + `unpriced` 兜底、Grok 维持不可用；「这 12 个来源不做动态定价 prepare」不动（DSH 不是工具源）；
  OpenCode/Pi/Grok/DSH 约束小节同步。
- `docs/specs/go-client-spec.md`：DSH 来源段更新计价口径；`docs/specs/README.md` 索引加本设计行。
- CHANGELOG：`[Unreleased]` 先记服务端段（宽化 + 回填），发版提交落 `[0.10.0]`（客户端计价），
  `clientVersion = 0.10.0`、README Client 徽章、SKILL.md latest release 行同提交。

### 5. 发布顺序与门禁

1. PR-1（服务端 + 回填 + serverVersion）合 master → Workers Builds 自动部署 chaosyn。
2. 部署后验收：`/api/v1/health` 的 `schema.ready === true` 且 `pending` 不含 0045 步骤；
   抽样确认存量 dsh 行显示为未定价下界。
3. PR-2（Go 计价 + 测试 + goldens 重铸）过全部门禁后合 master。
4. 发版提交（clientVersion 0.10.0 等四处版本面）→ tag `v0.10.0` → release → 本机
   `tokenboard self-update --tag v0.10.0` 实测一轮 sync：DSH 行 `costUsd > 0` 且与目录单价手算一致。
5. 任何一步失败按发版规则回滚或修复重发，不留不可下载版本。

### 6. 测试与验证清单

- Go：`cd clients/go && go test ./... -race -count=1`；新增 DSH 计价用例（可定价模型 → cost>0；
  目录 miss → `unpriced`；config overrides 命中；exact-only 键；Prepare 失败 → 来源失败；
  cacheWrite 全按 5m 档）。
- preview goldens：`clients/go/internal/cli/testdata/preview-goldens/deepseek-harness.json` 因计价变化
  必须重铸（`UPDATE_PREVIEW_GOLDENS=1 go test ./internal/cli -run TestPreviewGoldensMatchFixtures`），
  diff 逐行审查后提交。
- usage-core：`pnpm -r test packages/usage-core`；contract 镜像测试。
- worker-schema：`bun`/`node --test` 的既有 `worker-schema.sqlite.test.ts` 先红后绿（数据步骤机制）。
- Web：`pnpm test`、`pnpm typecheck`、`version.test.ts`、`deploy-config.test.ts`。
- 本机真机：升级 v0.10.0 后跑一轮 `sync`，看 DSH 行费用与 `unpriced`；dashboard/排行榜/CSV 抽查展示口径。

## 已知边界与接受项

- **服务端部署后、客户端升级前的窗口**：旧客户端当天仍上传 `costUsd = 0` 的 DSH 行，upsert 覆盖语义会把
  当天已回填行短暂覆回「定价 0」；Worker 每 15 分钟的重探会补回，且窗口内当天视图误差 ≤1 个同步周期。
  接受（不为此加服务端例外分支——那会硬编码来源列表，违反派生原则）。
- **窗口外（>7 天）的存量行**永远保持「unpriced 下界 0 成本」显示，这是诚实口径（当时确实没计价）。
- 未来 dsh 会话格式 >4：继续 fail-closed 报来源失败，发版周期跟 npm latest 核对。
- 目录里 deepseek 系价格若 models.dev 有误或含峰谷 schedule，本方案按目录面值入账；纠错走目录侧，
  不在 DSH provider 里做例外。
