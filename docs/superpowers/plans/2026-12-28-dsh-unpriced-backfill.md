# DeepSeek Harness 存量未定价标记回填（PR-1b）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 v0.10.0 计价客户端发布之前上报的 DeepSeek Harness 历史行（`cost_usd = 0`、`unpriced = 0`、`usage_date <= 2026-12-28`，且所属逻辑键有 token 记录——四桶或 `total_tokens` 任一有量是键级选页条件，UPDATE 标该键下全部零成本行）与引用它们的 `daily_report_history` 快照（`report_date <= 2026-12-28`、顶层 `source_split` 含 `deepseek-harness`、`unpriced = 0`）补上 `unpriced = 1` 标记，让展示从「伪精确 `$0.00`」变成费用下界。

**Architecture:** 新建 `repository/dsh-unpriced-backfill.ts` 一路定时 runner，挂进 `runScheduledTasks` 的 `Promise.allSettled`（每 tick 都跑、不受 `isDailyMaintenanceWindow` 门控）。状态行复用 `usage_summary_backfill_state` 表、`id = 'dsh-unpriced-backfill@' + dshPricingCutoverDate`（零迁移）。两阶段状态机：`dsh-usage`（按逻辑键分页 + 每键一条行级 UPDATE 覆盖该键全部 `device_id`，已有摘要行的键同页调 `prepareSummaryRefresh` 并传摘要行**原有的** `updated_at`）→ `dsh-report`（按 `(user_id, report_date, schedule_slot)` 分页，一条 UPDATE 只写 `unpriced`）；`done` + `completed_at` 之后每 tick 零写短路。

**Tech Stack:** TypeScript（HonoX + Cloudflare Workers/D1）。测试：`vitest`（sqlite 背书的 `createSqliteD1`）；MUST 用 `pnpm --filter @tokenboard/web exec vitest run <相对 apps/web 的路径>` 跑单文件（`pnpm test -- <路径>` 会跑全量，见记忆 [[web-test-runner-gotchas]]）。

**Spec:** `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md` —— §2「存量标记回填」是契约与判据的唯一权威；§4 第 3 版文案；§5 第 5 步发布与验收；§6「PR-1b 的回填用例」「PR-1b 的收敛用例」「PR-1b 还要钉的三条」。

**前置事实（已核，见设计稿 §2 与本地事实清单）：** v0.10.0 已发布（tag `v0.10.0`，release `publishedAt 2026-12-28T01:22:40Z`）；`usage_summary_backfill_state` 由 `0018_usage_summary_backfill_state.sql` 创建、在 `workerSchemaBaseline`（`0041`）之前，新 `id` 行零迁移；`daily_report_history.unpriced` 列已随 `0043` 存在；`prepareSummaryRefresh(db, key, updatedAt?)` 的第三参就是「传摘要行现有时间戳」的钩子（`apps/web/app/features/ingest/repository/refresh.ts:11-16`）；`runStatementBatches` 按传入顺序摊平结果（`repository/types.ts:38-46`）。

**Ruling — cutover 取值 `2026-12-28`：** `dshPricingCutoverDate = '2026-12-28'` 是 v0.10.0 release 的 UTC 发布日（`gh release view v0.10.0 --json publishedAt` → `2026-12-28T01:22:40Z`；tag 指向的合并提交 `101ea298` 日期 `2026-12-28T09:09:40+08:00`），不是 CHANGELOG 标题写的 `2026-12-27`（那早于上线时刻，按它设界会把发布当日凌晨起的行漏在回填外）。依据 §2「cutover 判据按本地日期，且用 `<=`」：`usage_date` 是用户本地日，UTC+8 的本地 12-28 从 12-27T16:00Z 就开始了，发布前旧客户端已经在写 `usage_date = 2026-12-28` 的行，界若取 12-27 会把这批永久漏掉。取 `<=` 的代价（发布当日 v0.10.0 写下的真免费价行可能与「从没算过钱」同形被误标）方向保守，接受。错则代价：界改大一天只多误标；改回 12-27 是漏标（撒谎）。

## Global Constraints

- **零迁移、零 worker-schema 登记**：不改 `apps/web/db/migrations/`，不加 `workerSchemaSteps`。状态行写进既有 `usage_summary_backfill_state` 表（列：`id, phase, cursor_user_id, cursor_usage_date, cursor_source, cursor_model, completed_at, updated_at`）。
- **不动既有三阶段与它的测试**：`runDailyUsageSelfHeal`、`apps/web/app/features/ingest/daily-self-heal.sqlite.test.ts`、`apps/web/app/features/ingest/repository/backfill.ts`、`apps/web/app/features/ingest/repository/refresh.ts` 一律不改；只**复用** `prepareSummaryRefresh`、`runStatementBatches`、`d1MaxBatchStatements`、`summaryRefreshCheckChunkSize`、`backfillLookahead`、`uniqueSummaryKeys` 一类既有导出。
- `apps/web/app/server.test.ts:1003`（`db.batch` 恰好 1 次）与 `:1099`（4 次）的精确计数断言**允许并必须**随新 lane 一并核（设计 §6 明说）；若默认夹具下计数会变，优先让新 lane 在假 D1 下走「空页」路径保住原计数，再补新断言。
- **未知 `phase` 报错并跳过本 tick，不静默回退**（`apps/web/app/features/ingest/repository/daily-self-heal.ts:146` 那种「未知即回退」不能照抄：同表不同词表，把 `dsh-report` 读成 `summaries` 会静默错位）。
- **只写 `unpriced`，不碰金额**：设备行 UPDATE 只 `SET unpriced = 1`；摘要只经 `prepareSummaryRefresh`（传行原有 `updated_at`）；日报 UPDATE 不动 `updated_at` / `generated_at` / `source_split` / `top_models`。
- 行级 UPDATE 自带谓词 `AND unpriced = 0 AND cost_usd = 0`（usage）；report 的 UPDATE **刻意不带** `cost_usd = 0`（顶层金额混合来源本就非零），只带 `AND unpriced = 0`。
- 脱敏：日志只记计数、phase 与日期边界（`cursorUsageDate` 可以是 `report_date`），**不记 `user_id`、不记模型名**。
- 版本面：本 PR 改落地页文案与线上展示口径 → `serverVersion` 0.6.1 → **0.6.2**（patch）+ README Server 徽章同步；`version.test.ts` 钉住。
- 分支 `feat/dsh-unpriced-backfill`，一个 PR 只做这件事；提交风格 `feat(...)` / `test(...)` / `docs:`；不用 emoji。
- 验证命令：贴边验证 `pnpm --filter @tokenboard/web exec vitest run app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`、`... run app/server.test.ts`、`... run app/lib/version.test.ts`、`... run app/routes/index.test.tsx`；PR 前按 §6 的 TS 门禁跑全量 `pnpm --filter @tokenboard/web exec vitest run app/db/worker-schema.sqlite.test.ts app/features/ingest/daily-self-heal.sqlite.test.ts app/features/ingest/aggregate-write-guards.sqlite.test.ts deploy-config.test.ts`（证明「未改」的三阶段与守卫没有回归）、`pnpm test`、`pnpm typecheck`、`pnpm format:check`、`node --test skills/tokenboard/scripts/*.test.mjs`。
- 密钥、upload token、`~/.tokenboard/config.json` 内容不进代码、提交、日志。

## Review Focus

设计稿的判据覆盖不到、但真会伤到用户输入形态的分支；每行在下面对应任务的步骤里钉一条用例。

- 键下**混合值**（同键 A 设备行 `cost_usd = 0`、B 设备行已计价 `> 0`）：只标 A，B 不动 —— 钉的是 UPDATE 的**行级**谓词，选页时判一次挡不住（Task 1）。
- 摘要行**已存在**且 `updated_at` 是旧戳：标记落地后 `daily_usage_summary.updated_at` 逐字节不变，公开卡片的 rollup 闸门（`apps/web/app/features/public-card/service/totals.ts:92/114` 的 `effective_daily_usage_summary.updated_at > user_usage_totals.updated_at`）仍为假；**摘要行缺失**的键既不建行也不 refresh（Task 1）。
- 顶层 `cost_usd > 0` 且 `source_split` 含 DSH 的历史日报**必须被标**（混合来源），而只在 `top_models` 嵌套 `sourceSplit` 里出现 DSH、顶层 `source_split` 没有的对照行**不得被选**（Task 2）。
- 同页混着「有摘要行 / 缺摘要行」的键（页内语句条数不等）：`marks` 只求和构造时登记进 `updateIndexes` 的行级 UPDATE 的 `changes`，不等于键数、也不把 refresh 算进去（Task 1）。
- 页写（batch）与游标写（`.run()`）不原子：崩在中间重跑同一页必须无害（幂等）；`cursorAdvanced` 取「状态行重读后的 phase+四列游标 ≠ 载入值」，吞掉游标写时它必须变 `false`（Task 1/2）。

---

### Task 1: `dsh-usage` 阶段 —— 常量、状态机入口、选页、行级 UPDATE、摘要联动、日志

**Files:**
- Create: `apps/web/app/features/ingest/repository/dsh-unpriced-backfill.ts`
- Create: `apps/web/app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`

**Interfaces:**
- Consumes: `prepareSummaryRefresh(db, key, updatedAt?)`（`apps/web/app/features/ingest/repository/refresh.ts:11`）、`runStatementBatches(db, statements)`（`apps/web/app/features/ingest/repository/types.ts:38`）、`d1MaxBatchStatements`（`apps/web/app/features/ingest/repository/types.ts:15`）、`summaryRefreshCheckChunkSize`（`apps/web/app/features/ingest/repository/types.ts:30`，值 24）、`backfillLookahead`（`apps/web/app/features/ingest/repository/types.ts:26`，值 1）、`D1Database`。测试夹具抄 `apps/web/app/features/ingest/daily-self-heal.sqlite.test.ts` 的 `createHealDb`（apply 全部 migration）与 `createSqliteD1`（`apps/web/app/test/sqlite-d1.ts`）。
- Produces（导出）：
  - ``export const dshPricingCutoverDate = '2026-12-28'``
  - ``export const dshUnpricedBackfillStateId = `dsh-unpriced-backfill@${dshPricingCutoverDate}` ``
  - `export const dshUnpricedBackfillPageLimit = 40`（注释：每键最多两条写语句 —— UPDATE + 有摘要行时的 refresh —— 40 键 ≤ 80 < `d1MaxBatchStatements`；取 40 而不是 50 给每页两次分块读留余量，与 `dailySelfHealOrphanLimit` 的 derivation 同义）
  - `export async function runDshUnpricedBackfill(input: { db: D1Database; now: Date }): Promise<{ dshUsageMarked: number; dshReportsMarked: number }>`
  - `export const dshUsageCandidateSqlFragment = "source = 'deepseek-harness' AND unpriced = 0"`（选页 SQL 的谓词片段由它插值；`server.test.ts` 的假 D1 也 import 它做分支判据，防止生产 SQL 文本与测试桩隐式耦合漂移）
  - `export const dshUsageMarkUpdateSql`（行级 UPDATE 的完整 SQL 文本，即下面那段 `UPDATE daily_usage SET unpriced = 1 WHERE user_id = ? AND usage_date = ? AND source = ? AND model = ? AND unpriced = 0 AND cost_usd = 0`，runner 用它 `prepare().bind(...)`；导出它是为了让用例 6c 与 test 15 的改写闸门都用**同一份真文本**，不在测试里手抄副本）

**State typing（本任务落，Task 2 复用）**：`phase` 合法值仅 `'dsh-usage' | 'dsh-report' | 'done'`；读到的 `phase` 不在该集合内 → ``throw new Error(`dsh unpriced backfill: unknown phase ${String(row.phase)}`)``，不写任何行。状态行缺行（`first()` 返回 `null` 或读不到 `phase` 字段）→ 初始态 `{ phase: 'dsh-usage', cursor: null, completedAt: null }`。状态读/写 SQL 的列与 `apps/web/app/features/ingest/repository/backfill.ts:138-194` 同形（读：`SELECT phase, cursor_user_id as cursorUserId, ... completed_at as completedAt FROM usage_summary_backfill_state WHERE id = ?`；写：`INSERT ... ON CONFLICT(id) DO UPDATE SET ...` 八列全 `?` 绑定，`updated_at` 绑 `now.toISOString()`，形状抄 `apps/web/app/features/ingest/repository/daily-self-heal.ts:34-46`）。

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

**摘要时间戳读（分块 `summaryRefreshCheckChunkSize`=24 键/条，谓词 `(user_id = ? AND usage_date = ? AND source = ? AND model = ?)` 用 `OR` 串，形状同 `apps/web/app/features/ingest/repository/refresh.ts:63`）：**

```sql
SELECT user_id as userId, usage_date as usageDate, source, model, updated_at as updatedAt
FROM daily_usage_summary
WHERE (user_id = ? AND usage_date = ? AND source = ? AND model = ?) OR ...
```

**行为（每 tick 一个 bounded page）：**
0. 选页谓词里的「四桶或 `total_tokens` 任一有量」只决定**哪些逻辑键入选**；行级 UPDATE 的谓词只有 `unpriced = 0 AND cost_usd = 0`（与 §2 一致、刻意不带桶条件），所以同键下一个四桶与 `total_tokens` 全 0 的零成本兄弟行会随键一起被标（保守方向，无害）。
1. 读状态行 → 校验 phase（未知抛错）→ `completedAt !== null || phase === 'done'` 时 ``console.info('dsh-unpriced-backfill sweep-complete phase=' + phase)`` 并返回全 0，**零写**（不调 `db.batch`、不调任何语句的 `.run()`）。
2. `phase === 'dsh-usage'`：选页 → 若 `keys.length === 0`：`console.info('dsh-unpriced-backfill no-work phase=dsh-usage')`，写状态 `{ phase: 'dsh-report', cursor: null, completedAt: null }`，返回全 0（阶段切换只写下一代状态，本 tick 不跑 `dsh-report`）。
3. 有键时：写前打一行 ``console.info(`dsh-unpriced-backfill page-read phase=dsh-usage keys=${keys.length} cursorUsageDate=${cursor?.usageDate ?? 'none'}`)``（在写之前发，崩在写阶段也留痕）；读既有摘要时间戳（分块）；逐键组语句：行级 UPDATE（同时把它的下标 `updateIndexes.push(i)`）+ 该键有摘要行时 `prepareSummaryRefresh(db, key, existing.updatedAt)`（不登记进 `updateIndexes`）、缺摘要行时不 refresh 也不建行；`results = await runStatementBatches(db, statements)`；`marks = Σ over i in updateIndexes: const changes = results[i]?.meta?.changes; const raw = changes === undefined || changes === null ? NaN : Number(changes); marks += Number.isFinite(raw) ? raw : 1`（**不能写 `?? 1`**，非数值会变 `NaN`；也**不能先 `Number(...)` 再判有限**——`Number(null)` 是 0 而 0 是有限值，缺数会被算成 0 个标记，所以要像 `statementChanged` 那样先判值在不在、再转换）。
4. 写状态（`.run()`）：`hasMore` → `{ phase: 'dsh-usage', cursor: keys.at(-1), completedAt: null }`；扫尽 → `{ phase: 'dsh-report', cursor: null, completedAt: null }`（清空四列游标）。随后**重读**状态行一次：`cursorAdvanced = !(reread.phase === loaded.phase && 四列游标逐列相等)`（含「换代清空」为 true；游标写被吞 → false）。写后打一行 ``console.info(`dsh-unpriced-backfill page-written phase=dsh-usage marks=${marks} cursorAdvanced=${cursorAdvanced} elapsedMs=${elapsed}`)``。
5. 返回 `{ dshUsageMarked: marks, dshReportsMarked: 0 }`（no-work / sweep-complete 返回全 0）。

- [ ] **Step 1: 写失败的 sqlite 测试（先红）**，文件名与用例名固定，全部用 `createSqliteD1` + 全量 migration，种子行直接 `INSERT INTO daily_usage`（含 `unpriced` 列默认 0）：
  1. `marks a zero-cost DSH device row on the cutover day and leaves later days alone`：2026-12-28（=cutover）与 2026-12-27 的 DSH 零成本行被标；2026-12-29 的不动。
  2. `leaves priced rows and non-DSH sources untouched`：同条件下 `cost_usd > 0` 的 DSH 行、零成本的其他来源行不动。
  3. `marks a row whose only signal is a token bucket with total_tokens zero`：四桶之一 > 0 而 `total_tokens = 0` 的行也要被标；**另起一个键**（不同 model）的四桶全 0 行不被选也不被标；同键下四桶全 0 的零成本兄弟行随键被标（行为 0 的语义）。
  4. `selects a logical key once and marks every device row under it`：同键两设备行（都 cost 0）→ 选页只出一次（断言 `keys.length === 1` 或等价：单键一条 UPDATE），一条 UPDATE 后两行都 `unpriced = 1`；**再混入同键第三条 `cost_usd > 0` 的已计价行** → 它保持 `unpriced = 0`（混合值键，行级谓词）。
  5. `keeps one page of writes under the D1 batch statement limit`：种子 40 个键各带摘要行 → 一 tick 至多 80 条写语句（断言 `db.batch` 收到的条数 ≤ 80 且 > 0）；再断言 `dshUnpricedBackfillPageLimit === 40`。
  6. `re-running the same page after a swallowed cursor write is idempotent`：包一层 db 吞掉状态写（同 test 14），跑一 tick（页的 UPDATE + refresh 已落、游标没落），断言该 tick 的 `page-written ... cursorAdvanced=false`。第二 tick 的形状**按种子分两种，各写各的断言，不许写「第二 tick 的 `page-written` 报 `marks=0`」**——选页谓词含 `unpriced = 0`，第一 tick 标过的键根本不会再进页，那条断言在任何实现下都取不到：(a) 种子只够一页（2 键）→ 第二 tick 选页为空，只发一行 `dsh-unpriced-backfill no-work phase=dsh-usage` 的 `console.info`（**不出现** `page-read` / `page-written`），状态写 `phase = 'dsh-report'` 且四列游标 null；(b) 种子两页（81 键）→ 第二 tick 是续页，`page-written` 的 `marks` 等于新一页命中的行数（≥ 1）。两种形状都断言最终 `daily_usage.unpriced`、`daily_usage_summary.unpriced` 与 `daily_usage_summary.updated_at` 逐字节等于「同样的键、不吞状态写、跑到同一位置的 tick 数」的基线库。
  6b. `logs only the no-work line when the usage page is empty and hands the phase over`：状态游标已指向末页之后（或全部行已被标）→ 该 tick 只发 **一行** `console.info`（断言内容为 `dsh-unpriced-backfill no-work phase=dsh-usage`），**不出现** `page-read` / `page-written`；状态写为 `phase = 'dsh-report'` 且四列游标 null。
  6c. `re-executing the row-level UPDATE twice changes rows only the first time`：不经选页，直接用导出的 `dshUsageMarkUpdateSql`（**不是手抄的「形如」副本**）配上一个命中键的四个绑定，对同一个 sqlite 库连执两次，第二次的 `meta.changes` 必须为 0 —— §2「页写与游标写不原子 → 同一页连跑两次结果相同」的幂等前提由这条语句级用例真正钉住（上面 test 6 钉的是「重跑无害」，钉不到 `changes=0`）。
  7. `walks a keyspace larger than one page and clears the cursors on exhaustion`：41 个键 → tick 1 标 40 键、状态游标指向第 40 键；tick 2 从该游标以 row-value 谓词续选（断言该 tick 的选页绑定是 `[cutover, user, date, source, model, limit+1]`）、标 1 键并写 `phase = 'dsh-report'` 且四列游标全 null；该末页 tick 的 `console.info` 里 `page-read` 与 `page-written` **两行都在**（§6 (ix) 的另一半）。
  8. `passes the summary row's existing updated_at to the refresh`：键的摘要行 `updated_at = '2026-12-20T00:00:00.000Z'`、`user_usage_totals.updated_at = '2026-12-21T00:00:00.000Z'` → tick 后摘要 `unpriced = 1` 且 `updated_at` 仍是 `'2026-12-20T00:00:00.000Z'`（逐字节）；`totals.updated_at >= summary.updated_at` 仍成立（rollup 闸门仍假）。
  9. `does not create or refresh a summary row that does not exist`：只有设备行、无摘要行的键 → 设备行被标，`daily_usage_summary` 对应该键仍 0 行，且该键没有 refresh 语句（断言该页语句数 = 键数）。
  10. `marks a legacy device row without changing the summary`：同键 legacy 行（cost 0）+ 现役设备行（cost > 0，摘要 unpriced=0）→ legacy 行被标 `unpriced = 1`，摘要 `unpriced` 仍 0（钉 `apps/web/app/features/ingest/repository/refresh.ts:92-101` 的遮蔽语义）。
  11. `reads summary timestamps in chunks under the bind limit`：种 41 个带摘要行的键 → 首 tick 只取 40 键，捕获 `FROM daily_usage_summary` 的读语句恰 2 条（24 + 16 键，16×4=64 绑定），每条绑定 ≤ `d1MaxBoundParameters`；第二 tick 的 1 键页再产生 1 条（24 键上限内）。
  12. `logs a pre-write line, a post-write line with exact marks, and a line before a write failure surfaces`：`vi.spyOn(console, 'info')` 捕获：有键 tick 出现 `page-read ... keys=2` 与 `page-written ... marks=<实际变更行数> cursorAdvanced=true`；让 `db.batch` 抛错时 `page-read` 那行已发出、`page-written` 未发、错误向上抛。
  13. `reports marks=2 on a mixed page`：一页 2 键（一有摘要行、一无摘要行）→ 语句形如 `[UPDATE, refresh, UPDATE]` 或 `[UPDATE, UPDATE, refresh]`；断言 `page-written` 的 `marks=2`（不是 3，不是 1）。
  14. `reports cursorAdvanced=false when the state write is swallowed`：包一层 db，把 `INSERT INTO usage_summary_backfill_state` 的 `.run()` 换成「返回成功但不写」；断言 `page-written ... cursorAdvanced=false`。
  15. `reports marks=0 when the row-level UPDATE matches nothing`：包一层 db，**只对 `sql === dshUsageMarkUpdateSql`（导入的同一份真文本，不手抄前缀）的语句**把 `cost_usd = 0` 改写成 `cost_usd < 0`（永不成立；选页 SQL 里也有 `cost_usd = 0`，不能无差别替换）；断言 `page-read ... keys=N` 而 `page-written ... marks=0`。
- [ ] **Step 2: 跑红** —— `pnpm --filter @tokenboard/web exec vitest run app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`，Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现 `dsh-unpriced-backfill.ts`**（导出与行为如上）。SQL 放同一文件的常量或 `dsh-unpriced-backfill-sql.ts`（若拆分，文件名与导出同 `backfill-sql.ts` 风格）；日志前缀固定 `dsh-unpriced-backfill `。
- [ ] **Step 4: 跑绿** —— 同一命令 exit 0，Step 1 清单的 17 条（1–15 加 6b、6c）全 pass。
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

游标列映射（写进注释并用测试钉住）：`cursor_user_id ← user_id`、`cursor_usage_date ← report_date`、`cursor_source ← schedule_slot`、`cursor_model ← null`；四列里该用的三列要全有才算游标，半截（有的有有的没有，或 `cursor_model` 非空）→ `throw new Error('dsh unpriced backfill cursor is incomplete')`（同 `apps/web/app/features/ingest/repository/backfill.ts:247-255` 的半截游标守卫）。三列本身唯一，**不加 `DISTINCT`**。用 `instr` 不用 LIKE（D1 的 50 字节模式串上限，`AGENTS.md`）。

**行级 UPDATE（每键一条；刻意不带 `cost_usd` 条件）：**

```sql
UPDATE daily_report_history SET unpriced = 1
WHERE user_id = ? AND report_date = ? AND schedule_slot = ? AND unpriced = 0
```

**行为：**
- 有键页：写前 `page-read phase=dsh-report keys=… cursorUsageDate=${cursor?.reportDate ?? 'none'}`；组 UPDATE 语句、`updateIndexes` 全数登记；写后 `page-written ... marks=… cursorAdvanced=… elapsedMs=…`。`hasMore` → 状态 `{ phase: 'dsh-report', cursor: { userId, reportDate, scheduleSlot } }`；扫尽 → `{ phase: 'done', cursor: null, completedAt: now.toISOString() }`，并追加一行 ``console.info(`dsh-unpriced-backfill complete pageMarks=${marks} tickElapsedMs=${elapsed}`)``（字段名写明是本页 marks 与本次 tick 耗时：runner 不持久计数器，整轮总数由读日志的一方累加，见 §2 可观测面）。返回 `{ dshUsageMarked: 0, dshReportsMarked: marks }`。
- 空页（`keys.length === 0`）：``console.info('dsh-unpriced-backfill no-work phase=dsh-report')`` 一行（与 Task 1 的空页行同形、必须带 `phase`）+ 写 `{ phase: 'done', cursor: null, completedAt: now.toISOString() }`，返回全 0。
- 一次调用只推进一个阶段：`dsh-usage` 扫尽那一 tick 只写下一代状态，不查 `daily_report_history`（任务断言该 tick 的 SQL 里没有 `daily_report_history`）。

- [ ] **Step 1: 写失败的 sqlite 测试（先红）**：
  1. `marks historical reports whose top-level source_split names DeepSeek Harness, even with a positive total cost`（(vi)）：顶层 `cost_usd = 5.5`、`source_split` 含 `deepseek-harness`、`report_date = 2026-12-28` 的报告被标。
  2. `ignores a report whose DeepSeek Harness only appears under top_models.sourceSplit`（(ii)）：顶层 `source_split` 不含 DSH、`top_models` 里某模型 `sourceSplit` 含 `deepseek-harness` 的对照行**不被选**。
  3. `leaves reports after the cutover date and already-marked rows alone`：`report_date = 2026-12-29` 不动；`unpriced = 1` 的行不重复计。
  4. `changes only the unpriced column of a report snapshot`（(vii)）：断言 `updated_at`、`generated_at`、`source_split`、`top_models` 逐字节不变。
  5. `pages reports by (user_id, report_date, schedule_slot) and maps the cursor into the state columns`：种 **41** 条匹配报告 → tick 1 标 40 条并把末键写进 `cursor_user_id` / `cursor_usage_date`(=report_date) / `cursor_source`(=schedule_slot)，`cursor_model` 必须为 NULL；tick 2 的选页绑定是 `[cutover, userId, reportDate, scheduleSlot, limit+1]`（三列 row-value），标剩 1 条并写 `phase = 'done'`。
  6. `processes a report owner that sorts before the exhausted usage cursor`：`dsh-usage` 扫尽后状态游标已清空（`phase = 'dsh-report'`、四列 null），`daily_report_history` 里 `user_id = 'a_user'`（字典序最小）仍被选到 —— 钉「阶段切换清空游标」。
  7. `writes phase=done with completed_at after the last report page and is idle afterwards`：末页 tick 写 `phase = 'done'` + `completed_at = now.toISOString()`；再调一次 → 返回全 0、`db.batch` 与任何 `.run()` 未被调用、`console.info` 只有 `sweep-complete` 一行、**不出现** `page-read` / `page-written`。
  8. `writes done from an empty report phase and logs no-work`：`phase = 'dsh-report'` 且无报告 → 一行 `no-work phase=dsh-report`、状态变 `done`。
  9. `advances only one phase per tick`：`dsh-usage` 末页 tick 的捕获 SQL 里没有 `daily_report_history`（(v)）。
  10. `does not fall back on an unknown phase`（跨任务复核）：`phase = 'summaries'` → 抛错 `unknown phase`。
  11. `reports the complete line when the sweep finishes`：末页 tick 的 `console.info` 出现 `dsh-unpriced-backfill complete pageMarks=<page marks>`。
  12. `starts a fresh sweep under a new generation label`：把状态行之外的另一个代次行种成 `done`（如 `id = 'dsh-unpriced-backfill@2027-01-15'`，模拟「重开只靠一次代码提交换代次」）→ runner 只读 `dshUnpricedBackfillStateId` 那一行、照常从 `dsh-usage` 开扫，旧代次行不被写；反向用例：当前代次行 `completed_at` 非空时**零写**，把 `now` 推后 31 天仍是 `sweep-complete`（不得按时间自动重入）。
- [ ] **Step 2: 跑红**（`dsh-report` 分支未实现，用例 1–8、11 fail）。
- [ ] **Step 3: 实现 `dsh-report` 分支 + 阶段切换 + `done` 写状态**（常量与日志前缀沿用 Task 1）。
- [ ] **Step 4: 跑绿** —— 同一文件全 pass。
- [ ] **Step 5: Commit** —— `feat(ingest): finish the DeepSeek Harness unpriced backfill with the report-history phase`。

### Task 3: 收敛用例 —— 回填标过的行不被旧客户端重传洗回 0

设计 §6「PR-1b 的收敛用例」：回填的价值取决于 `apps/web/app/features/ingest/repository/upsert.ts` 的 hash 守卫（`apps/web/app/features/ingest/repository/upsert.ts:265-268` 的 `WHERE (daily_usage.snapshot_hash IS NULL OR daily_usage.snapshot_hash <> excluded.snapshot_hash)`）——同 payload 重传整条 UPDATE 跳过，所以「旧客户端每轮把标记覆回 0」不成立；行内容真变了就以客户端自己发的标记为准，已计价行不能被回填结果挡住。这一条不依赖 runner 代码，属既有 upsert 行为的钉桩。

**Files:**
- Test: `apps/web/app/features/ingest/idempotency.sqlite.test.ts`（既有 `unpriced` 用例在 `:280`、`:300`、`:323`、`:369`，沿用其 `makeRecord` / `scalarText` 夹具）

- [ ] **Step 1: 写钉桩测试（不预期先红）**
  1. `a backfilled unpriced marker survives an identical re-upload from an old client`：先写入一行（`source: 'deepseek-harness'`、`costUsd: 0`、**省略 `unpriced` 键** —— 这才是旧客户端的线上形态：schema 只有 `unpriced: z.literal(true).optional()`（`packages/usage-core/src/schema.ts:145`），显式 `false` 会被拒（`packages/usage-core/src/schema.test.ts:275-276`），Go 侧字段是 `omitempty`；`snapshotHashPayload` 把 `unpriced` 放进对象字面量（`packages/usage-core/src/schema.ts:195-211`），值为 `undefined` 时 `JSON.stringify` 整个省略该键，所以省略键与「无此字段的旧 payload」逐字节相同），再把它手工标成 `unpriced = 1`（模拟回填），然后用**完全相同**的 payload 再 upsert 一次 → 行仍 `unpriced = 1`、`cost_usd` 仍 0、`snapshot_hash` 不变（守卫让 UPDATE 整条跳过）。
  2. `a re-measured priced row from the new client overwrites the backfilled marker`：同上先标 `unpriced = 1`，再上传一份 `source: 'deepseek-harness'`、`costUsd > 0`、不写 `unpriced` 且 token 值有变化的 payload → hash 变化 → 行被改写为 `unpriced = 0`、成本为新值（回填不得挡住真实重测）。
- [ ] **Step 2: 跑红/跑绿判定** —— `pnpm --filter @tokenboard/web exec vitest run app/features/ingest/idempotency.sqlite.test.ts`。Expected: 两条**在当前实现下即绿**（这是钉桩，不是缺陷）；若某条红，说明 upsert 守卫与 §6 的判断不符，停下把差异写进 PR 与设计稿「已知边界」再决定是否继续，不许改测试迁就。
- [ ] **Step 3: Commit** —— `test(ingest): pin that backfilled unpriced markers survive identical re-uploads`。

### Task 4: 接进 `runScheduledTasks` 并核对 server.test.ts 的精确计数

**Files:**
- Modify: `apps/web/app/features/ingest/repository.ts`（加一行 barrel 再导出 `runDshUnpricedBackfill`，与 `:8` 的 `runDailyUsageSelfHeal` 同形 —— `server.ts:3-7` 从该 barrel 导入）
- Modify: `apps/web/app/server.ts`（import、`runScheduledTasks` 的 `Promise.allSettled` 列表 `:262-275`、新增命名错误包装）
- Modify: `apps/web/app/server.test.ts`（假 D1 的 `all()`/`first()` 分支、`db.batch` 计数注释/断言、新用例）

**Interfaces:**
- Consumes: `runDshUnpricedBackfill`（Task 1/2）。
- Produces: `runScheduledDshUnpricedBackfill(env, now)`（server 内私有，形状抄 `runScheduledNotifications` `:339-346`：``try { return await runDshUnpricedBackfill({ db: env.DB, now }) } catch (error) { console.error(`TokenBoard dsh unpriced backfill failed: ${errorMessage(error)}`); throw error }``）。

**行为：**
- lane 加在 `runDailyUsageSelfHeal({ db: env.DB, now })` 之后、`runScheduledModelPricing(env)` 之前，**无条件**（不套 `dailyMaintenance` 三元）；`runScheduledTasks` 的注释保持既有「paged state machines… run outside this gate」口径，不另加长注释。
- `server.test.ts` 的假 D1（`createEnv`/`createDb`，`:1400-1470`）：
  - 给 `createEnv(options)` 加两个新选项并像 `rateLimitCount` 那样透传给 `createDb`：`dshUsageKeys?: Array<{ userId: string; usageDate: string; source: string; model: string }>`（默认 `[]`）与 `dshStateRow?: { phase: string; cursorUserId?: string | null; cursorUsageDate?: string | null; cursorSource?: string | null; cursorModel?: string | null; completedAt?: string | null } | null`（默认 `null`）。
  - `all()`：在 `FROM daily_usage` 通用分支**之前**加 `if (sql.includes(dshUsageCandidateSqlFragment)) return { results: options.dshUsageKeys }` —— 否则新的 `SELECT DISTINCT … FROM daily_usage` 会吃到 codex 键，把 `:1003` 的 batch=1 抬成 2。判据引用导出的常量，别手抄字符串。
  - `first()`：在默认返回之前加 `if (sql.includes('FROM usage_summary_backfill_state') && values[0] === dshUnpricedBackfillStateId) return options.dshStateRow`（`bind` 闭包能读到 `values`）。默认 `null` → 新 lane 走「fresh → 空页 → 写转移态」的 `.run()`，不进 `batch`。
  - 核 `:1003` 仍为 1、`:1099` 仍为 4；若变了先查明是哪条语句触发的，别直接改数字（Global Constraints）。
- 新用例：`keeps the DSH backfill lane running outside the daily maintenance window`：用 `createEnv({ dshStateRow: { phase: 'dsh-usage', ...null cursors }, dshUsageKeys: 41 行 })` 在 10:00 tick 下调用。**41 行按 `(userId, usageDate, source, model)` 升序命名为 `k01`…`k41`（`kNN` 四列都取 `NN` 以保证严格升序）**：页内 40 键 = `k01`…`k40`，`k41` 是 lookahead。断言 `env.boundValues` 含 `[dshUnpricedBackfillStateId]`（读）与一条以 `[dshUnpricedBackfillStateId, 'dsh-usage', k40.userId, k40.usageDate, k40.source, k40.model, null, <ISO 戳>]` 开头的状态写 —— 游标绑的是 `keys.at(-1)`，即**第 40 个键 `k40`**（0 基下标 39），不是 `k41`；同时断言状态写里**不出现** `k41` 的任何一列（lookahead 不进键集也不进游标）。`hasMore` 为真才有这条游标推进。00:00 tick 用**新建的 `createEnv(...)`** 单独再跑一遍并同样断言（别复用同一个 `env`：`boundValues` 是累加的，复用会让断言在 lane 没跑时也真）。对 `env.boundValues` 断言，`runValues` 在这个文件里不存在。

- [ ] **Step 1: 写失败的测试（先红）**：新用例红；先跑既有 `server.test.ts` 看 lane 接入前它绿。
- [ ] **Step 2: 实现 server.ts 接线 + 假 D1 调整**。
- [ ] **Step 3: 跑绿** —— `pnpm --filter @tokenboard/web exec vitest run app/server.test.ts` exit 0；再跑 `... run app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts` 确认仍绿。
- [ ] **Step 4: Commit** —— `feat(server): run the DSH unpriced backfill on every scheduled tick`。

### Task 5: 报告展示的快照口径脚注（§2 的展示侧缓解）

§2 的边界（设计稿 `:441-447`）：PR-1b 只修聚合口径、不重写 `daily_report_history.top_models` 的嵌套 JSON；历史日报的 DSH 模型明细仍以精确值列出。缓解走展示侧：在报告页与历史报告卡片的模型明细旁追一句脚注「模型明细金额为快照当时口径」，**不重引来源硬编码列表**（避免 B 路 P2-3 的冲突展示：报告级费用是下界、明细却像精确值）。

**Files:**
- Modify: `apps/web/app/features/notifications/report-page.tsx`（`reportModelDescription` `:142-146`，接在 `unpricedNote` 之后；该函数是模块私有的，**不要为测试导出它**，走整页渲染断言）
- Modify: `apps/web/app/features/notifications/report-history-card.tsx`（`主要模型` 的 `HistoryList` items `:152-158`：`props.item.unpriced` 为真且 `topModels` 非空时在末项后追加一条脚注——明细为空时卡片显示「暂无数据」、无金额以精确值示人，脚注无所指。分享页 `reportModelDescription` 没有这个长度条件（脚注在描述段落里，明细为空时仍会出现），本任务不改它的既有门控口径：两界面对「`unpriced` 为真且明细为空」的展示不同，属已知且接受的不对称；`formatHistoryCost` `:164-168` 是报告级费用格的既有下界注记，本任务不动它）
- Test: `apps/web/app/features/notifications/report-history-card.test.tsx`（既有文件，`renderToString(<DailyReportHistoryCard ... reportHistory={[...]}/>)` 的形状见 `:1-52`）
- Test: `apps/web/app/routes/reports/daily/[id].test.tsx`（**report-page 的文案落点在这个既有文件里**，别新建 `report-page.test.tsx`、也别去改排行榜测试：`SharedDailyReportPage` 只被这条路由渲染（`apps/web/app/routes/reports/daily/[id].tsx:45`），notifications 目录下没有任何测试导入它；同文件 `:135-166` 的 `keeps Antigravity cost-unavailable labels in shared report model rows` 就是「`reportItem({...})` → `GET[0]` → 断言 HTML」的现成形状，夹具在 `:303-344`）

**行为：** 两处都只在 `unpriced` 为真时追加脚注「模型明细金额为快照当时口径」。分享页 `reportModelDescription` 的门只有 `unpriced`（外加既有 `detailsParseError` 早返回），脚注写在描述段落里；历史卡片另加 `topModels` 非空这一条件，在明细列表末项后追加——明细为空时卡片显示「暂无数据」、无金额以精确值示人，脚注无所指，不该顶掉空态。两界面对「`unpriced` 为真且明细为空」因此展示不同，这是已知且接受的不对称，本任务不统一它。既有「含未定价模型，其费用未计入。」句与下界注记原样保留，脚注接在它们后面（同一句/同一段）。不引入任何按来源名硬编码的判断。

- [ ] **Step 1: 写失败的测试**
  - `report-history-card.test.tsx`：`adds the snapshot-basis footnote to the model detail when the history item is unpriced` —— 同一条 `test()` 里三次渲染四次断言：`unpriced: true`（`topModels` 非空）的项渲染出的 HTML 含「模型明细金额为快照当时口径」；`unpriced: false`（其余字段相同）的对照项**不含**该句；`{ ...item(true), topModels: [] }` 那条同时断言 HTML 含「暂无数据」且**不含**该句（这一条钉住长度守卫，防止脚注顶掉空态）。夹具沿用该文件既有的 `reportHistory={[...]}` 写法，空明细那条要保持 `sourceSplit` 非空，否则「暂无数据」可能来自别的空态而使断言空转。
  - `apps/web/app/routes/reports/daily/[id].test.tsx`：`notes in the shared report that model detail amounts are a report-time snapshot` —— `reportItem({ unpriced: true, costUsd: 0, ... })` 走 `GET[0]` 渲染后 HTML 含该句；`reportItem({ unpriced: false, ... })` 不含；两条都另断言既有「含未定价模型，其费用未计入。」只在 unpriced 那条出现（钉住「原样保留、脚注接在后面」）。
- [ ] **Step 2: 跑红** —— `pnpm --filter @tokenboard/web exec vitest run app/features/notifications/report-history-card.test.tsx "app/routes/reports/daily/[id].test.tsx"`，Expected: 两条新用例 FAIL（脚注不存在），既有用例仍 pass。
- [ ] **Step 3: 实现脚注**（两处 `unpriced` 分支各加一句）。
- [ ] **Step 4: 跑绿** —— 同一命令 exit 0（含该两文件的全部既有用例）。
- [ ] **Step 5: Commit** —— `feat(notifications): note that model detail amounts are a report-time snapshot`。

### Task 6: 文案第 3 版、CHANGELOG 与版本面（`serverVersion` 0.6.2）

**Files:**
- Modify: `apps/web/app/lib/version.ts:25`（`serverVersion = '0.6.2'`）
- Modify: `README.md`（Server 徽章 `v0.6.2`；`:46` 括注；`:128` 矩阵格）
- Modify: `skills/tokenboard/SKILL.md:128`（英文段）
- Modify: `AGENTS.md:183`（DSH 那一句的尾部）
- Modify: `apps/web/app/routes/index.tsx:252-259`（落地页成本段，保留字面锚 `DeepSeek Harness 自服务端 v0.6.0`）
- Modify: `apps/web/app/routes/index.test.tsx`（若它断言了要改的句子）
- Modify: `CHANGELOG.md`（**既有**的 `## [Unreleased]`（`:13`）下加条目，不新建第二个标题）
- Modify: `docs/specs/README.md:22`（状态行 → `已实现`）
- Modify: `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md`（头部状态行 → `已实现`；§已知边界第 3 段、§2 可观测面 `:461`、§4:663-664 的同步与订正见下，并在 `## 附录：评审轮次记录` 下新建 `### 修订记录` 子节补一行）
- Modify: `docs/specs/go-client-spec.md`（DSH 块里「要等 PR-1b」的表述改成已落地）
- Test: `apps/web/app/lib/version.test.ts`（只跑不改，除非它钉的句子需要同步）

**文案（第 3 版，按 §4 第 3 版口径；以 v0.10.0 已落地的第 2 版句子为基准增删。§4 第 1 版要求多写的两层披露 (a)「也不再享受把不可用来源从费用合计与排名里剔出的计价口径」与 (b)「金额本身不变」只长在 `README.md:46` 的括注里（`SKILL.md:128`、`AGENTS.md:183`、`index.tsx` 的现行句都没有 (a)，不要给它们凭空补 (a)）—— 改 `README.md:46` 时必须把这两层**逐字**留在新句里，不许删掉。并且**承诺范围必须同时限定在回填谓词覆盖的三件事**：日期在界内（usage 侧 `usage_date <= 2026-12-28`、report 侧 `report_date <= 2026-12-28`）、有 token 记录（**键级**选中条件：同键下只要有任一行四桶或 `total_tokens` 任一有量，键入选，随后一条 UPDATE 把该键下全部 `cost_usd = 0` 的行标掉——**包括同键没有任何 token 量的兄弟行**，不是逐行按桶筛）、`cost_usd = 0`（已计价行不动）。文案里写「所属键有 token 记录的 0 成本行」比写「四桶或 `total_tokens` 有量的行」准，因为同键的零桶兄弟行同样会被标（五个文案面统一用「所属键有 token 记录」的键级写法，别写成读起来像行级筛选的「有 token 记录的 0 成本行」）。写成「所有 pre-v0.10.0 行都已成为下界」就是漏标方向的撒谎）：**

- `README.md:46`：把结尾整段「窗口外的仍显示为精确 `$0.00`（金额本身不变——存量行的 `cost_usd` 一直是 0——变的是它们不再带「费用不可用」标注、也不再享受把不可用来源从费用合计与排名里剔出的计价口径），这批行的未定价标记回填随后落地。」（连括注一起）换成「窗口外的、`usage_date` 不晚于回填界（`2026-12-28`）、所属键有 token 记录的 0 成本行，已由定时标记回填补上 `unpriced`、按下界显示（回填按 tick 逐页推进，整轮扫尽后全部转下界；金额本身不变——存量行的 `cost_usd` 一直是 0——变的是它们不再带「费用不可用」标注、也不再享受把不可用来源从费用合计与排名里剔出的计价口径）；界之后由未升级客户端写下的行不在回填范围内，仍显示为精确 `$0.00`，靠换代次重扫补标。」—— (a)(b) 两层逐字保留（新增的「回填按 tick 逐页推进，整轮扫尽后全部转下界」是完成度限定，写在同一层括注里，不动 (a)(b) 的连续文本）。
- `README.md:128` 矩阵格：「更早客户端上报、未被重扫覆盖的存量行仍显示为精确 `$0.00`，待标记回填」→「更早客户端上报的 0 成本存量行（所属键有 token 记录、`usage_date <= 2026-12-28`）已由定时标记回填（逐页推进）改为下界显示；更晚日期由旧客户端写下的行不在范围内，待换代次重扫」。
- `skills/tokenboard/SKILL.md:128`（英文段）：把整句「Rows that older clients uploaded stay at `costUsd: 0` with no marker until a later sync re-collects the same `(date, model)` and overwrites it, so rows outside the rescan window still read as an exact zero — the separate backfill marks those historical rows `unpriced` and turns them into the lower-bound display.」（含尾巴 `and turns them into the lower-bound display.`，整句替换，不给残句留尾巴）改成「Zero-cost rows that older clients uploaded, whose `usage_date` is on or before the backfill's cutover day (2026-12-28), under a key that recorded tokens, have since been marked `unpriced`, page by page, by the scheduled server-side backfill (rows your own sync re-collected are priced wherever the catalogue has a price for every event — a re-collected row that still contains a missing-price event stays an unpriced lower bound), so those pre-v0.10.0 rows read as a lower bound rather than as an exact zero; rows dated after the cutover that a not-yet-upgraded client still wrote are outside its range and stay an unmarked zero until a generation bump re-opens the sweep.」（回填的界是 `usage_date` 而非上报时刻，`dsh-unpriced-backfill.ts:78`；句尾本来就用 「rows dated after the cutover」，两处要对齐）
- `AGENTS.md:183`：改成「计价客户端（v0.10.0）发布之前上报、`usage_date <= 2026-12-28`、所属键有 token 记录的历史 0 成本行已由定时标记回填逐页标成 `unpriced` 下界显示；界之后仍由旧客户端写下的行不在回填范围内，靠换代次重开补标（口径与日期窗见 `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md` §2）。」；句末带「。」——本文件同类 bullet 都以句号收尾，原被替换的那句也是「…§2」。收尾。
- `apps/web/app/routes/index.tsx` 成本段：从「更早客户端上报」起整段重写（原句「更早客户端上报、尚未被新一轮同步重算覆盖的历史行**仍是**没有任何标注的 0 成本，上面那条…对这批行暂时让位；给它们补未定价标记的回填随后落地，届时转为费用下界显示。」），改成「更早客户端上报、尚未被新一轮同步重算覆盖的历史 0 成本行中，所属键有 token 记录、usage_date 不晚于回填界 2026-12-28 的，已由定时标记回填补上未定价标记——回填按 tick 逐页推进，整轮扫尽后这批行都按下界显示；界之后仍未升级客户端写下的行还是没有任何标注的 0 成本，不在回填范围内。」；第一句的 `DeepSeek Harness 自服务端 v0.6.0` 字面锚不许动（`index.test.tsx:110` 钉它）；这段是渲染文本，不写 markdown 反引号（同段其余部分用「」），也不加「金额不变」之类 (b) 的新话术（249 已说 (a)/(b) 只长在 README:46）。原句「仍是没有任何标注的 0 成本」与「已由回填补上标记」并列会自相矛盾，且对界内行已是假话，所以整段重写而不是只换尾句。
- `CHANGELOG.md`：在**既有**的 `## [Unreleased]`（`:13`，当前为空）下加 `### Changed` 段（不要新建第二个 `[Unreleased]` 标题），写明：`serverVersion` 0.6.2；定时 runner 按四桶或 `total_tokens` 任一有量挑键（键级条件），把 `usage_date <= 2026-12-28`、`cost_usd = 0`、`unpriced = 0` 的 DSH **设备行**标成 `unpriced`（行级 UPDATE 不带桶条件，所以同键下没有 token 量的零成本兄弟行也随键一并被标，`cost_usd > 0` 的设备行不动），并把顶层 `source_split` 含 DSH 的**历史日报快照**（`report_date <= 2026-12-28`、`unpriced = 0`）标成 `unpriced` —— 后者**刻意不看顶层 `cost_usd`**，混合来源（claude 有价 + DSH 无价）的报告会一起被标，这是设计而非漏防；只写标记：不改金额、摘要只带原有 `updated_at` 刷新（不推时间戳）、日报不动 `updated_at` / `generated_at` / `source_split` / `top_models`；受影响的是 DSH 存量行的费用展示（转下界）与引用它们的历史日报，**摘要 `updated_at`、公开卡片新鲜度闸门与缓存键**这条链不变；日期窗外的旧客户端行不在范围内。段末写重开条款：「回填只做一代；发布后过了用户侧重扫窗口，若私人 CF 的只读计数显示 `usage_date > 2026-12-28` 的旧客户端命中仍 > 0，由一次代码提交把代次标签（`dshPricingCutoverDate`）改掉重开一轮，负责人 = 本设计作者，无自动重入」。
- `docs/specs/README.md:22` 状态行改「已实现」并把 PR-1b 的收口写进去；设计稿（`docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md`）头部状态改「已实现（PR-1 #102、PR-2 #103 + v0.10.0、PR-1b（`serverVersion` 0.6.2）的存量标记回填已落地）」——别写「PR-1b 本 PR」，合并后这种相对指代就失效了；§已知边界第 3 段的漏标窗口表述同步为「回填覆盖 `usage_date <= 2026-12-28`（选页按四桶或 total_tokens 任一有量挑键、`cost_usd = 0` 的行；同键零桶兄弟行随键一并被标）与 `report_date <= 2026-12-28`（顶层 `source_split` 含 DSH）」；§2 可观测面「整轮结束再加一行总数与累计耗时」（`:461`）同步为实际字段：`complete` 行记**本页** `pageMarks` 与**本次 tick** 耗时 `tickElapsedMs`，整轮总数由读日志方累加（同段 `:531` 已写「计数由读日志的一方做」）；§4:663-664 的「`README.md:46`、`skills/tokenboard/SKILL.md:128` 都写了 (a)」与实文不符（SKILL 英文段没有 (a)/(b) 两层——本节前导已按实文写），同步时把这句订正并把订正写进 PR；**凡改设计稿的契约句（`:461`、§已知边界第 3 段、§4:663-664），在该设计稿 `## 附录：评审轮次记录` 下新建 `### 修订记录` 子节（放在附录末尾、`### 各轮结论与裁定` 之后），每处改动补一行「日期 + 改了哪句 + 为什么」（契约是 17 轮评审签过的，不许静默改写）**。

- [ ] **Step 1: 按上面改文本与版本号**（`version.ts` + README 徽章同提交）。
- [ ] **Step 2: 门禁** —— `pnpm --filter @tokenboard/web exec vitest run app/lib/version.test.ts app/routes/index.test.tsx` exit 0；`node --test skills/tokenboard/scripts/*.test.mjs`（读 SKILL.md 的 node-floor-docs 等）exit 0；`pnpm format:check` exit 0（先 `node_modules/.bin/prettier --write` 改过的 tsx/md 若需要）。
- [ ] **Step 3: 文案全文反查**（§6 口径）：`rg -l 'deepseek-harness|DeepSeek Harness'` 与 `rg -l '回填随后|仍显示为精确|待标记回填|stay at .costUsd: 0'` 取交集，逐条归类「已改 / 不改 + 理由」，贴进 PR 描述。
- [ ] **Step 4: Commit** —— `docs(dsh): state the backfill landed and bump serverVersion to 0.6.2`。

### Task 7: 私人 CF 硬门禁（EXPLAIN 计划形状 + 只读计数收敛）

**Files:** 无源码改动（验收脚本放 `/tmp`，只读 SQL 文件放 `/tmp`，不进仓库）。**不部署 chaosyn**；私人 CF 目标 `tokenboard.431695.xyz`…见 §2 的通道口径（`TOKENBOARD_WRANGLER_CONFIG` → 本地 gitignored `wrangler.production.jsonc`；`deploy.mjs:48` 的 `wrangler d1 execute <DB> --remote --file <sql> --yes --config <目标>`，`--yes` 与 `--config` 缺一不可）。

- [ ] **Step 1: Miniflare 本地 D1 的 EXPLAIN 门禁**（与生产同引擎）：先对 `/tmp/<dir>` 这个本地库按序 apply `apps/web/db/migrations/*.sql`（`wrangler d1 execute <DB> --local --persist-to /tmp/<dir> --file <每个 migration>`，缺步会让计划形状失真），再用 `wrangler d1 execute <DB> --local --persist-to /tmp/<dir> --file <explain.sql>` 对 `dsh-usage` 与 `dsh-report` 两个阶段各跑三种页型（无游标首页 / 带游标中间页 / 接近末尾的页），按 §2 门禁判据逐条核：带游标页必须 `SEARCH ... USING INDEX ... ((...)>(?,?,?,?))`（不是 `SCAN` + 过滤）；首页允许有序索引扫描（`SCAN daily_usage USING INDEX daily_usage_logical_key_device_idx` 形态），绝不允许 `SCAN TABLE daily_usage`；`dsh-report` 游标页走唯一索引、无 `USE TEMP B-TREE FOR ORDER BY`；换几个游标深度复跑形状稳定。计划文本存 `/tmp` 并摘进 PR。**形状不合格（如出现 `SCAN TABLE daily_usage` 或无期望的 `USE TEMP B-TREE FOR ORDER BY`）与 Step 2 的超限同口径：no-go，停下另开计划/issue 记明计划文本与依据，不在本 PR 里改 SQL 或加索引（Files 行是无源码改动）。**
- [ ] **Step 2: 量化判据与超限分支**：私人 CF 上（部署后）按 §2 采样（每种页型不少于 20 页取 P95 > 2s；样本不足退化为「任一页 > 2s」；或整轮按当前页速率推算 > 3 天）核当前行数下的每页耗时。**命中任一阈值即判「每页扫描量不可接受」→ no-go，不在本计划里悄悄扩范围**：本计划 Files 行声明「无源码改动」，所以改法只能是另开一份计划/issue 记录「按 `usage_date` 区间分片推进」或「新建覆盖索引」（后者要走 `workerSchemaSteps` 登记 + `verify-worker-schema.sql` 同步，见 `AGENTS.md` 的三处一致要求），把采样数与依据写进去，本 PR 停在「验证未过」。未超限时把采样数与实际计数写进 PR 再继续 Step 3。
- [ ] **Step 3: 删掉旧测试数据前先确认**：只读计数用 `wrangler d1 execute` 的 SELECT（候选行数、状态行游标与 `updated_at`、收敛后谓词不再命中）。若私人 CF 需要新 Worker 才能跑 runner → 走 `pnpm run deploy`（私人目标）；部署证据用 `/api/public/version` 的 `serverVersion` 与页面 footer，不用「页面看着正常」。
- [ ] **Step 4: 收敛证据写进 PR**：谓词命中数 → 0、分页推进、换代次重开（改 `dshPricingCutoverDate` 的 id 就重开一轮，本计划不实现自动重入）、状态行四列游标与 `updated_at` 的读数（`updated_at` 前进而四列游标不动的形状即停滞）。

### Task 8: 评审、PR 与收口

- [ ] **Step 1:** 两路独立只读评审（subagent + codex 只读）+ P0–P3 清零 + 复评（按项目「任务后评审」规则；修完找原评审者或另一名独立评审者）。
- [ ] **Step 2:** PR 描述带验证命令与结果、文案反查清单、EXPLAIN 摘录、私人 CF 计数、回滚（`git revert <merge commit>` 只回代码；标记已落的库回滚方式 = 无（标记是单向的，回滚代码不会把 `unpriced` 改回 0；`user_usage_totals` 与公开卡片解析不受影响））。
- [ ] **Step 3:** 合 `master` 后 chaosyn 自动部署 → `/api/public/version` 报 `serverVersion 0.6.2`，本人账号 dashboard 的存量 DSH 行显示为下界（抽查 dashboard / 排行榜 / CSV / 公开卡片 / 历史日报）。chaosyn 的 D1 与 Worker 日志本机账号够不到，只做本人账号抽样（§5 第 5 步边界）。
