# DeepSeek Harness 费用计价（PR-1 服务端宽化 + PR-2 客户端计价）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `deepseek-harness` 不再是「费用不可用」来源 —— 服务端先宽化接受它上报的成本（PR-1，`serverVersion 0.6.0`），Go 客户端按内置定价目录逐事件计价并以 `unpriced` 下界兜底（PR-2，发版 v0.10.0）。

**Architecture:** 单一计费面留在采集端：DSH provider 在 `sessionusage` 折叠之前逐事件调用 `internal/nativepricing`，缺价的行打 `unpriced: true` 而绝不猜价；服务端只撤销对该来源的 fail-closed 与「不可用」标注，成本仍然只由客户端上报。`costUnavailableSources` 是唯一定义点，Web 的标签、SQL 与卡片全部由它派生。

**Tech Stack:** TypeScript（Zod + HonoX + Cloudflare Workers/D1；`packages/usage-core` 与 `apps/web` 的测试脚本都是 `vitest run --passWithNoTests`，`skills/tokenboard/scripts/*.test.mjs` 用 `node --test`）、Go 1.27（`clients/go`）、pnpm workspace、Goreleaser、wrangler。

**Spec:** `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md`（§1 服务端宽化、§3 客户端计价、§4 三版文案、§5 发布顺序、§6 测试与门禁清单）。设计稿经第 1–9 轮评审，第 8 轮两席判「无 P0/P1/P2，同意进入开发」。

**不在本计划内：** 存量行与历史日报的 `unpriced` 标记回填（PR-1b，设计稿 §2）。按第 3 轮裁定它在 v0.10.0 发布之后单独评审、单独上线，届时 cutover 常量就是真实发布日；它另有一份计划文件。本计划的任何任务都不得顺手实现回填。

## Global Constraints

- 用户当次指令覆盖仓库既有口径「Grok Build 和 DSH 不提供费用，`costUsd` 只能置 0」（`AGENTS.md:183`）；本计划只改 DSH，Grok Build 与 Antigravity 三类仍是费用不可用来源。
- 服务端先宽化、后收紧：PR-1 必须先于 v0.10.0 客户端合入 master。禁止用「强制最低客户端版本」替代这条。
- 费用不可用来源统一由 `costUnavailableSources` 声明，展示与 SQL 消费方必须由它派生，禁止硬编码来源列表（`AGENTS.md` 不变量）。
- 动态定价只作用于新采集；不做服务端批量重算历史 `costUsd`，不在 upsert 里为 DSH 开特例分支。
- 版本面：`serverVersion` 在改变用户可见行为的部署 bump（新面 bump minor），`clientVersion` 随发版提交 bump 且先于 tag 落地；README 徽章、SKILL.md latest release 行、CHANGELOG 版本段由 `apps/web/app/lib/version.test.ts` 钉住，四处必须同改。
- 已发布的 tag 不得移动或删除；发版顺序 = CI 绿 → 发版提交（版本号 + changelog 同提交）→ annotated tag → 构建发布 → 从 release 装一遍验证 → 回写 Release Notes。
- 提交信息用仓库历史风格（`feat(...)` / `fix(...)` / `test(...)` / `docs:`），标题祈使句；不在 master 上开发，一个分支只做一件事。
- 代码与注释不使用 emoji；用户可见标签沿用现有中文措辞（`费用不可用`、`未定价`、`含未定价模型，未计入费用`）。
- 验证命令（白天只跑与本任务相关的定向测试，全量留到提交前）：
  - TS：`pnpm --filter @tokenboard/usage-core test`、`pnpm test`、`pnpm typecheck`；**跑单个 web 文件必须用** `pnpm --filter @tokenboard/web exec vitest run <相对 apps/web 的路径>` —— `pnpm --filter @tokenboard/web test -- <pattern>` 不过滤（实测展开成 `vitest run --passWithNoTests -- <pattern>` 后 148 个文件全跑）
  - Go：`cd clients/go && go test ./... -race -count=1`（`-count=1` 不可省：镜像测试读模块外源文件，Go 测试缓存不追踪）
  - Go 跨平台：`go vet ./...`、`GOOS=windows go build ./...`
  - skill：`node --test skills/tokenboard/scripts/*.test.mjs`
- 密钥、upload token、`~/.tokenboard/config.json` 内容不得进入代码、提交、日志或输出。
- 本计划两个 PR 都**不碰**回填：不动 `runDailyUsageSelfHeal` 的三阶段，不动
  `apps/web/app/features/ingest/daily-self-heal.sqlite.test.ts:81-93`，不往 `runScheduledTasks` 的
  `Promise.allSettled` 列表加一路 runner。往该列表加一路是 PR-1b 的活，届时 `apps/web/app/server.test.ts:1003`
  与 `:1099` 的 `db.batch` 精确计数断言要一并改（设计稿 §6）。
- Tasks 1、2、3 已落地（`72ae02c7` + `a785089a`、`2353fafa` + `e573825c`、`c28bb3ae`），本文对应步骤已勾，
  别重跑。「Task 1 改常量」与「Task 3 改 web 断言」之间 web 包对 DSH 的断言是**计划内的红**（usage-core 被
  以源码消费，常量一变下游测试即红），不是回归：不许为此回退 Task 1，也不许在 Task 1 里顺手改 web 文件
  —— 那是 Task 3 的验收范围（第 1 轮复核 R1）。

## Review Focus

设计稿的判据覆盖不到、但真会伤到用户输入形态的分支。每行在下面对应任务的步骤里钉一条用例。

- 老客户端（v0.9.0 及更早）在 PR-1 上线后仍上报 DSH `costUsd: 0`：服务端必须照收不误，且这批行会显示为精确 `$0.00` —— 这是设计稿有意接受的中间态（§4 第 1 版、§已知边界第 1 段），实现不得偷偷加「零成本即下界」的推断。**展示侧**钉在 Task 3 Step 1（`formatSourceCostNote` 为空、`unpriced = false` 的行不带下界标注），**接收侧**钉在 Task 1b（usage-core 与 Go 契约各一条零成本接受断言 + 一次做坏验证）。
- 配了 root `defaults.mode: "display"` 的机器（Task 6）：DSH 没有自报成本，`ModeDisplay` 在 `nativepricing/cost.go:146-149` 直接返回 `(0, false)`，会把全部行写成精确 `$0.00` 且不打标。DSH 必须恒用 `ModeCalculate`。
- 目录查不到价、模型名被 `sessionusage.BoundedModel` UTF-16 截断、或模型名归到 `unknown`（Task 6）：三种都必须落 `unpriced: true`，不得静默记 0，也不得被 fuzzy 匹配顶替成别的键。
- 定价准备链（`pricing.Prepare` / `LoadEmbeddedCorpus` / `WithCatalogueOverrides`）任一步失败（Task 6）：DSH 来源必须失败并可见，不得回退成 `costUsd = 0` 继续上传。
- 同一 `(usage_date, model)` 里既有有价行又有缺价行（Task 5），以及跨 DeepSeek 峰谷窗口（Task 6）：成本只累加已定价部分，标记取 OR，且每个事件用它自己的 `OccurredAt` 计价。

---

### Task 1: usage-core 撤销 DSH 的费用不可用声明

**Files:**
- Modify: `packages/usage-core/src/schema.ts:69-82`（注释 `:69-74`、常量 `:75`、消息表 `:77-82`）
- Test: `packages/usage-core/src/schema.test.ts:142-154`

**Interfaces:**
- Consumes: 无（这是定义点）
- Produces: `costUnavailableSources = ['antigravity-cli', 'antigravity', 'antigravity-ide', 'grok-build']`（DSH 已移除）、`isCostUnavailableSource('deepseek-harness') === false`。Web 标签表（Task 3）与 Go 镜像（Task 2）都跟着这份集合走。

- [x] **Step 1: 改 `schema.test.ts` 的拒绝用例，让它先红**

把 `test('rejects costs from sources that cannot report one')`（`:142-154`）里 DSH 的两处断言反转，并保留 grok-build 与 Antigravity 三类仍被拒：

```ts
expect(() => usageSnapshotSchema.parse({ ...baseSnapshot, source: 'grok-build', costUsd: 0.01 })).toThrow(
  'Grok Build source costs are unavailable'
)
expect(usageSnapshotSchema.parse({ ...baseSnapshot, source: 'deepseek-harness', costUsd: 0.01 }).costUsd).toBe(0.01)

for (const source of ['antigravity-cli', 'antigravity', 'antigravity-ide', 'grok-build'] as const) {
  expect(() => usageSnapshotSchema.parse({ ...baseSnapshot, source, costUsd: 0.01 })).toThrow(
    'source costs are unavailable'
  )
  // a785089a 落地时还多了一行：这四个来源的零成本必须被接受（守卫不是把 0 也拒掉）。
  expect(usageSnapshotSchema.parse({ ...baseSnapshot, source, costUsd: 0 }).source).toBe(source)
}
```

**注意这支循环不含 DSH**：`schema.test.ts` 里 DSH 只有 `costUsd: 0.01` 的正向接受，**没有**零成本接受断言
（第 1 轮复核 R3）。Review Focus 第 1 条的接收侧由 **Task 1b** 显式补上，别以为这里已经有了。

同文件 `:256` 那条 `grok-build` + `unpriced: true` 的用例保持不动，另加一条 DSH 的对照（DSH 允许标记与正成本共存，`schema.ts` 只拒把标记安在费用不可用来源上）：

```ts
expect(() =>
  usageSnapshotSchema.parse({ ...baseSnapshot, source: 'deepseek-harness', costUsd: 1.5, unpriced: true })
).not.toThrow()
```

- [x] **Step 2: 跑测试确认因 DSH 仍被拒而失败**

Run: `pnpm --filter @tokenboard/usage-core test`
Expected: FAIL，失败信息含 `DeepSeek Harness source costs are unavailable`

- [x] **Step 3: 从常量与消息表里删掉 DSH，并按原因重写注释**

常量 `:75` 删除 `'deepseek-harness'` 一项，`:77-82` 的 `costUnavailableMessages` 删除该条目。`:69-74` 的注释按设计稿 §1.1 分两类重写（Antigravity 三类与 Grok Build 属「本地记录里没有成本字段，且政策禁止从定价表推算」；已宽化的来源不再列举）。注释只写现行结论，不留「DSH 曾经在这里」的变更史。

- [x] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @tokenboard/usage-core test`
Expected: PASS（含 `reports which sources cannot carry a cost` 派生断言仍绿）

- [x] **Step 5: 提交**

```bash
git add packages/usage-core/src/schema.ts packages/usage-core/src/schema.test.ts
git commit -m "feat(usage-core): let deepseek-harness report a cost"
```

---

### Task 1b: 显式钉住「DSH 的零成本行仍被接受」（补漏，落在 **Task 4 Step 6 开 PR-1 之前**）

**为什么单独一支**：Review Focus 第 1 条要求「老客户端（v0.9.0 及更早）上报的 DSH `costUsd: 0` 行必须照收」。
展示侧 Task 3 已钉，**接收侧**在 Task 1/2 里没有对应用例 —— 两侧当时只测了 DSH 的正成本。
这不是推断能补的：设计稿「服务端先宽化、后收紧」那条规则要防的正是后来的收紧把老客户端的行挡掉，
而一次收紧只要改一行校验就会让老客户端整批 400（G1 的 24h 暂停路径）。

**Files:**
- Test: `packages/usage-core/src/schema.test.ts:142-160`（既有 `rejects costs from sources that cannot report one`；Task 1b 插入 6 行后区间尾部从 `:155` 移到 `:160`）
- Test: `clients/go/internal/contract/contract_test.go:587-`（既有 `TestDeepSeekHarnessMayReportCostAndUnpricedMarker`）

- [ ] **Step 1: 两侧各补一条零成本接受断言，先跑确认它们当下就绿**

```ts
// schema.test.ts，紧接 :146 那条 0.01 正向断言之后
expect(usageSnapshotSchema.parse({ ...baseSnapshot, source: 'deepseek-harness', costUsd: 0 }).source).toBe(
  'deepseek-harness'
)
```

```go
// contract_test.go，同一用例里再加一个 zero 快照（沿用 priced 的构造）
zero := goldenSnapshotByName(t, "base")
zero.Source = SourceDeepSeekHarness
zero.CostUSD = 0
if err := zero.Validate(); err != nil {
	t.Fatalf("zero-cost DSH snapshot rejected: %v", err)
}
```

Run: `pnpm --filter @tokenboard/usage-core test`；`cd clients/go && go test ./internal/contract -count=1`
Expected: PASS —— 这两条是**回归护栏**，不是新功能，落地即绿是正确的。

- [ ] **Step 2: 做坏一次，确认它真能变红**

**注入点必须是「DSH 专属拒零」形状。** 两种看着自然的写法都打不到新断言，各自都实测/推导过：

- 「把 DSH 塞回集合」——**无效**（Task 1b 席注入 1/2 实测，`task-1b-report.md` §3.2、§3.3）：
  两侧成本闸只拦正数（`schema.ts:158` = `isCostUnavailableSource(snapshot.source) && snapshot.costUsd > 0`、
  `contract.go:534` = `blocked && s.CostUSD > 0`），放回集合永远拒不掉 `costUsd: 0` 的行。
  「两侧测试函数都红」是字面满足，红的是既有钉，新断言没被证明。
- 「只把 `> 0` 改成 `>= 0`」——**同样无效**，这是我上一版（`46333186`）留下的错，被第 3 轮复评判为 P1：
  谓词是**合取式**，DSH 不在四源集合里（`schema.ts:75`、`contract.go:116-121`），首项已为假，
  改第二个连词对 DSH 行完全不起作用。「新断言排在前面」也救不回来 —— 变异本身不产生失败，
  挪到最前只是先绿一遍。

真正能红的形状是「今后有人以『DSH 现在必须报成本』为由把零当成非法值」那一次收紧。两侧各写一条：

```ts
// packages/usage-core/src/schema.ts 的 superRefine 内
if (snapshot.source === 'deepseek-harness' && snapshot.costUsd === 0) {
  ctx.addIssue({ code: 'custom', path: ['costUsd'], message: 'deepseek-harness rows must report a cost' })
}
```

```go
// clients/go/internal/contract/contract.go 的 Validate 内
if s.Source == SourceDeepSeekHarness && s.CostUSD == 0 {
    return errors.New("deepseek-harness rows must report a cost")
}
```

跑 Step 1 两条命令，红点必须落在**新增的那两行**上（TS 侧 `rejects costs from sources that cannot report one`
里新加的 DSH 零成本 `parse`；Go 侧 `TestDeepSeekHarnessMayReportCostAndUnpricedMarker` 里新加的 `zero` 段），
不是「文件里有断言红」—— 报告要写清红点的文件与行号。
同一用例里被 `t.Fatalf` 挡在后面的断言属**未执行**、不是通过（Go 侧 `priced` 通过、`marked` 两条没跑就是这个形状），
写报告时分开说。

Web 侧的标注断言另要两个注入点，形状也必须专打各自那一面（按内容认，别写死行号，它会随增删位移）：
把 `formatCostIncompleteNotice` 里 unpriced 那半丢掉 → 只红「聚合标注等于 `unpricedCostNotice`」那条；
把 `source-format.ts:109` 的 `modelSourceSplit?.length` 松成 `!== undefined`（空数组也算有答案）→
只红 `reportSourceSplit` 含真不可用来源的那条对照用例。
**写动机时注意跨文件已有间接覆盖**：`formatCostIncompleteNotice` 的输出被 `dashboard-preview.test.tsx`
与 `usage-details-panel.test.tsx` 断过，空数组回退分支 `adapters.test.ts:294-305` 也钉过 —— 新用例的独占价值在
「失败点落在本函数」，别说成「此前无人可抓」（第 3 轮复评第 5 条）。

做坏路径二选一并写进报告，别两句并存：
**在本仓工作树里改、还原后用 `git diff` 确认干净**（本任务取这条 —— 副本不在仓里时 `git diff` 看不到它），
或仓外副本 + `cmp` 逐字节核对（[[mutation-test-restore-discipline]]）。

- [ ] **Step 3: 提交（分支写死，别让执行席自己拍）**

本步在 **`feat/dsh-server-widening`** 上提交，**必须在 Task 4 Step 6 开 PR-1 之前完成** —— 这两个文件正是
PR-1 那批（Task 1/2 改的就是它们）；拖到 Task 5 Step 0 切出 `feat/dsh-client-pricing` 之后就变成
「PR-1 带着接收侧无断言的状态合入」，而这条补漏要防的恰是那个形状（第 2 轮复核 三-2）。
若确实因席位冲突延后，就同时在本节标题与 Step 3 写明「接收侧护栏随 PR-2 落地」，别留给 reviewer 误判。

```bash
git branch --show-current           # 必须是 feat/dsh-server-widening，不是就先停下
git add packages/usage-core/src/schema.test.ts clients/go/internal/contract/contract_test.go \
        apps/web/app/features/usage/source-format.test.ts
git commit -m "test(contract): pin zero-cost acceptance for deepseek-harness rows"
```

**Interfaces:** 无新增导出；只加断言。

---

### Task 2: Go 契约层镜像同步

**Files:**
- Modify: `clients/go/internal/contract/contract.go:111-121`（注释 `:111-115`、map `:116-121`）
- Test: `clients/go/internal/contract/contract_test.go:540-549`（镜像表）与同文件的成本校验用例

**Interfaces:**
- Consumes: Task 1 的集合口径（四处来源）
- Produces: `contract.Validate` 对 `SourceDeepSeekHarness` 的 `costUsd > 0` 与 `Unpriced = true` 均放行；`TestCostUnavailableSourcesMatchUsageCore` 的期望集合同步为四源。

- [x] **Step 1: 先改镜像表与用例，让它红**

`contract_test.go:544-549` 的 `usageCoreCostUnavailableSources` 删掉 `"deepseek-harness"`。新增一条用例，钉「DSH 上报正成本与 `unpriced` 都通过 `Validate`」（这是 Task 6/7 客户端计价能上传的前提）：

```go
func TestDeepSeekHarnessMayReportCostAndUnpricedMarker(t *testing.T) {
  priced := goldenSnapshotByName(t, "base")
  priced.Source = SourceDeepSeekHarness
  priced.CostUSD = 2.25
  if err := priced.Validate(); err != nil {
    t.Fatalf("priced DSH snapshot rejected: %v", err)
  }
  marked := priced
  marked.Unpriced = true
  if err := marked.Validate(); err != nil {
    t.Fatalf("DSH snapshot with unpriced marker rejected: %v", err)
  }
}
```

- [x] **Step 2: 跑测试确认因 map 仍含 DSH 而失败**

Run: `cd clients/go && go test ./internal/contract -run 'TestCostUnavailableSourcesMatchUsageCore|TestDeepSeekHarnessMayReportCostAndUnpricedMarker' -count=1`
Expected: FAIL（两条都红：parity 用例报 DSH 期望被拒、新用例报 rejected: DeepSeek Harness source costs are unavailable）

- [x] **Step 3: 删除 map 条目并重写注释**

map `:116-121` 删 `SourceDeepSeekHarness` 一行；`:111-115` 注释与 Task 1 的 `schema.ts` 注释同义改写（两侧口径必须一致）。

- [x] **Step 4: 跑包测试确认通过**

Run: `cd clients/go && go test ./internal/contract -race -count=1`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add clients/go/internal/contract/contract.go clients/go/internal/contract/contract_test.go
git commit -m "feat(contract): drop deepseek-harness from the cost-unavailable set"
```

### Task 3: Web 展示标签与写死列表的断言同步

**Files:**
- Modify: `apps/web/app/features/usage/source-format.ts:4-10`
- Test: `apps/web/app/features/usage/source-format.test.ts:60-84,108-110`、`apps/web/app/lib/usage-cost.test.ts:7`、`apps/web/app/features/leaderboards/queries.test.ts:123,127`、`apps/web/app/features/public-card/service.test.ts:120,125,128,131`、`apps/web/app/features/leaderboards/components/leaderboard-panel.test.tsx:168`

**Interfaces:**
- Consumes: Task 1 导出的 `costUnavailableSources`
- Produces: `costUnavailableSourceNames()` 返回 `['Antigravity', 'Grok Build']`；`formatSourceCostNote('deepseek-harness')` 返回空串；`hasUnavailableCostSource` / `formatUnavailableCostLabel` / `formatCostUnavailableNotice` 对 DSH 一律不再报「费用不可用」。实现层（`usage-cost.ts:4,8` 的 `costUnavailableSourcesSql` / `billableCostSql`）由常量自动派生，不需要逐处改。

- [x] **Step 1: 改 `source-format.test.ts` 的既有断言，让它先红**

`:77-84` 的用例（`treats Grok Build and DeepSeek Harness cost as unavailable`）里删掉 DSH 两条 ——
`:79` 的 `hasUnavailableCostSource([{ source: 'deepseek-harness' }])` 与 `:83` 的 `formatSourceCostNote('deepseek-harness')`，
把 `'deepseek-harness'` 加进 `:60-71` 那个「`formatSourceCostNote` 返回空串且 `hasUnavailableCostSource` 为 false」的来源列表，
用例名随之改成只提 Grok Build。`:108-110` 的整表断言改成：

```ts
expect(costUnavailableSourceNames()).toEqual(['Antigravity', 'Grok Build'])
```

再加一条用例，钉住 Review Focus 第 1 行（老客户端上报的 DSH 行就是这个形态）：

```ts
test('renders an unmarked deepseek-harness row as a plain figure', () => {
  expect(formatModelCostWithAvailability(0, undefined, [{ source: 'deepseek-harness' }], false)).toBe('$0.00')
  expect(
    formatModelCostWithAvailability(0, undefined, [{ source: 'deepseek-harness' }], true)
  ).toContain(unpricedCostNotice)
})
```

`formatModelCostWithAvailability` / `unpricedCostNotice` 若未在该文件顶部 import，从 `./source-format` 补上。
（Review Focus 第 1 条的另一半 —— 「服务端照收老客户端上报的 DSH 零成本行」—— **展示侧**由上面这条
`formatModelCostWithAvailability(0, …, false)` 断言钉住；**接收侧**目前没有用例（Task 1 的循环不含 DSH、
Task 2 的 `TestDeepSeekHarnessMayReportCostAndUnpricedMarker` 只测 `CostUSD = 2.25`），改由 **Task 1b** 补，
见 Task 1 末尾的说明与台账 13:6x。）

- [x] **Step 2: 先确认红是 Task 1 带进来的（本任务不是「先写红再改绿」）**

Run: `pnpm --filter @tokenboard/web exec vitest run app/features/usage/source-format.test.ts app/lib/usage-cost.test.ts app/features/leaderboards/queries.test.ts app/features/public-card/service.test.ts app/features/leaderboards/components/leaderboard-panel.test.tsx`
（**不要用** `pnpm --filter @tokenboard/web test -- <pattern>`：实测它会展开成 `vitest run --passWithNoTests -- <pattern>`、把 148 个文件全跑一遍，只有 `exec vitest run <路径>` 才是定向。）
Expected: FAIL —— 而且**这些红在你动手之前就已经存在**：`packages/usage-core/package.json` 的 `exports` 直指
`./src/index.ts`，`source-format.ts:1` 直接 import `costUnavailableSources`，标签与 SQL
（`costUnavailableSourcesSql` / `billableCostSql`）全部实时从常量派生，所以 Task 1（`72ae02c7`）一落地，
这四个文件的旧期望立刻变红。把这一步的完整红点清单抄进报告（含用例名），改完再跑一遍对上新增/删除的条数。
**不要**因为「Expected 是 FAIL 但 source-format 的三条已经绿了」去怀疑 Task 1 没生效 —— `:79/:83/:108-110`
改完期望就绿，这正是派生链生效的证据；真正一直没被 Step 2 的过滤抓到的是另外四个文件，别漏。

- [x] **Step 3: 删标签表条目，并同步其余四个写死列表的测试文件**

`source-format.ts:9` 删除 `'deepseek-harness'` 行。**这条删除没有红绿可验**：`formatSourceCostNote`
（`:116-118`）与 `costUnavailableLabel`（`:160-162`）都先经过 `costUnavailableSourceSet` 过滤才会取到这张表，
Task 1 之后 DSH 已经进不了集合，所以它当场就是死条目 —— 属清理，报告里照实写，不要为它编一条断言。
其余文件里点名 DSH 的期望按新集合改：`usage-cost.test.ts:7`、`queries.test.ts:123,127`、
`public-card/service.test.ts:120,125,128,131`、`leaderboard-panel.test.tsx:168`（SQL 字面量里删 `, 'deepseek-harness'`；
面板那条是拼出来的中文，删 `、DeepSeek Harness`，别改生产代码迁就旧串）。这些断言是 SQL 分支与面板标注的回归面，
**改期望值而不是删用例**。改完顺手把两个名实不符的用例名改掉（第 10 轮计划评审 P3-6）：
`source-format.test.ts:77` 的 `treats Grok Build and DeepSeek Harness cost as unavailable` → 只提 Grok Build（落地后该用例在 `:81`）；
`usage-cost.test.ts:5` 的 `uses zero cost for every Antigravity source` → 描述它实际断言的集合。

- [x] **Step 4: 跑 web 全包测试与类型检查**

Run: `pnpm --filter @tokenboard/web test && pnpm --filter @tokenboard/web typecheck`
Expected: PASS（若仍有 `DeepSeek Harness` 相关断言红，说明 Task 4 的反查清单漏了落点，按报错定位补上）

- [x] **Step 5: 提交**

```bash
git add apps/web/app/features/usage/source-format.ts apps/web/app/features/usage/source-format.test.ts \
  apps/web/app/lib/usage-cost.test.ts apps/web/app/features/leaderboards/queries.test.ts \
  apps/web/app/features/public-card/service.test.ts \
  apps/web/app/features/leaderboards/components/leaderboard-panel.test.tsx
git commit -m "feat(web): stop labelling deepseek-harness cost as unavailable"
```

### Task 4: 硬编码文案与版本面（PR-1 收口）

**Files:**
- Modify: `apps/web/app/routes/index.tsx:255-258`（DSH 那三句；`:253-254` 是常量渲染的通用句，不动）、`README.md:46`、`README.md:128`、`skills/tokenboard/SKILL.md:128`、`apps/web/app/lib/version.ts:25`、`README.md`（Server 徽章）、`docs/specs/README.md`（索引行）、`CHANGELOG.md`（`[Unreleased]` 服务端段）

**Interfaces:**
- Consumes: Task 1–3 的落地口径
- Produces: `serverVersion = '0.6.0'`；`version.test.ts` 与 `deploy-config.test.ts` 绿；PR 描述里有一份反查清单。

- [ ] **Step 1: 按设计稿 §4 第 1 版口径改四处文案**

四处（`index.tsx:255-258`、`README.md:46`、`README.md:128`、`SKILL.md:128`）统一写成中间态：DSH 不再是费用不可用来源，`serverVersion 0.6.0` 起服务端接受它上报的成本；计价客户端尚未发布，此间 DSH 行显示为 0 成本且不再带「费用不可用」标注，待 v0.10.0 客户端与标记回填落地后转为下界显示。措辞必须把「变差」讲白（撤 `costUnavailableSources` 同时撤掉 `billableCostSql` 与 `formatSourceCostNote` 两道保护），不得写成「仍是不可用」。

- [ ] **Step 2: 全文反查并归类（这条是本任务的验收，不是可选项）**

```bash
comm -12 <(rg -l 'deepseek-harness|DeepSeek Harness' | sort) \
         <(rg -l '费用不可用|report no cost|不提供费用|cost.*unavailable' -i | sort)
```

Expected: 命中集逐条要么「已改」，要么写成「不改 + 理由」。**命中集会随落地涨跌，别拿固定数字当验收**
（第 2 轮复核 三-8：我在 `0bb8f215` 之前跑到 19 个；`fc7cc3fe` 上是 16 个，因为 Task 3 恰好改掉了
`queries.test.ts`、`leaderboard-panel.test.tsx`、`service.test.ts` 三个文件的 DSH 期望、交集随之消失；
`1a42e757` 之后又回到 18 个，新增 `index.test.tsx` 与 `CHANGELOG.md` 两条本文自写的文案）。
落地时重跑一遍，规则改成两条：**新增命中必须归类**；**已消失的命中在表里标「已被 Task N 消化」而不是删行**，
否则下一轮没人知道那三行是消失了还是漏了。下表是 19 行的原始归类：

| 命中文件 | 归属 |
| --- | --- |
| `packages/usage-core/src/schema.ts` / `schema.test.ts` | Task 1 |
| `clients/go/internal/contract/contract.go` / `contract_test.go` | Task 2 |
| `apps/web/app/features/usage/source-format.ts` / `.test.ts`、`leaderboards/queries.test.ts`、`leaderboards/components/leaderboard-panel.test.tsx`、`public-card/service.test.ts` | Task 3 |
| `apps/web/app/routes/index.tsx`、`README.md`、`skills/tokenboard/SKILL.md` | 本任务 Step 1（第 1 版口径） |
| `clients/go/internal/collect/providers/deepseekharness/deepseekharness.go` | Task 6 Step 5（包注释随行为改） |
| `docs/specs/go-client-spec.md` | **不在本任务改**：它写的是客户端契约，PR-2 之前 DSH 客户端仍上报 0，改它等于提前承诺；随 Task 8 的第 2 版一起改 |
| `docs/research/2026-11-13-s5-migration-diff-ledger.md`、`docs/research/audit-2026-10-27-ledger.md` | **不改**：带日期的迁移/审计台账属过程记录，改它等于伪造当时的结论（设计稿 §1.3 只点名了前者，后者是反查新捞出的同类） |
| `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md`、`docs/superpowers/plans/2026-12-27-dsh-cost-pricing.md` | 设计与计划本身，描述的是改造前后口径，不改 |

`AGENTS.md` 也在命中集里：PR-1 阶段**不改**它（`:183` 那句讲的是客户端能力，到 Task 8 发版提交才成立），
这一点写进 PR 描述的归类表，别让 reviewer 以为漏了。

把这份清单贴进 PR 描述（`pnpm test` 绿不能替代它：这些文案不派生自常量）。

- [ ] **Step 3: bump `serverVersion` 并跟着改 README 徽章**

`version.ts:25` 改 `serverVersion = '0.6.0'`（`clientVersion` 保持 `0.9.0` —— 客户端版本在 Task 8 的发版提交才动）。README 的 Server 徽章同步。

- [ ] **Step 4: 跑版本面门禁**

Run: `pnpm --filter @tokenboard/web exec vitest run app/lib/version.test.ts deploy-config.test.ts`（`deploy-config.test.ts` 在**包根** `apps/web/`，不在 `app/db/` 下 —— 写错会让这条定向只跑到一个文件，Step 4 的验收失真）
Expected: PASS（`version.test.ts` 同时钉 README 徽章、SKILL.md latest release 行与 CHANGELOG 版本段）

- [ ] **Step 5: 更新 CHANGELOG 与 spec 索引**

`CHANGELOG.md` 的 `[Unreleased]` 加服务端段（`Changed`）：只写宽化本身，并写明中间态是显示精度的退步。`docs/specs/README.md` 加一行**到「设计记录（`docs/superpowers/specs/`）」那张表**（该文件 `:16` 起，不是上面
`:10` 的实施规格表）：`2026-12-26-dsh-cost-pricing-design.md` —— **状态取 `approved`，不是本行原先写的 `draft`**
 （控制者裁定：设计稿经 13 轮评审 P0–P3 清零后已签字开工，`approved` 才是现值；`draft`/「部分实现」是旧措辞，
 见 Task 4 报告 §267 与本台账 14:5x）。整行写成：
 `2026-12-26-dsh-cost-pricing-design.md` | approved（PR-1 已落分支待合并；v0.10.0 客户端计价与 PR-1b 存量标记回填未落地） |
 DSH 费用计价改造：服务端宽化 + 客户端逐事件目录计价 + 存量标记回填（PR-1b）。
 v0.10.0 与 PR-1b 全部落地后再改 implemented。

- [ ] **Step 6: 全量门禁后提交并开 PR-1**

```bash
pnpm test && pnpm typecheck && cd clients/go && go test ./... -race -count=1 && go vet ./...
node --test skills/tokenboard/scripts/*.test.mjs
```

Expected: 全绿。`git status` 与 `git diff --cached` 自查后按仓库约定提交（`docs:` 或 `feat(web):` 视主改动面）。

**开 PR 是显式动作，且要先拿到用户授权**（第 2 轮复核 三-7：这一段原先只写「分支 `feat/dsh-server-widening`、
PR 描述附反查清单」，没有推送与建 PR 的动作，而本仓 `origin` 的 fetch 指 evepupil、**push 指 MisonL 的 fork**
（N3 实测），不写比写错更容易出事）。写死成：

```bash
git push origin feat/dsh-server-widening                     # 推到 fork，PR 从 fork 开
gh pr create --repo evepupil/TokenBoard --base master --title '…' --body-file <PR 描述文件>
```

远端是 **evepupil/TokenBoard**、base 是 **master**；PR 描述附 Step 2 的反查清单与验证命令输出。
**未获授权不得推送、不得建 PR**（全局 §「没得到明确同意，不发布」）。合并 master 即由 Workers Builds 自动部署 chaosyn。

- [ ] **Step 7: 部署证据（合并后）**

```bash
curl -fsS --max-time 20 https://tokenboard.chaosyn.com/api/public/version
```

Expected: `serverVersion` 报 `0.6.0`。合 master 即由上游 Workers Builds 自动部署 chaosyn（`tokenboard.chaosyn.com`，见
`apps/web/wrangler.jsonc:27`），这一步才算「目标提交已上线」；`/api/v1/health` 的 `schema.ready` 只是 schema 侧
sanity，不覆盖本改动。私人 CF（`tokenboard.431695.xyz`）是另一套目标，只在 PR-1b 的 D1 门禁里用，别拿它的版本号
当 chaosyn 的部署证据。

### Task 5: `sessionusage` 承载 `unpriced` 标记

**Files:**
- Modify: `clients/go/internal/collect/sessionusage/sessionusage.go:31-51`（`Event`、`aggregateRow`）、`:86-124`（`Add`）、`:135-172`（`Snapshots`）
- Test: `clients/go/internal/collect/sessionusage/sessionusage_test.go`

**Interfaces:**
- Consumes: `contract.Snapshot.Unpriced`（`contract.go:148-154`，wire 字段 `unpriced`、`omitempty`）
- Produces: `sessionusage.Event.Unpriced bool`；`NewAggregate(source, timezone, collectedAt, costAvailable)` 的 `costAvailable = true` 时 `Snapshots()` 才可能带出 `Unpriced`；`Add` 对标记取 OR。Task 6 靠这两条写 DSH 的缺价行。

- [x] **Step 0: 等 PR-1 合入 master，再从最新 master 切 PR-2 的分支**

PR-1（Task 1–4）合并后按 `AGENTS.md` 的基线口径取号：`git fetch origin refs/heads/master:refs/remotes/origin/master`
（显式 refspec，失败就停下）→ `TARGET=$(git rev-parse refs/remotes/origin/master)` → 从 `$TARGET` 切
**`feat/dsh-client-pricing`**（做忽略文件同名核对、确认工作区干净，别从本地落后的 master 切）。
**不要把 Task 5/6 的提交继续落在 `feat/dsh-server-widening` 上** —— 那会让 PR-2 混进 PR-1 的历史，
或让 PR-2 从一个没带 PR-1 宽化的基线长出来。记下 `$TARGET`，Task 7 的门禁与 PR 都以它为准。

- [x] **Step 1: 写三条共享层用例，先红**

`sessionusage_test.go` 补：

```go
// 同键内一行有价、一行缺价：成本只累加已定价部分，标记取 OR
func TestAddOrsUnpricedAcrossRows(t *testing.T)          // costAvailable=true
// costAvailable=false 时绝不发出标记，否则 contract.Validate 会拒
func TestUnpricedNeverEmittedWhenCostUnavailable(t *testing.T)
// 现有 pi / grokbuild 行为不变（pi: true 无 miss；grokbuild: false 成本钉 0）
func TestExistingSourcesKeepCostAvailabilitySemantics(t *testing.T)
```

- [x] **Step 2: 跑测试确认失败**

Run: `cd clients/go && go test ./internal/collect/sessionusage -count=1`
Expected: FAIL，编译报 `unknown field Unpriced in struct literal`

- [x] **Step 3: 加字段并接通**

`Event` 与 `aggregateRow` 各加 `Unpriced bool` / `unpriced bool`；`Add` 的新建行与累加分支都取 OR（`current.unpriced = current.unpriced || event.Unpriced`）；`Snapshots()` 仅在 `a.costAvailable` 为真时把 `row.unpriced` 写进 `contract.Snapshot.Unpriced`。注释按设计稿 §3.2 写清「为什么不向 `costAvailable=false` 的来源发标记」（`contract.go:541-545` 对该组合 fail-closed）。

- [x] **Step 4: 跑包测试确认通过**

Run: `cd clients/go && go test ./internal/collect/sessionusage -race -count=1`
Expected: PASS

- [x] **Step 5: 提交**

```bash
git add clients/go/internal/collect/sessionusage
git commit -m "feat(collect): carry the unpriced marker through sessionusage folds"
```

### Task 6: DSH 逐事件目录计价

**Files:**
- Modify: `clients/go/internal/collect/providers/deepseekharness/deepseekharness.go:1-9`（包注释）、`:79-95`（`Options`）、`:152-269`（`Collect`；**向下传计价上下文的调用点在 `:264`**，按 `:152-200` 改会漏掉它）、`:289-298`（`collectSessionGroup` 形参）、`:380-402`（两处 `aggregate.Add`）
- Modify: `clients/go/internal/fixtures/fixtures.go:216`（`writeDeepSeekHarness`，加 cutoff 之后的峰谷事件）
- Modify: `clients/go/internal/collect/providers/deepseekharness/register.go:16-24`
- Test: `clients/go/internal/collect/providers/deepseekharness/deepseekharness_test.go`（含替换 `:398` 的 `TestNeverReportsCostForDeepSeekHarness`）

**Interfaces:**
- Consumes: Task 1/2 放宽后的契约；Task 5 的 `Event.Unpriced` 与 `NewAggregate(..., true)`；
  `nativepricing.Cost(c Corpus, model string, u Usage, at time.Time, mode CostMode, fast, flex bool) (cost float64, missingPricing bool)`（`internal/nativepricing/cost.go:146`，第二返回值就是打标依据）；
  `pricing.Prepare(pricing.PrepareInput{Endpoint, StateDir, HookMode, ExplicitConfig, Fetcher, Stderr}) -> (pricing.PreparedConfig, error)`、
  `prepared.ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})`、`nativepricing.LoadEmbeddedCorpus()`、
  `corpus.WithCatalogueOverrides(scope.Overrides, prepared.CatalogueExactOnlyModelIDs)`
- Produces: `deepseekharness.Options` 新增 `StateDir string` / `HomeDir string` /
  `PricingFetcher func(request *http.Request) (*http.Response, error)`（形状照 `claudecode/claudecode.go:37-38`），
  计价端点由 `Options.Env("TOKENBOARD_ENDPOINT")` 解析；`Collect` 在计价链失败时返回 error；
  `register.go` 把 `collect.Options` 的 `StateDir` / `HomeDir` / `EnvValue` 传下来。

- [x] **Step 1: 用 wiring 与计价用例把行为先钉红**

`deepseekharness_test.go` 删除 `TestNeverReportsCostForDeepSeekHarness`（`:398-408`，它钉的是本次要撤销的口径），换成下列用例（夹具沿用文件里现有的 session 构造 helper）：

| 用例名 | 断言 |
| --- | --- |
| `TestPricedModelReportsCatalogueCost` | `costUsd > 0`，且等于目录单价手算值 |
| `TestMissingCataloguePriceMarksUnpriced` | `Unpriced == true`，`CostUSD` 只是已定价部分 |
| `TestDisplayModeConfigStillPricesFromCatalogue` | config 里 root `defaults.mode: "display"` 时 DSH 仍按目录计价（挡住 `ModeDisplay` 早退） |
| `TestOverridesChangePrice` | `commands["dsh daily"]` 的 override 命中改价 |
| `TestExactOnlyKeyIsNotReplaced` | exact-only 键不被别的键顶替 |
| `TestBoundedOrUnknownModelMarksUnpriced` | 空名与被截断的超长名都落 `unpriced: true`，不静默记 0 |
| `TestCacheWriteBilledAsFiveMinuteTier` | `cacheWriteTokens` 全进 `CacheCreate5m`，`CacheCreate1h` 为 0 |
| `TestPricingPrepareFailureFailsSource` | `Prepare` 与 `WithCatalogueOverrides` 两条**可注入**的失败：Prepare 用一份坏的 `TOKENBOARD_CCUSAGE_CONFIG`，overrides 用一个被 `internal/nativepricing/overrides.go:56` 拒的条目；断言 `Collect` 返回 error 且不回退 0。**`LoadEmbeddedCorpus` 一支不做用例** —— 同包内确有 `loadCorpus(fsys)` 这个缝（`internal/nativepricing/corpus.go:189` 调它、`:193` 的注释自称 test seam），**但它未导出**，DSH 的包外测试用不到；要让这条路失败必须给 `LoadEmbeddedCorpus` 加包内 var，属计划外重构；实现仍要把它的 error 向上抛（代码走查覆盖），并把这条差异写进报告的「未覆盖」，同步给设计稿 §6 收窄措辞 |
| `TestEventsAcrossPeakBoundaryUseOwnTimestamps` | 同模型跨峰谷窗口的两个事件各自按自己的 `OccurredAt` 计价 |

Run: `cd clients/go && go test ./internal/collect/providers/deepseekharness -count=1`
Expected: FAIL（编译期即红：`Options` 无 `StateDir` / `PricingFetcher`）

- [x] **Step 2: 补齐 wiring**

`Options`（`deepseekharness.go:79-95`，已有 `Stderr` 与 `Env`）新增 `StateDir string`、`HomeDir string`、`PricingFetcher func(request *http.Request) (*http.Response, error)` 三个字段 —— **不加 `Endpoint` 字段**：计价端点照 claude 的口径在 provider 内用 `strings.TrimSpace(o.Env("TOKENBOARD_ENDPOINT"))` 读（`claudecode/native.go:188`；claude 那份写的是函数内局部闭包 `env(...)`，由 `:154-157` 从 `input.env` 兜底 `os.Getenv`、`:59` 由 `options.EnvValue` 喂进来 —— DSH 侧没有这层闭包，直接 `o.Env`，语义相同），`collect.Options.EndpointOrigin`（`clients/go/internal/collect/collect.go:48-51`）是路由状态的桶键、与计价端点无关，DSH 不参与路由，接它就是把两个概念焊在一起（第 1 轮评审 P2-2/N1）。`StateDir` 为空时走与 claudecode 相同的回退 `state.ResolveDir(env, homeDir(o))`（`claudecode/native.go:184-186`），否则 preview 指向空目录、拿不到 catalogue 缓存；`homeDir(options Options) string` 各 provider 各自持有一份私有实现 —— 全仓就四处：`claudecode/claudecode.go:158-166`、`codex/provider.go:192`、`antigravitygui/provider.go:632`、`antigravitycli/provider.go:302`（第 2 轮复核 三-3：我上一版写的 `pi`、`grokbuild` **没有**这个函数，它们只在 `pi.go:290` / `grokbuild.go:239` 裸调 `os.UserHomeDir()`）。DSH 也要自己加一份，没有共享 helper 可用。**别复用本包已有的 `defaultHome()`**（`deepseekharness.go:1195-1201`，`return filepath.Join(home, ".dsh")` 在 `:1200`）—— 它返回 `filepath.Join(home, ".dsh")` 而不是家目录，喂给 `state.ResolveDir` 会算出 `~/.dsh/.tokenboard`（`internal/state/state.go:34` 只做 `Join(homeDir, ".tokenboard")`；同名文件另有 `collect/routing/state.go` 与 `providers/antigravitycli/state.go`），catalogue 缓存静默取不到。`deepseekharness/register.go:18-23` 把 `collect.Options` 的 `StateDir`（`clients/go/internal/collect/collect.go:32`）、`HomeDir`（同文件 `:35`）与 `EnvValue`（同文件 `:122-124` 的方法）接进去 —— 裸名 `collect.go` 在本仓有两个，另一份 `collect/adapters/claude/collect.go:32` 是 import 里的 `"strings"`。`pricingStderr` 沿用「仅在 endpoint 配置存在时播报」的 claude 口径（`claudecode/native.go:190-195`）。

- [x] **Step 3: 在 `Collect` 里建一次计价上下文并向下传**

`Prepare` → `ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})` → `LoadEmbeddedCorpus()` → `WithCatalogueOverrides`（照 `codex/native.go:225` 与 `ccusagetool/native.go:337` 加 `len(scope.Overrides) > 0` 守卫：它是 Corpus 方法，每次调用深拷贝 9909 条目录）。三处 error 全部向上抛，不吞、不回退。把 corpus 与一个 `mode = nativepricing.ModeCalculate` 的小结构（照 `ccusagetool/native.go:321-346` 的 `nativeToolPricing` 形状）作为形参传给 `collectSessionGroup`（`:289-298`），不要在这一步给 `cli.go:1381`、`claudecode/routing.go:292`、`adapters/claude/cost.go:56` 三处既有无守卫调用点补守卫 —— 那会把 DSH 计价扩成跨 provider 重构，设计稿 §3.3 已记为边界。

- [x] **Step 4: 两处 `aggregate.Add` 之前逐事件计价**

v0/v1 分支（`:391`，`event.usageEvent(sessionID)`）与 v2+ 分支（`:401`，`foldUsage` 返回的 `contribution.event`）都要接。按折叠后的行计价会拿单一时刻套全天量，峰谷模型误差可达 2 倍 —— 这就是落点必须在折叠之前的原因，写在注释里一句即可。

映射（`nativepricing.Usage`，`internal/nativepricing/cost.go:34-41`；`adapters/claude/cost.go:34-41` 是签名极像的 `CostFunc`，别读那份）：

```go
nativepricing.Usage{
  Input:         e.InputTokens,
  Output:        e.OutputTokens,
  CacheCreate5m: e.CacheCreationTokens, // DSH 无 5m/1h 拆分，全记 5m 档
  CacheRead:     e.CacheReadTokens,
  ReportedCost:  nil,                    // DSH 永不自报成本
}
// at = e.OccurredAt，fast/flex = false；reasoningTokens 已含在 outputTokens 内，不重复累加
```

模型名必须与入库名一致：传 `sessionusage.BoundedModel(e.Model)` 的结果（`Add` 内部用的就是它，`sessionusage.go:92`）。`Cost` 返回 `missingPricing == true` 时置 `event.Unpriced = true` 并保持该行成本贡献为 0；`missingPricing == false` 时把 `cost` 累加进 `event.CostUSD`。计价上下文的结构体照 `ccusagetool/native.go:85-88` 的 `nativeToolPricing{corpus nativepricing.Corpus, mode nativepricing.CostMode}` 取值语义（`Corpus` 是值类型，别传指针）。`NewAggregate` 的第 4 参从 `false` 改 `true`（`:165`）。

- [x] **Step 5: 更新包注释与每日提示**

`:6-8` 的包注释改成现行口径（按内置目录逐事件计价，目录 miss 落 `unpriced` 下界），别留「DSH 曾被视为无成本」的变更史。**在 DSH 包内自写等价的未定价行播报**（按 `contract.Snapshot.Unpriced` 判行、按模型去重——claude 那种 `seen` map 形状，每个未定价模型每轮至多一行，取它最早一条未定价行的日期；sink 只折叠 `; preserving` 那族，DSH 的行是原样透传，不去重就会按 `(date, model)` 成倍刷屏。仅在 endpoint 配置存在时播报）—— claude 那个 `reportUnpriced` 是 claudecode 包内未导出函数（`claudecode.go:90`）且签名要 `covered map[string]bool`，不要跨包复用、也不要为它导出。

- [x] **Step 6: 跑包测试与全量 Go 门禁**

Run: `cd clients/go && go test ./internal/collect/providers/deepseekharness -race -count=1 && go test ./... -race -count=1 && go vet ./... && GOOS=windows go build ./...`
Expected: PASS

- [x] **Step 7: 重铸 preview 金样本并逐行审查 diff**

```bash
cd clients/go && UPDATE_PREVIEW_GOLDENS=1 go test ./internal/cli -run TestPreviewGoldensMatchFixtures -count=1
git diff -- clients/go/internal/cli/testdata/preview-goldens/deepseek-harness.json
```

Expected: `deepseek-harness.json` 出现非零成本与 `unpriced` 标记；diff 里 DSH 之外的文件不应有改动。夹具语料目前全部早于 `deepSeekV4PricingCutoffMillis = 1786896000000`（2026-08-16T16:00Z），要补一条 cutoff 之后、跨峰谷窗口的 `deepseek-v4-pro` 事件，否则金样本永远覆盖不到峰谷分支（设计稿 §6）。落点是 `clients/go/internal/fixtures/fixtures.go:216` 的 `writeDeepSeekHarness`（函数体到 `:347`）—— **它不是「两条事件」**：现有 6 个 session 目录、约 14 条 `assistant/message` + 1 条 `assistant/attempt`，毫秒戳从 `1785528000000` 一直排到 `1785787201000`（session-2 多帧 zstd、session-3 双编码重叠、session-4 迁移代、session-5 seeded fork、session-6 重试各自一组），全部早于 cutoff；模型统一是 `deepseek-v4-pro`（`:229` 的 `message` 闭包）。照 session-1（`:238` 起，独立目录、形状最简）另起一个**新 session 目录**加一条 `> 1786896000000` 且落在峰谷另一侧的事件，别往既有目录里塞（那会同时改动去重/代际/ fork 三条既有断言的形状，金样本 diff 就看不出是「加了一条 cutoff 后事件」）。补完再重铸一次并审查。

- [x] **Step 8: 提交**

```bash
git add clients/go/internal/collect/providers/deepseekharness clients/go/internal/fixtures \
  clients/go/internal/cli/testdata/preview-goldens
git commit -m "feat(collect): price deepseek-harness usage per event from the built-in catalogue"
```

### Task 7: PR-2 收口（全量门禁 + 合并）

**Files:**
- Test: 全仓门禁；`apps/web/app/db/worker-schema.sqlite.test.ts`（本改动不该再碰它，跑它是为了证明无回归）

- [ ] **Step 1: 跑齐设计稿 §6 列的门禁**

```bash
pnpm --filter @tokenboard/usage-core test
pnpm test && pnpm typecheck
pnpm --filter @tokenboard/web exec vitest run app/db/worker-schema.sqlite.test.ts
cd clients/go && go test ./... -race -count=1 && go vet ./... && GOOS=windows go build ./...
node --test skills/tokenboard/scripts/*.test.mjs
```

Expected: 全绿；逐条记命令与退出码（白天只跑定向包，晚间补全量）。

- [ ] **Step 2: 离线对照计价结果（不发网络、不碰生产）**

在临时目录造 `TOKENBOARD_STATE_DIR`，跑 `preview --source deepseek-harness`，把 DSH 行的 `costUsd` 与目录单价手算值对数量级。Expected: 非零、且 `unpriced` 行不贡献成本。

- [ ] **Step 3: 开 PR-2、按项目要求两路评审后合并**

分支 `feat/dsh-client-pricing`（Task 5 Step 0 切的），PR 描述附 Step 1 的命令与结果、**Task 6 Step 7** 的金样本 diff 摘要。按 `AGENTS.md`「任务后评审」跑两路独立只读评审 + P0–P2 清零 + 复评，再合并 master。

### Task 8: v0.10.0 发版提交与上线验证

**Files:**
- Modify: `apps/web/app/lib/version.ts:26`、`README.md`（Client 徽章 + `:46`/`:128` 第 2 版口径）、`skills/tokenboard/SKILL.md`（latest release 行 + `:128`）、`CHANGELOG.md`（`[0.10.0]`）、`AGENTS.md:183`、`apps/web/app/routes/index.tsx:255-258`
- Modify: `docs/specs/go-client-spec.md`（DSH 段）、`docs/model-pricing.md`（DSH 是第 7 处非测试的嵌入式目录计价调用点）、`docs/specs/README.md`（把本设计那一行从 `draft` 改成 `implemented`；`AGENTS.md` 发版顺序要求「本版改变 spec 状态就同步状态行」，该行不受 `version.test.ts` 钉住，漏了无人报警）

**Interfaces:**
- Consumes: Task 6/7 已合并的客户端行为
- Produces: `clientVersion = '0.10.0'`、tag `v0.10.0`、带 `tokenboard_skills.tar.gz` 的 release。

- [x]] **Step 1: 按设计稿 §4 第 2 版改文案与版本面（同一个提交）**

`AGENTS.md` 只改 `:183` 一句（`:184` 是通用派生不变量、`:174` 讲 Antigravity，都不动）：「DSH 按内置目录逐事件计价，目录 miss 落 `unpriced` 下界；计价客户端发布之前产生的历史 0 成本行仍显示为精确 0，标记回填随后落地」。`clientVersion = '0.10.0'`、README Client 徽章、SKILL.md latest release 行、CHANGELOG 把 `[Unreleased]` 服务端/客户端相关条目落成 `[0.10.0]` + 日期。`docs/specs/go-client-spec.md` 的 DSH 段与 `docs/model-pricing.md` 同步（exact-only 与目录行选择规则对 DSH 同样适用）。
设计稿 §4 第 2 版还把 `packages/usage-core/src/schema.ts:69-74` 与 `clients/go/internal/contract/contract.go:111-115` 两处注释列了进来（裸名 `schema.ts` 本仓有 8 份） —— 那两处已在 Task 1 Step 3 与
Task 2 Step 3 按最终口径写好，本步只回读核对、不再改一遍；若读出问题，改动记回对应任务的分支，不要塞进发版提交。

- [x]] **Step 2: 跑钉住版本面的门禁**

Run: `pnpm --filter @tokenboard/web exec vitest run app/lib/version.test.ts && node --test skills/tokenboard/scripts/*.test.mjs`
Expected: PASS（`version.test.ts` 同时钉 README 徽章与 SKILL.md 行）

- [ ] **Step 3: 发版提交、合并、打 tag、发布**

发版提交里版本号与 CHANGELOG 必须同提交落地（`AGENTS.md` 发版顺序）：

```bash
git add apps/web/app/lib/version.ts README.md skills/tokenboard/SKILL.md CHANGELOG.md \
  AGENTS.md apps/web/app/routes/index.tsx docs/specs/go-client-spec.md docs/model-pricing.md \
  docs/specs/README.md
git diff --cached --name-only      # 确认没有范围外文件、没有密钥与大文件
git commit -m "chore(release): v0.10.0"
git push origin <发版分支>
```

PR 合并进 master 后，在**已快进到远端**的本地 master 上打 annotated tag 并推 tag。按 `AGENTS.md` 的基线口径做：
先 `git fetch origin refs/heads/master:refs/remotes/origin/master`（显式 refspec，失败就停下）并记
`TARGET=$(git rev-parse refs/remotes/origin/master)`；切到 master 前做忽略文件同名核对并用
`git status --porcelain` 确认工作区干净（`git switch` 不要求干净，未提交改动会被带过去），
在切出的 master 工作树里 `git merge --ff-only "$TARGET"`，再核对
`test "$(git rev-parse refs/heads/master)" = "$TARGET"`（用全名，裸名会被同名 tag 遮蔽），
**不等就停下问人**，别从落后或被动过的 master 打 tag。核对通过后：

```bash
git remote -v                        # 先看清：origin 的 fetch 是 evepupil、push 是 MisonL 的 fork，两者不同
git tag -a v0.10.0 -m "v0.10.0"
git push upstream v0.10.0            # tag 必须推 evepupil：release 工作流与 release feed 都在上游（release.go:31 DefaultRepo），v0.4.0 起的先例也是「上游切 tag」
```

`git push origin v0.10.0` 会把 tag 送进 MisonL 的 fork（`origin` 的 push URL），上游收不到、
Goreleaser 不跑、`self-update` 也取不到新 release —— 第 1 轮复核 N3。上面那句
`git push origin <发版分支>` 推分支到 fork 是**有意**的（PR 从 fork 开），只有 tag 要换远端。

Expected: Goreleaser 矩阵（3 OS × 2 arch）产出 release；release 工作流只接受裸 `vX.Y.Z`，带预发布后缀会被拒。
已发布的 tag 不得移动或删除。

- [ ] **Step 4: 从 release 装一遍并回写 Release Notes**

```bash
gh release view v0.10.0 --json body > /tmp/v0100-body.json
tokenboard self-update --tag v0.10.0 && tokenboard version
```

把 CHANGELOG 的 `[0.10.0]` 段与 gh 取回的原 body 拼接后 `gh release edit v0.10.0 --notes-file`（`--notes` 是整段替换，必须先留原 body 作附录）。Expected: `tokenboard version` 报 `0.10.0`（CLI 只认 `version` 子命令，`cli.go:123`；没有 `--version` 旗标）。

- [ ] **Step 5: 真机验收一轮 sync**

```bash
tokenboard sync --source deepseek-harness > /tmp/dsh-sync.out 2> /tmp/dsh-sync.err
echo "exit=$?"
```

先取退出码再看日志（`| tail` 只会给你 `tail` 的退出码）。Expected: 退出码 0；DSH 行 `costUsd > 0`，与目录单价手算
对得上数量级（本机 25 个 session 粗算 666.3 美元量级，只做数量级对照，不做逐位）；`/tmp/dsh-sync.err` 里未定价行的
提示只在 endpoint 存在时出现。再抽查 dashboard / 排行榜 / CSV / 公开卡片 / 历史日报的展示口径。失败按发版规则立即
回滚 `clientVersion` 或修复重发，不留不可下载版本。

- [ ] **Step 6: 登记 PR-1b**

v0.10.0 发布日确定后，另起计划文件实现 §2 的存量标记回填（含它自己的 CHANGELOG 段与 §4 第 3 版文案），并单独评审、单独上线。本计划到此收口。
