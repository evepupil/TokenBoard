# Changelog

本仓库的 release（`v*` tag）发布 Go 客户端（6 平台 tarball）与 checksums；
`tokenboard_skills.tar.gz` 自 v0.5.0 起随 release 发布；Web/API 经 `pnpm run deploy` 独立部署，不在此列。skill 脚本随仓库主干
分发、binary 安装经 `tokenboard self-update` 从 release 资产更新，两者按同一版本号记录。v0.1.0/v0.2.0 发布在 fork 通道
（`MisonL/TokenBoard`），v0.3.0 起发布在上游 `evepupil/TokenBoard`。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[SemVer](https://semver.org/lang/zh-CN/)。项目仍在 0.x：API 与本地状态格式可能随
MINOR 版本变化，不兼容变化会在条目里写明。版本一律写作 `vX.Y.Z`（tag）与 `X.Y.Z`
（代码内），不使用截短写法。

## [Unreleased]

### Changed

- **客户端把定价目录的刷新挪到采集锁之外**（Go 客户端面，随下一个客户端 release 发布）：`tokenboard sync` / `preview` 现在在拿 `collector-run.lock` 之前先跑一次 `pricing.Prepare` 的 prewarm（与四个定价 provider 同形的 `PrepareInput`），锁内 provider 的 Prepare 命中进程内 memo，不再在持锁期间翻页。此前一次过期的目录刷新要在锁内翻 11 页（实测 ~25s，遇游标失效重启可达 ~50s），而 `withRunLock` 只等 35s——hook 撞上就拿不到锁。prewarm 只对会在 Collect 里调 `pricing.Prepare` 的来源生效（claude-code、codex、deepseek-harness、ccusage 工具 12 源），其余来源（grok-build、pi、opencode、antigravity 三端）行为不变。prewarm 的结果与错误被丢弃（不改退出码）；配置了 endpoint 时它会把定价的 stderr 叙述在锁前输出（`prepared ccusage config` 一行会多出现一次），锁内 provider 的 Prepare 仍按原路径报告或回退。（PR #128）

## [0.11.0] - 2026-12-31

> 版本面：本节收录 `#108`–`#124` 中改变用户可见结果的条目（纯测试与仓库卫生的 `#106`、`#110`、`#111` 不列）。
> 本节的 Web/API 面条目（按 **PR** 认定：`#108` / `#114` / `#118`，不按条目上有没有写 `serverVersion` 认定——
> `#114` 与 `#118` 的条目就没写那个标记）都已随**报告 0.7.0 的那批部署**上线：`#114` 与 `#118` 改了
> `apps/web` 的用户可见行为却没有各自 bump 版本面，本版的 `serverVersion` 0.7.1 是对这两次的**补账**，
> 不代表 0.7.1 引入了新的服务端面（发版前实测线上 `/api/public/version` 仍为 `serverVersion 0.7.0` /
> `clientVersion 0.10.0`）。客户端条目的发布载体是 `v0.11.0` release（Go 二进制 + skill 资产）。

### Added

- **`/api/v1/health` 从此报告模型定价同步的健康度（`serverVersion` 0.7.0；Web/API 面，随 Worker 部署生效、不随 release 发布）。** 新增 `modelPricing` 字段：`{ enabled, status, lastSuccessAt, modelCount, hoursSinceSuccess }`。此前一次同步挂掉只留下 cron 路径里一条 `console.error` 和一个没人读的 `status` 列。告警判据取 `enabled && (hoursSinceSuccess === null || hoursSinceSuccess > 48)`：`enabled` 让故意关掉同步的部署不被误报成故障；`null` 分支覆盖「从没成功过」「库读不到」「时间戳在未来（时钟不可信，负年龄永远不大于阈值）」三类——只比阈值恰好会让这三类永不告警。诊断读与同文件的 schema 探针同口径容错：库读不到就报 `unknown` 并返回 200，健康检查不会因此变成 500；每次请求多一次单行索引读，与探针同量级、同受 `health-read` 限流。库里存的失败原文（含上游 URL 与响应片段）**不会**出现在响应里，这端点是匿名的；代价是被闸拒绝与上游故障在 health 上同形（都是 `failed` + 老的 `lastSuccessAt`），要区分只能读 `model_pricing_sync_state.last_error` 或 Worker 日志。**这是可轮询的面，不是推送的告警**：本仓库没有任何同步故障的推送渠道（目录塌方与零价翻转都只到 `console.error`，webhook 是日报渠道），所以它把「停摆」变成问得出，而不是自动被发现。口径见 `docs/model-pricing.md` 的「Noticing that the sync stopped」。（PR #108）
- **定价目录同步新增下行（骤缩）闸**：上游回一份合法但大幅缩水的目录时同步予以拒绝（不是「成功并把基线改小」），拒绝消息带第三个判别位 `gate=shrink`，与既有的 `gate=relative|absolute`、`forced=yes|no` 并列。此前只有上行闸：一次骤缩会被当成同步成功、把基线冻在低值，之后要按天自愈约 50 天才能长回来（按 10,431 → 500 这个形状推算——500 取自下行闸的坍缩用例载荷，不是实测到的上游目录大小），而 `hoursSinceSuccess` 随之归零，让上一条那套「停摆 48 小时」告警永不触发。`force` 像跳过相对增长余量一样跳过这道地板——两者都是对日常波动的猜测，不像绝对上限那样是兼容性限制。（PR #114）
- **目录价压住内置语料价时打一行 stderr 诊断**：客户端在「目录判 $0、内置语料却有正价」这种组合上播一行可见性诊断，**不改计费语义**——这类键今天谁赢仍是现行口径，「$0 与内置正价谁该赢」是待拍板的产品决策，登记在 `docs/reviews/CATALOGUE-LOCK-AND-COLLECTION-REVIEW-2026-12-30.md` 的发版后待办。（PR #115）
- **定时同步会如实报出本轮未采完的来源**：状态文件带上 `degradedSources`（`partialSources` 不是这条带的，它是本版本另一条新增，见本节下面的 #120），`tokenboard status` 据此派生出 `complete: false` 与一行 notice。**`status` 字段本身没变**——退出码 0 的轮次仍记 `success`（`sync.mjs` 的 `recordState(exitCode === 0 ? 'success' : 'failed', …)`），未采完由这些旁挂字段表达，读的人要判的是 `complete === false` 而不是 `status`；输出保持脱敏（只有来源名与原因类别，不含路径与 stderr 原文）。（PR #116）
- **剪枝信号不再只落在 stderr 里**：有条目被跳过时客户端播一行机器可解析的 `Partial <source> source: scan gap (…)`，`tokenboard status` 与定时状态文件按来源报出**被剪掉的条目数与原因类别**（`partialSources`）；本 skill 认不出的行**只累加条数**进 `partialOther`、绝不明文回显；`complete: false` 现在同时看「降级」与「剪枝」两张表——此前一整片子树没读仍能被报成采完。夜采是否算「覆盖」同样把剪枝算进去（剪掉的正是 hook 还欠的历史），而资源饥饿的让步计时**有意不看**剪枝，否则天天被剪枝的机器会每个放行间隔起一次多 GB 扫描。这条行式是 Go 渲染与 skill 解析之间的跨语言约定、两侧没有共享代码，所以两侧各自单看曾经**完全无声**；现在由两份守卫钉住：Go 侧改词/加空格/挪括号会让 `clients/go/internal/fixtures` 的 `TestPartialLineGoldenMatchesFile` 比着冻结金样本变红，skill 侧改坏解析器会让 `sync.test.mjs` 的 `a partial line whose shell survives but whose shape moved is counted, not lost` 变红（该表现列 8 种形状改法，逐条断言计入 `partialOther` 而不是被丢弃；#121 另补「带括号的不相关行」夹具，让守卫对误路由形状的漂移也有牙）。**v0.11.0 是首个会播该行的客户端 release**（此前没有任何已发布 tag 带过它），`README.md`、`skills/tokenboard/SKILL.md`、`scheduled-coverage.mjs` 与 `status.mjs` 四处写的就是这个边界。（PR #120，守卫 PR #121）
- **工具源三条静默剪枝现在播同一条 `Partial` 行**：`adapters/tools/discover.go` 的深度超限、被拒的 `os.ReadDir`、以及「先按名升序再截断」导致日期命名目录丢掉最新那批，过去全部静默，现在各自记一次剪枝事件并播行。**上限数值（16 / 100_000）、上传协议与服务端 upsert 均未动**；服务端仍缺工具源的单调守卫，那条与其余未决项一起登记在 `docs/specs/go-client-spec.md` §3 第 5 条。（PR #122）
- **资源压力闸门把硬信号与软信号分开**：内存/交换/IO 超标一律延后采集；只有负载（软信号）超标时，若本机已连续 48 小时没有任何一轮采集完成，则让步放行一次扫描，并按 30 分钟间隔限量（`defaultStarvationAttemptGapMs`，即频率上限 48 次/天）。此前满载机器会在 **hook 路径**上**永久采不到**（这道资源闸只挂在 hook 路径——`resource-pressure.mjs` 自述「the scheduled sync never passes through it」——定时同步不经它，因此不是整机采不到；下面的 1,024 条也是协调器自己的运行记录环）：本机 2026-12-21~12-30 的 1,024 条运行记录里只有 31 次成功，`resource-pressure` 挡掉 381 次、`lock-timeout` 367 次，且 2026-12-27 起成功数为 0。探针取不到硬证据时只取消让步资格，不把它当成「只剩软信号」而放行。（PR #119）
- **资源压力的旋钮面补齐**：`TOKENBOARD_RESOURCE_*` 现在有 7 个环境变量（`README.md` 的旋钮表同批更新）——开关 `..._GUARD`、四个阈值 `..._MEMORY_FREE_MIN_PERCENT` / `..._SWAP_USED_MAX_PERCENT` / `..._IO_AVG10_MAX` / 本版新增的 `..._LOAD_PER_CPU_MAX`、陈旧窗口 `..._STALE_AFTER_MS` 与让步间隔 `..._WAIVER_GAP_MS`（后两个随本版新增；此前负载阈值是唯一没有覆盖入口的判据）。另有让步节流记录 `starvation-attempt.json`。跳过原因集合收敛为单一来源 `skip-reasons.mjs`，`tokenboard status` 把未知原因归入 `other` 并计数，不再静默丢分类。这些旋钮有意保持 env-only（不走 config.json），理由登记在 `docs/reviews/CATALOGUE-LOCK-AND-COLLECTION-REVIEW-2026-12-30.md` 的发版后待办。（PR #119）

### Changed

- **采集端「读不到东西怎么办」的说法与代码对齐（客户端与 skill 文档面；代码行为不变，文档契约变了）。** `README.md` 原先把工具族的读取异常一概写成「会明确报错而非静默丢数据」，而实际处置按**被拒的目录列举**分叉成三种：记剪枝事件、该轮照常成功并播一行 `Partial <source> source: scan gap (…)`（`sessionscan` 与 `adapters/tools/discover.go`）；让该源失败（`sessionwalk`、Antigravity 三端、`openclaw` 自有的 walk、DeepSeek Harness）；读不到就当不存在（claude 的转录树递归、codex 的会话树遍历、copilot 的 session-state 根、`openclaw` 的 agents 根）。本版把这三层写进面向使用者的文档与相关代码注释（`skills/tokenboard/SKILL.md` 原先没有「会明确报错」这类表述，本版只给它加了下面的版本前提），其中一处是**修正写反的说法**：README 曾把「单个文件读不到只留一行 stderr」写成普适规则，而 claude-code 的一个坏转录文件会让整源失败并计入 `degradedSources`；`README.md` 的「定时轮次的采集完整性」条目、`skills/tokenboard/SKILL.md` 的 `status` 输出说明、`scheduled-coverage.mjs` 的覆盖判定与 `status.mjs` 里 `complete` 的定义处，都补上了同一个版本前提——`partialSources: []` 等于「这一轮被看着扫完且没剪枝」，只在客户端会播那行的版本上成立。客户端与 skill 的行为、stderr 行式、状态文件格式和上传协议均未改动，改的是说明与注释；逐处归属、未决项与两处 walker 之间的不对称登记见 `docs/specs/go-client-spec.md` §3 第 5 条（PR #124）。
- **日报卡的 token 口径统一**（Web/API 面，随 Worker 部署生效）：来源行的主数字与头部「总消耗」同口径（**含缓存读**），次行标注统一成仓内既有词 **`不含缓存读`**，四个渠道（企业微信 / 钉钉 / 飞书 / 纯文本）一并改；新增「三条来源之和 == 总消耗」的断言，并加一条守卫禁止再出现自造的 `去缓存读`（`apps/web/app/features/notifications/adapters.test.ts` 的 `forbiddenMeasureName`）。此前头部用含缓存读、来源行用去缓存读，同屏都标「token」，而三条来源之和恰等于头部的去缓存读数——用户拿它对照账单会以为差了一个量级。边界：这条守卫只管中文口径；公开卡片 SVG 的英文简注 `Fresh <数字>`（`public-card/svg.ts` 里 `metricSubCaption` 的两个分支）本版**有意不动**——同卡的 `Fresh Input 42%` 是另一个度量（百分比，与那行简注不同族），保留 `Fresh <数字>` 的理由是 `metricSubCaption` 走固定字号与列宽、全仓唯一的 `fitBigNumberSize` 只作用在大数字上，改它需要在真实渲染里核文本宽度与截断；已登记为后续小项。（PR #118）
- **目录塌缩告警改为如实描述未定价下界**（Web/API 面）：`server.ts` 里那两句原本写「collectors will bill the removed models at $0」，而自 2026-12-20 起协议不是这样——无价的行按 `unpriced: true` 入账、已定价部分照常累计、`costUsd` 是下界而不是免费价，落地页也写着「不把占位零当免费价」。危害是运维判断：「金额归零」读起来像合计故障、会诱导入库路径回滚，实际发生的是显示的费用变成下界、该修的是目录。注释同时补上「存量行不会被重算」。（PR #118）
- **ccusage 工具类来源（amp、droid、codebuff、hermes、goose、kilo、copilot、gemini-cli、kimi、qwen、openclaw、zcode）现在与 claude-code/codex 一样按 endpoint 刷新动态定价目录**。**这会改写这批来源部分历史行的 `costUsd`**（`snapshotHash` 含 `costUsd`，服务端 `ON CONFLICT … DO UPDATE` 覆盖）。这条覆盖是 AGENTS.md「动态定价只作用于新采集」条目里**已声明为有意接受**的语义，不是本波新引入的机制；本波只是把该语义扩展到 ccusage 工具类来源。刷新与翻页重启由 `clients/go/internal/collect/providers/ccusagetool/catalogue_refresh_test.go` 与 `clients/go/internal/pricing/pagination_restart_test.go` 钉住。（PR #115）
- **定价目录文档与注释更正两处不实断言**：`must-revalidate` 不等于「永不陈旧」（复测仍见边缘 `cf-cache-status: HIT`，被穿过的是头值、不是新鲜度约束），以及「目录超 100,000 会让每个用户的上传路径失败」（实际是降级为缓存/静态目录并打诊断，不阻断上传）。（PR #114）

### Fixed

- **模型定价目录同步不再被条目上限卡死，停在 2026-12-19/20 的目录恢复更新（`serverVersion` 0.7.0；Web/API 面，随 Worker 部署生效、不随 release 发布）。** 数字按来源分开（两个部署不是同一份事实）：私人部署的 `model_pricing_sync_state` 读到 `status=failed`、`last_success_at=2026-12-19T23:30:54Z`、`model_count=9,904`、`last_error` 以 `refusing more than 10000` 结尾，截至 2026-12-29T00:00Z 冻结约 9.0 天；公共 Worker `tokenboard.chaosyn.com` 翻页实测 9,909 行、最新 `fetchedAt=2026-12-20T06:00:02Z`，同刻冻结约 8.7 天。同步最后一次成功之后就没人成功过：上游被接受的条目越过写死已久的 10,000 条上限（2026-12-29 实测 10,431 条），期间每一次同步都在写库前被拒——看板价格停在那一天的快照，其间发布的模型采集端查不到价、只能按「未定价」下界显示，费用合计因此偏低（越过 10,000 的确切日期从哪一侧都不可考，能确证的只有最后成功时刻与当前条数）。修复分三层：绝对上限改为 **20,000**——分母必须用字节闸自己计的那个数：16 MiB 是对**整份载荷**（provider 元数据、JSON 语法、452 条未被接受的条目）收费，而条目闸只数被接受的条目，实测 7,524,100 B / 10,431 条 = **721.32 B/条**（12-29 同期对），12-30 另一对同期读数为 7,530,821 B / 10,436 条 = **721.62 B/条**，所以 16 MiB 按这两对读数只装得下约 **23,249–23,259** 条；取 20,000 后，只要平均密度不超过约 `16 MiB / 20,000 = 839 B/条`（精确 838.86，密度取整 839 时字节闸会在约 19,997 条先响；余量按两对读数分别算：对 721.32 为 16.3%，对 721.62 为 16.25%）条目闸就先于字节闸响应，并给出可行动的拒绝消息，而不是 `Model pricing source response exceeds 16777216 bytes`（运维可 grep 前缀 `response exceeds`；该句由 `apps/web/app/features/model-pricing/source.ts` 的 `readBoundedBody` 构造，`source.test.ts` 的 `keeps the size-limit diagnostic when cancelling an oversized response fails` 断言该前缀）；**这条保证有失效条件**：密度一旦涨过约 839 B，字节闸会先响，那时同样是「两个闸一起重估」，文档不再写成无条件。这次反复也记下来免得重犯：`80,000` 在任何真实密度下都到不了；`24,000` 同样到不了，因为它的推导错把「单条 model JSON 的中位数 654 B」当成了「每被接受条目的载荷字节数」，而 24,000 大于两读数（23,249–23,259）；`20,000` 是第一个用正确分母算出来的值。次级说明保留：仍远低于 Go 客户端 100,000 条分页硬顶与 200,000 行 diff 硬顶。在此之下按**上一次成功接受的条目数**做增长闸，允许值 = `min(20,000, 基线 + max(5,000, 每天 200 × 停更天数))`，基线读自 `model_pricing_sync_state.model_count`（该列只在成功路径写）。按天数而不是固定倍率放宽是要点：拒绝不会推进基线，固定倍率会拿同一份旧基线天天重比、永远拒。但这条自愈性质**依赖夹取前提**：基线到 15,000（= 20,000 − 5,000）后按天放宽即被上限夹平、退回平顶闸。注意这条前提**不是**「字节闸挡住了 15,000」——15,000 小于区间下界 23,249，字节闸根本不构成到不了的理由；真实情况是越过本上限后拒绝权**移交**给字节闸，故障形状换个闸出现而不是消失，所以结论是程序性的：任何抬 16 MiB、或看到平均密度超过 839 B 的人，必须同时重估本上限与 floor/日增。`POST /api/v1/model-pricing/sync` 的 `force` 从此跳过相对闸、但**绝不**跳过绝对上限——否则本版修的就只剩「改常量发版」这一条出路。状态行读失败（例如 `model_count` 被写坏）改为记一条点名是哪个字段的可定位日志、按无基线走绝对上限、本轮照常发布：`model_count` 只有成功路径能重写，让同步失败等于永久卡死，下一次成功即自愈。拒绝消息带上四个数（返回条数、基线条数、上次成功时间、本次上限），外加 `gate=relative|absolute` 与 `forced=yes|no` 两个机读判别位——`gate` 按**本次真正生效的上限**分类，不按「有没有基线」分类：相对余量被绝对上限夹平（基线 ≥ 15,000）与 `claimModelPricingSync` 给从未成功的部署插入的 `model_count = 0` 引导行，这两种可达情形实际都是绝对上限在挡（`force` 也跨不过），按旧分类会报成 `gate=relative`，把运维指向 floor/日增这类改了也无效的旋钮——夹平情形该动的是上限本身，引导行则按「没有可比较的基线」报告（口径见 `docs/model-pricing.md`）。旧文案「this is not a forced sync」本身含 "forced"，导致断言在两条分支上都能通过。日增按窗口给（2026-12 单月约 55-64 条/天；2026-08-17→12-29 长序列约 32 条/天，算式 `(10,431 − 6,198) / 134 天 = 31.59`，含端点按 135 天为 31.36，两种口径都写约 32），别当常数。恢复验收口径（可重跑，命令见 `docs/model-pricing.md` 的「Checking whether a sync has recovered」）：翻公开 `/api/public/model-pricing` 到响应不再带 `nextCursor`，与上游被接受键集求差，报两个数——**缺键数**是 gross 口径（上游有、服务侧缺的键；注意它不等于总量相减，因为服务侧还留着上游已不发布的陈旧键，10,431 − 9,909 = 522 就不是缺键数），以及**任何 provider 下都无价的模型名数**。2026-12-29 实测：公共 Worker 647 键 / 231 名，私人部署 652 键 / 233 名（两侧最后成功时刻不同，数字别混用），部署后应趋零。推导与出处见 `docs/model-pricing.md` 的「Sync size guards」；顺带修正 `repository.ts` 与文档里把批量拆分阈值算成 ~4,657 条、并称其「占目录一半以上」的说法（实际 4,705 条，占 10,431 的 45%）。（PR #108）
- **负载高的机器上，凭据写入不再被一次慢过超时的进程身份探针判成「锁被别人占着」（skill 面）。** skill 的凭据锁（配置目录下的 `device-link.json.lock`）在回收陈旧锁时要判断持锁进程是否还活着：崩溃进程的 pid 可能被复用，所以锁记录带了自己的启动身份，恢复时原本要**再探一次**身份。对自己那次重探纯属多余——身份在等待时钟开始之前就已经算好、写进了自己那条记录，并按 `pid:platform:nodeVersion` 缓存（`process-liveness.mjs`）。现在照 coordinator 锁已有的同 pid 短路补上（`coordinator-lock.mjs:407-411`），身份已知的情况下恢复路径对自己的 pid 不再 spawn 进程（冷缓存且首次探测非 `known` 时仍会走一次兜底探针，属已知残留、已登记后续项）；同时把等待预算从 2 秒提到 6 秒：合同内一次恢复迭代最坏要付「两次身份探针 + 一次瞬时存活探针」（自 pid 冷缓存会连着兜底再探一次；存活探针在受支持运行时是瞬时 `kill(0)`），而单次身份探针在 Windows 上就是 PowerShell 启动，慢机器上会真的用满它那 2 秒——旧预算下第一次探针就把整个等待吃光，循环一次重试都来不及做。修的是同一个形状：Windows CI runner 上 `credentials-lock.test.mjs` 的 pid 复用用例会随机报 `Timed out waiting for TokenBoard credentials lock`，可表现为设备配对、token 轮换与写配置失败（依据是调用链推演——当时 `config.mjs`、`device-link.mjs`、`rotate-token.mjs`、`setup.mjs` 四个写入点都经这把锁且错误不被吞（本版的 #112 又让 `uninstall` 的删除段也进这把锁，现为五个）；树内没有这三项症状的真机观测记录）。判活不确定时仍然保留锁、宁可这一轮超时，不抢（实测把 unknown 当成持有者已死会破坏互斥）。**代价**：确实有别的进程持锁时，等待预算约 6 秒（单次在途探针可使实际等待超出——循环只在迭代开始时查时钟，预算门控的是重试次数而非硬墙钟上限）。状态文件格式与上传协议不变，无需迁移。（PR #109）
- **hook 采集不再因扫描深度/条目上限被用户目录里的深层副本整个来源报废**：`sessionwalk` 原本在撞上天花板时让**整个来源失败**，而同仓 `sessionscan` 是「跳过 + 上报」，两处 walker 语义相反。本机实测 claude-code 的 hook 采集自 2026-12-28T16:21Z 起 43 次失败、仅 1 次成功，Claude Code 的日内数据一条没上传。超限子树改为跳过并打响亮诊断（按来源聚合的 `partialSources` 见本节 Added），且剪枝不会让 cursor 过度确认——障碍「出现后清除」的周期若与 warm 判定错开，会把从未读过的会话推过水位。（PR #117）
- **定价目录翻页在中间页换代（HTTP 400/503）时从第 0 页重启一次**，不再整轮失败并写 backoff——一次上游换代会让这一轮白烧掉退避窗口。（PR #115）
- **进程内 memoize 定价 Prepare**：一次 `--source all` 原本要准备 15 次动态定价配置（claude 1 + codex 1 + DSH 1 + 工具源 12），每次都重读缓存文件、重新归一约 9,909 行、重建合并配置；现在同一次 sync 只准备一次（memo 键覆盖结果依赖的全部输入，失效路径另有测试钉住）。写盘失败的降级视图**不进** memo——否则状态目录长期不可写的机器会把「每轮一次全目录翻页」变成「每个来源一次」，直压 endpoint 的 IP 限流。（PR #115）
- **凭据锁族的口径收口**（`#112` 的行为级修复共 **13 项**，下面先列其中四条，第五项即后文的「锁的释放改为只按内容判定」，全清单见 `a2cc8d98` 的提交信息）：`uninstall` 的删除段进同一把锁（此前可以在别的写者持锁时删配置，留下「报告说删净了、但又能看到文件」的形状）；补 own-pid 回收规则（pid 被别的进程复用时不再死等到超时）；config 与 device-link 的 rename 装进有界重试；reconnect 写回改为锁内重读合并。「CI 红、本地绿」的根因经四轮复评确认为：ext4 会把重建后的文件给成**与被删记录相同的 dev/ino**，于是按 dev/ino 区分「我们的锁没了」与「我们的文件被就地改写」这个区别根本不存在——**观测在 ubuntu CI runner 上**，而这个现象在 APFS 上看不见（`credentials-lock.mjs` 里 `withCredentialsLock` 上方的注释原文即「invisible on APFS」），所以本地那三次跑都是绿的；处置是**改实现**：锁的释放改为只按内容判定（unlink 一律要求本租约的 pid+token 相符）。同波在 Windows CI 上红的另外两条是另一件事——夹具用 POSIX 字面量路径键当映射键，而实现按平台 `join` 推导存储路径，只改夹具、无实现变更。（PR #112）
- **hook 热路径不再每个事件重复起进程身份探针**：身份缓存 TTL 从 1 秒提到 15 秒（`hooks.mjs` 的 `processIdentityCacheTtlMs`），Windows 上自进程走 kill-0 短路；自更新 / 解压 / 版本探测等子进程全部加上时限与 SIGKILL；trailing lock 的「先建后写」窗口加栅栏。（PR #113）
- **服务端拒绝 `modelId` 为 `.` / `..` 以及含 U+2028 / U+2029 的键**：此前服务端比客户端宽，这样的键一旦进目录，会让客户端**整页**解码失败（不只是那一行），采集端因此长期停在「目录降级 + 退避」的形状里。（PR #114）
- **排行榜缓存不再按访问者分叉**：排名谓词原先把访问者的 `user_id` 绑进语句，于是每个登录访问者在 30 秒窗口内各自触发一次全窗聚合——对多用户平台是 O(viewers) 的 D1 读放大，看页面的人数决定库的开销。现在一次全窗聚合服务所有访问者，高亮移到缓存之外按 slug 装饰。自证用例覆盖三条命题、落在真实数据库上：五类调用者与旧谓词等价、两个人的标记不互相串、TTL 未放宽。（PR #118）
- **日报的 billable 成本 SQL 改走共享 `billableCostSql()`**：此前 `readReportTotals` 自己手写了一份等价 `CASE`，今天两处算出同一个数，但新增费用不可用来源时就多一处要记得改；守卫用例断言语句内嵌的正是共享构造器的渲染结果。（PR #118）
- **定价分页上限的测试值跟上真实上限**（内部，不改用户可见行为）：`parseModelPricingLimit` 的用例还用 `10001` 这种 10,000 页时代的输入、只断言子串 `from 1 to`；改成真实上限之外的 `1001` 并断言完整消息 `from 1 to 1000`。同时删掉定价 service 的四个死再导出（`defaultModelPricingPageSize`、`maxModelPricingPageSize`、`normalizeModelPricingLimit`、`parseModelPricingLimit`）——路由测试的 mock 里原先还手抄着那个 1,000，删掉即不再有两处口径。（PR #114）

## [0.10.0] - 2026-12-27

### Changed

- **服务端不再把 DeepSeek Harness 列为费用不可用来源（`serverVersion` 0.6.0；Web/API 面，随 Worker 部署生效、不随 release 发布）。** `packages/usage-core` 的 `costUnavailableSources` 去掉 `deepseek-harness`，Go 契约层同步同口径：服务端的 ingest 从此接受 DSH 上报的 `costUsd > 0`，也接受它带 `unpriced` 标记，客户端侧的行校验同样不再拒这两者（宽化前两侧都会 fail-closed）。Web 侧的来源标签、费用标注、日报、排行榜与公开卡片都由该常量派生，落地页的那份来源清单也改成由常量渲染，DSH 不再出现在「费用不可用」名单里。服务端只宽化、不改写存量行、不做回填。
- **历史 DeepSeek Harness 行从此显示为无标注的 `$0.00`，不再标「费用不可用」——这是本次宽化造成的用户可见口径退步，有意接受。** 金额本身不变（这批行的 `cost_usd` 一直是 0，`billableCostSql` 强制归零与不再强制在合计上是同一个数），变的是**披露**：撤出 `costUnavailableSources` 同时撤掉 `billableCostSql` 与 `formatSourceCostNote` 两道保护，行内不再挂「费用不可用」标注，费用合计与榜单也不再表示这些行不代表完整账单，于是占位零读起来像一笔精确的零账单，与落地页「也不把占位零当免费价」的承诺相反。原因是跨端协议要求「服务端先宽化、后收紧」，而逐事件计价的客户端当时还没发布：不接受成本，v0.10.0 的计价行就会在 ingest 被拒。收口分两步，第一步已随本版落地（v0.10.0 客户端按内置目录逐事件计价，重扫窗口内的行随下一次同步就被覆盖成计价值）；剩下的第二步是单独的历史标记回填 PR，给重扫够不到的存量行补上 `unpriced`，落地后这批行转为「未定价下界」显示，本条退步随之消除。口径见 `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md` §4 第 1 版与 §已知边界第 1 段。
- **客户端按内置模型目录给 DeepSeek Harness 逐事件计价（Go 客户端面，随 v0.10.0 release 发布）。** 此前（服务端宽化之前）DSH 的 `costUsd` 恒为 0 且带「费用不可用」标注；本版起每个 usage 事件用它自己的发生时刻查目录：`deepseek-v4-pro` / `deepseek-v4-flash` 按该时刻生效的 DeepSeek V4 峰谷牌价，其余模型按目录里的静态行，同一天跨峰谷的两批事件因此不再被一个时刻统一计价。目录查不到价的模型（含 `unknown` 占位名与超过 160 个 UTF-16 单元被截断的名字）不再写成一颗占位零：该行置 `unpriced: true`、这条事件的成本贡献为 0，已定价的部分照常累加，费用展示按「未定价下界」处理。配了 `defaults.mode: "display"` 的机器仍按目录计价（DSH 没有自报成本，display 对它没有可承载的语义），要钉自己的 DSH 价格可以用 `commands["dsh daily"].pricingOverrides`。未定价诊断每次运行、每个模型至多一行，且只在配置了 endpoint 时播报。**本条不改写存量行**：合入前上传的 DSH 行仍是 `cost_usd = 0` 且没有标记，其中落在重扫窗口内、被新客户端重新上报的那批会按 upsert 覆盖成计价值（`snapshotHash` 含 `costUsd`），重扫够不到的那批要等单独的历史标记回填 PR（上一条说的第二步），回填落地前那批行的显示口径不变。口径与验收见 `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md` §3 与 §6。
- **落地页与来源表的 DeepSeek Harness 口径按本版改写（`serverVersion` 0.6.1；Web/API 面，随 Worker 部署生效）。** 上一条的中间态披露随计价客户端发布收口：落地页成本段不再写「计价客户端尚未发布」，改成「服务端 0.6.0 起接受成本、客户端 v0.10.0 起逐事件按目录计价、未命中目录标未定价按费用下界显示，更早客户端上报、尚未被新一轮同步重算覆盖的历史行仍是无标注的 0 成本、待标记回填」；README 的来源矩阵同口径并收窄一格，SKILL.md 的英文段落与 `docs/specs/go-client-spec.md`、`docs/model-pricing.md` 同步。落地页文案属用户可见变更，按 `AGENTS.md` 的版本面规则 bump patch。

## [0.9.0] - 2026-12-26

### Added

- **阶段 2 的开关走进配置文件：`gatewayRouting`。** 之前 `TOKENBOARD_ROUTING=on` 只认环境变量，而计划任务（launchd / systemd / Windows 计划任务）与 hook 事件都不继承 shell export，等于没有能覆盖全部启动路径的开关面。现在 `config.json` 可记 `gatewayRouting: "on"|"off"`——`setup.mjs --gateway-routing on|off` 写入（或 `TOKENBOARD_ROUTING=… setup.mjs` 间接写入），`sync.mjs` 每轮翻译成 `TOKENBOARD_ROUTING` 交给客户端（继承的 env 仍优先，同 `codexSymlinkRoots` 规则）；值严格校验，拼错在 setup 与 sync 即报错，不像 env 那样静默按 off。计划任务文件不需要重装（翻译发生在每轮 env 构造里）。`status.mjs` 的报告新增 `gatewayRouting` 字段（按配置文件记录值归一后报告——文件里写 `" ON "` 报 `on`；无法归一的非法值报 `invalid` 而不是省略，因为每轮 sync 都会因它失败，省略会把「卡死的开关」误报成「未配置」。显著继承的 `TOKENBOARD_ROUTING` 会在 sync 里压过配置，status 报告的是配置侧的值，不含这层 env 覆盖）。校验发生在配对请求之前：拼错的 `--gateway-routing` 不再先烧掉一次性配对码、丢掉响应里的 uploadToken 再报错。
- **`TOKENBOARD_ROUTING_LEDGER_BUDGET_MS`**：单轮 magpie/CC Switch 账本读取的墙钟预算覆盖（毫秒；生效顺序：继承的本环境变量 > config.json 的 `gatewayRoutingBudgetMs`（下一条，由 sync.mjs 每轮翻译成本变量）> 默认 2000；Go 内部调用字段还能压过本变量，但没有用户入口）。语义收紧：只接受**上调**——低于默认 2000 的值（含误写 `"500"` 想要 500000 的手滑）回落默认而不是缩短预算，因为「预算太小导致永不改名」正是这个旋钮要治的症状；≥60000 钳到 60s 上限；超大值先比毫秒再乘，不再回绕成负数（旧实现在 `9999999999999` 一类输入下算出已过期的 deadline，每轮第一行就 ledger-budget 停摆，且永远修不好）。默认值未变。环境变量在计划任务/hook 路径不可达（调度文件不继承 shell export），所以另有下一条配置文件键。
- **`gatewayRoutingBudgetMs`（config.json，2000–60000 整数）**：上一条的可达面。触顶 ledger-budget 的宽窗轮恰恰是计划同步轮，而调度文件里没有 TOKENBOARD_* 环境——预算旋钮必须住在每条启动路径都读的配置文件里。`sync.mjs` 每轮翻译成 `TOKENBOARD_ROUTING_LEDGER_BUDGET_MS`（继承的 env 仍优先），范围外/非整数在 setup 之外手改配置文件也会被 sync 报错拒绝而不是静默钳位；`status.mjs` 同 `gatewayRouting` 形状报告（归一值 / `invalid` / 省略）。不加 setup 旗标：调预算是排障动作，不是每次重装都该问的选项。

### Fixed

- **阶段 2 的撞号判据按 usageDate 收窄**：`resolveRound` 曾把「本轮同一 `messageID` 出现在多个 dedupe 类」写进机器全局的 `sharedIds`，而 dedupe 类按 `(usageDate, model)` 分——跨日窗口的长会话天然把同一个 id 判成多类，一次宽窗轮就把该机器绝大多数 id 永久标成共享（隔离实测单日 `shared-id 41`、跨日 `8,067`）。现在只在同一 usageDate 内判撞号：同一调用在另一天复现时两个类都改名到账本同一答案；持久 `sharedIds` 仍是扁平 id 列表，状态格式不变、无需迁移。
- **magpie 续读不再跳过跨界日的尾巴行（阶段 2 未发布代码的 P1，复审发现）**：一个日期的行跨分卷边界时（vol1 开头、vol2 头部有尾巴），索引记的位置指向 vol1；只要另一日期的位置落在 vol2 的偏移 >0 处，旧 `planReads` 就会在 vol2 从该偏移续读，跳过 vol2 头部这些尾巴行。被跳过的恰是「同一 response id 的第二次出现」——本该按 ambiguous 淘汰的 id 因此变成可信候选并被永久记账，改名内容取决于轮次启动顺序。现在只有持有最早需要的 start 的那个 stream 允许按证人续读，其后的每个 stream 一律从 head 读（与 N5 对 bound-day 许可的裁决同一思想：没作证的 stream 不许跳过字节）；首 start 之前整卷丢弃的逻辑不变。红测 `TestLoadMagpieResumeKeepsADaysTailBehindTheRotation` 钉住。
- **阶段 2 的账本窗口左端抬到 `max(since, frozenThrough + 1 天)`**：`frozenThrough` 以内（含）的日期不产生新改名，但账本的文件 mtime 下限与续读证人（`positionsCoverWindow`）仍取调用方窗口的 `since`——`since ≤ 下界` 时（激活后头几天、`--since all`、宽回填）下界之后最早的已定位日期永远够不到左端，每轮退回全量头读并撞 2s 预算（隔离演练的「宽窗两轮 `ledger-budget 1 / decisions 0`」）。现在 magpie 侧窗口左端随下界抬起：被索引的行集逐行不变（与 `neededDate` 同一个半轴），mtime 下限随之上移、该区间内的续读证人得以生效；CC Switch 侧窗口保持调用方口径（其行按自身 `created_at` 入窗，跨下界日期的 join 仍合法）。阶段 1 只读诊断（`routing-status`）不受影响，仍读整窗。

### Known boundaries

- 跨日复用同一 `messageID` 的**真**撞号（两个不同调用恰好同 id、落在两天、且只有一笔经网关）现在会被当作复现副本放过，两笔都按账本的单一答案改名。误改名需要上游铸造 id 的客户端制造 id 复用——现实不发生；且同一 id 若两次都进网关账本，loader 见到第二次即按 ambiguous 永久淘汰（`indexById`），不会走到误改名。接受行为由测试显式钉住（`resolve_test.go` 的 `an id reused by another session on another date follows the ledger answer`），需要时另开按日期/身份收窄的淘汰通道。
- 稳态（`since > frozenThrough`）下窗口左端日恰好没有账本行的安静日，仍会触发一次无证人拒绝（头读一轮，窗口滑过该日后自愈）；`ledger-budget` 可见。

## [0.8.0] - 2026-12-25

### Added

- **网关路由归因：会话里记的是别名，真正应答的模型在网关账本里——现在采集端能对上并据此计价。** 用 magpie 或 CC Switch 把请求路由到别的模型时，Claude Code 会话记的是别名（`group/auto-dfmodel`、`efficient`、`hy4flash-free` 这类），真实应答的模型写在网关自己的账本里。按别名牌价计费是双向失真：别名有价而真名无价时高估，别名无价而真名有价时漏计。现在采集端读两家账本（magpie 的 `usage.jsonl` + 分卷归档；CC Switch 的只读 SQLite），按 `message.id` ↔ 账本的 `response_id` 精确 join，分两阶段生效：
  - **阶段 1（随本版生效，只读）**：新增 `tokenboard routing-status` 子命令，打印两家网关的在场三态、假想 join 的命中数与计价影响（`renamed`、`noop-same-price`、`priced-to-unpriced`、`unpriced-to-priced`、`group-name`、`conflict`、`agent=` 取值分布等）；计划同步（`sync`）末尾每日最多挂一次完整检测，结果落本机私有状态 `routing-diagnostics.json`（白名单字段：模型名、计数、日期与候选枚举名，不落绝对路径、prompt 或回复原文）。检测只读，永不让来源失败。
  - **阶段 2（`TOKENBOARD_ROUTING=on` 才启用，缺省关闭）**：按 join 结果在**解析层**改名并重算价——改名发生在产出快照之前，hook 与全量两条链共用同一个 resolver。同价即 no-op（写进决定、不再重算）；组名（`group/`、`auto/`）优先改名并计 `group-name`；目标名按「`model` 有价 → `served` 有价 → 仍用 `model`（接受未定价）」选择；改名后仍无价的落 `unpriced` 下界（`efficient` 等订阅制成员本就没有牌价，可用既有 `pricingOverrides` 补价）。改名决定与下界写进 `routing.json` / `routing.enabled`，账本位置记 `ledgerState` 支持续读；只对「本轮真正进了上传负载的日期」落盘；写失败让轮（不上传、游标不动、退出码 75）；触顶（默认 500,000 条决定，`TOKENBOARD_ROUTING_DECISIONS_MAX` 可覆盖）只停新改名、保键动作照常，并记 `state-full`。
  - **开关与回滚**：`TOKENBOARD_ROUTING` 只认字面 `on`，其余一律 off；off 时读取路径零改动，输出与上一版逐字节相同（金样本未重铸）。阶段 2 的改名是跨键变化：启用后同一调用的旧别名键会在下一次全量重扫时按新键覆盖（`snapshotHash` 含模型名与成本），回滚成无路由的旧客户端前须先关开关，否则别名行会被重新上传到已改名日期旁边形成双计（已写进 `docs/specs/go-client-spec.md` §3）。
  - **成本护栏**：没装任何网关的机器不做多余的转录重扫（实测 93s → 1s）；有网关的机器每天至多一次完整检测；每轮账本读取有 2s 预算，超预算只降级「本轮不改名」、不阻塞上传也不让来源失败；CC Switch 查询有 50,000 行上限（触顶计 `ledger-truncated`）。
  - 服务端零改动：模型名仍是任意 ≤160 字符串，不加 migration、不动 Worker 与 D1 schema。设计依据与验收标准见 `docs/superpowers/specs/2026-12-22-gateway-routing-attribution-design.md`。

### Changed

- **计划同步不再为路由检测白跑一遍全量转录**：没有网关账本的机器跳过条目扫描（`scanned 0` 而不是漏报）；同一 endpoint 同一运行日期最多一次完整检测，当天此前各轮两家都 absent 时仍会重跑，保证中途装上网关下一轮就能发现。
- **`status.mjs` 对 `scanned`/`join-hit` 标出两阶段量纲**：阶段 1 按去重后的会话条目计、阶段 2 按类内成员调用计，跨阶段数字不可直接对比。

### Fixed

- 阶段 1 与阶段 2 对「served 梯解回原别名」形状的判定不一致：阶段 1 曾计 `renamed`（组名时另计 `group-name`），阶段 2 计 `noop-same-price`；现在两阶段同判 noop。
- `req-missing` 两阶段口径不一（阶段 1 按 join 条目、阶段 2 按账本行）：现在都按「命中 join 条目的候选缺 `req`」计一次。
- `retired` 曾按已交付键逐个计数（一组两键同轮退出记 2）：现在按别名组聚合记 1。
- 身份串对含 NUL 的成分做了条件转义（历史键逐字节不变），不再可能被篡改的会话文件借拼接撞成同一身份；含 NUL 的身份不再经截断误配账本行。
- 诊断桶改为按 key 合并：同日阶段 1 的挂载不再抹掉阶段 2 写下的 `state-full`/`lock-busy` 等证据。
- 终端 `agent=` 标签有长度与基数上限（64 rune、8 个），被污染的账本吹不出超长终端行。

### Known boundaries

- 阶段 2 默认关闭；开启前还有两项实测（按真实多日窗口重测 `shared-id`/`ledger-budget`、CC Switch 真机验证）登记在设计文档「未决 / 后续」。
- 大账本机器上 2s 账本预算处临界：跨日窗口实测两轮都触顶（`ledger-budget 1 / decisions 0`），开启后这类机器可能只降级不改名。
- 钉锚那一轮会留下一条按别名计价的记录（彻底消除需要服务端支持旧键替换或零值退役行，另起 spec）。
- 别名与真名恰好同价但确实换了模型时不改名（「同价即 no-op」的代价，金额不受影响）。

## [0.7.8] - 2026-12-21

### Added

- **设备页显示客户端上报的实际版本、平台、架构与安装方式。** 之前 `device_installations.client_version` 只有 0022 迁移给存量设备回填的 `legacy`，新设备都显示「版本未知」；平台与主机名只在配对时记一次。现在 Go 客户端在每次 ingest/check 请求上带四个 `x-tokenboard-client-*` 头（版本、Node 拼写的平台、GOARCH、安装方式 `binary`/`git`，由 skill 通过 `TOKENBOARD_CLIENT_TYPE` 转发），ingest 按白名单校验后写入安装记录（migration 0044 新增 `arch`、`client_type` 两列；`client_version` 与 `platform` 也随上传刷新），设备页的安装行显示「平台 · 架构 · 安装方式 / 版本」。这四个头是提示性元数据：缺失或值不合规时保留库里的原值，绝不让整批上传失败；旧客户端不带头时行为与之前一致。安装行的刷新只发生在绑定 installation 的上传 token 上，并受 `last_seen_at` 单调守卫（乱序批次不改时间也不改元数据）；设备卡的平台按设备 id 随上传刷新，与安装行尽力保持一致（两行守卫不同，多安装设备极端情况下会晚一轮对齐，下一次上传自愈）；重连新建的安装行沿用旧安装行记录的架构、安装方式与版本（0022 回填的 `legacy` 哨兵不沿用；无源安装指认时按最近活跃优先选取）。

## [0.7.7] - 2026-12-21

### Added

- **Worker 自己把必须在代码发布通道落地的 D1 迁移应用掉，并在健康端点里报告数据库侧的实际状态。** 上游的 Workers Builds 在每次合并 master 后直接发布 Worker 代码，不执行 `apps/web/scripts/deploy.mjs`，因此 `db/migrations/` 里的迁移到不了该部署的 D1：代码已经按新列名读写，库还在旧结构上，usage 路由直接 500（2026-12-20 的 PR #87 事故）。现在这类迁移除写进 `apps/web/db/migrations/` 外，还要登记到 `apps/web/app/db/worker-schema.ts` 的 `workerSchemaSteps`：语句用 `?raw` 从同一份 `.sql` 文件导入（两条路径不会漂移），每步声明它加的「表+列」并由这份声明生成探针（Worker 问库的问题与部署门禁查的东西同源），Worker 在请求入口和每个定时 tick 里按 probe 判断缺哪些、幂等补上（并发下另一个 isolate 已经加过列导致的 `duplicate column name` 视为已应用），失败只记日志、不挡其它路由；连续失败按 30s → 60s → … 指数退避（上限 15 分钟），免得一个永远补不上的库把日志和写入请求打满。「成功即记忆」的窗口是 15 分钟，之后会重新探一次，库被恢复或列被意外删掉时能被自愈。新迁移必须登记：`workerSchemaBaseline` 之后的迁移要么进 `workerSchemaSteps`，要么进 `workerSchemaExemptions`（写明理由），两者都没有时测试会失败——PR #87 正是「迁移没登记就合进代码通道」造成的，这道门禁是整套机制的命门。`GET /api/v1/health` 同时新增 120/60s 的匿名读上限（`health-read`，走 Workers Rate Limiting binding，不产生 D1 写；超过上限按 429 应答，外部监控若高频轮询需注意）——schema 探针每次请求要读两次库，而该端点是匿名的。`schema` 段：`ready` 为真表示该部署**登记的步骤**对应的列都在库里（不是「库里与任意代码一致」），`pending` 列出还缺的步骤 id（`ready: null` 表示没有 D1 绑定或探不到库）。健康端点本身也经过请求入口，所以探针跑之前缺失的步骤通常已被补上——`pending` 非空意味着补列持续失败（库不可写、目标表不存在等），而不是「还没来得及补」。已知边界：库被恢复到迁移前的快照、或列被误删时，Worker 能把 schema 补回来，但补不回数据——这些列存的 `unpriced` 标记会全部归零，承载标记的那版功能上线后，界面会把「费用是下界」显示成一个精确值；健康端点探不到这一层。私人部署路径新增 `verify-worker-schema.sql` 门禁：在真实 D1 上跑 Worker 探针的写法并检查新列存在，本地 `node:sqlite` 接受但远端引擎未必接受的那部分由此在发布前被挡住（上游的 Workers Builds 不跑 deploy 脚本，那边靠运行时的 `schema.ready`）。合并发布后 curl 一次即可确认「代码已上线」且「数据库侧已跟上」，不必再有上游账号权限才能验证。
- **未命中定价表的模型与真正的免费模型分开显示。** 之前采集端遇到定价表里没有的模型时记 `costUsd: 0`，和 $0 价的免费模型在数据里没有区别，看板、明细、CSV、排行榜、公开卡片和日报都把「没有价格」显示成 `$0.00`。现在快照带 true-only 的 `unpriced` 标记（`snapshotHashPayload` 在 `correction` 之后追加，未设置时 hash 与旧版逐字节相同）：明细页的模型行显示「未定价」，行内同时有已计价部分时显示金额加「部分用量未计入」；卡片、来源行、榜单条目不丢弃已计价金额，但注明「含未定价模型，未计入费用」；CSV 对完全未定价的行留空成本并在末尾新增的 `unpriced` 列置 true（`cost_available` 仍只表示来源级可用性）；公开卡片给费用指标加星标并附「部分模型未定价」脚注；日报快照把标记一起存进历史（migration 0043），分享页同样标注。采集端同时修正了成本分摊：报告里显式写出的零成本被当作免费价而不是缺失（不再按父行 token 占比被分摊到别的模型的成本），`missingPricing` 的行打标（报告同时声明了成本时保留已计价部分，否则记零），无声明成本的打标行不参与父行分摊，Codex 成本投影也排除打标行（被定价的模型拿回整天成本中属于自己的份额）。hook 合并缓存与新鲜快照时对标记取 OR，因此合并行可以「有价 + 标记」共存。服务端在 `daily_usage` 与 `daily_usage_summary` 存 0/1（摘要取去重设备行的 OR，migration 0042）。因 `snapshotHash` 含 `costUsd` 与 `unpriced`，客户端重新扫描/重算到的相关历史行会在下一次上传时按新口径覆盖（D7，机制与方向见 `docs/research/2026-11-13-s5-migration-diff-ledger.md` §6）；只由 hook cursor 缓存携带、内容未变的行不会被重算，保持旧口径直到一次全量重扫。

## [0.7.6] - 2026-12-20

### Fixed

- **动态目录里多个 provider 报价不一致的模型不再被丢弃，改按 upstream ccusage 的比较器选一行定价。** 之前只有当同一 model id 的所有有价行报价完全一致时才生成 override 键，不一致的 id 直接丢掉，再靠「把官方厂商行锚到基础 id」打补丁；而 ccusage 是用 price-key 边界包含来做模糊匹配的，没有自己的键的 id 会被目录里更长的键顶替计价：2026-12-19 的目录上 `deepseek-v4.1-flash` 被按某转售商的 `-1214-uncensored` 变体费率（$0.12/$0.45，目录里 `liquid` 行是 $0.0868/$0.21）计费，`group/auto-dfmodel` 会命中 `auto` 的键，`xiaomi/mimo-v2.6-flash` 被按兄弟变体 `-uncensored` 的 $0.5/$1.5 计费（自身的行是 $0.16/$0.32）。现在每个 id 都从它的 provider 行里确定性地选一行（$0 行不压过有价行、全是 $0 的免费模型保留自己的 $0 键；owner > platform > 转售商，再按长上下文 tier、显式 cache 价、context limit、provider 字典序），Codex 的请求级上下文规则用同一次选择；看起来像路由档位或版本后缀的 id（无数字，如 `auto`、`deepseek-flash`，或是 authored 模型的 tier 变体，如 `glm-5.3-flash`、`glm-4.7-flash-free`）按 upstream 标成 exact-only：只应答自己的查找（含 `.`/`@`/`-` 异体拼写）、不参与模糊扫描，但 LiteLLM/builtin 主表已有的 52 个键不盖章，主表条目照旧可作模糊候选（`gpt-5.2-codex-20260101` 这类带日期拼写仍可计价）。exact-only 不是一律拒答：按 upstream v20.1.3 的放行条件（日期、推理档位、`[1m]` 块、部署修订号、族词如 claude 的 `thinking`），它仍应答「自己的名字 + 价格中性后缀」的写法，2026-12-19 目录实测 15,929 个带后缀写法里，只有门会改价或失去定价 13,799 个，加上放行后剩 3,729 个（3,726 个是 upstream v20.1.3 同样拒绝的写法，另 3 个快照词写法 upstream 的放行同样认，只是门让它不再被别的键顶替；放行的日期分支同时按 upstream 补齐了 `年-月-日` 写法，否则 20.0.33 的候选规则会把它当版本延续）。模糊匹配的胜出规则同步按 upstream v20.1.3：某候选的末段等于请求末段（归一后）时，胜出者只在末段不比请求末段更长的候选里选（例如 `short/model-2.5` 胜过 `longer/catalog/model-2.5-extension`），同一档仍取最长键、等长取字典序最小；2026-12-19 语料上的 52,384 个比较写法里它改变 27 个的落点（如 `gpt-5.1-thinking`、`x-ai/grok-4`、`ministral-3b`），全部 27 个与 upstream 自己的规则在同一语料上的选择一致。生产目录 9,795 行 / 4,038 个拼写（3,685 个归一 id）上：override 键 3,119 → 4,038（+919、无删除、106 个换了行），精确 id 命中（`Find(id)` 找到行，含 $0）3,978 → 4,038（+60，无丢失），670 个 id 的生效费率变化（87 个旧键换了行，583 个旧无键；657 个旧 input>0 的变化里中位 ×1.000，109 个 ≥2 倍、100 个 ≤0.5 倍），60 个 id 从无价变有价，13 个从 $0 变有价，无有价变无价，4 个从有价变免费（$0，目录里这些 id 的行全是 $0）；937 个键分类为 exact-only（实际盖章 885 个）。行选择的比较器在 upstream 20.0.33 与 20.1.3 逐字节相同；规则产物用与语料同版本的 20.0.33 那份（换 20.1.3 的产物：费率 0 行不同、多 44 个 exact-only 分类、带后缀写法里只有 15 个差异，详见台账 §5.5）。因 `snapshotHash` 含 `costUsd`，重传的行会按新费率覆盖 D1 里的旧成本（D7，逐条登记在 `docs/research/2026-11-13-s5-migration-diff-ledger.md`）。

## [0.7.5] - 2026-12-18

### Changed

- **上传被服务端判为 `stale` 时，客户端会列出被拒的行，并对照服务端 `Date` 头测出本机时钟偏差。** 之前只打印 `stale xN`，看不到卡住的是哪些键，也分不清是本机时钟故障还是同一设备 id 的另一写者（服务端按 `(user, device, source, date, model)` 记键，新行只能来自绑在同一个 device id 上的另一个上传端，例如轮换 token 之后）写入了更新的行。现在按行列出 `source`、`usageDate`、`model` 与 `collectedAt`（最多 10 行，超出只计数），并按每行所在响应测得的偏差分组给出范围与各自的分辨率：本地时钟在响应头到达时采样，慢响应不会伪装成时钟偏快；偏快只在整个测量带之外才下结论，偏慢的幅度标为下限（`Date` 按秒截断，误差约 1 秒）。行值只清理控制字符与 Unicode 行分隔符，真实模型名里的括号、斜杠、冒号和加号原样保留。

## [0.7.4] - 2026-12-17

### Changed

- **DeepSeek Harness 的压缩会话日志改为复用同一个 zstd 解码器逐帧解码。** 之前每帧都新建一个 `zstd.Decoder`，而 DSH 通常每次追加写一帧，单个会话日志可达数万帧（实测 31 MB / 3.3 万帧）：逐帧重建窗口与历史状态让解码慢了约 22 倍（同一日志 10.7 秒 → 0.47 秒，前后两次采样帧数略有增长），当前 7 天窗口内 712 MB 的 DSH 语料光解码就要 3 分钟以上，现在降到约 9 秒。`zstdframes` 新增可复用的 `FrameDecoder`（单帧超预算被拒后仍可继续解码下一帧），`DecompressFrame` 保留为一次性封装。

## [0.7.3] - 2026-12-16

### Added

- **日报与看板新增「命中率」，接近满值的百分比不再被舍入成 100%。** 在原有「缓存率」（缓存读 / 总 Tokens）之外，另列缓存命中率（缓存读 /（新输入 + 缓存读）），与上游网关控制台的口径一致：企业微信、钉钉、飞书与纯文本模板的总览行、来源行与模型行都带这个字段；看板的「今日/本月缓存率」卡片与来源行同样带命中率。展示保留两位小数，≥99.95% 时三位，99.6% / 99.99% 不再显示成「100%」；普通比率仍按整数百分比。日报快照页（分享链接）按快照保存的输入/缓存读合计展示同一口径，本版之前的历史快照没有这两项合计，就留空，不补造数字。

### Changed

- **README SVG 卡片把缓存读占比标成「缓存读」，不再写「缓存命中」。** 卡片副标题展示的比率是缓存读占全部 Tokens 的比例（与看板「缓存率」一致），旧文案「缓存命中」会被读成命中率；英文 `Cache` 同步改为 `Cache read`。

### Fixed

- **DeepSeek Harness 的 v1–v4 会话日志重新可见，用量按官方 tokenUsage 口径折叠。** 旧实现只匹配 `session.jsonl[.zstd]`，DSH 迁移到 `session.v4.jsonl[.zstd]` 后整源在默认窗口内静默为空，日报与 Webhook 从未出现 `deepseek-harness`。现在按规范文法识别 `session[.v<N>].jsonl[.zstd]` 且每个会话目录只取最高代数；v0/v1 保持原有 `assistant/message` 口径，v2+ 按 DSH 自身的 tokenUsage 折叠（message 优先 `data.usage`、缺失时用流内最后一个 usage chunk；attempt 只取流内最后一个 usage chunk；同一 `(turn, step)` 的相邻样本替换，`llm/retry-started` 只关闭替换槽、不撤回已计的重试用量），并剔除 seeded fork 在 `session/end-seed`（`data.inherited: true`）之前继承的父会话用量。未知版本 fail-closed，v0 头部的 `version` 必须是 0（与文件名代数相等）；数值字段拒绝 JSON `-0`，代数日志非空却读不出会话头时 fail-closed（零字节的代数日志才按 pending empty 跳过）。普通文本日志流式读取、不设大小上限；压缩/解压上限提高到 512 MiB / 4 GiB（单帧 1 GiB），超限使该来源失败而不是跳过（跳过会让服务端历史被动下降）；`since` 窗口外的旧文件按 mtime 预过滤，不再每次解码全部历史。`compaction/summary` 调用不计入，与 DSH 自身口径一致。

### Security

- **Go 客户端依赖安全补丁。** `golang.org/x/net` 升到 v0.64.0、`golang.org/x/crypto` 升到 v0.61.0，`clients/go/go.mod` 的 `toolchain` 从 `go1.27.4` 提到 `go1.27.5`：修复可达的 GO-2026-7051（IDNA 处理过量 CPU，经配置的 endpoint URL 归一化触发），并覆盖标准库 `net/http` 与 x/net 的 GO-2026-7052；发布构建与本地构建都随 `clients/go/go.mod` 的 toolchain 走，`govulncheck ./...` 无剩余漏洞。

## [0.7.2] - 2026-12-14

### Security

- **release URL 与 release feed 不再回显凭据。** `assertReleaseBaseUrl` 的解析失败与非 https 协议分支只报期望形状（`Invalid release base URL; expected https://host`），错误行不再带出 `user:token@` 或 `id:secret@host` 形态的值；`status.mjs` 的 `releaseFeed` 只显示 http(s) origin 与 `owner/name` slug，其他值显示 `(invalid)`。

### Fixed

- **自定义 collectorDir 与拆分安装在计划任务里可用。** launcher 从 `config.json`（`TOKENBOARD_CONFIG_DIR` 或 `~/.tokenboard`）读取记录的 `collectorDir`，有 active server profile 时按 profile 值优先，环境变量次之；`sync` 的 `TOKENBOARD_SKILL_DIR` 跟随同一 checkout 并统一 trim；Go 的 checkout pull guard 以相同顺序解析 `collectorDir`/`repoRef`，并兼容 UTF-8 BOM 与畸形 profile 容器。
- **默认仓库的非规范拼写不再被当作固定源。** `setup` / `install-collector` 对省略 `.git` 或带尾斜杠的项目默认 URL 按默认源处理，不再被误导到已退役的 git 客户端。
- **计划任务与噪音清理。** `install-schedule` 删除无人读取的配置读取；notify 的去噪规则不再匹配无人产生的 `upgrade skipped` 前缀；release feed 预检的返回值收敛为实际使用的两个字段。

## [0.7.1] - 2026-12-14

### Removed

- **collector 墓碑删除（issue #59 收官）。** `packages/collector` 仅剩的三个文件（`package.json`、`tsconfig.json`、`src/cli.ts`）整体删除，工作区不再声明 `ccusage`，`pnpm-lock.yaml` 随之收缩。`clients/go/scripts/check-deps.sh`、CI 的 `deps` job 与 `clients/go/testdata/ccusage-golden/` 语料一并退役：金样本自 v0.7.0 起冻结、由 Go 测试对提交字节自校验，人工重铸按各生成器脚本头配方的 `CCUSAGE_BIN` 执行。**长期陈旧的 checkout 拉取本版后，首轮若仍由旧脚本直接调用墓碑 CLI 会一次性 ENOENT；下一轮升级后的 skill 会给出迁移指引（`upgrade.mjs --to-binary`），但采集不会自行恢复——执行该迁移后计划同步才会继续。**
- **install-collector 的 git 安装残留删除。** v0.6.0 起已不可达的 `buildInstallCollectorPlan`、`resolveGitInstallOptions`、step runner 与 `upgrade-utils.mjs` 删除；仅存的 `hasPinnedSource`/`isDefaultBranchRef` 迁入 `setup-options.mjs`。installer 的 CLI 只剩二进制安装，`--repo-url`/`--repo-ref` 仅用于在退役判定里点名 pinned 来源。
- **`packageManager` 配置面删除。** `--package-manager` 不再校验或记录，setup 不再写入 profile，`status.mjs` 不再输出该字段；存量 config 里的该键原样保留（已无任何执行路径读取）。

## [0.7.0] - 2026-12-13

### Removed

- **TypeScript collector 按计划删除了主体（issue #59；v0.6.0 已公告并已 fail-closed，本次不是新的破坏性起点）。** `packages/collector` 缩减为墓碑：全部 provider、测试与 `bin/tokenboard.mjs` 删除，仅保留 `package.json`（仍声明 `ccusage` 20.0.33 依赖，`deps` job 用它取冻结的二进制）、`tsconfig.json` 与自包含的 `src/cli.ts`——旧调用方会得到迁移指引（`upgrade.mjs --to-binary`、按 profile 作用域清理 `perSource`、fork/镜像的 `--release-repo`/`--release-base-url`）并以非零退出。冻结回滚树仍为上游分支 `ts-collector-final`（v0.5.0，不移动不删除）。
- **旧 checkout 不再自动迁移。** v0.6.0 中「默认 feed、无 `perSource` 的旧 checkout 在计划同步的升级步骤里自动迁移一次」随本版移除：`sync.mjs` 现在对任何解析到 git 客户端的配置直接给出退役错误（含迁移三步），迁移只发生在显式 `upgrade.mjs --to-binary`。仍在 git 模式且从未迁移的机器会在下次同步看到该错误。
- **shadow 双跑链整体退役。** `tokenboard shadow` 子命令（Go 侧 `internal/cli/shadow.go`）、`skills/tokenboard/scripts/shadow-dual-run.mjs` 与 `status.mjs` 的 `shadowDualRun` 块、CI 的 `shadow` job 与 `release.needs` 条目、antigravity shadow 调试入口（`cmd/tb-shadow-antigravity`、`clients/go/scripts/antigravity-shadow-*.mts`），以及 `packages/collector/ccusage.json` 连同其「两份副本一致」CI diff 门禁一并删除。夹具覆盖不受影响：`TestPreviewGoldensMatchFixtures`（共享 `internal/fixtures` 语料）自 v0.6.0 起已是替代门禁。
- **`check-deps.sh` 的五个生成器 `--check` 退役。** gen-claude / gen-codex / gen-native-pricing / gen-tool / gen-copilot 不再由 CI 重铸；各 adapter 的金样本冻结，由 Go 测试对提交字节自校验，生成器只在人工审查后按脚本头的配方重铸。版本门（冻结的 ccusage 20.0.33）与 claude daily/session 内联金样本 diff 保留。
- **skill 的 git 客户端路径清理。** `sync.mjs` 删除 node+tsx 调用分支、bundled ccusage 注入与 `TOKENBOARD_PACKAGE_MANAGER` 注入；`upgrade.mjs` 缩减为 `--to-binary` 一条命令，checkout 升级（git pull、pnpm install、skill 换装、archive fallback）与 GA 自动迁移删除，无参数运行会打印退役说明；`upgrade-archive.mjs` 与 `upgrade-utils.mjs` 中失去调用方的辅助函数一并删除。原 checkout 升级收尾的 launcher 安装、notify handler 刷新与已装计划任务迁移改由 `--to-binary` 承担（best-effort）。`schedule.mjs` / `install-schedule.mjs` 不再把 `TOKENBOARD_PACKAGE_MANAGER` 写进 launchd/systemd/Windows 任务环境。

### Changed

- 升级与 skill 刷新通道只剩二进制自更新：checkout 内的 skill 树由 Go 客户端的 self-update 以 `git pull --ff-only` 快进，checkout 外的 skill 树从 release 的 `tokenboard_skills.tar.gz` 刷新。二进制回滚用 `tokenboard self-update --tag <v0.6.0>`（tag 只对本次运行生效，不写入配置）。
- 计划同步在启动阶段失败（读配置失败、git 客户端被拒）时，非 macOS 平台会把原因镜像进 `logs/daily-sync.err.log`（launchd 已捕获 stderr，macOS 不重复写），Windows 上不再只剩一个退出码。这类失败发生在运行记录建立之前，因此不再写 `scheduled-sync-state*.json`：`status.mjs` 的 `scheduledSync` 块会停留在上一次运行的状态，判断当前是否被拒请看错误日志。

## [0.6.0] - 2026-12-12

### Changed

- **BREAKING：TypeScript collector 退役进入 fail-closed 阶段（issue #59）。** `setup.mjs`（在消耗配对码之前）、`sync.mjs` 与 `install-collector.mjs` 现在拒绝一切解析到 git 客户端的安装——`--client git`、记录的 `clientType: "git"`、无记录 clientType 的旧 checkout，以及整体解析到 checkout 的 `perSource` 映射（混合映射放行安装、由 sync 按来源拒绝）——并以同一条消息给出迁移三步（`upgrade.mjs --to-binary`、按 profile 作用域清理 `perSource`、fork/镜像改用 `--release-repo`/`--release-base-url`），文案由 `ts-retirement.mjs` 统一维护。默认 feed、无 `perSource` 的旧 checkout 安装仍会在下一次计划同步的升级步骤里自动迁移，且该轮同步直接在刚装好的二进制上采集（`sync` 在升级后重解析客户端）；仅 hook、从不升级的旧安装会看到拒绝消息并需按提示手动迁移。`status.mjs` 的 `tsCollectorDeprecated` 改为完成时口径（v0.6.0 已停用）。冻结回滚参考仍为上游分支 `ts-collector-final`（v0.5.0）；`packages/collector` 本身按计划到 v0.7.0 删除。

## [0.5.1] - 2026-12-12

### Added

- `status.mjs` 对仍在 git 模式的安装（git 客户端，或任何 `perSource` 的 `ts`/`git` 条目）新增 `tsCollectorDeprecated` 输出字段，含弃用说明与按形态而定的迁移指引（git 客户端给出两种相对拼法的 `upgrade.mjs --to-binary`；仅残留 perSource 条目时指向按 profile 作用域用 `mergeConfig` 清理，升级命令不重写该映射）；纯 binary 安装不输出该字段。
- CI：release 产物附带 GitHub build provenance。`go-client.yml` 的 `release` job 在 goreleaser 发布后用 `actions/attest-build-provenance`（SHA 固定）为 `dist/checksums.txt` 列出的 7 个资产签发来源证明；`release-dry-run` 上传同一清单，新增的 `attest-precheck` job 在每次触发本 workflow 的 master push（及手动 workflow_dispatch 演练）以该清单预检 OIDC/权限链路，避免配置问题首次暴露在 tag 发布中途。客户端不消费 attestation：`self-update` 仍只校验 `checksums.txt`，来源证明属带外核验（验证命令见 README「校验 release 产物（可选）」）。

### Deprecated

- TypeScript collector（`packages/collector`；`clientType: git` 与 `perSource` 的 `ts`/`git` 条目）自本版本起弃用：采集仍可用，计划 v0.6.0 起 git 模式在 setup/sync 等入口 fail-closed、v0.7.0 删除该包（issue #59）。迁移用 `node skills/tokenboard/scripts/upgrade.mjs --to-binary`（skill 目录内为 `node scripts/upgrade.mjs --to-binary`）；`perSource` 映射需按 profile 作用域用 `mergeConfig` 整体覆写为去掉 ts/git 条目后的映射（升级命令不重写它，多服务器配置下手改根级会被 active profile 覆盖）；冻结回滚参考点为上游分支 `ts-collector-final`（指向 v0.5.0，保持不动）。AGENTS.md、README、SKILL.md 与 Go 客户端 spec 同步公告。

## [0.5.0] - 2026-12-11

### Added

- Go 客户端成为缺省客户端：新装直接安装 release 二进制（不再要求 git checkout 与 `pnpm install`）；存量 git 安装在下次 checkout 升级成功后自动迁移到 Go 客户端，旧 checkout 保留作回滚（`--client git` 可切回）。自定义 release 源与 `perSource` 混合安装不自动迁移。
- release 增加 `tokenboard_skills.tar.gz` 资产：skill 编排层随同 tag 发布，`tokenboard self-update skill` 可在无 checkout 时更新 skill；二进制自更新成功后自动同步 skill 树，失败只告警不影响采集。该资产随本 release（v0.5.0）首次发布；在此之前自动迁移到 binary 且停留在 v0.4.0 的机器 skill 树不自动更新（0.4.0 无该通道），升级到 0.5.0 后运行一次 `tokenboard self-update skill`（或手动 pull checkout）即解除；release 闸门同时增加 tag 必须位于 origin/master 的祖先检查，避免从未合并的分支提交发布客户端。
- CI：`go-client.yml`/`web.yml` 的门禁路径补上它们实际读取的输入（`.npmrc`、
  `tsconfig.base.json`、`pnpm-workspace.yaml`、prettier 配置、README、`apps/web/package.json`、
  `packages/collector/tsconfig.json`、`CHANGELOG.md`、`skills/tokenboard/SKILL.md`、
  `.gitignore`），这些文件的改动不再零检查合入；release job 在打 tag
  时校验 annotated tag 及 `clientVersion`/CHANGELOG/SKILL.md/README 客户端徽章四处版本面
  一致；`.goreleaser.yaml` 开启 `release.replace_existing_artifacts`，release job 半途
  失败后重跑可替换同名资产；
  `skills-archive.tar.gz` 加入 `.gitignore`（本地 goreleaser 运行不再弄脏 checkout 导致
  自动升级被拒）。文档订正：缺省客户端为 Go 二进制（`--client git` 回退）、tag 命令改为
  `git tag -a`、部署口径改为 Workers Builds/部署脚本。
- `self-update` 检测包管理器安装（`Cellar/tokenboard/<版本>/bin/tokenboard` 与
  `apps/tokenboard/<版本|current>/tokenboard[.exe]` 布局，含自定义 Homebrew 前缀与
  `SCOOP`/`SCOOP_GLOBAL` 根目录）：不再替换包管理器持有的二进制，输出 `managedBy`
  并提示改用 `brew upgrade` / `scoop update`，避免双头更新（发布通道本身仍延后）。

### Fixed

- 第十轮全维度评审修复（Web）：`daily-self-heal` 的 totals 阶段游标（`cursor_user_id`）从未落盘——`writeState` 只写 `state.cursor.userId`，忽略 totals 阶段的 `state.cursorUserId`，用户数超过单页（50）时每 tick 都从第一页重扫，第二页之后的用户 totals 永不修复、orphan 清理阶段永不执行（与 `server.ts` 注释承诺的「超过一页也收敛」直接矛盾）；已修复落盘并补 51 用户跨页回归测试（变异验证：回退修复该测试变红）。设置页「设备/已连接」不再把合成的 legacy 凭证组计为设备——dashboard 的 `device_stats` 永远看不到该合成组，两页口径重新对齐。
- 第十轮全维度评审修复（Go）：自更新查找缓存 `self-update-check.json` 不再把 `TOKENBOARD_RELEASE_BASE_URL` 原文落盘（该变量可能含 `user:token@host`，改存 SHA-256 摘要，旧格式记录自动视为缓存未命中）；`upload-deferral.json` 的读取改为逐条目容错（一个结构畸形条目不再让整个文件作废、连带丢掉其它来源记录的地板值；写侧剪枝语义保留，clear 一个畸形条目仍会清洗共享文件）；tar 条目数恰好等于上限时不再误报 "more than"，上限边界处的解析错误改报 invalid 而非 more than；`shadow` 子命令的过时注释订正（`--hook` 经 `TOKENBOARD_HOOK_MODE` 显式传入子进程）。
- 第十轮全维度评审修复（skill/升级）：skill 目录替换前校验目标「为空或含 SKILL.md」，防止误配置的 `--skill-dir`/`TOKENBOARD_SKILL_DIR` 指向无关目录（例如 `~/.codex`）时整目录被替换且备份在成功后删除；bootstrap 安装（setup / install-collector / 一次性迁移）在 feed 的 latest 低于已装版本且未显式钉 tag 时保留已装二进制（与 Go `self-update` 的防降级规则对齐）；客户端恢复（swap 中断后）只恢复「最新且能应答 `version`」的备份，半写/截断的备份不再被恢复成坏二进制；staging `workDir` 清理改为 best-effort（已被占用的旧 staging 不再把已完成的升级拖进 archive fallback 重跑）；win32 repair 失败与 fallback 失败的错误输出提示保留的旧树位置；补全 ref 校验（本地 `origin/x` 分支冒充）与 skill 目录守卫的回归测试。
- 第十轮全维度评审修复（P3 收口）：skill 自更新对齐二进制的同核心歧义拒绝（`ambiguousSameCoreRelease`，pinned tag 不受影响），bootstrap 降级守卫对自定义 feed 的预发布后缀按同一规则处理（补 pinned 安装与歧义保留测试）；`credentials-lock` 的判活优先比对进程启动身份，持有者崩溃后 PID 被复用时陈旧锁不再等到超时（无身份记录的旧锁行为不变）；launcher 的 skill 恢复源匹配在 win32 上忽略配置与磁盘路径的大小写差异；`refs/tokenboard/pre-upgrade/*` anchor 只保留最近 20 个；upgrade 与 install-collector 在换入前清除 PID 命名的残留备份目录（best-effort）；`assertReplaceableSkillDir` 的错误文案给出修复通道（删除损坏树 / `tokenboard self-update skill` / 修正目录指向），ENOTDIR 与 archive fallback 接入均有测试；自更新查找缓存的旧明文形态补回归测试（读取即 miss、成功后改写为 SHA-256）；`EnsurePrivateDir` 在 `MkdirAll` 后复检链接/reparse（收敛 TOCTOU 窗口）；`upload-deferral.json` 注释订正为「`dropped` 是文件级」；skill-swap 租约对睡眠挂起的抢占以注释记录（quarantine 协议保证误抢只失败不损坏）；AGENTS.md 的冻结窗口解除口径补全 checkout 内树的路径。
- 文档：AGENTS.md 与 `docs/specs/go-client-spec.md` 的发版时序条目改为如实描述「GA 迁移已先行、v0.5.0 发布关闭 skill 冻结窗口」，并写明 checkout 外 skill 树的真正自动解除条件（≥0.5.0 二进制执行的下一次更新，即 v0.6.0，或装好 v0.5.0 后手动 `tokenboard self-update skill`）；spec §6.2 补录会话根解析语义（逐组件展开 + `EvalSymlinks` 收尾）；spec 索引状态行去版本号，发版清单补记 CHANGELOG 头句（`计划 vX.Y.Z`）与 spec 状态行的更新要求；`version.test.ts` 的 SKILL.md 锚与 tag 闸门对齐（同时要求 `> vX.Y.Z (`），归档反向断言补 `*.test.mjs`。

- 第九轮全维度评审修复（Go）：junction 位于会话根**中间组件**时（例如把 `~/.codex` 整体用 `mklink /J` 挪盘），`filepath.EvalSymlinks` 因 Windows 上 ENOTDIR=ERROR_PATH_NOT_FOUND 被 `fs.ErrNotExist` 吞成「工具未安装」而静默丢源；根解析改为逐组件展开 reparse 点并补 win32 中间 junction 测试。展开完成后仍以 `EvalSymlinks` 收尾规范化——Windows 上它是句柄级 realpath，会把 8.3 短名（`C:\Users\RUNNER~1`）展开为长名，与配置比较的旧行为保持一致。`symbolic-ref` 改读完整 ref，避免本地 `origin/topic` 分支冒充远端默认分支；`ClearDeferral` 写回时与 `RecordDeferral` 一样剪掉无法解析的条目；reparse 注释与 spec 限定 libuv 1.49.2+（Node 22.23.4+）。
- 第九轮全维度评审修复（skill/脚本）：ZIP archive fallback 补上 win32 换名后的 relink（此前与主计划同构却漏掉，Windows + ZIP 镜像机器升级后依赖全断链）；win32 repair 期间保留旧目录，repair 成功后才删（此前 repair 失败无回滚），repair 后的清理为 best-effort（杀软/索引器短暂占用旧树不再把已完成的安装翻成失败），archive fallback 成功后清理本 run 保留的旧树备份（避免整份重复 checkout 常驻）；`install-collector` 的配置写回移入 self-update 锁内、失败改为先释放锁再退出、state 目录守卫统一单行错误；备份匹配要求 stamp 前的头部与目标前缀完全一致（此前 `tokenboard.backup-old.backup-<stamp>` 会被恢复/误删）。
- 第九轮全维度评审修复（Web 与文档）：设置页「设备/已连接」与「72h 未同步」只计仍有活动上传 token 的设备（与 dashboard 同口径），并补 sqlite 行为测试（EXISTS 翻转会红）与设置页单测；SKILL.md/CHANGELOG 订正 v0.4.0 的 skill 刷新描述：0.4.0 完全不刷新 skill 树（此前称「只 fast-forward checkout」与代码相反）。

- 第八轮全维度评审修复（客户端/skill）：非 git collector 的替换改为在 staging 树内先 `pnpm install` 再换入（此前先换入、失败后 live 树无依赖且备份已删）；Windows 上换名会让 pnpm 创建的绝对目标 junction 悬空（真机验证：换名后 `require.resolve` 报 `MODULE_NOT_FOUND`，补跑一次 `pnpm install` 即修复），故 win32 在换入后追加一次同参数 install 重新链接；`install-collector` 的 git 安装链补 `self-update.lock`（与其它安装入口同锁，含 state 目录双重 symlink 检查）；hook 因采集锁忙（75）触发的 transient 重试不再被 cooldown 窗口拦下（恢复 SKILL.md 承诺的分钟级重试）；Antigravity statusline 错误日志只记 errno code 或脱敏消息（不再写入含本地路径的原文）；setup 的 feed 预检在消耗配对码前拒绝非 loopback 的 http 地址；`notify` 的空串 `TOKENBOARD_SCHEDULE_TIMES` 视为未设置（与同文件其它 env 规则一致）；`recoverOrphanedBinary` 只恢复带时间戳的真备份（共享前缀的兄弟文件不再可能被当成客户端恢复）；`build-skills-archive.sh` 排除测试辅助文件。
- 第八轮全维度评审修复（Go 客户端）：会话树内的 Windows reparse point（junction、volume mount point、OneDrive/Dropbox 云占位）一律按链接拒绝（此前被当作普通非 .jsonl 条目静默跳过；libuv 把任何 reparse entry 都报成链接，TS 对同一布局整源 fail-closed/跳过，两侧口径一致），symlink 白名单与 `RootBoundary` 也经 junction 解析后再比对；SMB/NFS 上目录 fsync 的 EINVAL/ENOTSUP 不再阻断 skill 换入（fsync 降级为尽力而为）；`origin/HEAD` 不指向 `origin/` 分支时拒绝自动 pull（对齐 Node launcher）；git 失败消息优先取 `fatal:`/`error:` 行；`upload-deferral.json` 写回时丢弃无法解析的条目（与 TS 读侧校验一致）。
- 第八轮全维度评审修复（Web 与文档）：dashboard 的「已连设备」计数只算仍有活动上传 token 的设备（撤销后计数回落）；去掉两个源文件的 UTF-8 BOM；公开卡片限流注释订正（缓存命中仍付一次常量成本的可视性读）；AGENTS.md 的 shadow fixture 源数目与限流策略清单、SKILL.md 的 skills 资产时序订正。
- TS collector 撞进程采集锁（另一轮 sync/preview 在跑）超时后按瞬态退出码 75 上报而不再
  报永久失败：任意命令与 hook 模式一致（Go 客户端 `withRunLock` 一直如此），调度器改为
  延后重试而不是清队列信号并退避 10 分钟；来源游标锁超时仍按普通失败上报（与 Go
  `classifyFailure` 一致）。上传成功后的 backoff 清理失败只告警，不再让整轮同步失败。
- 日报历史卡片显示保留窗口内的全部行，不再把显示上限按「保留天数 × 单订阅时间点数」
  推导（多订阅或改过 schedule 的账号会被静默截掉旧行、撤销分享入口不可达）；行内同时
  标注时区，同一本地时刻的跨时区行可区分。历史列表测试改用单事务批量插入，
  `reportHistoryCandidateCap` 的「保留最新 5000」由测试钉住。
- 匿名 JSON 接口（设备配对、重连配对码、公开卡片预览）改用带上限的流式 body 读取
  （16 KiB），不再在 schema 校验前整段缓冲平台 100 MiB 上限的请求体；
  `POST /settings/devices` 与 `POST /settings/profile` 补每用户写限流（`devicesForm`
  30/分、`profileForm` 20/分）：token 旋转每次插入新 token 行与 365 天审计行，此前
  脚本循环可直接放大写入。
- Go 会话根解析把 Windows junction 当链接根处理（Go 1.27 下 junction 经 Lstat 报
  `ModeIrregular`，此前被误判为「不是目录」；TS 侧 libuv 报链接并接受）：无链接策略时
  跟随，`RejectRootSymlink` 下与符号链接同样走允许清单；根解析跟随 junction 链到真实
  目录，与 TS 行为对齐。
- Go 自动 pull 与 launcher 的 collectorDir 解析对齐（`config.json` 的 `collectorDir` →
  `TOKENBOARD_COLLECTOR_DIR` → `<configDir>/TokenBoard`，与 upgrade/sync 的 config
  优先顺序一致；此前用 STATE_DIR 推导，分离安装下永远报「not the TokenBoard
  checkout」）；支持 `repoRef` 钉定分支（`TOKENBOARD_REPO_REF` 环境变量优先、
  `config.json` 的 `repoRef` 次之；tag 形 pin 拒绝自动 pull，与 Node 自动升级一致），
  并显式 `git pull --ff-only origin <verifiedBranch>` 而不是让
  `branch.<name>.merge` 决定目标。
- Go 客户端对齐 TS 的 `Retry-After` 数字前缀解析（`Number.parseFloat` 语义，`"120s"`
  按 120 秒生效而不是退回默认窗口）；http 端点的 loopback 主机名大小写不敏感
  （`http://LOCALHOST:8787` 不再被拒）；skill 暂存树换入前同步全部目录项（更深一层的
  掉电保护）。
- CI 触发路径补上 collector/Go 镜像测试直接读取的两个 ingest 契约文件
  （`apps/web/app/features/ingest/error-details.ts`、`repository/outcomes.ts`），
  服务端单独修改时镜像测试会重跑；`web.yml` 增加 `pnpm --filter @tokenboard/web build`
  步骤，打包期错误不再等到 Workers Builds 才暴露。文档订正：`docs/specs/go-client-spec.md`
  §6.2 的 `release` needs 列表与文件型源数目、`AGENTS.md` 的
  `apps/web/scripts/check-production-config.mjs` 路径与用户级限流策略清单。
- binary 客户端保留 git checkout 时继续升级该 checkout：迁移后的 skill 脚本不再冻结在
  迁移时的提交（官方安装都在 checkout 内运行 setup）；skill 树在 checkout 之外的安装
  （`TOKENBOARD_SKILL_DIR`）不跑该升级，避免把 release 钉定的树覆盖成默认分支。Go 自动
  刷新对 checkout 内的 skill 目录不覆盖，改为快进标准 TokenBoard checkout；launcher 认可
  Go 写的 skill 备份名，Go 换入中断后可被自动恢复（恢复前延迟复检，不会撞进正在进行的
  换入）；skill 换入后补目录 fsync、清理遗留暂存树。
- GA 自动迁移守卫补齐：默认迁移回调转发 `--client git` 等运行参数、按 CONFIG_DIR 语义
  安装二进制（不再误用 STATE_DIR）、跳过记录了 fork `repoUrl` 或 `repoRef` 的 checkout；
  `install-collector` 与 `setup` 的裸重跑按 `perSource` 映射的共识选择缺省客户端
  （checkout 向保持 git，binary 向维持 binary），不再把存量安装翻到与映射相反的一侧，
  避免 `--source all` 因映射不一致而 fail-closed；具名 source 仍按映射。
- 缺省分支 ref 不再算作显式源选择：官方安装页固定透传的 `--repo-ref master` 曾把新装
  一律判为 git 安装，且 `upgrade` 的迁移守卫会跳过任何记录了 `repoRef` 的 checkout，
  pre-GA 官方安装因此永远等不到自动迁移。`--repo-ref master`/`main` 现在按缺省源处理
  （`install-collector`/`setup` 解析为 binary 缺省，迁移守卫放行），安装页与 device-link
  重连命令不再向 `setup` 透传默认分支 ref。记录在案的 `clientType: 'git'` 仍是回滚标记，
  照旧阻止自动迁移。
- Web：`/api/v1/ingest` 与 `/api/v1/ingest/check` 的请求体上限改为流式计数，缺失或
  少报的 `Content-Length` 不再绕过检查，超限请求在越过上限时即返回 413、不整段读入内存。
- Web：日报历史唯一键把订阅时区编码进 schedule slot（`<timezone>#<date>T<time>`）：
  同一属主两个订阅在不同时区、同一本地时刻投递时不再撞 `(user_id, report_date,
  schedule_slot)` 唯一索引——此前第二份日报不写入历史、分享链接复用第一份的行。既有
  行（无前缀）照旧解析与展示，pending slot 原样沿用。
- Web：日报历史列表的 SQL 增加保守日期下界（UTC 当天 − 保留天数，任何时区的窗口都不
  会早于它）与候选行上限，逐行时区过滤后再按调用方的显示上限截断——此前 LIMIT 先于
  过滤执行，多订阅或时区切换后窗口内的旧行会被静默截掉。
- Go：自动刷新 skill 时快进标准 checkout 前，与 TS 自动升级路径一致地检查工作树干净且
  停留远端默认分支（脏工作树或非默认分支拒绝拉取，不再移动操作员 checkout 的 HEAD）；
  skill 树暂存文件换入前逐文件 fsync。
- CI：`release` job 改为只在 tag push 时运行（`github.event_name == 'push'`）——
  workflow_dispatch 选择 tag ref 时不再触发发布（此前与「手动触发不可能发布」的承诺
  相反）；go-client.yml 触发路径补 `skills/tokenboard/agents/**`（skills 归档资产的
  输入）；发版 runbook 的 needs 列表与 web CI 状态注记同步至当前实现。
- 测试：share gating 行为测试钉住 fixture 时钟（此前用真实时钟，行 fixture 出窗口后
  shareEnabled/shareRevoked 分支从未被评估）；hook 的两个分词器合并为单一边界机
  （rawQuoted 变体只改引号内转义拼写，转义判定共用同一谓词）。
- Web：日报 webhook 投递中日期/时区计算失败的行改走正常失败记账（记录投递日志并推进
  `next_run_at`），不再因异常跳过记账而永久占据批次头部、饿死后续订阅。
- Web：日报 webhook 投递再加两道门：订阅时区无法解析时在投递前直接记失败并停泊（不再
  每轮重试同一坏订阅）；到期运行不在 `schedule_times_local` 配置槽位上时跳过投递、重排
  到下一个槽位（坏订阅修好后同日重复投递与无限回填不再发生）。
- Web：日报历史的读取与列表截止日改按行内时区锚定（此前用 UTC 日期）：UTC 以西的属主
  在 00:00Z 到本地午夜之间不再看不到自己窗口内最旧的一份日报，历史卡也不再列出点开即
  404 的行。投递后的历史清理改用保守参考日（前一 UTC 日）计算窗口，不再按本次投递的
  本地日期删——订阅跨时区或行内时区与订阅时区不一致时，不再提前删掉别的时区仍覆盖的
  行（读取截止日继续按行内时区逐行判定，二者互补）。
- skill：Claude hook 识别把解析不出 UNC 路径的原始命令按原样拼写重新分词后匹配：分词器
  会把双引号内的 `\\` 折叠成单个反斜杠，UNC 路径永远匹配不上，导致安装重复堆叠
  SessionEnd hook 且卸载无法移除。回退只认脚本参数位，命令在别的参数里顺带提到通知
  路径（或执行的是另一个脚本）不会被误认。
- Web：HTML 错误页同样带 `Cache-Control: no-store`，错误状态不会被缓存住。
- skill：`setup`/`install-collector` 裸重跑在记录了 fork `repoUrl` 或 `repoRef` 时保持
  checkout 安装（缺省 binary 会静默丢掉自定义源）；`install-collector` 对既有 checkout
  执行 `checkout -B` 前先锚定本地提交；`upgrade` 的 skill 换入锁落在 STATE_DIR（与
  launcher 的解析一致，STATE_DIR≠CONFIG_DIR 时不再与恢复流程互斥失效）；`setup` 的配对
  与重连请求加 15s 超时；Go 自动 skill 刷新对 `TOKENBOARD_SKILL_DIR` 与 CLI 一样先 trim。
- skill：Windows 上以反斜杠结尾的状态行/通知命令路径按 `CommandLineToArgvW` 规则加倍尾
  反斜杠，引号不再被吞；skill 换入锁同时覆盖 STATE_DIR 与 CONFIG_DIR（两目录分离时升级
  与 launcher 恢复的互斥仍生效）；launcher 解析目录参数前先 trim。
- `self-update skill`：`--force=true/false` 被正确解析（此前静默按未强制处理）、
  `self-update --force skill` 按用法错误拒绝、显式修复与自动更新共用 self-update.lock
  互斥、修复版本高于运行中二进制时告警并提示 `--tag` 钉版。

### Changed

- 低于支持范围（`^22.23.4 || ^24.22.1 || >=26.12.1`）的 Node.js 不再被硬拒：
  `setup.mjs`/`sync.mjs`/`install-collector.mjs`/`upgrade.mjs` 只打印安全警告并继续执行，
  根 `.npmrc` 移除 `engine-strict=true`（pnpm 安装同样只警告）。被钉在旧 Node 的机器
  保持可用；警告中保留 TLS/解压漏洞与 sqlite/zstd 来源可能失败的说明。`engines` 声明不变。

## [0.4.0] - 2026-12-05

### Added

- 已投递水位（`delivered-watermark.json`）：服务端已写入的行不再重复上传，批次更小、
  重试更少。
- `TOKENBOARD_SKIP_SNAPSHOT_CHECK=1`：跳过上传前的 /check 预检直接上传（默认关闭，
  需显式开启）。
- 上传批量提升到 200 行；服务端 400 点名的行按来源隔离重试，退避按来源分别记账。
- `self-update` 的 release 查找结果缓存 6 小时，定时升级不再每轮请求 GitHub。
- 动态定价目录刷新失败后退避 10 分钟再试。
- Windows 运行锁记录进程启动身份，避免 PID 复用误判他进程。

### Changed

- 上传确认语义对齐服务端 outcomes：不再确认服务端未写入的行；counts 必须与 outcomes
  点名同一组状态。
- 接受新服务端引入的行状态（前向兼容，旧客户端不受影响）；跨轮尊重服务端
  `Retry-After` 的退避下限。
- Codex 会话作用域改用 clonefile 复制，大文件不再整份拷贝。

### Fixed

- 计划任务不再被自身 sync 触发的 reload 踢出（launchd 自 bootout 守卫）。
- 通知 hook 在符号链接路径下能正确识别自我转发链。
- skill 换装锁改用隔离协议：stale/release 竞争不再丢锁，释放前校验持有者。
- 状态目录拒绝 symlink/junction；`self-update` 只在安装成功后记录查找缓存。
- hook/statusline 安装按 launcher 文件存在性回退，失效的 launcher 形式自动重写；
  卸载不再删除仍在使用的 launcher。
- 成功上传后清理延迟文件；凭据环境变量名单按大小写不敏感匹配。

## [0.3.0] - 2026-11-24

### Added

- skill 记录已安装客户端的版本与变更时间；双跑日志记录差异字段名。

### Fixed

- 扫描预算修复：claude、copilot、droid 的读取统一受运行预算约束，超长扫描不再
  溢出预算（antigravity 的读取预算在此前版本已有）。
- arm64 上的时间戳与 codex 金额拆分移出 FMA 融合路径，与 TS 侧逐位一致。
- claude 按报告作用域分别计价，接受带偏移的时区。
- DeepSeek Harness 事件要求真实 JSON number，字符串数字不再被静默接受。
- 工具类来源的读取受调用预算约束；不可读文件显式报告而不丢弃。
- antigravity 的应用缺失报告为 unavailable，不再计为来源失败。
- 上传确认规则与 TS 侧对齐；裸 `--hook=false` 直接拒绝。
- 安全：拒绝 https→http 的 release 重定向与跨主机查找；凭据不进入第三方子进程
  环境（含 `TOKENBOARD_ARCHIVE_URL`）；stderr 逐行脱敏；以 go1.27.4 重建
  （GO-2026-6859）。
- `self-update` 在 Windows 的换装/备份语义：备份名大小写不敏感、busy rename 重试、
  暂存版本不可读时保留已知备份。
- 计划任务卸载与 setup 拒绝回报真实结果；面向操作者的消息不再带本地路径。

## [0.2.0] - 2026-11-12

### Added

- 21 个来源全部改为客户端进程内采集：Claude Code、Codex、Antigravity CLI/GUI/IDE、
  OpenCode、Pi、Grok Build、DeepSeek Harness，以及 amp、droid、codebuff、hermes、
  goose、kilo、copilot、gemini-cli、kimi、qwen、openclaw、zcode 十二个工具来源
  （S1–S5）。
- 原生定价引擎：冻结 ccusage 费率语料、三级查找与别名、camelCase override、
  above-200k 分档，经金样本钉住与 ccusage 一致（arm64 上的 FMA 浮点偏差在
  0.3.0 修复）。
- Copilot 原生适配器（OTel exporter 行、session-state 快照、credit-gap 对账）。
- parity 与 benchmark 两个内部对照工具。

### Changed

- **BREAKING（0.x 内的不兼容变化）**：客户端不再获取、执行或随包分发 ccusage，
  归档中不再包含它，全部来源在进程内完成采集。

### Fixed

- 上传路径加固：强制 https、禁止跟随重定向、上传前过滤越界日期行。
- 凭据从第三方子进程环境剥离，并限制 ccusage 子进程输出。
- 超大会话行跳过而非丢弃整个文件。
- 会话解析器产出的每个 snapshot 都经过校验。

## [0.1.0] - 2026-10-23

首个 Go 客户端 release（tag 注记口径 M0–M7）：契约层与金样本、上传与退避、
运行锁、CLI、当时九个来源的采集（Claude Code、Codex、Antigravity 三源、OpenCode、
Pi、Grok Build、DeepSeek Harness）、动态定价目录、GoReleaser 与 `self-update`
升级通道。
