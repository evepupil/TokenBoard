# 批次 B 实现记录：D1 读写优化（B1–B6）

- 日期：2026-11-27
- 状态：六项全部实现并提交；批次 B/C/D 终版已部署私人 CF（`tokenboard-independent` / tokenboard.431695.xyz，最近版本 `0481927f`，见 §4.17），真实 D1 端到端验证通过。**2026-12-04 更新：生产 chaosyn 已随 PR #40 部署全部批次（`serverVersion` 0.2.0），此前「生产 chaosyn 未部署」的表述作废。**
- 分支：`feat/skill-swap-selfheal`
- 方案出处：`docs/research/2026-11-25-optimization-final-plan.md` §二·批次 B
- 依据探针：`docs/research/2026-11-25-d1-write-probe/`（写入成本、索引删除、差值正确性）

## 0. 提交映射

| 项         | 提交                                                                                 | 内容                                             |
| ---------- | ------------------------------------------------------------------------------------ | ------------------------------------------------ |
| B1         | `3ed8868` perf(ingest): seek snapshot hashes by the full logical key                 | 行值 IN 替换 OR 链 + EQP 测试                    |
| B3         | `5ba6f00` perf(db): drop the redundant daily_usage_user_date_idx                     | migration 0041 + schema + 迁移形状测试           |
| B5         | `2724dae` perf(ingest): skip unchanged summary and totals rewrites                   | 两个聚合 upsert 的 `IS NOT` 值守卫 + sqlite 测试 |
| 时间戳重构 | `a26a8b5` refactor(ingest): bind one monotonic batch timestamp into aggregate writes | B2 前置：批内共享、跨批单调                      |
| B6         | `187ed3a` feat(ingest): daily aggregate self-heal pass                               | 三游标自愈核对 + 接线                            |
| B2+B4      | `da90f00` perf(ingest): move user totals by per-key deltas                           | 差值替换两条在线全量核对                         |

## 1. 实现期裁决（方案未写死、或写错方向的部分）

### 1.1 差值在「summary 行缺失」时加全值，不加 0

`totals-delta.ts` 的新值/存量都用 `COALESCE(..., 0)`：summary 行不存在时存量为 0，差值即该 key
的完整聚合。两个方向的行为分别是：

- **首次 summarize（正常路径）**：totals 此前不含该 key，加全值正确。
- **summary 行被删后重传（故障路径）**：totals 仍记着被删行，加全值 = 第二次计入。
  探针 `delta-correctness-probe.mjs` 复现过 125 → 250。

曾评估过 EXISTS 门控的替代写法（summary 行缺失时差值记 0）：它把故障路径变成正确，
代价是把正常的首次 summarize 变成少计（totals 永远不会把该 key 加进来，除非自愈跑过）。
方案 §B6 的裁决是「删除后重传」这类漂移由每日自愈修复，所以选择前者：
**常规路径在线精确，故障路径在一个自愈轮内收敛**。两种写法在自愈跑过后终态相同。

### 1.2 只有「已有 totals 行」的用户走差值

请求开头对刷新用户做一次 PK 点查（`listUsersWithTotalRowsSql`，15 用户/条）；
无行的用户不发明 0 占位（方案明令禁止），而是排在 summary upsert **之后**走既有全量
刷新（创建路径）。差值 UPDATE 与它服务的 summary upsert 在同一个 `runStatementBatches`
调用内：30 行批次最坏 33 条差值+upsert 语句，低于 100 的切分上限，而
`runStatementBatches` 超 100 会拆成**独立事务**——差值与其 upsert 跨切分点会在崩溃时
留下两边不一致，这条不变量写在 `totals-delta.ts` 注释里。

### 1.3 backfill 门控在派生语句内重判

方案要求「totals 行存在性与 `totals_refresh_allowed` 在派生事务内再判一次」：请求开头
探测到行存在后，初始 backfill 可能恰好跨阶段完成。差值 UPDATE 的 WHERE 里带
`EXISTS (SELECT 1 FROM totals_refresh_allowed)`，门控未开时语句静默改 0 行。
`totals-delta.sqlite.test.ts` 的 gate 用例钉住这条（去掉门控的变异只有它失败）。

### 1.4 删除在线核对后留下的一个已知缺口

旧 `listUserIdsNeedingTotalRefresh` 会覆盖「本批完全未变化、但用户根本没有 totals 行」的
场景；差值路径在 `summaryKeysToRefresh` 为空时提前返回，不再创建。该场景由 B6 的
totals sweep 兜底（`selfheal-sql.ts` 的 candidate 空间是 summaries ∪ totals，且显式包含
「有 summary 无 totals」）。接受的理由：要落到这个场景需要「totals 行从未创建 + 客户端
重传完全相同的数据」同时成立，而 totals 行只在首批数据时创建，首批必然有 changed 记录。

### 1.5 测试口径：cost 列用容差比较

差值保持 `stored + (new − stored)`，多行成本下与全量重建的 `SUM` 不是位级相等
（IEEE-754 结合律），`expectTotalsMatchFullDerivation` 因此对 cost 列用
`toBeCloseTo(…, 9)`，整数列仍精确相等。生产语义不变。

### 1.6 B6 的实现细节

- 三 sweep（summaries/orphans/totals）共享 `usage_summary_backfill_state` 表，
  `id='selfheal'`，不碰初始 backfill 的完成标记（后者门控 totals 写入方）。
- orphan 的初始游标用空串：行值比较对 NULL 永假，用 NULL 会把 sweep 静默清空。
- candidate SQL 的 UNION 分支不能内联 ORDER BY（SQLite 语法限制），各自包一层子查询。
- totals 核对用 billable 口径（antigravity 家族自报成本是存量事实，0025/0038 的来由），
  否则每天把这类用户误报为漂移。
- 接线在 `server.ts` 的 dailyMaintenance 内，chunk 上限
  `TOKENBOARD_USAGE_SELFHEAL_LIMIT`（缺省 500，≤2000，非法值 fail-fast）。

## 2. 验证口径

### 2.1 本地

- 定向套件（白天口径，见 memory `no-heavy-tests-during-daytime`）：
  `vitest run app/features/ingest`（10 文件 110 测试）、
  `app/features/usage app/features/public-card app/features/leaderboards app/server.test.ts app/lib`
  （41 文件 359 测试）、`pnpm --filter @tokenboard/web typecheck`、`prettier --check`。
- 性质测试变异核验（TDD 红绿之外的反向确认）：
  去掉 stored 减法 → 7 用例失败；去掉语句内门控 → 门控用例失败；
  差值改用 raw cost替代 billable →成本用例失败（该用例夹具最初用 costUsd:0，
  两种算法同值、变异全绿——夹具改为正成本后才有效，记录以免将来又被改回 0）。
- EQP：`totals-delta.sqlite.test.ts` 钉住差值语句 SEARCH 三个索引
  （totals PK 自动索引、summary PK 自动索引、`daily_usage_logical_key_device_idx`）且无
  对三张表任何一张的 SCAN。B1 的 EQP 正反前提在 `snapshot-hash-query-plan.test.ts`。

### 2.2 私人 CF 真实部署验证（2026-11-27）

`TOKENBOARD_WRANGLER_CONFIG=wrangler.production.private.jsonc pnpm run deploy` 全链绿
（migrations 0040/0041 已 apply、五道 schema 门、发布版本 `3695fb4b`、health 200）。
`daily_usage` 索引清单核对 `daily_usage_user_date_idx` 已从真实 D1 删除。
真实 HTTP 端到端（一次性探针用户，跑完删除并核对 0 残留）：

| 场景                                 | 结果                                                                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 首传 30 新 key（无 totals 行）       | `upserted:30`，totals 创建且 == 全量推导（3435/3435/0.3/30）                                                                                                                                  |
| 1/30 变化                            | `upserted:1`，totals == 推导（3485）                                                                                                                                                          |
| 全命中重试                           | `upserted:0`，totals 行**逐列含 updated_at 不变**（B2 无差值 + B5 守卫在真实数据上生效）                                                                                                      |
| `/check` 30 键                       | 全部报告已投递——在线 totals 核对删除后，陈旧 totals 不再逼客户端重传                                                                                                                          |
| 删 summary 行后重传（§1.1 故障路径） | 线上复现过计（3588 vs 推导 3485），随后用 B6 同一 SQL 文本（`totalRepairCheckSql` 检出 + `prepareUserTotalFromSummaryRefresh` 修复）在真实 D1 收敛回 3485——**自愈通道在线上闭环**，非本地模拟 |

写量（复跑归档探针 `docs/research/2026-11-25-d1-write-probe/write-probe.mts` 对 B2 后代码，
本地逻辑行写口径）：首传 64（totals 为 1 次 INSERT 创建，非差值）、1/30 变化 6、
全命中重试 3（只剩心跳）、check 0。方案预警的「W2 可能比现状多一次 totals 更新」
实测确认其成立条件是**单批变化 key 跨多个 15 键 chunk**（30 键全变 = 2 条差值 UPDATE，
基线全量刷新 = 1 次）；1/30 变化场景与基线持平。写额度 10 万行/天，量级可忽略。
真实 D1 的逐请求 rowsRead/rowsWritten（含索引写的 `meta.rows_written`）本机 wrangler 不返回，
未覆盖——发布后可用 D1 Observability（`events.d1Queries`）复查。

## 3. 未覆盖边界

- 真实 D1 的语句上限/事务语义已由私人 CF 部署走通（batch/差值/backfill 门控均为线上执行
  结果），但 **rowsRead/rowsWritten 的线上配额曲线尚未观测**（发布后用 D1 Observability
  复查，这也是 C1 strict 的观测输入之一）。
- 自愈轮在真实 keyspace 下的完成周期未测（本机库小）；`repaired` 计数是 C1 的观测输入。
- **单次 HTTP 请求内的部分提交是接受的边界**（2026-11-27 审查确认，非本轮引入）：服务端每
  30 条一个事务，200 条请求最多跨 7 个事务；中途失败返回 500 时，前面已提交的块留在库里。
  客户端不 ack、不推进水位，下一轮 `/check` 跳过已提交行只补剩余（审查用内存 SQLite 注入
  故障复现：380 跳过 + 21 补齐，汇总总数一致）。原始行已提交而派生事务失败的窗口由 B6
  自愈收敛，与 30 条时代 raw/derived 两事务的边界同性质。
- B2 的减读量比例沿用调研文档的归因（totals ≈ 读侧 55%），未在真实流量下复测。
- 发布分工（2026-11-27 用户裁决）：生产 chaosyn 上线走**上游的自动化构建发布机制**，
  本侧不再手动部署 chaosyn；本侧验收口径 = 私人 CF（`tokenboard-independent`）测试通过
  （已完成，见 §2.2）。批次 C 各项在本分支实现并以私人 CF 验证，进入上游后由其流水线
  承载生产上线与观察窗口。

## 4. 批次 C 实施记录

### 4.1 C3 客户端批 30→200

- 私人 Worker 实测（`tokenboard-independent`，`3695fb4b` 之后的候选；同一请求内
  `check + ingest` 两跳合计墙钟）：200 条全变化 1.7 s、200 条全命中 1.1 s、
  100 条混合 2.1 s——均远低于 30 s 请求超时，未触发 Plan B（退 100）。
  （测量发生于 C3 实现期，原始记录在提交 `55f2633` 的提交说明中；本表为转录。）
- 请求数：501 条快照从 ceil(501/30)=17 块 × 2 跳 = 34 次降到 ceil(501/200)=3 块 × 2 = 6 次
  （全变化最坏口径；全命中时为 3 次 check + 1 次 keep-alive 空 ingest）。
- 服务端未改动：上限仍 500（`maxIngestSnapshotBatchSize`），内部仍按 30 条/D1 事务切
  （`snapshotUpsertBatchSize`）。行隔离预算改为按批宽推导（`ceil(200/32)=7` 轮，
  审查后修订）：2 轮 × 32 在 30条批下覆盖整批、在 200 条批下不覆盖——超预算抛错会
  中断本轮后续批次（殃及其他来源投递）并累计 backoff，而 7 轮保证「服务端具名拒收的
  整批」总能排干；超出即视为病态服务端，仍按旧语义失败。服务端 400 明细同时改为
  每坏行只占一个名额（`1dee835`），使「32 条」名副其实按行计。
- 两侧同步：TS `packages/collector/src/upload.ts` 与 Go
  `clients/go/internal/upload/upload.go` 的 `snapshotBatchSize = 200`，
  测试分别钉 501→6 请求与 450→[200,200,50] 分块。

### 4.2 C2 行级投递结果

- 服务端 ingest 响应从 `{ upserted }` 扩为 `{ upserted, outcomes }`：`outcomes` 只列
  **未写入**的行，按提交数组的绝对下标寻址（跨服务端 30 行内部块、跨客户端 200 行批均
  一致；实现见 `apps/web/app/features/ingest/repository/outcomes.ts`）。四态：
  `same`（存量同 hash）、`protected`（Codex 全零守护保住更富的存量行）、`stale`（存量
  `synced_at` 严格更新——时钟回拨）、`unknown`（无解释，fail-closed）。分类发生在 upsert
  语句执行之后、派生刷新之前，以同一批语句结果为准。
- 语义裁决：`same`/`protected` 计为已投递（服务端持有的就是这条测量或更富超集）；
  `stale`/`unknown` **不计投递**——客户端不 ack、pending 保留，下一轮重试；`stale` 另打
  时钟告警（正常时钟下不可能发生）。`session_count > 0` 的 Codex 会话报告走 CASE 守护，
  仍**写入**（hash/session_count 落库），计入 `upserted`，不进入 `outcomes`。
- 客户端（TS `packages/collector/src/upload.ts` 与 Go
  `clients/go/internal/upload/upload.go` 同步实现）：解析 `outcomes`，交付集 = 可上行行
  − blocked − withheld；`withheld` 与 blocked 同等对待——不进 ack 组、Codex 文件级确认
  退让（文件列表无法指向被扣行的来源）、投递水位不前进；`stale` 在 stderr 聚合告警并提示
  检查本机时钟/时区。旧服务端无 `outcomes` 字段 → 全部按已投递处理（现行为不变）；旧客户端
  只读 `upserted` 不受影响。未识别的未来状态一律 withhold（ack 一条服务端没写的行会永久
  丢弃该测量）。
- 契约镜像：客户端「计入投递的状态集」由 `packages/collector/src/upload-batches.test.ts`
  （读服务端 `outcomes.ts` 源文本）与 `clients/go/internal/upload/outcomes_test.go`
  （同法向上查找源文件）双向钉住；服务端每坏行一个错误名额（`1dee835`）使 32 条按行计。
- 验证面：服务端 `outcomes.sqlite.test.ts`（12 例，真 SQLite：四态、混合批绝对下标、
  同批同 key、40 行跨 upsert 批与 40 键跨查询分块、毫秒相等报 stale、身份键含设备、
  单位缺失 fail-closed；分类分支改动均经变异核验）；TS/Go 各覆盖同批好坏混合、隔离重发
  后的下发下标、旧服务端降级、畸形/矛盾/`null` outcomes、Codex 文件确认退让、水位跳过
  （delivered 与 pending 同源夹具，删过滤循环即变红）；Go 侧另有源文本镜像用例。部署
  顺序：先服务端（旧服务端下新客户端按旧行为工作），服务端随本分支发布即满足。
- 已知边界（审查裁决，接受不修）：
  - **hook pending 重放会改投 model `all`**：Codex hook 扣留行在下一轮重放时经
    `codex-hook-pending-merge` 归并到 `model: 'all'` 摘要行。C2 之前该行在第一轮就被
    ack 丢弃（更差），重放机制本身是既有设计；C2 只是让它更常发生，不构成回归。
  - **非 hook 来源只有 7 天重试窗口**：全量同步后即使有 withheld 行，投递水位仍按既有
    行为推进（blocked 行同样不阻断）；`sync --since all` 也会推进该源的 hook 扫描高水位
    （`warmHookCursors`，同样不因 blocked/withheld 跳过，A1 起既有）。被扣留行由后续定时
    全量的自动窗口重试，窗口下界是 `max(today-30, …)`——超过 30 天的日期不再被重扫，这
    是有界扫描的固有边界；对 `stale` 行无影响（服务端本就持有更新的测量，重试不会改变
    结果）。要区分三种进度：滚动扫描窗口、投递水位（`delivered-watermark.json`）、hook
    扫描高水位（hook cursor），只有第一个决定重试机会。
  - **Codex 分组确认的既有暴露面**：出现 blocked/withheld 行时回退到按组确认（`(source,
usageDate, timezone, model)` 组键），该机制自 A1 起存在，C2 只把 withheld 并入触发
    条件（`git diff` 可见仅新增 `|| withheld`）。组键正是 `mergeSnapshots` 的折叠键，同批
    同组行必被合并为一条快照，故 delivered/withheld 在同一组内非此即彼；残余场景需 cursor
    条目保留旧的 `model: 'all'` 标签而重采以具名模型上报，属上面第一条 hook 重放边界的
    变体。
  - **毫秒相等报 `stale`**：upsert 与分类查询分开执行，若同一 key 的两行落在同一 POST
    （上一条边界，生产不可达）或并发写改变了行，分类会把哈希不同但毫秒时间相等的行报成
    `stale`（附带时钟告警）。方向保守（withhold 不丢数据），接受。
  - **同 key 重复行的状态依赖 30 行分块**：同一 POST 内同 key 的两行，其 same/stale
    分类取决于两行是否落在同一服务端块。客户端上传前按五元键聚合
    （`mergeSnapshots`），生产不可达；若出现只会多报时钟告警并让 pending 往复，不丢数据。

### 4.3 C4 计划窗口内被跳过的信号续跑

- **前置（方案列为硬门槛）**：「计划同步是否已覆盖该信号」按来源判定，不只看计划任务的
  退出码（上传暂停时同样记 success），也不按墙钟定延迟（`12:05` 的信号在 `12:19` 唤醒
  仍会被窗口拦下）。判定实现为 `skills/tokenboard/scripts/scheduled-coverage.mjs`
  `sourceCoveredByScheduledRun`，读取计划同步自己写的 `scheduled-sync-state.json`
  （`all`）或 `scheduled-sync-state.<source>.json`，全部满足才算覆盖：
  ① 终态 `success`（`running`/`deferred`/`failed`/`invalid` 都不算）；
  ② 文件内 `source` 字段与文件名一致；
  ③ **请求早于本次运行开始**（`requestedAt <= startedAt`）——运行开始后才到达的信号可能
  描述的是该次扫描之后才写入的会话，不能被它覆盖（保守方向：多扫一次）；
  ④ 显式 `completedAt`，不早于 `startedAt`、不晚于当前时刻、且距当前不超过 24 小时
  （状态文件每次运行覆盖，过老的完成记录不构成证据）。
  任一不确定（无文件、不可读（EACCES/EIO 逐候选吞掉）、时间不可解析、时钟异常）一律判
  「未覆盖」——方向保守：最多多扫一次，而不是少传。
- 信号请求时间来自 `coordinator-signal.mjs` 的 `readSignalRequestTimes`：只读活跃队列
  entry（不读 in-flight 的 `.drain` 文件）；同源多次请求按 **epoch 毫秒**取最新（ISO 串
  带不同偏移时字典序≠时间序）；同源存在任一无法定时（旧格式）的请求时该源报「未知
  时间」——未知可能比任何已知时间都新，任何覆盖判定都不得采信。
- 协调器（`coordinator.mjs`）在合并信号来源后先过覆盖门控：被覆盖的来源从本轮集合剔除，
  并调用 `acknowledgeCoveredSignalSource` 清理其**活跃队列 entry**。清除采用
  **原子认领**：先把 entry 文件 `rename` 到一个**逐事件命名空间**（`<now>-<pid>-<hex>.json`，
  与 hooks/appendSignal 写队列同型）再读判——读-删之间被 hook 换成新请求的窗口因此不存在
  （旧实现先读后按路径 `unlink`，评审实测会删掉并发写入的新请求），且认领名从诞生起就是
  队列 entry：认领后进程在任意点被杀，残留文件仍会被 `readSignalSources` 读、被 drain
  消费，不会像 `.claim-*` 那样无人识别而丢信号（二轮评审的 P1）。认领内容必须「每条记录
  都属于该来源且 `requestedAt <= 判定时间`」才删除；否则原地保留（它已是合法队列文件）并
  返回 `kept`——调用方据此**不**把该源计为覆盖。**恢复日志（recovery journal）不在此处
  ack**：其记录不带时间戳，可能描述比判定更新的一次请求（某次运行 drain 后崩溃未扫描），
  只有真实扫描的 `acknowledgeSignalSource` 才能确认它们（二轮评审的 P1）。
  覆盖来源还会从 `pendingSources` 中剔除，且各跳过分支（冷却/窗口/资源压力/失败退避）的
  `keepCooldownTrigger` 接收 covered 集合——否则它会用当前时间把刚判定覆盖的触发源重新
  入队，令后续一次触发再扫一遍。全部被覆盖时**先复查一次队列**：门控运行期间入队的 hook 看到
  本 worker 持有 dispatch 锁（经 `scheduleTrailingNotify` 派生的 trailing worker 则被
  `hooks.mjs` 的存活检查经 `trailing.lock` 挡住）而不会另起进程，直接以
  `scheduled-covered` 退出会把该信号搁置到下一次 hook 触发；门控会把复查到的来源按**请求时间**再判一轮（最多三轮）——覆盖结论按
  来源名缓存，同源**更新的请求**（`requestedAt` 大于已判时间）重新成为待判对象，而不是被
  来源名挡住（三轮评审的 P1）；复查轮里出现不可解析时间的条目（或只剩恢复日志/遗留
  drain 的源）与首判同规则，撤销覆盖、继续走后续门控（窗口/冷却/资源压力/失败退避），
  最终是否扫描由那些门决定。复查结束后未覆盖集合为空才返回
  `skippedReason: 'scheduled-covered'`。
  **交接以「门控内复查 + 下一次触发」为界，不另起续跑 worker**：复查覆盖门控运行期间
  入队的信号（最多三轮，按请求时间判定，同源新请求重新待判）；复查仍为空即返回
  `scheduled-covered`。此前尝试过三种跨进程/进程内续跑（唤醒标记 → spawn successor →
  同进程重读队列），七轮双轨审查在每种形态下均发现新的 P1（见「已知边界」末段），
  最终按架构纪律撤除；hook 信号只是触发器、不携带数据，留在队列的条目由下一次 hook
  触发派发的 worker 消费（任一来源的 hook 都会并入整个队列）；如果期间已有更晚的计划
  运行成功覆盖该请求，则由后续某次 hook 运行原子认领并删除条目——通常发生在该 hook
  在窗口内排出的那次续跑上（覆盖退出本身不排任何续跑），代价最多是一次多余的进程唤醒，
  不重扫、不丢信号。计划同步本身不读也不 ack 信号队列——它消费的是用量数据。窗口与冷却跳过各自已排 trailing
  续跑；失败退避与资源压力只把来源留在队列（与普通 hook 触发一致），不排续跑。
- trailing 续跑（`notify.mjs` 的 `runNotifyCli` 循环）在每轮之后按
  `result.trailingSources[0]` 更新下一轮的 `--source`：原实现续跑沿用 worker 启动时的
  argv，协调器会把已被覆盖的触发源重新并回本轮再扫一遍，正好抵消 C4 的目的。
- 窗口判定（`schedule.mjs` `isWithinScheduleWindow`）改为**毫秒级半开区间**
  `[T−windowMs, T+windowMs)`，候选时刻与 deadline 共用 `scheduleDayCandidate`（目标日
  **正午**再 `setHours`）：两者曾各自用 `setDate` 于当前时刻构造，目标日存在被跳过的挂钟
  小时时跨日归一化（America/Nuuk 2026-03-27 23:45 +1 日 → 03-29 00:45），窗口判定会把
  真实的 00:00 窗口判为「不在窗口内」而 deadline 却认为连续——同一缺陷只修一侧就会让两者
  对同一天给出不同答案（三轮评审，两路审查各自独立复现）。闭区间同样不行：`12:30:00.2`
  醒来的续跑仍算在 12:00 窗口内，只能排出 0ms 续跑并原地退出，来源永远不被扫描。
  窗口判定与 deadline **共用一次取钟**：两次读取跨过右端点（`12:29:59.999` 内、
  `12:30:00.000` 外）会算出没有容纳 now 的区间而漏排续跑。
- 窗口内未覆盖来源排一次 trailing 续跑，**唤醒时刻 = 当前所处（合并后）窗口的结束时刻**：
  `12:05` → `12:30`，`8:45` → `9:30`，`23:50` → 次日 `00:30`。区间按前后若干日历日构造：
  `-3..+10`，因为换时区偏移能把看起来连续的日子后面几天才撕开一个空隙（Antarctica/Casey
  2023-03 的 3 小时回拨 + 13h 半宽窗口，空隙在 +3 天），视界太窄会把「空隙恰在枚举末端」
  误读成无空档；`±1` 本身已覆盖普通日，额外天数只为换时区与跨日合并留余量。无空档判定用
  **视界规则**：若包含 now 的合并区间一路并到了枚举的最后一段（配置按日重复，说明视界内
  没有间隙），不排续跑——否则链每轮自续、永不扫描。判据不是跨度长度：`windowMs` 是
  **半宽**，半宽 >12h 时相邻两日通常重叠（26h 全宽），但 3 小时间隔的时钟偏移仍可撕开
  空隙；而小时档 + 真实日间隙的配置合并跨度也可能 >24h（23 小时 DST 日上间隙甚至消失）。
  两种长度判据都会在某一侧出错。deadline 为 0 同样不排。复用既有 `scheduleTrailing`/
  `runtime.scheduleTrailing` 通道（notify 的 trailing worker 延迟后在独立进程复跑协调器）；
  worker 醒来时窗口已结束，若计划运行已成功覆盖则由覆盖门控放行并跳过，否则正常采集。
- 认领名带 64 位随机后缀，并在 `rename` 前用 `exists` 探一次目标名：`rename` 会覆盖目标，
  同名认领会静默销毁本轮为更新请求留下的另一份认领（单次碰撞 2^-64，仍做了消除）。
- 验证面：`scheduled-coverage.test.mjs`（成功晚于请求覆盖、早于请求/运行中途开始不覆盖、
  failed/deferred/running 不覆盖、partial 不覆盖别的来源、per-source 覆盖、无状态/坏
  JSON/无 `completedAt`/source 错配/完成早于开始/未来完成不覆盖、EACCES 不中止、24h 上限
  独立验证、12:05→12:31 已覆盖不重扫、未知请求时间不覆盖）；`coordinator-signal.test.mjs`
  （epoch 比较、旧格式请求压制、覆盖 ack 删队列 entry、并发新请求保留）；
  `coordinator-scheduled-coverage.test.mjs`（合成时钟：窗口内未覆盖排 25 分钟续跑、窗口
  前半 8:45 排 45 分钟、23:50 跨午夜排 40 分钟、**12:30 整点唤醒即采集**、12:29:59.999
  排 1ms、12:31 未覆盖则采集、已覆盖则 `scheduled-covered` 不采集、drain 不复活被覆盖
  来源、已覆盖触发源不被窗口跳过复活、混合来源只续未覆盖来源、全天合并窗口不排续跑、
  failed/deferred 不覆盖、完成早于请求不覆盖、无请求时间按未覆盖）；信号模块另有原子
  认领用例（认领后并发替换→新请求存活、混源文件留队列并判未覆盖、认领中断残留仍可读可
  drain、恢复日志不被覆盖 ack 删除）；`coordinator-dst-deadline.test.mjs`（TZ 钉死
  America/New_York 与 America/Nuuk：23 小时日上小时档的 01:30 间隙仍排续跑、跳过小时后的
  00:00 窗口留在自己那天）。另有：覆盖门控运行期间新入队信号不被搁置（注入式并发）、
  covered 触发源不被冷却/压力/失败退避分支复活、窗口判定与 deadline 共用一次取钟
  （每轮 now 序列第 4 次调用读数在窗口内、其后全部越界）、超半日窗口不排续跑、
  trailing 续跑按 `trailingSources[0]` 换源；同源**更新的请求**在门控复查里重新成为待判
  对象（按请求时间而非来源名）；认领后重现的条目按顺序见证判未覆盖；窗口判定与 deadline 共用日构造
  （Nuuk 单档 00:00 判定在窗口内）；Casey 回拨后的 +3 天空隙仍排续跑（minute 级独立
  扫描对照）。上述守卫与 `startedAt` 前置、source 匹配、队列清理、混源保护、undatable
  压制、epoch 比较、半开窗口边界、零延迟不排续跑、复查轮 undatable 判未覆盖均经变异核验变红（共 15 项：门控复查、
  同源更新时间判定、顺序见证（工单反例：认领后重现按证据判定）、共用取钟、
  cooldown/pressure/failure 三处 coveredSet、正午构造、共用日构造、视界规则与 +10 枚举、
  续跑换源、认领命名、恢复日志 ack）。
- 已知边界（接受）：
  - **上传暂停的计划运行仍判覆盖**。覆盖语义是「一次全量/该来源扫描在该请求之后成功完成
    并结束」，不是「数据已送达」：上传暂停时行留在 collector 的 pending cursor / 投递
    水位窗口里，后续运行会重试，ack 信号不会丢数据；为此再扫一次收益极小、代价是一次
    多 GB 的全量扫描。
  - 运行中途到达的信号（`requestedAt > startedAt`）一律不覆盖 → 多扫一次；要区分「该来源
    已被本次运行采集」需要 collector 输出逐源扫描结果并写入状态，超出 C4 范围。
  - legacy 共享 `notify.signal` 文件、旧逐事件 `.json` 与遗留 `.drain` 里的被覆盖来源无法
    精确删除（共享/在途文件），drain 可能重扫一次；方向安全（只多扫，不丢信号）。
  - PLAUSIBLE（未复现）：计划端先释放 `sync.lock` 再写终态，等待中的 hook 可能先拿锁、
    读到 `running` 而重复扫描一次。
  - **不可读的队列文件**（认领后 `readFile` 抛 EIO/EACCES）判 `kept` 并留在队列；但之后
    的 drain 读同一文件会再次抛错并中止本次运行（fail-closed，与任何不可读的队列 entry
    同类，非 C4 新增语义），直到 I/O 或权限恢复。恢复后由下一次触发正常 drain。
  - **trailing 续跑的 `--source` 仍会被并回**：续跑进程以「上一轮留下的源」启动，若期间
    另一个 worker 已清掉该源的信号、而被判覆盖的依据只剩计划状态，续跑会多扫该源一次。
    方向安全（重复扫描），消除它需要把请求时间随 trigger 跨进程传递，超出本轮范围。
  - 已覆盖来源若只剩 legacy `notify.signal`/逐事件文件/崩溃残留认领记录，门控返回
    `absent`、不删文件：该记录留在队列，下一次真实扫描会 drain 并多扫一次（有界）。
  - **回拨时钟 + 并发 worker**（第七轮审查）：另一 worker 先认领同源信号时，本轮的
    顺序见证与 judgedAt 无法辨认「被别人删除后又写回」的条目，可能按回拨时间戳误判
    覆盖；该竞争只影响触发信号（用量由 cursor 补齐），与上述时钟回拨边界同类。
  - **固定单一来源的定时配置 + 其它来源的遗留触发**：`config.source` 固定为 codex 时，
    计划运行只扫 codex、也不读 hook 队列；覆盖退出后留在队列的 claude-code 信号要等
    任一来源的下一次 hook 触发（其 worker 会合并整个队列）才被消费。用量本身由
    claude-code 的后续计划运行或下一次真实扫描以 cursor 补齐，遗留条目方向安全。
  - **时钟回拨**：pass 0 的覆盖判定依赖请求时间戳与计划状态的比较（顺序见证只覆盖
    pass≥1 与认领后重现）；回拨超过「新请求写入时刻到计划运行完成时刻」的间隔时，新请求
    可能被误判提前到达而 ack 删除。这是 C4 谓词 `requestedAt <= startedAt` 的固有边界，
    时钟同步是平台前提（launchd/systemd/Windows 计划任务本身按挂钟触发）；删除的只是
    触发信号，用量数据由下一次同源 hook 或计划运行以 cursor 补齐。
  - **覆盖退出后的交接残余**：hook 若在门控复查之后、worker 释放锁之前入队，且因仍见
    锁而未派发，信号留到下一次触发（毫秒级窗口）。**成功扫描**后的 worker 同样不做续查：
    这是 A1 起所有 hook worker 的既有行为。hook 信号只带来源名、不带用量数据，用量始终
    由 collector 的 cursor 在下一次真实扫描中补齐。曾用唤醒标记、spawn successor、同进程
    重读队列三种方式闭合该窗口，双轨审查连续发现重试丢见证、双 worker 竞争误删、legacy
    时间戳误认领、EIO 静默搁置等 P1，撤除后续跑语义回到上述边界（2026-11-28 决定）。
- 未覆盖：真实 launchd/systemd/Windows 计划任务的完成时间与状态写入时序只经合成时钟验证；
  DST 用例经 Node 的真实时区规则（`process.env.TZ` 切换）验证，未在真实 DST 切换日做端到端
  运行；计划同步在外部系统被杀死（状态停在 running/旧值）按未覆盖处理，下次 hook 触发会重采。

### 4.4 C1 切 `TOKENBOARD_USAGE_SUMMARY_STRICT=true`

- **私人 CF 已在 strict 下运行**：`tokenboard-independent` 的在线版本 `3695fb4b`
  （2026-11-27T04:36Z 部署）中 `TOKENBOARD_USAGE_SUMMARY_STRICT=true`（`wrangler versions
view` 读取版本配置确认）；仓库内 `apps/web/wrangler.jsonc` 的生产默认仍为 `false`，
  chaosyn 的翻转与观察由 yeton/上游流水线执行。
- **观测输入**：`usage_summary_backfill_state` 的 `selfheal` 行在 2026-11-28T00:00:56Z
  完成了一轮（`phase=summaries`、游标清空、`completed_at` 落章），即 B6 自愈在 private CF
  真实跑满一轮。每轮的 `repaired` 计数只在运行日志里、不落库，逐轮修复量以日志为准。
- **线上零漂移实测（2026-11-28）**：对 private CF 的 D1 用只读 `wrangler d1 execute`
  核对，口径为：`daily_usage` 按 (user, date, source, model) 聚合出 raw key，与
  `daily_usage_summary` 比较 `total_tokens`、`input/output/cache_creation/cache_read` 五列，
  同时统计 raw key 缺 summary 行数；`user_usage_totals` 与 summary 之和比较
  `total_tokens`/`total_tokens_without_cache_read`/`session_count`；另查 legacy 去重前提
  （存在同 key 的 legacy 与非 legacy 设备对时为非零，naive 求和才等价于去重口径）。
  结果：929 个 summary 行对 929 个 raw key，列错行 0、缺行 0；totals 列错行 0；
  legacy 冲突对 0。即该环境 strict 读路径的覆盖面与正确性在完成一轮自愈后成立。
  cost 列不在这次比较内（billable 口径与来源可用性过滤要按 `billableCostSql` 重写比较式，
  留待需要时再做）。
- **读路径语义**（`effectiveDailyUsageSummaryWith`）：strict 只读 `daily_usage_summary`；
  fallback 读 summary **并**用 raw 去重聚合补齐 summary 缺失的 key。因此
  - 缺行：fallback 兜住；strict 少报，直到 B6 自愈（按 `daily_usage` 原始 key 枚举，
    `listSummaryKeysNeedingRefresh` 把缺行判 stale）或同一 key 的重传把它写回；
  - 错行：两种模式都按存储值返回——fallback **不是**对已有 key 的 raw 重算，
    所以 strict/fallback 互比看不见这类漂移；现有错误值只能靠 B6 收敛（totals 同理）。
- **对照测试**（`apps/web/app/features/usage/summary-parity.sqlite.test.ts` 新增
  「strict cutover parity against the raw aggregate」）：以手算 raw 聚合为独立参照，
  覆盖缺行（部分写入）、错行（C1 验收注记的 7 vs 165 形态，见
  `docs/research/2026-11-25-optimization-final-plan.md` 批次 C 表）、部分提交（summary 缺行 +
  totals 高企），并断言一轮 `selfHealAggregates` 后 strict 与 raw 重新一致、
  `summariesRepaired`/`totalsRepaired` 计数为 1（totals 同时校验 tokens 与 cost）。
  `leaderboards/queries.sqlite.test.ts` 另有双用户用例：错行把 Alice 的 165 降为 7，
  strict 下名次为 bob(100) > alice(7)，自愈后翻回 alice(165) > bob(100) 且与 fallback
  一致；`public-card/service/totals.sqlite.test.ts` 用同形态数据验证卡片 all-time 数字
  在 strict/fallback 下都先按错行输出、自愈后为 raw 值。日报（`report-queries`）与其余
  入口经同一 CTE，其既有 strict 测试覆盖查询本身；最小化 fixture 里没有 raw 维度，
  故未复制错行用例，属共享路径上的覆盖边界。
  变异核验：`listSummaryKeysNeedingRefresh` 直接返回 `[]` 时五个新用例全部变红；
  `listDriftedTotalUsers` 返回 `[]` 时仅部分提交用例变红。
- **影响面**：dashboard（`getUsageSummary` 与 30 天趋势 `getDailyUsageTrend`）、排行榜
  （`listLeaderboard`）、日报（`report-queries`）、公开卡片（`public-card`）都经同一个
  `effective_daily_usage_summary` CTE 读取，flag 由 `usageSummaryStrictMode(env)` 统一
  解析；strict 只改读哪张表，不改写路径与缓存 key 以外的任何行为（公开 API 缓存 key
  含 `strict|fallback`，切换即换 key，不会串读旧值）。
- **回滚口径**：把 `TOKENBOARD_USAGE_SUMMARY_STRICT` 置回 `false` 并重新部署（分钟级），
  即刻恢复「summary ∪ raw 补缺」读法；但**已存在的错误 summary/totals 不会因回滚消失**，
  仍由 B6 每轮自愈收敛。chaosyn 当前配置值未知，翻转与回滚 SLA 由 yeton 执行。
- 未覆盖：chaosyn 以 strict 运行的真实观察与回滚演练；private CF 上实际修复量（日志未
  持久化，只能从后续轮次的 `completed_at` 与数据观察推断）。
- **二期落地（2026-12-05，本仓库执行，不再依赖 yeton）**：按用户决定「不用上游」，chaosyn
  的翻转改由本仓库发布执行——`apps/web/wrangler.jsonc` 的
  `TOKENBOARD_USAGE_SUMMARY_STRICT` 由 `false` 翻为 `true`，合入 master 即由 Workers
  Builds 部署到 chaosyn（serverVersion 0.2.2）。依据：PR #39 的 strict cutover 对照测试
  （缺行/错行/部分提交 + 一轮自愈后与 raw 重新一致，变异验证）、私人 CF 2026-11-28 零漂移
  观测（929 行、列错 0、缺行 0、legacy 冲突 0）、B6 自愈代码自 2026-12-04 随 PR #40 在
  chaosyn 上线且 backfill 自 2026-12-01 起每 15 分钟运行。**目标环境限制**：本机 wrangler
  账号对 chaosyn D1 无读权限（2026-12-05 以 `wrangler d1 execute --remote` 探测确认），
  无法复核 chaosyn 上的自愈周期与逐行漂移——C1 门槛中「有覆盖量、有差异计数的自愈周期」
  在私人 CF 已履行，chaosyn 侧以翻转后同页对比作验收。回滚口径不变：该值置回 `false`
  合入即恢复 fallback 读法（分钟级），已存在的错值仍由 B6 收敛。**翻转前后对比**：
  2026-12-05 预抓 chaosyn `/leaderboards`（daily 视图）首屏行值 3,338,266,545 与
  1,246,125,748（存档 `/tmp/lb-before.html`，日切前基线）；正式对比在合并翻转的低峰窗口
  （2026-12-06 凌晨、09:00 定时同步前）按同页重抓基线后分钟内完成——summary 健康时两模式
  输出应一致，结果回填本节。**配置链闭合**：Workers Builds 从仓库构建，仓库内唯一含
  chaosyn 路由与生产 D1 绑定的配置就是 `apps/web/wrangler.jsonc`（`wrangler.production.jsonc`
  是本地私有、不入库，生成器默认 `false` 只服务手动部署路径）；本 session 多次合并部署
  （0.1.3→0.2.0→0.2.1 的 version.ts 变更均随合并生效）证明该配置链在生效。手动部署路径
  默认不变；私人 CF 自 2026-11-27 已显式置 `true`。**验收范围与残余**：合并后以排行榜页、
  公开卡片与公开 API 的翻转前后对比 + 一次 ingest 实跑验收；dashboard（需登录）与逐行
  raw-summary 对照（需 chaosyn D1 读权限）本机不可达，记录为残余项，按用户决定不再等待
  外部配合。
  **翻转验证结果（2026-12-06）**：合并 `5d122c06` 后 Workers Builds 部署成功（completed
  00:35:50 CST），health 与 `/api/public/version` 均报 0.2.2；chaosyn `/leaderboards`
  翻转前（fallback，00:33 抓取，存档 `/tmp/lb-premerge.html`，行值 3,490,790,520 /
  1,327,939,071）与翻转后（strict，00:36，`/tmp/lb-postflip.html`）对比：除页脚服务端
  版本号 v0.2.1→v0.2.2 的 1 字节外逐字节一致（各 20456 bytes，行数据区完全相同）——
  公开用户在 chaosyn 的 summary 无明显缺行，strict/fallback 输出一致；另跑一次 codex 源
  ingest 实跑（非 skip 模式）：upload 1662ms、upserted 2，运行回显 exit 0，读路径切换
  不影响写链路。公开卡片与公开 API 未单独做前后对比（与排行榜共用同一
  `effective_daily_usage_summary` CTE 读路径），归入残余；dashboard（需登录）与逐行
  raw-summary 对照（需 chaosyn D1 读权限）本机不可达。

### 4.5 C6 feed 切换显式写入/清除

- 问题：`mergeConfig` 只做加法——patch 未提及的字段保留旧值，`undefined` 被过滤。两个 binary
  入口（`upgrade.mjs` 的 `migrateToBinaryClient` 与 `install-collector.mjs` 的 binary 分支）
  都只在「非默认源」时才记录，于是配置里已有自定义 `releaseRepo` 时无法切回默认源：传默认
  地址等于什么都没记，旧 override 保留，之后每次 `self-update` 仍解析旧源；`releaseBaseUrl`
  传空串时还会被 `|| saved` 回落到旧值，连表达清除的方式都没有。
- 实现：新增 `release-feed.mjs` 的 `resolveReleaseFeed` 统一两个入口的解析与持久化决策——
  显式输入（flag 或环境变量）优先于已存 override，并**精确记录**：切回默认仓库时产生
  `remove: ['releaseRepo']`（而不是不记录），空 base URL 产生 `remove: ['releaseBaseUrl']`；
  没有任何显式输入时沿用已存值、不改配置——两个入口一致：`install-collector` 本就读取已存
  feed，`migrateToBinaryClient` 现在也读取（配置缺失视为空，损坏配置抛错而不是静默回退默认），
  因此无参 `--to-binary` 在已记录自定义源的机器上从该源安装并保持记录。`mergeConfig(patch, { remove })` 支持移除，且
  移除名单白名单化（`releaseRepo`/`releaseBaseUrl`），防止补丁删除凭证或 endpoint。
  两个入口的写入路径分别为 `migrateToBinaryClient` 的 `mergeConfigFile({ clientType, ...patch }, { remove })`
  与 `install-collector` 的 `recordBinaryInstallConfig`（`buildBinaryInstallConfig` 的
  `...feed.patch` + 同一 `remove`）。
- 边界：无值裸 flag（`--release-repo` 后被下一个 `--flag` 或行尾截断，parseArgs 得 `true`）
  视为用法错误而非「清除」，避免误触把自定义镜像静默重置；清除 base URL 的 CLI 写法是
  **inline 空值 `--release-base-url=`**（两 token 的 `--release-base-url ''` 在 parseArgs 里
  同样是裸 flag，会报用法错误——这是有意区分，靠 `release-feed.test.mjs` 经 parseArgs 的
  用例钉住）。只有精确空串表达清除，空白字符串（`' '`）同样报用法错误，避免「看起来像
  输入、实际被 trim 成清除」。`--release-tag` 由 `resolveReleaseTag` 统一：显式空值=装
  latest，裸 flag/空白报错（旧实现会把裸 flag 静默当作 latest）。git 客户端下出现 release
  flag 直接报错并提示 `--client binary`，不再静默吸收。`setup` 通道（`setup-options.mjs` 的
  `buildInstallCollectorArgs`）会转发用户实际给出的 release flag（含 inline 空值与裸 flag），
  否则 `setup --release-base-url=` 会被静默丢弃、旧 mirror 继续生效。`migrateToBinaryClient`
  的默认 saved 读取器与 install-collector 的单行用法错误均有 CLI 级测试。配置读取按实际
  errno 分类：只有 `ENOENT` 视为「未记录」，`EACCES`/`ENOTDIR` 等如实抛出——旧实现用
  `existsSync` 先判存在，父目录不可读时会把它误报成「配置缺失」并静默回落到默认源；
  `readRawConfig` 改为直接读取并按错误码归类，install-collector 的存在性判断也改用
  try/readConfig + `ENOENT` 判定。Go 客户端只经环境变量读 feed（`TOKENBOARD_RELEASE_REPO` 等），
  配置字段由 skill 在 spawn 时按需注入，清除 override 后自然回落到默认。
- 验证：`release-feed.test.mjs`（默认/已存/显式自定义/切回默认/清空 base URL/env 与 flag
  优先级/裸 flag 与空白值报错/经 parseArgs 的 inline 与两 token 两种拼写/tag 解析矩阵）；
  `config.test.mjs`（白名单内移除、白名单外拒绝、非数组拒绝、profile 合并路径、lockHeld 路径）；
  `setup-options.test.mjs`（显式空值与裸 flag 的转发）；`upgrade.test.mjs`（默认 saved 读取器
  的缺失/损坏/无权限三态、裸 tag 拒绝、无参 `--to-binary` 沿用已存源）；`install-collector.test.mjs`
  的 CLI 级用例（裸 flag 单行错误、git 客户端拒绝 release flag）；两个入口各有「切回默认时
  以 `remove` 清除」的用例。
  变异核验：把切回默认改写为「记录默认值」时 `release-feed` 与 upgrade 用例变红；把
  `configRemovals` 改为恒返回空时 config 用例变红；删掉任一路径的 `remove` 转发时对应入口
  用例变红。
- 审查修复（codex r3，`8e8c793d`/`423ca63c`）：`setup` 先配对后安装，而配对会消耗一次性
  pairing code，release flag 的合法性此前要等 installer 才被拒，重试时配对码已失效、配置也已
  切换 activeServer。新增 `assertReleaseInputs({flags, clientType, env})`，在 setup 读完配置、
  **任何配对/写配置分支之前**校验 flag 拼写与客户端归属（git 客户端带 release flag、裸 tag、
  空白值都按 installer 的同一措辞拒绝）；`install-collector` 的内联 stray-flag 检查改用它，
  两入口不再各有一份。预检判断的客户端类型取自**本次安装将要使用的目标服务器 profile**
  （`savedProfile`，再回落到 flag/env），不是激活 profile——多服务器配置下两者可以不同，
  按激活 profile 判会把合法的第二服务器 binary 安装误拒（审查 agent 实测 A/B 复现）。没有可复用
  目标 profile 时按 `git` 判（无 `--client binary` 的重配对确实是 git 安装），release flag 因此在
  配对前被拒。git 客户端不解析 feed，也不校验 release 环境变量（脏 env 不得让原本可行的 git
  安装失败）；binary 客户端则连环境值一起校验。setup 层用例用本地 HTTP 假配对服务钉住「零请求、
  config 未被改写」，另有「目标 profile 为 binary、激活为 git」与「激活为 binary、新服务器」
  两个方向，删掉预检或改回激活 profile 都变红。`upgrade.test.mjs` 的「无参 `--to-binary` 沿用已存 feed」用例改为走默认
  读取器（真实 `TOKENBOARD_CONFIG_DIR` + `config.json`），原先注入 `readSavedConfig` 使
  「读后即丢弃」的变异存活；改写后该变异实测变红。
- 复审（7ff87a2c 之后再修）：预检读取**目标 origin 的原始 profile**（不设可复用门槛），
  与配对分支 `existingProfile` 的取法一致——缺 uploadToken 的“待重配对”binary profile 也参与
  判定，因此脏 release 环境值在配对前就被拒（否则配对码照样被烧；该场景实测过 A/B 对照）。
  预检的客户端类型链与 `resolveSetupInstallOptions` 相同：flag → env → 目标 profile → `git`。
- 接受边界：
  1. 配对响应里的 `endpoint` 若指向**另一个 origin**且该 origin 的 profile 决定不同客户端，
     预检在配对前无从得知；生产 `device/pair` 以请求 URL 生成同源 endpoint，仅非合规/改写型
     服务端可触发。
  2. 非法 `--client` 值与 release flag 同时给出时先报 `Unsupported client type`（两者都在配对前
     拒绝，仅提示优先级不同）。
  3. 显式 `--release-base-url`/`TOKENBOARD_RELEASE_BASE_URL` 必须能解析为 http(s) URL：
     拼错的地址（如 `not-a-url`）既非空白也非空的清除值，旧校验放行后要到安装器拼下载地址时才
     抛 `Invalid URL`，届时 setup 已配对（配对码作废）并写入 profile。`resolveReleaseFeed`
     在输入处即拒绝，两个入口共用；helper 与 setup 层各有用例，删掉校验均变红。错误消息**不回显
     值**：setup/install-collector 的错误出口不脱敏，而拼错的 URL 可能带 userinfo，且
     `redactUrlCredentials` 的 userinfo 规则要求 `scheme://`，形如 `https//user:secret@host`
     的畸形串会漏网；只保留 flag 名即可诊断。scheme 分支同样不回显 `parsed.protocol`——
     `glpat-<token>:@host` 会把 token 解析成 scheme 原样回显。同一形态的既有泄漏（setup 的
     `--base-url` 解析失败回显整值）一并改为固定消息，`setup-options.test.mjs` 与
     `release-feed.test.mjs` 以 token 形态输入钉住。
  4. setup 层用例：setup 没有 dry-run，只要走到安装阶段就会在真实宿主机上重写 LaunchAgent
     （本轮开发中实际发生过两次，均已恢复）。两层防护：每个 spawn 的 setup 用例必须带齐四个
     skip 标志（结构守卫用例逐条检查，删一个即红）；同时 setup 在 `NODE_TEST_CONTEXT` 下
     ——`node --test` 对每个测试文件都会设置，子进程无法继承父进程的 skip 标志——默认拒绝
     执行任何安装阶段，除非显式设 `TOKENBOARD_SETUP_TEST_INSTALL`。核验：临时撤掉预检后，
     三个拒绝类用例变红而真实 plist 的 sha256 不变。
- 已知边界（接受）：`status.mjs`、`rotate-token.mjs`、`setup.mjs`、`device-link-config.mjs` 等
  入口仍用 `existsSync` 判定配置存在，父目录不可读时会把权限问题显示成「未配置/找不到」；
  全部 fail-closed（写路径在凭据锁处失败，不覆盖配置），只是诊断措辞不准确。C6 只改了
  `readConfig` 及其两个 feed 消费者；其余入口按需再收敛。

### 4.6 C5 ingest 行级计数与可选停用 `/check`

- 前置（观察期）：计划的门槛是「B + C1 + C2 稳定且有行级交付证明（观察一周）」。
  2026-11-29 把分支部署到私人 CF（`tokenboard-independent`）。先后两个版本：
  `c624447e`（只含 C2，`TOKENBOARD_USAGE_SUMMARY_STRICT=true`）复核 C2 的真实 D1 行为——
  首次上传 `{"upserted":1,"outcomes":[]}`，同一快照重复上传两次均
  `{"upserted":0,"outcomes":[{"index":0,"status":"same"}]}`，`/check` 仍返回存量哈希；
  随后 `0daaee52`（含本节的 counts）用真实请求复核 C5：种子请求的响应
  `{"upserted":1,"outcomes":[],"counts":{"received":1,"written":1,…}}`，skip 模式只发
  1 个请求（无 `/check`）、`skipped` 来自 `counts.same`；默认模式仍是 `/check` + ingest
  两跳。观察期自 2026-11-29 起算；**客户端开关默认关闭**，一周证据到位后才谈启用。
- 服务端（`c8239b1f`）：ingest 响应新增 `counts: { received, written, same, protected,
stale, unknown }`。`received` = 本次请求行数，恒等于 `written` + 四个状态计数
  （单测跨内部 30 行语句批累计，并以字面值断言混合批）。命名刻意不用 `skipped`：
  那个词属于客户端 `/check` 预筛，服务端从未参与。`upserted` 与 `outcomes` 原样保留，
  旧客户端只读 `upserted` 不受影响。
- 客户端（TS `1acfdddc`、Go `98a2eda2`）：`TOKENBOARD_SKIP_SNAPSHOT_CHECK=1` 时跳过
  `/check`、整批直传，`counts.same` 计入 `skipped`，报告口径不变。`counts` 为可选字段：
  缺省即旧服务端，`skipped` 归零；出现时校验 `received == 本次批宽`、`written ==
upserted`、四项之和 == `received`，矛盾响应按无效响应拒绝（Go 侧另拒绝大小写别名）。
  2026-12-04 修订：`outcomes` 在场的分支放宽为只拒绝「已知状态之和超过 `received`」——
  新服务端可能新增旧客户端不认识的 status，该行由 `outcomes` 点名并 withheld、保持
  pending；`counts` 缺失 `outcomes` 的分支仍保持上面的严格等式（没有行可点名，任何
  解释不了的计数都只能拒绝整批）。
  skip 模式下 `stale`/`unknown` 行仍 withheld（不 ack、保持 pending），与 `/check`
  路径一致。`outcomes` 缺失而 `counts` 存在时（真实服务端恒发 `outcomes`，属代理剥字段的
  防御）两端统一语义：总量必须自洽，`stale`/`unknown` 非零即拒绝整批（没有 outcomes 就
  定位不到具体行，ack 掉会永久丢弃该测量；拒绝则保持 pending 重试），`same`/`protected`
  计数照常计入 `skipped` 并视为已投递。两端各带正反用例。`counts` 还必须与逐行 `outcomes` 的**逐状态**
  计数一致——只校验总量自洽会放过「同一行既 withheld 又计 skipped」的矛盾响应（codex
  审查指出，两客户端均已收紧并有反例用例）。开关只认精确 `"1"`（Go 侧有 config 构造用例
  与 helper 单测钉住接线与其余取值）。
- 变异核验：删服务端状态累计 → apps/web ingest 15 例红；删 TS 计数一致性校验（两条分支
  各一）→ 各 1 例红；TS 忽略开关 → 3 例红；Go 忽略开关 → skip 用例红；Go 删计数校验 →
  矛盾计数用例红；删 Go CLI 的 env→Config 接线 → 新增的 config 用例红（此前的 helper 单测
  与 uploader 单测各自为政，删接线曾全绿）。
- 边界：`protected` 不计入 `skipped`（/check 的语义只按哈希跳过；protected 行是
  Codex 全零上报被更富存量挡住，服务端写入路径未发生但也不属于「已存在同 hash」）；
  观察期内的真实启用由用户/上游决定，本分支只提供开关。

### 4.7 批次 D · D5：429/配额类 5xx 的重试语义（保留服务端最早重试时间）

- 问题（计划原句）：服务端 `Retry-After`（ingest 限流 429 会带该头，窗口最长 60s）在单次
  上传内被截到 5s、3 次尝试耗尽后，调度器固定 60s × 5 轮，完全不知道服务端要求的最早
  重试时刻；单个持续失败点约 15 次 HTTP、5 分钟硬顶。24h 暂停只累计非瞬态失败，兜不住。
- 采集端（TS `upload.ts` / Go `upload.go`）：最终失败的 retryable 响应把**未截断**的最早
  重试时刻随错误带出（TS `uploadRetryAfterSymbol`，Go `*upload.StatusError.RetryAfter`）；
  多次尝试取最晚值；429 无头部时取 60s 配额默认（服务端限流窗口）；> 1 天视为坏时钟截断。
  运行内睡眠仍保留 5s 上限——同步进程内睡几分钟是错的。
- 持久化：cli 层把 floor 写入 `<state>/upload-deferral.json`（TS `upload-deferral.ts`、Go
  `internal/upload/deferral.go`，同名同形），按 source 记录 `resumeNotBefore`（绝对时刻）与
  `reason`；并发写入取更晚者；上传成功即清除该 source（最后一个清除时删文件）。写失败只
  报一行，不替换上传错误本身。文件是**咨询性**的：采集端从不因它拒绝上传，格式坏掉等同
  没有。
- 调度器（skill `scheduled-retry.mjs`）：每轮触发前读 floor——≤ 5 分钟则睡到该时刻（替代
  固定 60s），> 5 分钟不再空转整条链，直接记 `deferred`（`nextRetryAt` = 服务端时刻，
  `deferredByServer: true`）交下一次自然触发；待交付数据在 cursor 里，不丢。`sync.mjs` 把
  该结果记为 `deferred` 状态、不泄露内部 75；`status.mjs` 新增 `uploadDeferral` 块。
- 互操作：per-source 链在自身记录缺失时回落到 `all` 记录（取更晚者）。
- 验证：TS upload-deferral 5 例 + upload-resilience 4 例 + cli 2 例；Go deferral 4 例 +
  upload 4 例 + cli 2 例；skill upload-deferral 7 例 + scheduled-retry 5 例 + sync 1 例 +
  status 1 例。变异核验 10 项（TS floor 截断/429 默认/最晚值/记录/清除/保留更晚，Go 携带
  floor/CLI 记录，skill 读 floor/长 floor 提前退出）全部按预期变红。
- 边界：hook 路径的上传失败不进调度链（collector 已记录 floor，但 hook 的 trailing retry
  由 coordinator 排期，本项未改 coordinator 的 hook 重试时序）；服务端只对 429 自动补默认
  窗口，配额类 5xx 的识别以 `Retry-After` 头为准，未引入错误码白名单。

### 4.8 D5 审查修复与接受边界（2026-11-29，双 agent + codex 复核）

- 修复：
  - 0ms floor 两端对齐：`Retry-After: 0`（或已过去的 HTTP-date）不再写一条立即过期条目；
    TS `attachUploadRetryAfter` 与 Go `ReadRetryAfter` 同口径忽略（此前 TS 会记录并打误导日志）。
  - 混合失败保留 floor：先收到带 `Retry-After` 的 429、随后以传输错误收场时，两端都把已累积
    floor 附到最终错误上（TS 在 symbol 上补充；Go 用 `floorCarrier` 包装并 `Unwrap`，消息与
    错误链保持传输错误原样，`IsTransientNetworkError` 不受影响）——否则 fail 后不落 deferral，
    调度链会早于服务端窗口重试。
  - 读侧上限：skill 读入侧对 `resumeNotBefore` 超过 now+24h 视为不存在（写侧已有 1 天上限；
    更远的只可能是回拨时钟或损坏/手改文件），并新增测试。
  - `deferredByServer` 的同步退出码从 1 改为 0：与 skip 一致（OS 调度器不应对客户端无法
    立即行动的等待记失败），状态文件仍记 `deferred` + `nextRetryAt`。
  - `status.mjs` 的 `uploadDeferral` 只输出 `resumeNotBefore`，不带 `reason`（status 输出
    永不携带错误文本的既有不变量，同 `readUploadBackoff` 不带 `lastErrorSummary`）。
  - Windows CI：deferral 测试的 0600 断言按仓库既有约定在 Windows 跳过（Windows 合成 0666）；
    同一类缺陷存在于 `internal/watermark/watermark_test.go`（ec5531ff 引入），单独一个
    测试-only 提交修复，否则 windows-latest 的 `go test ./... -race` 必红。skill 测试中
    拼接路径的断言改用 `normalizeMemoryPath`（`path.win32.join` 会输出反斜杠）。
- 测试补强：Go 增加了"跨尝试取最晚值（3/2/1 → 3s）"与"传输错误终局仍携带 floor"
  用例；TS 增加 Go 无毫秒时间拼写读取、0 floor 不携带、传输终局携带用例。新增守卫变异核验：
  TS 0 floor、TS 传输携带、Go 传输携带、读侧上限、deferred 退出码各删/反转后对应用例变红。
- 接受边界（有意保留）：
  - 采集端永不因 deferral 拒绝上传；下一次自然触发仍做一轮（≤3 次进程内尝试）。这防住了
    「一条坏头部把机器卡死」，代价是服务端窗口内可能收到一次触发级尝试（非风暴）。
  - per-source 链会回落到 `all` 键的 floor（`all` 只在其自身上传成功时清除）；反向不成立
    （`all` 链不读 per-source 键）。陈旧 `all` floor 对其它来源链的延迟受 floor 时长与
    24h 读侧上限约束，不丢数据。
  - > 5 分钟的长 floor 直接交下一次自然触发；对纯定时用户可能推到下一轮（服务端 ingest
    > 窗口 ≤60s，当前风险低）。
  - 链顶部读 floor 不区分上一轮 75 的成因（锁竞争 + 未过期 floor 同时存在时按 deferral
    处理）；窗口 ≤ floor，数据仍在 cursor。
  - hook 路径的 trailing/failure-backoff 不消费 floor（coordinator 时序未改，§4.7 已声明）。
  - systemd oneshot 单元未设 `TimeoutStartSec`（默认 90s），重试链在 Linux 上可能被 SIGTERM
    打断（D5 之前 5×60s 已超出；D5 让首轮等待也计入）。状态停在 deferred/retrying，下一轮
    自然触发恢复，不丢数据；作为独立跟进项补单元超时。

### 4.9 批次 D · D2：Go 定价 Prepare 的失败短退避（2026-11-29）

- 问题：动态定价联网路径只有 Claude Code 与 Codex 两个来源（工具族 Prepare 不传 Endpoint）。
  成功路径由 24h 缓存文件天然同轮共享——首个 Prepare 写缓存，后续读到新鲜缓存不再联网；
  但**失败路径**不写缓存，于是同一轮第二个来源、以及当天随后的每轮同步（每次最多 100 页
  分页、单请求 20s 超时）都会重打失败的端点。
- 方案（Go only，`clients/go/internal/pricing/catalogue.go`）：刷新失败写
  `model-pricing-refresh.json`（`{version,endpointOrigin,failedAt}`，0600 原子写）；过期缓存的
  联网前先读它，同 origin 且 `failedAt` 在 10 分钟（`RefreshFailureBackoff`）内则直接落
  缓存/静态回退并打印 "refresh failed recently; not retrying for another …"；成功刷新删除标记
  （删除失败只报一行）。损坏标记、异 origin 标记、`elapsed < 0`（时钟回拨）一律视为无标记，
  即退回原行为。hook 模式离线，不读写标记。
- 为什么不在进程内缓存 Catalogue：成功路径已由缓存文件共享结果；失败路径两条 Prepare 顺序
  执行，第一条写标记后第二条即命中——文件标记同时覆盖"同轮共享"与"跨轮退避"，不需要再引入
  进程级全局状态（会与测试的同进程多 stateDir 相互干扰）。
- 有意分歧：TS collector 不实现该标记（按计划 D2 只列 Go；TS 退役在途）。共享的
  `model-pricing-cache.json` 不变，两端解析出的目录完全一致，只是中断期间的 "refresh failed"
  诊断行数不同；`docs/model-pricing.md` 已记录。
- 验证：新增 6 个用例（失败写标记并跳过下一次联网、窗口过后重试并清标记、成功清除既有标记、
  异 origin 忽略、损坏标记忽略并被覆写、hook 模式不写标记）；变异 5 项（跳过判断、写标记、
  成功清除、origin 比对、损坏容错）全部按预期变红；`go vet`、`GOOS=windows` build/vet、
  Go 全测试套件绿。
- 边界：标记只抑制"过期缓存的刷新"，新鲜缓存路径本就不联网；窗口期内端点恢复最多被推迟
  10 分钟（下一次自然触发即可刷新）；标记按 origin 区分，切换服务器不受旧标记影响。

### 4.10 D2 审查修复（2026-11-29，agent + codex 复核）

- codex 报 P2：退避窗口原从 `LoadCatalogue` 入口时刻起算，分页慢（单页 20s、最多 100 页）而失败晚于
  10 分钟时，标记一写入即过期。修复：失败时刻取真实墙钟（注入 `Now` 的测试仍用注入值），`failedAt`
  改纳秒精度（`RFC3339Nano`；RFC3339 布局解析接受小数秒，读侧不变）；新增"慢失败标记取自失败时刻"
  用例。
- agent 报 P3-1（测试缺口）：错误 version、未来时间戳（回拨）、"陈旧缓存 + 窗口内标记返回 cache 且
  零联网"三个 fail-open 守卫此前无测试；已各补用例并变异核验变红。
- 接受项（P3，不修）：窗口最后 0.5s 的诊断文案可能显示 "another 0s"（纯装饰）；失败路径会在 state
  dir 不存在时创建它并留下标记（权限正确、collector 正常路径本就会建目录）；标记只在成功刷新时删除
  （新鲜缓存/hook/无 endpoint 分支不回收，过期标记被忽略且无消费方依赖其不存在）；10 分钟抑制对
  "修好服务器后的手工 sync"最多推迟一个窗口，属设计取舍。
- 复核实测：agent 用 `-overlay` 探针（不落仓库）验证了 304 成功后清标记、恰好 10 分钟边界重试、
  错误 version/不可解析 instant/空 origin 忽略、同秒两次失败窗口语义不变；`TZ=Asia/Shanghai` 下
  时区无关；`GOOS=windows` vet/build 通过。变异新增 4 项（失败时刻、version、回拨、hasCached 分支）
  全部变红。

### 4.11 批次 D · D3：发布源检查缓存 6h（2026-11-29）

- 问题：binary 客户端的每次非 hook 同步（定时每天数轮 + 手动）都先跑 `tokenboard self-update`，
  其中除非 pin 了 tag，否则每次都走 `/releases/latest` 的 302 链——已是最新版本的机器也每 tick
  查一次发布源。
- 方案（Go only，`clients/go/internal/selfupdate/release_check_cache.go`）：把解析到的 tag 写入
  `stateDir/self-update-check.json`（`{version,repo,baseUrl,tag,checkedAt}`，0600 原子写），6 小时
  内且 `repo`+有效 base URL（去尾斜杠，空=github）一致时直接以缓存 tag 构造资产 URL（`Resolve`
  pin tag 时本就不联网），随后照常走等值/回退/下载分支；缓存只影响"解析 tag"这一步，不跳过下载
  与校验。解析成功才写缓存（失败不缓存）；cache 写失败只报一行、不影响更新；过期、损坏、异
  repo/base URL、未来 `checkedAt`（时钟回拨）一律视为无缓存落回联网，即原行为。pin tag 的调用
  既不读也不写缓存——缓存一次 pinned 选择会把下一次无 pin 的运行冻在那个一次性选择上。
- stateDir 取 `TOKENBOARD_STATE_DIR || TOKENBOARD_CONFIG_DIR || ~/.tokenboard`（镜像
  `state.ResolveDir`，与 self-update 锁同目录）。
- 验证：新增 5 个测试函数/9 个场景（窗口内命中缓存零联网、过期/未来/异 feed/异 repo/空 tag
  各回落联网、pin 绕过缓存、失败不缓存、损坏缓存回落）；变异 5 项（TTL、读缓存、pin 绕过、
  身份比对、写缓存）全部按预期变红；`go vet`、`GOOS=windows` build/vet、Go 全量测试绿。
- 边界：缓存只省"是否已到最新"的查询，新版本发布后最迟 6 小时被发现（定时同步的下一轮）；
  `dev` 未打戳构建不参与等值判断，行为与缓存前一致（仍会尝试下载）；skill 的首次安装
  （install-collector 解析一次 latest）不经此缓存。

### 4.12 批次 D · D3 审查修复（2026-11-29）

第一轮双轨审查（agent + codex）对 9d8c7473 报出 1 个 P2 与若干 P3，修复如下：

- **P2（codex）：解析成功即写缓存在下载/校验/验证失败时也被固定。** 原实现只要 `/releases/latest`
  解析出 tag 就立刻落盘，随后 tarball 下载、checksum、探针任何一步失败，下次运行仍会在 6h 窗口内
  命中那个 tag，于是被撤包（yanked）或损坏的发布会导致"每轮都失败、直到 TTL 过期"，而发布源其实
  早已前进。改为 **success-conditional 记录 + 失败失效**：`resolveAssets` 不再写缓存，只回报 tag
  是否来自缓存；`Run` 注册 deferred finalizer——pin 的调用不读写缓存；只有在"已是最新（no-op）"、
  "降级守卫"、"更新完成"三个收尾点（`finished = true`）且本轮是联网解析时才写缓存；任何未收尾的
  失败，若 tag 来自缓存则删除该条目（删除失败只报一行诊断）。来自缓存的成功收尾不刷新
  `checkedAt`，否则 TTL 会随每轮 no-op 无限滑动、新版本永远发现不了。缓存身份的解析收进
  `releaseCheck`（stateDir/repo/baseURL/now），lookup、record、drop 共用一份计算。
- **P3：stateDir 复制 `state.ResolveDir` 逻辑。** 改为直接委托 `state.ResolveDir(env, home)`
  （home 从 `os.UserHomeDir`，失败回落 `.tokenboard`，与 CLI 的 self-update 锁完全一致）。
- **P3：缓存临时文件在 `WriteFile` 失败时未清理。** 补 `os.Remove(tmp)`（rename 失败分支本已清理）。
- **P3：测试写真实 home。** `TestRunDoesNotDowngradeWhenTheFeedPointsBelowTheInstalledVersion` 的
  Env 缺 `TOKENBOARD_CONFIG_DIR`，加了缓存后会把 `~/.tokenboard/self-update-check.json` 写到真实
  主目录（实测已复现并删除该污染文件）；测试已改为 `t.TempDir()`。其余直接调 `Run` 的用例都在
  platform/repo 校验前返回或已带 CONFIG_DIR。
- **P3：失败诊断会顶掉 notify 的终端行。** `notify.mjs` 的 `expectedDiagnosticPrefixes` 新增
  `/^TokenBoard release check could not be (?:recorded|discarded) \(/`，并挂进既有
  "pre-collect warnings never own the terminal failure line" 用例。
- **新增测试**：缓存命中但安装失败（checksum 错）→ 条目被删、下一轮重新联网并成功记录；pin 不写
  缓存（既有条目逐字节不变、无条目时不产生）；降级守卫照常记录；TTL 精确边界（TTL-1ns 有效、
  正好 TTL 失效）；`effectiveReleaseBaseURL` 归一化；`releaseCheckStateDir` 的 STATE_DIR >
  CONFIG_DIR > home 优先级。本提交新增 6 个测试函数（文件累计 11 个）。
- 验证：变异 7 项全部 KILLED（记录写缓存、失败删除、TTL 边界、pin 分支、降级守卫 `finished`、
  ResolveDir 委托、base URL 归一化；`bash -O pipefail` 取退出码）；其中 stateDir 委托与 base URL
  归一化是**函数体级**变异（委托的回退路径与 CLI 的锁目录行为等价，归一化在函数体内可直接变异）；
  `go vet ./...`、`GOOS=windows go build/vet`、`go test ./internal/selfupdate/` 与
  `notify.test.mjs` 全绿。
- 顺带：删除 9d8c7473 在 `pruneBackups` 上留下的重复注释块（两段 doc comment 叠加）。

### 4.13 批次 D · D3 第二轮复核（2026-11-29）

两个只读 agent 复核 §4.12 增量，均报 0 P0/P1/P2 产品缺陷；测试缺口与表述问题修复如下：

- **P2（agent 共同）：两条核心不变量没有测试钉住。** ①「缓存命中的成功不刷新 `checkedAt`」——
  若回归成每轮 no-op 都续期，新版本将永远发现不了，而全部测试仍绿；②「联网解析成功但安装失败
  不写缓存」（原 P2 的另一半）——只有 drop 半边有测试。补：`TestLatestLookupIsCachedForSixHours`
  第二次运行后断言记录**逐字节不变**（`checkedAt` 未被刷新）；新增 `TestFailedInstallIsNotCached`
  （无预置缓存、checksum 错 → 记录文件不存在）。两者经变异（`case finished:` / `case !fromCache:`）
  均 KILLED。
- **P3：drop 后「重新联网」子断言是空转断言。** 原本 recovery run 换了 URL 不同的服务器，身份比对
  必然 miss，`lookups==1` 恒真；改为**同一 broken 服务器**再跑一轮并断言 lookup 计数 0→1，真正钉住
  条目已被删除；healthy 服务器只用于断言成功记录。
- **P3：base URL 归一化只测了函数体。** 补端到端用例 `TestTrailingSlashBaseURLHitsTheSameCacheEntry`：
  记录以无尾斜杠写入、运行以尾斜杠读取，必须缓存命中零联网（mutant「使用裸 envValue」KILLED）。
- **P3：`Input.Env` 的 nil 契约与 `state.ResolveDir` 不一致。** `ResolveDir(nil)` 会回落
  `os.Getenv`，使缓存目录读到进程环境而 base URL 不读——同一身份两半来自不同来源。`releaseCheckStateDir`
  对 nil env 显式替换为「全部为空」的解析器（`Input.Env` 注释同步说明），并用 `t.Setenv` 断言
  nil env 不读进程环境（mutant 已 KILLED）。唯一生产调用方 CLI 恒传非 nil env，行为不变。
- **P3：测试卫生。** 降级守卫测试的 `TOKENBOARD_CONFIG_DIR` 从「每次调用返回新 `t.TempDir()`」改为
  循环外固定变量（否则缓存目录与 bin 探测目录可能不一致）；`releaseCheckStateDir` 注释订正 home
  解析失败时实际落在相对 `.tokenboard/.tokenboard`（与 CLI 锁的同款怪癖，行为等价，仅措辞）。
- **P3：规范文档补齐。** `docs/specs/go-client-spec.md` 的 6h 缓存句补上「成功收尾才记录、缓存命中
  的失败删条目、成功不刷新时间戳」三条规则。
- 验证：新增 4 项变异全部 KILLED；`go test ./internal/selfupdate/`、`go vet`、
  `GOOS=windows go build/vet`、`notify.test.mjs` 全绿（文件累计 13 个测试函数）。
- 接受边界（R2 codex 复核 P3）：缓存命中后的失败由 `drop` 删除条目；若 `os.Remove` 本身失败
  （权限、文件被并发占用），只打一行 `could not be discarded` 诊断并保留条目，下一轮仍可命中该
  tag 直到 TTL 过期。删除与写入共用同一目录权限，写"已过期记录"的兜底也会同样失败；缓存本身
  只是优化，不为这条病理路径增加复杂度。

### 4.14 批次 D · D1：匿名成本限流迁 Workers Rate Limiting binding（2026-11-29）

- 问题：所有限流都读改写 D1 的 `api_rate_limits`。每次公开 GET（卡片、定价、排行榜、日报）即使
  被限流也要先做一次 SELECT（被拒请求每次付一次读）；公开流量峰值直接抬升 D1 rowsRead。
- 约束（官方文档核实）：Workers Rate Limiting binding 只支持 10/60 秒窗口；计数**按 Cloudflare
  location 近似**、最终一致；`limit({ key })` 只返回 `{ success }`，没有计数和 reset 时刻。
- 方案：`app/lib/rate-limit.ts` 新增 `enforceRequestRateLimit(env, …)` 并让**所有**路由改走它——
  它是策略到后端的唯一入口，决定了某个策略走边缘还是 D1，后续新增策略不需要在路由层做选择。
  只有 `edgeRateLimitedPolicyIds` 里的**匿名成本上限**走边缘：五个公开读策略，加上两个匿名
  IP 盾（`ingestIp` 300/60、`ingestCheckIp` 300/60）。binding 按 `(limit, window)` 映射
  （`RATE_LIMIT_120`/`RATE_LIMIT_300`，`wrangler.jsonc`、`wrangler.production.example.jsonc`
  与私有部署配置同步声明）；命中 binding 只做一次 edge 调用，拒绝即 429（`Retry-After` 取整
  窗口=60s，与采集端对裸 429 的默认一致）。键格式沿用 `rl:v1:<policy>:<kind>:<sha256(value)>`。
- 留在 D1 的策略与理由：`devicePair`/`pairingCode`/`modelPricingSyncInvalidIp`/
  `modelPricingSyncToken` 是 15 分钟窗口（binding 无法表达）；`ingest`/`ingestCheck` 的
  token 级上限与 `notificationsForm`（用户级 webhook 放大器）是**首道防滥用闸门**，不是成本闸门
  ——按 location 近似计数会把"每个上传 token 全局 120/60s"稀释成"每个 location 120/60s"，
  且可短期超限，所以它们保留 D1 的精确全局计数（这些端点低频，D1 成本可忽略；路由层经
  `enforceRequestRateLimit` 同入口，由策略 id 决定后端）。注意 `devicePair` 与
  `modelPricingSyncInvalidIp` 本身是**未鉴权**流量：它们留在 D1 精确计数，强度不低于改造前。
- 回落：binding 缺失（测试、旧配置部署、私有 CF 未更新）时回落到原 D1 计数，行为不变、绝不
  变成无上限。本地 `vite dev` 用 `app/lib/local-dev-adapter.ts` 的 node:sqlite 适配器构造 env，
  不提供任何 `RATE_LIMIT_*`，所以本地 dev 恒定走 D1 回落——与「未配置 binding」的生产部署行为
  一致，且 dev 的响应头/429 形状由同一个 `enforceRequestRateLimit` 产出（单测覆盖两条路径）。
  binding 调用抛错时不回落（公开读直接 5xx）：异常回落会把部署故障伪装成"多花一点 D1"，
  fail-closed 让问题可见。
- 语义变化（有意接受，针对匿名读与 IP 盾）：先前是全局精确计数；现在是**每 location、近似**
  计数。这些上限的目的是限制"单个 location 能把多少请求打进 D1"，边缘计数与成本模型更贴合；
  分布式滥用维度依赖 Cloudflare WAF/L7（本仓库不可验证），token/用户级写入上限因此不迁移。
- 守卫：单测从导出的 `edgeRateLimitedPolicyIds`/`edgeRateLimiterBindings` 推导期望，并**逐字钉住**
  边缘集合的 7 个 id（集合自身不能是期望的唯一来源，否则删 id 会静默回 D1）——每个边缘
  策略必须解析到其 (limit, window) 命名的 binding，非边缘策略即使 binding 存在也不得解析到；
  键必须是对 subject 值的 sha256；回落必须真的在 `api_rate_limits` 落一次计数（而不是
  "返回成功但不计数"）；并解析 `wrangler.jsonc`、生产模板与（本机存在时）私有部署配置，断言
  binding 集合、limit、period、`namespace_id` 唯一性与映射逐项一致。web 测试自 2026-11-30 起
  由 `.github/workflows/web.yml` 在 CI 跑；部署前还有第二道闸由
  `scripts/check-production-config.mjs` 再执行一遍
  （缺 binding、limit/period 漂移、多余 binding、重复 `namespace_id`、非法 namespace 都会让
  `pnpm run deploy` fail-fast）；策略→后端的映射只能由单测守护——部署检查看不到代码里的集合。
  注意运行时无法校验 binding 的 limit（binding 只暴露 `limit()`），所以 drift 防线只有这两道。
- 验证：web 全量 137 文件 1229 测试、`tsc --noEmit` 绿；变异（去掉回落、回落成假成功、忽略
  binding、映射指向错 binding、Retry-After 窗口、键 hash 错值、配置 limit 漂移、删除 binding）
  全部 KILLED。
- 线上实测（私人 CF `tokenboard-independent`，首轮版本 `ebbc2d7b`，四个 binding 的错误范围
  版本）：260 并发 GET `/api/v1/model-pricing` → 219×200 + 41×429，429 带 `retry-after: 60`
  与标准 `RATE_LIMITED` JSON；顺序 130 次（跨 60s 窗口）全 200，与"每 location 近似计数"
  一致（并行突发可暂超发后收敛，窗口滚动即重置）。40 次无效凭据 POST
  `/api/v1/model-pricing/sync` → 恰好 30×401 后 10×429（D1 精确的 15 分钟 invalid-IP shield）。
  审查收敛后的窄口径（两个 binding）部署与复测记录见 §4.15。
- 运维注意：`namespace_id` 在 Cloudflare 账户内唯一；同一账户部署第二份本仓库（staging 等）必须
  换 namespace id，否则同 key 的计数会在两份 Worker 间共享。陈旧的 gitignored 私有配置
  （如 `wrangler.production.private.jsonc`）没有 `ratelimits`，现在会在部署前检查处被拒绝
  ——这是有意的 fail-fast，补两行 binding 即可。合并到上游后、首次部署之前需要一个配置动作
  （给部署配置补上两个 binding），发布说明必须写明。
- 已知未覆盖：Chaosyn 生产未部署本侧，生产生效需上游发布流水线；`rowsRead` 曲线的下降幅度需
  D1 Observability 权限，本侧未观测。

### 4.15 批次 D · D1 审查修复（2026-11-29）

第一轮双轨复核（2 agent + codex）报 0 个 P0/P1、2 个 P2（同一根因的不同侧面），修复如下：

- **P2：写侧上限被一并迁到近似计数。** `ingest`/`ingestCheck` 的 token 上限与
  `notificationsForm` 是防滥用闸门而非成本闸门；按 location 近似会稀释成"每 colo × 多 colo"
  且可短时超限。改为只迁匿名成本上限（五个公开读 + 两个 IP 盾），上述三个回到 D1 精确计数；
  绑定集合同步收窄为 `RATE_LIMIT_120`/`RATE_LIMIT_300`（`RATE_LIMIT_60`/`RATE_LIMIT_240`
  删除，含本地私有部署配置）。全部 14 个路由模块与 `server.ts` 入口（含 15 分钟与写入策略）改走
  `enforceRequestRateLimit` 单一入口，由策略 id 选择后端——文档里的"唯一入口"因此成立。
- **P2：守卫没钉住关键属性。** ①配置守卫只断言"能解析到某个 binding"，映射指向错 binding
  （如 120 跑 300）仍绿 → 改为从导出的映射推导（期望 binding 名 = 映射值、配置 limit = 策略
  limit），并断言非边缘策略即使 binding 存在也不解析；②回落测试只断言返回值 → 改用真实 sqlite
  证据（回落后 `api_rate_limits` 行 count=1；非边缘写入策略连打 3 次第 3 次 429、binding 零
  调用），杀死"返回成功但不计数"的假回落；③键只钉形状 → 断言 key 恰为 subject 值的 sha256；
  ④配置读取用健壮 JSONC 剥离（行/块注释、字符串内斜杠）并以 `import.meta.url` 锚定，额外校验
  `namespace_id` 唯一。
- **P2/信息：CI 不会红。**（历史记录：当时 CI 不跑 web 测试；2026-11-30 起
  `.github/workflows/web.yml` 已覆盖。）把同一份期望集合加进
  `scripts/check-production-config.mjs`（部署前 fail-fast：缺 binding、limit/period 漂移、
  多余 binding、非法 namespace_id），并补两条 deploy-config 测试；文档措辞改为"本地测试 +
  部署前检查"。
- **P3：local dev 措辞**：`vite dev` 读带 `ratelimits` 的 `wrangler.jsonc`，miniflare 模拟
  binding，dev 不会回落；**P3：「带鉴权」措辞**：`devicePair`/`modelPricingSyncInvalidIp` 是
  未鉴权流量（已在上文更正）；**P3：`remaining: 0`**：binding 不报告计数，成功分支的
  `remaining` 恒 0，当前无消费方，保留注释说明；**P3：`null` binding 形状**：`candidate != null`
  守卫，形状不对一律回落 D1。
- 验证：新增/收紧的单测 + 部署前检查的测试全绿（web 137 文件 1233 测试、`tsc --noEmit`）；
  变异 9 项全部 KILLED（含"回落成假成功"与"映射指向错 binding"）。
- 窄口径线上复测（私人 CF `tokenboard-independent`，版本
  `2085153f-2457-414c-bc63-37cacb348681`，部署日志只有 `RATE_LIMIT_120`/`RATE_LIMIT_300`
  两个 binding）：200 并发 GET `/api/v1/model-pricing` → 196×200 + 4×429（同一窗口内早期
  并行突发叠加，仍与"近似计数"语义一致），429 带 `retry-after: 60` 与标准 `RATE_LIMITED`
  JSON；34 次无效凭据 POST `/api/v1/model-pricing/sync` → 恰好 30×401 后 4×429（D1 精确的
  15 分钟 invalid-IP shield 不受改造影响）；`/api/v1/health` 200。token 级 ingest 写入上限
  没有指向 431695 的有效上传凭据，线上未直接触发——其代码路径与改造前逐字相同（D1 精确计数），
  由既有单测覆盖。

### 4.16 批次 D · 整合复核与收尾（2026-11-29 起，修复提交落于 11-30 CST）

四项各自收敛后再做一轮整合级复核（2 agent + codex，范围 `cd2a2756~1..HEAD`，15 提交/74 文件），
聚焦跨项交互与混版本时序：**agent 侧 0 个 P0/P1/P2**；codex 报 1 P2（已证伪并回滚其加固，见下）
与 1 P3（Go 小数秒，已修）。已核实：新客户端+旧服务端、旧客户端+新服务端、
新代码+旧配置（回落 D1）、旧代码+新配置四种组合都不丢数据、不放大重试；D3 缓存身份含
repo/baseURL/TTL、pin 不读写、回滚往返不会错误 pin；D2 标记不被 TS 读取且新鲜缓存分支在其之前，
共存期只有 ≤10 分钟的一轮新鲜度分叉；D5 的 TS/Go 写与 skill 读在字段、取更晚、1 天上限、时间
格式上逐项一致，正常路径被 `collector-run.lock` 序列化。修复的 P3：

- **D5 诊断行占用 notify 终端行**：`TokenBoard upload: server asked for a retry no earlier than `
  与 `TokenBoard upload deferral could not be (recorded|cleared): ` 加入
  `expectedDiagnosticPrefixes` 并挂进既有 noise 用例（与 D3 同类诊断一致）。
- **绑定缺失时回落完全静默**：`/api/v1/health` 增加 `rateLimitEdge` 布尔字段
  （`edgeRateLimitersConfigured`），让绕过 `deploy.mjs` 的部署能被外部区分出「边缘路径未生效」；
  不改变现有字段。
- **D2 文档措辞**：`docs/model-pricing.md` 把「故障期目录一致」改为「持续故障期间一致；窗口内
  恢复时 Go 侧最多滞后一个窗口（TS 会先取到）」。
- **deferral 读-改-写无锁契约**：TS 与 Go 两份实现的文件头注释写明「调用方必须持
  collector-run 锁」，把当前事实固化为契约。
- **第二份部署的 namespace**：生产配置模板注释写明 `namespace_id` 账户内唯一且跨 Worker 共享，
  同账户第二份部署必须换 id；设计文档 §4.14 运维注意亦注明，并补充「合并→首次部署之间需给
  上游部署配置补绑定的配置动作，发布说明应写明」。
- 其余 P3 记录为已接受边界：D1 边缘 429 触发 D2 的 10 分钟退避（缓存回落正确、单机基本不可达）、
  同 stateDir 多 feed 下缓存抖动退化为每轮联网、Go deferral 加载器对单条坏类型整文件丢弃（仅手改
  可达、方向 fail-safe）、>5 分钟长 floor 交下一次自然触发（TokenBoard 自身窗口 ≤60s）。
- **残留 floor 场景（codex 复核 P2，已证伪并回滚加固）**：复核报告称旧客户端成功上传后
  不清新版写入的 `upload-deferral.json`，调度链会在每次自然触发时提前 `deferred` exit 0，
  最长 24h 跳过整轮。核查 `sync.mjs:242-262,280`：调度链仅在**直连尝试已经返回瞬时失败 75
  或锁超时之后**才进入，每个自然触发都会先无条件尝试一次；残留 floor 只能抑制链路内重试，
  不违背文档承诺。曾短暂加入「exit 0 后由调度链清除 floor」的加固，终审发现三处更重的反例
  （`cli.ts:210-215` 的 upload pause 不上传也返回 0；`all` 成功清全会越过 collector 自身
  只清调用源的语义；读改写无锁会吞掉 hook 并发写入的新 floor），已全部回滚。复核还查出
  两个支持回滚的事实：`cd2a2756` 的同一提交里就同时引入了写 floor 与成功后自清，从未发布过
  「会写但不自清」的客户端，混合升级场景没有对应的发布版；且 pause 期间 collector 不上传也
  返回 0，链删掉 floor 会让仍在限流的源下一轮直连重试。结论为「有意不改」：保留 collector
  成功后自清、调度链只读 floor 的现有协议。
- **Go 写入截断小数秒（codex 复核 P3）**：`RecordDeferral` 用 `time.RFC3339` 写
  （`deferral.go`），而 TS 写毫秒 ISO 字符串、skill 按写入值判断到期，Go 写的 floor 会提前
  近 1 秒解除。改为 `time.RFC3339Nano`（与 `pausedUntil` 一致），补子秒精度往返测试。

### 4.17 批次 D 收尾后的私人 CF 部署验收（2026-11-30）

最终 tip 部署私人 CF（`tokenboard-independent` / tokenboard.431695.xyz，Version ID `0481927f`），
acceptance 结果：

- `/api/v1/health` 返回 `{"ok":true,"version":"0.1.1","rateLimitEdge":true}`——新增字段在真实部署
  为 true，两个 binding 均被识别。
- 边缘限流真实验证：串行 ~1.2 次/秒的探测永远不触发（60s 内不到 120 次），曾被误判为「限流没
  生效」；改用并发突发后契约成立——`/api/public/<slug>.json` 600 并发 → 530×404 + 70×429；
  `/api/public/model-pricing?cursor=…` 600 并发 → 549×400（cursor 非法）+ 51×429，429 响应带
  `Retry-After: 60`。
- binding 语义与文档一致：按 location、近似、后台同步；600 并发期间大部分请求漏过、约 12%
  被拒，属设计写明的「按 location 近似」接受边界，不是缺陷。
- `api_rate_limits` 中 `%public%` 行数为 0：公开读走边缘 binding，未回落 D1 计数，D1 写配额
  未被动用。
- 验收口径同前：私人 CF 只验代码，生产 chaosyn 生效仍待上游发布流水线。

- 验证：`go test ./internal/{upload,pricing,selfupdate}`、`node --test
skills/tokenboard/scripts/{upload-deferral,scheduled-retry,notify,sync}.test.mjs`、`vitest
app/lib/rate-limit.test.ts` 与 health 路由测试全绿；推送后 fork CI 重跑通过。
