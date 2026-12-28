# DeepSeek Harness 存量未定价标记回填（PR-1b）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 v0.10.0 计价客户端发布之前上报的 DeepSeek Harness 历史行（`cost_usd = 0` 且无任何标注）与引用它们的 `daily_report_history` 快照补上 `unpriced = 1` 标记，让展示从「伪精确 `$0.00`」变成费用下界。

**Architecture:** 新建 `repository/dsh-unpriced-backfill.ts` 一路定时 runner，挂进 `runScheduledTasks` 的 `Promise.allSettled`（每 tick 都跑、不受 `isDailyMaintenanceWindow` 门控）。状态行复用 `usage_summary_backfill_state` 表、`id = 'dsh-unpriced-backfill@' + dshPricingCutoverDate`（零迁移）。两阶段状态机：`dsh-usage`（按逻辑键分页 + 每键一条行级 UPDATE 覆盖该键全部 `device_id`，已有摘要行的键同页调 `prepareSummaryRefresh` 并传摘要行**原有的** `updated_at`）→ `dsh-report`（按 `(user_id, report_date, schedule_slot)` 分页，一条 UPDATE 只写 `unpriced`）；`done` + `completed_at` 之后每 tick 零写短路。

**Tech Stack:** TypeScript（HonoX + Cloudflare Workers/D1）。测试：`vitest`（sqlite 背书的 `createSqliteD1`）；MUST 用 `pnpm --filter @tokenboard/web exec vitest run <相对 apps/web 的路径>` 跑单文件（`pnpm test -- <路径>` 会跑全量，见记忆 [[web-test-runner-gotchas]]）。

**Spec:** `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md` —— §2「存量标记回填」是契约与判据的唯一权威；§4 第 3 版文案；§5 第 5 步发布与验收；§6「PR-1b 的回填用例」「PR-1b 的收敛用例」「PR-1b 还要钉的三条」。

**前置事实（已核，见设计稿 §2 与本地事实清单）：** v0.10.0 已发布（tag `v0.10.0`，release `publishedAt 2026-12-28T01:22:40Z`）；`usage_summary_backfill_state` 由 `0018_usage_summary_backfill_state.sql` 创建、在 `workerSchemaBaseline`（`0041`）之前，新 `id` 行零迁移；`daily_report_history.unpriced` 列已随 `0043` 存在；`prepareSummaryRefresh(db, key, updatedAt?)` 的第三参就是「传摘要行现有时间戳」的钩子（`refresh.ts:11-16`）；`runStatementBatches` 按传入顺序摊平结果（`repository/types.ts:38-46`）。

**Ruling — cutover 取值 `2026-12-28`：** `dshPricingCutoverDate = '2026-12-28'` 是 v0.10.0 release 的 UTC 发布日（`gh release view v0.10.0 --json publishedAt` → `2026-12-28T01:22:40Z`），不是 CHANGELOG 标题里的 `2026-12-27`（那是发版提交日）。依据 §2「cutover 判据按本地日期，且用 `<=`」：`usage_date` 是用户本地日，`<=` 的界要罩住**发布当日**，UTC+8 的旧客户端在发布当天（本地 12-28 09:22 之后）仍能写出 `usage_date = 2026-12-28` 的行，界若取 12-27 会把它们永久漏掉。取 `<=` 的代价（发布当日 v0.10.0 写下的真免费价行可能与「从没算过钱」同形被误标）方向保守，接受。错则代价：界改大一天只多误标；改回 12-27 是漏标（撒谎）。

## Global Constraints

- **零迁移、零 worker-schema 登记**：不改 `apps/web/db/migrations/`，不加 `workerSchemaSteps`。状态行写进既有 `usage_summary_backfill_state` 表（列：`id, phase, cursor_user_id, cursor_usage_date, cursor_source, cursor_model, completed_at, updated_at`）。
- **不动既有三阶段与它的测试**：`runDailyUsageSelfHeal`、`daily-self-heal.sqlite.test.ts`、`backfill.ts`、`refresh.ts` 一律不改；只**复用** `prepareSummaryRefresh`、`runStatementBatches`、`d1MaxBatchStatements`、`summaryRefreshCheckChunkSize`、`backfillLookahead`、`uniqueSummaryKeys` 一类既有导出。
- `apps/web/app/server.test.ts:1003`（`db.batch` 恰好 1 次）与 `:1099`（4 次）的精确计数断言**允许并必须**随新 lane 一并核（设计 §6 明说）；若默认夹具下计数会变，优先让新 lane 在假 D1 下走「空页」路径保住原计数，再补新断言。
- **未知 `phase` 报错并跳过本 tick，不静默回退**（`daily-self-heal.ts:146` 那种「未知即回退」不能照抄：同表不同词表，把 `dsh-report` 读成 `summaries` 会静默错位）。
- **只写 `unpriced`，不碰金额**：设备行 UPDATE 只 `SET unpriced = 1`；摘要只经 `prepareSummaryRefresh`（传行原有 `updated_at`）；日报 UPDATE 不动 `updated_at` / `generated_at` / `source_split` / `top_models`。
- 行级 UPDATE 自带谓词 `AND unpriced = 0 AND cost_usd = 0`（usage）；report 的 UPDATE **刻意不带** `cost_usd = 0`（顶层金额混合来源本就非零），只带 `AND unpriced = 0`。
- 脱敏：日志只记计数、phase 与日期边界（`cursorUsageDate` 可以是 `report_date`），**不记 `user_id`、不记模型名**。
- 版本面：本 PR 改落地页文案与线上展示口径 → `serverVersion` 0.6.1 → **0.6.2**（patch）+ README Server 徽章同步；`version.test.ts` 钉住。
- 分支 `feat/dsh-unpriced-backfill`，一个 PR 只做这件事；提交风格 `feat(...)` / `test(...)` / `docs:`；不用 emoji。
- 验证命令：`pnpm --filter @tokenboard/web exec vitest run app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`、`... run app/server.test.ts`、`... run app/lib/version.test.ts`、`... run app/routes/index.test.tsx`、`pnpm typecheck`、`pnpm format:check`、`node --test skills/tokenboard/scripts/*.test.mjs`。
- 密钥、upload token、`~/.tokenboard/config.json` 内容不进代码、提交、日志。

## Review Focus

设计稿的判据覆盖不到、但真会伤到用户输入形态的分支；每行在下面对应任务的步骤里钉一条用例。

- 键下**混合值**（同键 A 设备行 `cost_usd = 0`、B 设备行已计价 `> 0`）：只标 A，B 不动 —— 钉的是 UPDATE 的**行级**谓词，选页时判一次挡不住（Task 1）。
- 摘要行**已存在**且 `updated_at` 是旧戳：标记落地后 `daily_usage_summary.updated_at` 逐字节不变，公开卡片的 rollup 闸门（`totals.ts:92/114` 的 `effective_daily_usage_summary.updated_at > user_usage_totals.updated_at`）仍为假；**摘要行缺失**的键既不建行也不 refresh（Task 1）。
- 顶层 `cost_usd > 0` 且 `source_split` 含 DSH 的历史日报**必须被标**（混合来源），而只在 `top_models` 嵌套 `sourceSplit` 里出现 DSH、顶层 `source_split` 没有的对照行**不得被选**（Task 2）。
- 同页混着「有摘要行 / 缺摘要行」的键（页内语句条数不等）：`marks` 只求和构造时登记进 `updateIndexes` 的行级 UPDATE 的 `changes`，不等于键数、也不把 refresh 算进去（Task 1）。
- 页写（batch）与游标写（`.run()`）不原子：崩在中间重跑同一页必须无害（幂等）；`cursorAdvanced` 取「状态行重读后的 phase+四列游标 ≠ 载入值」，吞掉游标写时它必须变 `false`（Task 1/2）。

---

### Task 1: `dsh-usage` 阶段 —— 常量、状态机入口、选页、行级 UPDATE、摘要联动、日志

**Files:**
- Create: `apps/web/app/features/ingest/repository/dsh-unpriced-backfill.ts`
- Create: `apps/web/app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`

**Interfaces:**
- Consumes: `prepareSummaryRefresh(db, key, updatedAt?)`（`refresh.ts:11`）、`runStatementBatches(db, statements)`（`types.ts:38`）、`d1MaxBatchStatements`（`types.ts:15`）、`summaryRefreshCheckChunkSize`（`types.ts:30`，值 24）、`backfillLookahead`（`types.ts:26`，值 1）、`D1Database`。测试夹具抄 `daily-self-heal.sqlite.test.ts` 的 `createHealDb`（apply 全部 migration）与 `createSqliteD1`（`apps/web/app/test/sqlite-d1.ts`）。
- Produces（导出）：
  - ``export const dshPricingCutoverDate = '2026-12-28'``
  - ``export const dshUnpricedBackfillStateId = `dsh-unpriced-backfill@${dshPricingCutoverDate}` ``
  - `export const dshUnpricedBackfillPageLimit = 40`（注释：每键最多两条写语句 —— UPDATE + 有摘要行时的 refresh —— 40 键 ≤ 80 < `d1MaxBatchStatements`；取 40 而不是 50 给每页两次分块读留余量，与 `dailySelfHealOrphanLimit` 的 derivation 同义）
  - `export async function runDshUnpricedBackfill(input: { db: D1Database; now: Date }): Promise<{ dshUsageMarked: number; dshReportsMarked: number }>`

**State typing（本任务落，Task 2 复用）**：`phase` 合法值仅 `'dsh-usage' | 'dsh-report' | 'done'`；读到的 `phase` 不在该集合内 → ``throw new Error(`dsh unpriced backfill: unknown phase ${String(row.phase)}`)``，不写任何行。状态行缺行（`first()` 返回 `null` 或读不到 `phase` 字段）→ 初始态 `{ phase: 'dsh-usage', cursor: null, completedAt: null }`。状态读/写 SQL 的列与 `backfill.ts:138-194` 同形（读：`SELECT phase, cursor_user_id as cursorUserId, ... completed_at as completedAt FROM usage_summary_backfill_state WHERE id = ?`；写：`INSERT ... ON CONFLICT(id) DO UPDATE SET ...` 八列全 `?` 绑定，`updated_at` 绑 `now.toISOString()`，形状抄 `daily-self-heal.ts:34-46`）。

**选页 SQL（`dsh-usage`，带游标形态；无游标首页去掉 `AND (user_id, ...) >` 那一行）：**

```sql
SELECT DISTINCT user_id as userId, usage_date as usageDate, source, model
FROM daily_usage
WHERE source = 'deepseek-harness' AND unpriced = 0 AND cost_usd = 0 AND usage_date <= ?
  AND (input_tokens > 0 OR output_tokens > 0 OR cache_creation_tokens > 0
       OR cache_read_tokens > 0 OR total_tokens > 0)
  AND (user_id, usage_date, source, model) > (?, ?, ?, ?)
ORDER BY user_id, usage_date, source, model
LIMIT ?
```

绑定顺序 `[dshPricingCutoverDate, ...(cursor ? [cursor.userId, cursor.usageDate, cursor.source, cursor.model] : []), dshUnpricedBackfillPageLimit + backfillLookahead]`。`keys = rows.slice(0, dshUnpricedBackfillPageLimit)`；`hasMore = rows.length > dshUnpricedBackfillPageLimit`；lookahead 行不进键集也不进游标。

**行级 UPDATE（每键一条，覆盖该键全部 `device_id`）：**

```sql
UPDATE daily_usage SET unpriced = 1
WHERE user_id = ? AND usage_date = ? AND source = ? AND model = ?
  AND unpriced = 0 AND cost_usd = 0
```

**摘要时间戳读（分块 `summaryRefreshCheckChunkSize`=24 键/条，谓词 `(user_id = ? AND usage_date = ? AND source = ? AND model = ?)` 用 `OR` 串，形状同 `refresh.ts:63`）：**

```sql
SELECT user_id as userId, usage_date as usageDate, source, model, updated_at as updatedAt
FROM daily_usage_summary
WHERE (user_id = ? AND usage_date = ? AND source = ? AND model = ?) OR ...
```

**行为（每 tick 一个 bounded page）：**
1. 读状态行 → 校验 phase（未知抛错）→ `completedAt !== null || phase === 'done'` 时 ``console.info('dsh-unpriced-backfill sweep-complete phase=' + phase)`` 并返回全 0，**零写**（不调 `db.batch`、不调任何语句的 `.run()`）。
2. `phase === 'dsh-usage'`：选页 → 若 `keys.length === 0`：`console.info('dsh-unpriced-backfill no-work phase=dsh-usage')`，写状态 `{ phase: 'dsh-report', cursor: null, completedAt: null }`，返回全 0（阶段切换只写下一代状态，本 tick 不跑 `dsh-report`）。
3. 有键时：写前打一行 ``console.info(`dsh-unpriced-backfill page-read phase=dsh-usage keys=${keys.length} cursorUsageDate=${cursor?.usageDate ?? 'none'}`)``（在写之前发，崩在写阶段也留痕）；读既有摘要时间戳（分块）；逐键组语句：行级 UPDATE（同时把它的下标 `updateIndexes.push(i)`）+ 该键有摘要行时 `prepareSummaryRefresh(db, key, existing.updatedAt)`（不登记进 `updateIndexes`）、缺摘要行时不 refresh 也不建行；`results = await runStatementBatches(db, statements)`；`marks = Σ over i in updateIndexes: const raw = Number(results[i]?.meta?.changes); marks += Number.isFinite(raw) ? raw : 1`（**不能写 `?? 1`**，非数值会变 `NaN`）。
4. 写状态（`.run()`）：`hasMore` → `{ phase: 'dsh-usage', cursor: keys.at(-1), completedAt: null }`；扫尽 → `{ phase: 'dsh-report', cursor: null, completedAt: null }`（清空四列游标）。随后**重读**状态行一次：`cursorAdvanced = !(reread.phase === loaded.phase && 四列游标逐列相等)`（含「换代清空」为 true；游标写被吞 → false）。写后打一行 ``console.info(`dsh-unpriced-backfill page-written phase=dsh-usage marks=${marks} cursorAdvanced=${cursorAdvanced} elapsedMs=${elapsed}`)``。
5. 返回 `{ dshUsageMarked: marks, dshReportsMarked: 0 }`（no-work / sweep-complete 返回全 0）。

- [ ] **Step 1: 写失败的 sqlite 测试（先红）**，文件名与用例名固定，全部用 `createSqliteD1` + 全量 migration，种子行直接 `INSERT INTO daily_usage`（含 `unpriced` 列默认 0）：
  1. `marks a zero-cost DSH device row on the cutover day and leaves later days alone`：2026-12-28（=cutover）与 2026-12-27 的 DSH 零成本行被标；2026-12-29 的不动。
  2. `leaves priced rows and non-DSH sources untouched`：同条件下 `cost_usd > 0` 的 DSH 行、零成本的其他来源行不动。
  3. `marks a row whose only signal is a token bucket with total_tokens zero`：四桶之一 > 0 而 `total_tokens = 0` 的行也要被标；四桶全 0 且 total 0 的行不标。
  4. `selects a logical key once and marks every device row under it`：同键两设备行（都 cost 0）→ 选页只出一次（断言 `keys.length === 1` 或等价：单键一条 UPDATE），一条 UPDATE 后两行都 `unpriced = 1`；**再混入同键第三条 `cost_usd > 0` 的已计价行** → 它保持 `unpriced = 0`（混合值键，行级谓词）。
  5. `keeps one page of writes under the D1 batch statement limit`：种子 40 个键各带摘要行 → 一 tick 至多 80 条写语句（断言 `db.batch` 收到的条数 ≤ 80 且 > 0）；再断言 `dshUnpricedBackfillPageLimit === 40`。
  6. `logs only the no-work line when the usage page is empty and hands the phase over`：先把一页行手工写成 `unpriced = 1` 而状态游标仍停在它们之前（模拟「页写已落、游标写没落」的重跑）→ 该 tick 选页为空，只发 **一行** `console.info`（含 `no-work`），**不出现** `page-read` / `page-written`；状态写为 `phase = 'dsh-report'` 且四列游标 null；已标行不被再改（页写与游标写不原子的幂等前提）。
  7. `walks a keyspace larger than one page and clears the cursors on exhaustion`：41 个键 → tick 1 标 40 键、状态游标指向第 40 键；tick 2 从该游标以 row-value 谓词续选（断言该 tick 的选页绑定是 `[cutover, user, date, source, model, limit+1]`）、标 1 键并写 `phase = 'dsh-report'` 且四列游标全 null。
  8. `passes the summary row's existing updated_at to the refresh`：键的摘要行 `updated_at = '2026-12-20T00:00:00.000Z'`、`user_usage_totals.updated_at = '2026-12-21T00:00:00.000Z'` → tick 后摘要 `unpriced = 1` 且 `updated_at` 仍是 `'2026-12-20T00:00:00.000Z'`（逐字节）；`totals.updated_at >= summary.updated_at` 仍成立（rollup 闸门仍假）。
  9. `does not create or refresh a summary row that does not exist`：只有设备行、无摘要行的键 → 设备行被标，`daily_usage_summary` 对应该键仍 0 行，且该键没有 refresh 语句（断言该页语句数 = 键数）。
  10. `marks a legacy device row without changing the summary`：同键 legacy 行（cost 0）+ 现役设备行（cost > 0，摘要 unpriced=0）→ legacy 行被标 `unpriced = 1`，摘要 `unpriced` 仍 0（钉 `refresh.ts:92-101` 的遮蔽语义）。
  11. `reads summary timestamps in chunks under the bind limit`：种 41 个带摘要行的键 → 捕获 `FROM daily_usage_summary` 的读语句恰 2 条（24 + 17 键），每条绑定 ≤ `d1MaxBoundParameters`。
  12. `logs a pre-write line, a post-write line with exact marks, and a line before a write failure surfaces`：`vi.spyOn(console, 'info')` 捕获：有键 tick 出现 `page-read ... keys=2` 与 `page-written ... marks=<实际变更行数> cursorAdvanced=true`；让 `db.batch` 抛错时 `page-read` 那行已发出、`page-written` 未发、错误向上抛。
  13. `reports marks=2 on a mixed page`：一页 2 键（一有摘要行、一无摘要行）→ 语句形如 `[UPDATE, refresh, UPDATE]` 或 `[UPDATE, UPDATE, refresh]`；断言 `page-written` 的 `marks=2`（不是 3，不是 1）。
  14. `reports cursorAdvanced=false when the state write is swallowed`：包一层 db，把 `INSERT INTO usage_summary_backfill_state` 的 `.run()` 换成「返回成功但不写」；断言 `page-written ... cursorAdvanced=false`。
  15. `reports marks=0 when the row-level UPDATE matches nothing`：包一层 db，把行级 UPDATE SQL 里的 `cost_usd = 0` 改写成 `cost_usd < 0`（永不成立）；断言 `page-read ... keys=N` 而 `page-written ... marks=0`。
- [ ] **Step 2: 跑红** —— `pnpm --filter @tokenboard/web exec vitest run app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`，Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现 `dsh-unpriced-backfill.ts`**（导出与行为如上）。SQL 放同一文件的常量或 `dsh-unpriced-backfill-sql.ts`（若拆分，文件名与导出同 `backfill-sql.ts` 风格）；日志前缀固定 `dsh-unpriced-backfill `。
- [ ] **Step 4: 跑绿** —— 同一命令 exit 0，全 15 条 pass。
- [ ] **Step 5: Commit** —— `feat(ingest): mark historical DeepSeek Harness rows with unpriced in a cursor-paged runner`。

### Task 2: `dsh-report` 阶段、阶段切换与 `done`

**Files:**
- Modify: `apps/web/app/features/ingest/repository/dsh-unpriced-backfill.ts`
- Modify: `apps/web/app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`

**Interfaces:**
- Consumes: Task 1 的常量、状态读写、`cursorAdvanced` 判定、日志形状、`runStatementBatches`。
- Produces: `runDshUnpricedBackfill` 对 `phase === 'dsh-report'` 的完整分支；`done` 写状态带 `completedAt = now.toISOString()`。

**选页 SQL（`dsh-report`；无游标首页去掉游标行）：**

```sql
SELECT user_id as userId, report_date as reportDate, schedule_slot as scheduleSlot
FROM daily_report_history
WHERE unpriced = 0 AND report_date <= ? AND instr(source_split, 'deepseek-harness') > 0
  AND (user_id, report_date, schedule_slot) > (?, ?, ?)
ORDER BY user_id, report_date, schedule_slot
LIMIT ?
```

游标列映射（写进注释并用测试钉住）：`cursor_user_id ← user_id`、`cursor_usage_date ← report_date`、`cursor_source ← schedule_slot`、`cursor_model ← null`；四列里该用的三列要全有才算游标，半截（有的有有的没有，或 `cursor_model` 非空）→ `throw new Error('dsh unpriced backfill cursor is incomplete')`（同 `backfill.ts:247-255` 的半截游标守卫）。三列本身唯一，**不加 `DISTINCT`**。用 `instr` 不用 LIKE（D1 的 50 字节模式串上限，`AGENTS.md`）。

**行级 UPDATE（每键一条；刻意不带 `cost_usd` 条件）：**

```sql
UPDATE daily_report_history SET unpriced = 1
WHERE user_id = ? AND report_date = ? AND schedule_slot = ? AND unpriced = 0
```

**行为：**
- 有键页：写前 `page-read phase=dsh-report keys=… cursorUsageDate=${cursor?.reportDate ?? 'none'}`；组 UPDATE 语句、`updateIndexes` 全数登记；写后 `page-written ... marks=… cursorAdvanced=… elapsedMs=…`。`hasMore` → 状态 `{ phase: 'dsh-report', cursor: { userId, reportDate, scheduleSlot } }`；扫尽 → `{ phase: 'done', cursor: null, completedAt: now.toISOString() }`，并追加一行 ``console.info(`dsh-unpriced-backfill complete marks=${marks} elapsedMs=${elapsed}`)``。返回 `{ dshUsageMarked: 0, dshReportsMarked: marks }`。
- 空页（`keys.length === 0`）：`no-work` 行 + 写 `{ phase: 'done', cursor: null, completedAt: now.toISOString() }`，返回全 0。
- 一次调用只推进一个阶段：`dsh-usage` 扫尽那一 tick 只写下一代状态，不查 `daily_report_history`（任务断言该 tick 的 SQL 里没有 `daily_report_history`）。

- [ ] **Step 1: 写失败的 sqlite 测试（先红）**：
  1. `marks historical reports whose top-level source_split names DeepSeek Harness, even with a positive total cost`（(vi)）：顶层 `cost_usd = 5.5`、`source_split` 含 `deepseek-harness`、`report_date = 2026-12-28` 的报告被标。
  2. `ignores a report whose DeepSeek Harness only appears under top_models.sourceSplit`（(ii)）：顶层 `source_split` 不含 DSH、`top_models` 里某模型 `sourceSplit` 含 `deepseek-harness` 的对照行**不被选**。
  3. `leaves reports after the cutover date and already-marked rows alone`：`report_date = 2026-12-29` 不动；`unpriced = 1` 的行不重复计。
  4. `changes only the unpriced column of a report snapshot`（(vii)）：断言 `updated_at`、`generated_at`、`source_split`、`top_models` 逐字节不变。
  5. `pages reports by (user_id, report_date, schedule_slot) and maps the cursor into the state columns`：种 **41** 条匹配报告 → tick 1 标 40 条并把末键写进 `cursor_user_id` / `cursor_usage_date`(=report_date) / `cursor_source`(=schedule_slot)，`cursor_model` 必须为 NULL；tick 2 的选页绑定是 `[cutover, userId, reportDate, scheduleSlot, limit+1]`（三列 row-value），标剩 1 条并写 `phase = 'done'`。
  6. `processes a report owner that sorts before the exhausted usage cursor`：`dsh-usage` 扫尽后状态游标已清空（`phase = 'dsh-report'`、四列 null），`daily_report_history` 里 `user_id = 'a_user'`（字典序最小）仍被选到 —— 钉「阶段切换清空游标」。
  7. `writes phase=done with completed_at after the last report page and is idle afterwards`：末页 tick 写 `phase = 'done'` + `completed_at = now.toISOString()`；再调一次 → 返回全 0、`db.batch` 与任何 `.run()` 未被调用、`console.info` 出现 `sweep-complete`。
  8. `writes done from an empty report phase and logs no-work`：`phase = 'dsh-report'` 且无报告 → 一行 `no-work`、状态变 `done`。
  9. `advances only one phase per tick`：`dsh-usage` 末页 tick 的捕获 SQL 里没有 `daily_report_history`（(v)）。
  10. `does not fall back on an unknown phase`（跨任务复核）：`phase = 'summaries'` → 抛错 `unknown phase`。
  11. `reports the complete line when the sweep finishes`：末页 tick 的 `console.info` 出现 `dsh-unpriced-backfill complete marks=<page marks>`。
  12. `starts a fresh sweep under a new generation label`：把状态行之外的另一个代次行种成 `done`（如 `id = 'dsh-unpriced-backfill@2027-01-15'`，模拟「重开只靠一次代码提交换代次」）→ runner 只读 `dshUnpricedBackfillStateId` 那一行、照常从 `dsh-usage` 开扫，旧代次行不被写；反向用例：当前代次行 `completed_at` 非空时**零写**，把 `now` 推后 31 天仍是 `sweep-complete`（不得按时间自动重入）。
- [ ] **Step 2: 跑红**（`dsh-report` 分支未实现，用例 1–8、11 fail）。
- [ ] **Step 3: 实现 `dsh-report` 分支 + 阶段切换 + `done` 写状态**（常量与日志前缀沿用 Task 1）。
- [ ] **Step 4: 跑绿** —— 同一文件全 pass。
- [ ] **Step 5: Commit** —— `feat(ingest): finish the DeepSeek Harness unpriced backfill with the report-history phase`。

### Task 3: 收敛用例 —— 回填标过的行不被旧客户端重传洗回 0

设计 §6「PR-1b 的收敛用例」：回填的价值取决于 `upsert.ts` 的 hash 守卫（`apps/web/app/features/ingest/repository/upsert.ts:266-268` 的 `WHERE daily_usage.snapshot_hash IS NULL OR daily_usage.snapshot_hash <> excluded.snapshot_hash`）——同 payload 重传整条 UPDATE 跳过，所以「旧客户端每轮把标记覆回 0」不成立；行内容真变了就以客户端自己发的标记为准，已计价行不能被回填结果挡住。这一条不依赖 runner 代码，属既有 upsert 行为的钉桩。

**Files:**
- Test: `apps/web/app/features/ingest/idempotency.sqlite.test.ts`（既有 `unpriced` 用例在 `:280`、`:300`、`:323`、`:369`，沿用其 `makeRecord` / `scalarText` 夹具）

- [ ] **Step 1: 写钉桩测试（不预期先红）**
  1. `a backfilled unpriced marker survives an identical re-upload from an old client`：先写入一行（`costUsd: 0`、`unpriced` 由客户端给出 false），再把它手工标成 `unpriced = 1`（模拟回填），然后用**完全相同**的 payload 再 upsert 一次 → 行仍 `unpriced = 1`、`cost_usd` 仍 0、`snapshot_hash` 不变（守卫让 UPDATE 整条跳过）。
  2. `a re-measured priced row from the new client overwrites the backfilled marker`：同上先标 `unpriced = 1`，再上传一份 `costUsd > 0`、`unpriced: false` 且 token 值有变化的 payload → hash 变化 → 行被改写为 `unpriced = 0`、成本为新值（回填不得挡住真实重测）。
- [ ] **Step 2: 跑红/跑绿判定** —— `pnpm --filter @tokenboard/web exec vitest run app/features/ingest/idempotency.sqlite.test.ts`。Expected: 两条**在当前实现下即绿**（这是钉桩，不是缺陷）；若某条红，说明 upsert 守卫与 §6 的判断不符，停下把差异写进 PR 与设计稿「已知边界」再决定是否继续，不许改测试迁就。
- [ ] **Step 3: Commit** —— `test(ingest): pin that backfilled unpriced markers survive identical re-uploads`。

### Task 4: 接进 `runScheduledTasks` 并核对 server.test.ts 的精确计数

**Files:**
- Modify: `apps/web/app/server.ts`（import、`runScheduledTasks` 的 `Promise.allSettled` 列表 `:262-275`、新增命名错误包装）
- Modify: `apps/web/app/server.test.ts`（假 D1 的 `all()`/`first()` 分支、`db.batch` 计数注释/断言、新用例）

**Interfaces:**
- Consumes: `runDshUnpricedBackfill`（Task 1/2）。
- Produces: `runScheduledDshUnpricedBackfill(env, now)`（server 内私有，形状抄 `runScheduledNotifications` `:339-346`：``try { return await runDshUnpricedBackfill({ db: env.DB, now }) } catch (error) { console.error(`TokenBoard dsh unpriced backfill failed: ${errorMessage(error)}`); throw error }``）。

**行为：**
- lane 加在 `runDailyUsageSelfHeal({ db: env.DB, now })` 之后、`runScheduledModelPricing(env)` 之前，**无条件**（不套 `dailyMaintenance` 三元）；`runScheduledTasks` 的注释保持既有「paged state machines… run outside this gate」口径，不另加长注释。
- `server.test.ts` 的假 D1（`:1400-1470`）：
  - `all()`：在 `FROM daily_usage` 通用分支**之前**加 `if (sql.includes("source = 'deepseek-harness' AND unpriced = 0")) return { results: [] }` —— 否则新的 `SELECT DISTINCT … FROM daily_usage` 会吃到 codex 键，把 `:1003` 的 batch=1 抬成 2。
  - `first()`：给 `FROM usage_summary_backfill_state` 加按绑定 id 的分支（`bind` 闭包里能读到 `values[0] === dshUnpricedBackfillStateId` 时返回 `null` 或预置行；其它 id 维持现状）。默认无 dsh 行 → 新 lane 走「fresh → 空页 → 写转移态」的 `.run()`，不进 `batch`。
  - 核 `:1003` 仍为 1、`:1099` 仍为 4；若变了先查明是哪条语句触发的，别直接改数字（Global Constraints）。
- 新用例：`keeps the DSH backfill lane running outside the daily maintenance window`：10:00 tick 下断言 `env.boundValues.some((v) => v.includes('dsh-unpriced-backfill@2026-12-28'))` 为真，并预置一行 dsh 状态 `phase='dsh-usage'` + 一个页键，断言该 tick 的状态写绑定把游标推进（`cursorUserId` 等出现在 `runValues` 里）；再断言 00:00 tick 同样出现（不被门控）。

- [ ] **Step 1: 写失败的测试（先红）**：新用例红；先跑既有 `server.test.ts` 看 lane 接入前它绿。
- [ ] **Step 2: 实现 server.ts 接线 + 假 D1 调整**。
- [ ] **Step 3: 跑绿** —— `pnpm --filter @tokenboard/web exec vitest run app/server.test.ts` exit 0；再跑 `... run app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts` 确认仍绿。
- [ ] **Step 4: Commit** —— `feat(server): run the DSH unpriced backfill on every scheduled tick`。

### Task 5: 文案第 3 版、CHANGELOG 与版本面（`serverVersion` 0.6.2）

**Files:**
- Modify: `apps/web/app/lib/version.ts:25`（`serverVersion = '0.6.2'`）
- Modify: `README.md`（Server 徽章 `v0.6.2`；`:46` 括注；`:128` 矩阵格）
- Modify: `skills/tokenboard/SKILL.md:128`（英文段）
- Modify: `AGENTS.md:183`（DSH 那一句的尾部）
- Modify: `apps/web/app/routes/index.tsx:252-259`（落地页成本段，保留字面锚 `DeepSeek Harness 自服务端 v0.6.0`）
- Modify: `apps/web/app/routes/index.test.tsx`（若它断言了要改的句子）
- Modify: `CHANGELOG.md`（新的 `## [Unreleased]` 段）
- Modify: `docs/specs/README.md:22`（状态行 → `已实现`）、设计稿头部状态行 → `已实现`
- Modify: `docs/specs/go-client-spec.md`（DSH 块里「要等 PR-1b」的表述改成已落地）
- Test: `apps/web/app/lib/version.test.ts`（只跑不改，除非它钉的句子需要同步）

**文案（第 3 版，按 §4 第 3 版口径；以 v0.10.0 已落地的第 2 版句子为基准增删）：**
- `README.md:46`：把「更早客户端上报的历史 0 成本行，只有在重扫窗口内被新客户端重新上报的那些会变成计价值，窗口外的仍显示为精确 `$0.00`……这批行的未定价标记回填随后落地」整段换成「v0.10.0 之前客户端上报的历史 0 成本行（重扫够不到的已由定时标记回填补上 `unpriced`）统一按**未定价下界**显示 —— 金额仍是 `$0.00`，但不再被当成完整账单」。
- `README.md:128` 矩阵格：把「更早客户端上报、未被重扫覆盖的存量行仍显示为精确 `$0.00`，待标记回填」换成「更早客户端上报的存量行由定时标记回填改为下界显示」。
- `skills/tokenboard/SKILL.md:128`：把「Rows that older clients uploaded stay at `costUsd: 0` with no marker until a later sync re-collects … the separate backfill marks those historical rows `unpriced`」改成完成时：「Rows that older clients uploaded have since been marked `unpriced` by the scheduled server-side backfill (rows your own sync re-collected are priced instead), so every remaining pre-v0.10.0 DSH row reads as a lower bound rather than an exact zero.」
- `AGENTS.md:183`：把「计价客户端（v0.10.0）发布之前产生的历史 0 成本行仍显示为精确 `$0.00`（除被新客户端重传覆盖的那批……），未定价标记的回填由独立 PR 随后落地（口径见 …）」改成「计价客户端（v0.10.0）发布之前产生的历史 0 成本行已被定时标记回填标成 `unpriced` 下界显示（口径见 `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md` §2）」。
- `apps/web/app/routes/index.tsx:255-258`：把「上面那条「不把占位零当免费价」对这批行暂时让位；给它们补未定价标记的回填随后落地，届时转为费用下界显示。」改成「这批行已由定时标记回填补上未定价标记，同样按下界显示（金额不变，但它不再被当成完整账单）。」；第一句的 `DeepSeek Harness 自服务端 v0.6.0` 字面锚不许动。
- `CHANGELOG.md` 新 `## [Unreleased]` → `### Changed`（或 `### Fixed`）一段，写明：`serverVersion` 0.6.2；定时 runner 把 v0.10.0 之前上报、重扫够不到（`cost_usd = 0`、`usage_date <= 2026-12-28`、四桶有量）的 DSH 设备行与引用它们的历史日报快照标成 `unpriced`；只写标记不改金额；补标摘要不推 `updated_at`；已计价/已被重扫覆盖的行不动；并注明「受影响的是 DSH 的存量行与引用它们的历史日报，不承诺「公开卡片不受影响」—— 受影响的是费用展示（变下界），**摘要 `updated_at`、公开卡片新鲜度闸门与缓存键**这条链不变」。
- `docs/specs/README.md:22` 状态行改「已实现」并把 PR-1b 的收口写进去；设计稿头部状态改「已实现（PR-1 #102、PR-2 #103 + v0.10.0、PR-1b 本 PR）」。

- [ ] **Step 1: 按上面改文本与版本号**（`version.ts` + README 徽章同提交）。
- [ ] **Step 2: 门禁** —— `pnpm --filter @tokenboard/web exec vitest run app/lib/version.test.ts app/routes/index.test.tsx` exit 0；`node --test skills/tokenboard/scripts/*.test.mjs`（读 SKILL.md 的 node-floor-docs 等）exit 0；`pnpm format:check` exit 0（先 `node_modules/.bin/prettier --write` 改过的 tsx/md 若需要）。
- [ ] **Step 3: 文案全文反查**（§6 口径）：`rg -l 'deepseek-harness|DeepSeek Harness'` 与 `rg -l '回填随后|仍显示为精确|待标记回填|stay at .costUsd: 0'` 取交集，逐条归类「已改 / 不改 + 理由」，贴进 PR 描述。
- [ ] **Step 4: Commit** —— `docs(dsh): state the backfill landed and bump serverVersion to 0.6.2`。

### Task 6: 私人 CF 硬门禁（EXPLAIN 计划形状 + 只读计数收敛）

**Files:** 无源码改动（验收脚本放 `/tmp`，只读 SQL 文件放 `/tmp`，不进仓库）。**不部署 chaosyn**；私人 CF 目标 `tokenboard.431695.xyz`…见 §2 的通道口径（`TOKENBOARD_WRANGLER_CONFIG` → 本地 gitignored `wrangler.production.jsonc`；`deploy.mjs:48` 的 `wrangler d1 execute <DB> --remote --file <sql> --yes --config <目标>`，`--yes` 与 `--config` 缺一不可）。

- [ ] **Step 1: Miniflare 本地 D1 的 EXPLAIN 门禁**（与生产同引擎）：用 `wrangler d1 execute <DB> --local --persist-to /tmp/<dir> --file <explain.sql>` 对 `dsh-usage` 与 `dsh-report` 两个阶段各跑三种页型（无游标首页 / 带游标中间页 / 接近末尾的页），按 §2 门禁判据逐条核：带游标页必须 `SEARCH ... USING INDEX ... ((...)>(?,?,?,?))`（不是 `SCAN` + 过滤）；首页允许有序索引扫描（`SCAN daily_usage USING INDEX daily_usage_logical_key_device_idx` 形态），绝不允许 `SCAN TABLE daily_usage`；`dsh-report` 游标页走唯一索引、无 `USE TEMP B-TREE FOR ORDER BY`；换几个游标深度复跑形状稳定。计划文本存 `/tmp` 并摘进 PR。
- [ ] **Step 2: 量化判据**：私人 CF 上（部署后）按 §2「每种页型采样不少于 20 页取 P95 > 2s，样本不足退化任一页 > 2s，或整轮推算 > 3 天」核当前行数下的整轮耗时，记录实际计数。
- [ ] **Step 3: 删掉旧测试数据前先确认**：只读计数用 `wrangler d1 execute` 的 SELECT（候选行数、状态行游标与 `updated_at`、收敛后谓词不再命中）。若私人 CF 需要新 Worker 才能跑 runner → 走 `pnpm run deploy`（私人目标）；部署证据用 `/api/public/version` 的 `serverVersion` 与页面 footer，不用「页面看着正常」。
- [ ] **Step 4: 收敛证据写进 PR**：谓词命中数 → 0、分页推进、换代次重开（改 `dshPricingCutoverDate` 的 id 就重开一轮，本计划不实现自动重入）、状态行四列游标与 `updated_at` 的读数（`updated_at` 前进而四列游标不动的形状即停滞）。

### Task 7: 评审、PR 与收口

- [ ] **Step 1:** 两路独立只读评审（subagent + codex 只读）+ P0–P3 清零 + 复评（按项目「任务后评审」规则；修完找原评审者或另一名独立评审者）。
- [ ] **Step 2:** PR 描述带验证命令与结果、文案反查清单、EXPLAIN 摘录、私人 CF 计数、回滚（`git revert <merge commit>` 只回代码；标记已落的库回滚方式 = 无（标记是单向的，回滚代码不会把 `unpriced` 改回 0；`user_usage_totals` 与公开卡片解析不受影响））。
- [ ] **Step 3:** 合 `master` 后 chaosyn 自动部署 → `/api/public/version` 报 `serverVersion 0.6.2`，本人账号 dashboard 的存量 DSH 行显示为下界（抽查 dashboard / 排行榜 / CSV / 公开卡片 / 历史日报）。chaosyn 的 D1 与 Worker 日志本机账号够不到，只做本人账号抽样（§5 第 5 步边界）。
