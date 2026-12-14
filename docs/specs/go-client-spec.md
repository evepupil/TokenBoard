# TokenBoard Go 客户端（clients/go）实施规格

状态：**已实现，已上游合并并发布**（2026-12-01 核对：上游 `evepupil/TokenBoard` 已合并 PR #28；首个 release **v0.3.0** 于 2026-11-24 发布，客户端默认 feed 即上游仓库；M0–M7 全部落地，S1–S5 原生采集取代 ccusage。发版暂停已于 2026-11-24 解除，历史决策见 §11）。上游依据：`docs/research/client-binary-zig-gui-research.md`（调研终稿）。**2026-12-13：v0.7.0 完成退役收尾——TS collector 包主体删除（留墓碑）、shadow 双跑链（§6.2/§6 第 2、3 条）与 `check-deps.sh` 的生成器重铸门禁（§5）一并退役，本 spec 中「TS 侧仍如何」的描述自此为历史记录。2026-12-14：v0.7.1 删除墓碑本体与 `ccusage` 依赖，`check-deps.sh`/`deps` job 与 `ccusage-golden` 语料随二进制来源一同退役，install-collector 的 git 安装路径与 upgrade-utils 步进机制删除，`packageManager` 配置面停止读写（§5/§7 有落地记录）。**
本 spec 是实施契约：实施过程中偏离此处必须先更新本文件。

## 0. 已批准的决策（用户拍板，不重开）

| # | 决策 | 内容 |
|---|---|---|
| D1 | 语言 | **Go**，Web 端（apps/web）留 TS 不动 |
| D2 | 仓库 | **不拆库**：Go client 长期住在 `clients/go/`，无拆仓里程碑 |
| D3 | 依赖策略 | **能用最新就用最新**：依赖跟随 latest，靠「升级门禁」（见 §5）兜底，不做长期 pin |
| D4 | 交付形态 | 单二进制，GoReleaser × 6 平台（darwin/linux/win32 × x64/arm64），免 CGO |
| D5 | ccusage | ~~捆绑 > 探测 > 下载（fail-closed）~~ → **已退役（2026-11-10，S5）**：所有来源在进程内采集，客户端不再获取、执行或分发 ccusage；见 §4 |
| D6 | GUI | 与 CLI 解耦另行立项，不进本 spec |
| D7 | Zig | 不采用 |
| D8 | 前置沟通 | 开工前与上游作者对齐（skill 是上游核心资产，client Go 化改变交付模式） |

## 1. 目标与非目标

**目标**
- `clients/go/` 提供 `tokenboard` 二进制，行为与当时并行的 TS collector（`packages/collector`，已于 v0.7.0 删除）等价：preview / sync / warm-hooks / hook 模式，同一 env 契约（`TOKENBOARD_*`）。
- 迁移完成后 TS collector 进入 deprecated，skill 脚本默认 spawn Go 二进制；`perSource` 开关支持逐来源回滚。
- 升级通道从 git-clone 换成 GitHub Releases + `tokenboard self-update`（rename-swap 保留回滚）。

**非目标**
- 不改服务端（Worker/API/D1 schema）；不改上传协议。
- ~~不替换 ccusage 的解析职责（继续 spawn 其二进制读 Claude Code/Codex 等来源）。~~ → 已改为原生采集（2026-11-10，见 §4）；TS collector 的 ccusage 过渡策略随该包在 v0.7.0 删除而结束；v0.7.1 又删掉了墓碑本体与 `deps` job/`check-deps.sh`，工作区不再声明 `ccusage`。
- 不做 GUI；不做自建定价源；不改 hook 语义（含「hook 模式禁联网」纪律）。
- 迁移期不改 TS collector 的行为语义（冻结只收 bugfix，避免影子基线移动）。

## 2. 仓库布局

```
clients/go/
  cmd/tokenboard/main.go            # 入口，极薄
  internal/
    cli/                            # preview/sync/warm-hooks/hook/self-update 子命令（cobra）
    collect/                        # 编排：source 分类、失败语义、exit 75 瞬态契约
      providers/                    # grokbuild/ deepseekharness/ pi/ opencode/
                                    # antigravitycli/ antigravity/ antigravityide/
                                    # claudecode/ codex/
      sessioncursor/                # cursor JSON v1 读写、增量读取（对应 session-cursor*.ts）
      jsonl/ sqlite/ zstd/          # 共享底层
    upload/                         # ingest/check/重试/退避 pause
    pricing/                        # 定价目录 fetch/cache/静态、ccusage override 生成
    contract/                       # UsageSnapshot + 全部 fail-closed 校验（对应 usage-core）
      contract.json                 # 由 packages/usage-core 导出的 JSON Schema（生成类型）
      goldens/                      # 金样本：TS 导出的接受/拒绝+哈希清单
    state/                          # 状态目录、renameAtomic、flock
    platform/                       # launchd/systemd/schtasks、symlink 守卫
    ccusage/                        # 报告契约：解码、normalize、有序 JSON、凭据剥离、report.go 接缝（见 §4）
  testdata/                         # 金样本与 fixture 语料（原与 TS collector 共用语义；后者删除后由 internal/fixtures 唯一维护）
```

## 3. 硬契约（每条都要有专门测试，违反即 bug）

1. **snapshotHashPayload 字节级一致**：SHA-256 输入是键序固定、无空格的规范化 JSON。Go 侧**手工拼键序**，禁止依赖 `encoding/json` 的 map 序列化。金样本覆盖：全字段/缺字段/costUnavailable 来源/unicode 模型名。
2. **cursor JSON v1 双向兼容**：TS 写 → Go 读 → Go 写 → TS 读，内容零差异（含 sha256+mtime+size+offset+pendingUpload、codexHookProfileHash、commit 前校验、缺失文件清理）。这是 per-source 灰度的前提。
3. **usage-core 全部校验语义**：来源枚举（`usageSources`，当前 21 个，含 12 个 ccusage 工具来源）、cacheRead≤total、costUnavailable 来源 costUsd 必须 0、token/cost 上限、时区校验（嵌入 `time/tzdata`；金样本覆盖 Intl 边界，如 `Etc/GMT+5` 反号）。Intl 接受的偏移标识符（`±HH`、`±HHMM`、`±HH:MM`，时 00–23、分 00–59）由 `contract.LoadLocation` 以固定偏移支持，日期归属与 Intl 一致；ICU 缩写（如 `CST`、`EST`）依赖 CLDR 表、Go 无法复刻，仍按 `Invalid timezone` fail-closed 拒绝。**时区接受集偏差不止一种（2026-10-24 实测双向对照）**：Intl 接受而 Go 拒绝——`US/Pacific-New`、`SystemV/EST5`、`SystemV/YST9YDT`、`Canada/East-Saskatchewan`（方向安全：拒绝而非算错）；Go 接受而 Intl 拒绝——`posixrules`（tzdata 里真实存在的一个文件；方向危险：会采集成功、却因服务端用 Intl 校验而永久 400，5 次后进入 24h 上传暂停）。`local`/`factory`/`posixrules` 已列入 `goOnlyZoneNames` 显式拒绝，并有表驱动测试；新增此类名称须同时补测试与本节。
4. **env 契约不变**：`TOKENBOARD_ENDPOINT/UPLOAD_TOKEN/TIMEZONE/SOURCE/SINCE/UNTIL/HOOK_MODE/STATE_DIR/FAIL_ON_SOURCE_ERROR/CCUSAGE_CONFIG/CODEX_SYMLINK_ROOTS_JSON/…` 与 TS 逐一同名同义；`transientSyncExitCode=75` 保留。
5. **stderr 行为契约**：skill 脚本按行解析 stderr（脱敏、进度、跳过形态），Go 输出格式对齐。
6. **providers 语义陷阱清单**（平移时逐条带 fixture 测试）：Pi cacheWrite+cacheWrite1h 双档与 entry-id 去重；Grok 面值入账+cachedRead 拆 fresh；DSH 多帧 zstd+尾帧截断容忍+seq 去重；OpenCode SQL 投影+只读打开；Antigravity 原文不落盘+bounded 扫描+cursor 上限；Codex 混合模型对账+重试消息前缀耦合+symlink 策略；costUnavailable fail-closed；ccusage 工具族子命令映射（gemini-cli→`gemini`）与「空 daily 报告短路、不跑 session」两侧同口径。

**来源枚举 parity 的专项测试（2026-10-25，随 PR #25 的 12 个工具来源补齐）**：金样本只覆盖 hash payload、不覆盖来源集合，所以 `contract_test.go` 的 `TestUsageSourcesMatchUsageCore` 用硬编码的 21 项声明序列断言 `AllSources()` 的顺序与内容——两侧任何一边加来源都会先红。退役前的 CI `shadow` job 曾把 12 个工具源加入逐源循环（干净 HOME 下两侧都应报空 match；该 job 已随 shadow 链在 v0.7.0 删除，子命令名映射现由 `ccusagetool` 包的映射测试钉住，见 AGENTS.md）。

## 4. ccusage 集成（已退役）

**2026-11-10（S5）起：Go 客户端不再获取、执行或分发 ccusage。** `claude-code`、`codex` 与 12 个工具来源都由 `internal/collect/adapters/*` 在进程内产出与 ccusage 同形的报告，经共享的 `NormalizeCcusageDailyJSON` 归一化。`internal/ccusage` 只剩报告契约（decode/normalize/有序 JSON/`ScrubCredentialEnv`）和 `report.go` 的 `CommandOptions`/`CommandRunner`/`ReportCommand`/`WithConfigArgs` 接缝；`internal/ccusage/{acquire,exec,runner}` 已删除，`cmd/tokenboard` 的 `main_test.go` 用 `go list -deps` 断言三层不进二进制。发布归档只含 `tokenboard[.exe]` 与 `README.md`；升级时发现旧版留下的 `ccusage` 会提示并原地保留。`TOKENBOARD_CCUSAGE_BIN`、`TOKENBOARD_FORCE_PACKAGE_RUNNER` 与 Go 侧的 `TOKENBOARD_PACKAGE_MANAGER` 已无读取者；`TOKENBOARD_CCUSAGE_CONFIG` 保留（显式定价覆盖表仍然生效）。证据：`docs/research/2026-11-05-claude-native-parity.md`、`2026-11-08-codex-native-parity.md`、`2026-11-09-tools-native-parity.md`、`2026-11-09-copilot-native-parity.md`、`2026-11-10-s5-flip-coverage.md`、`2026-11-10-native-vs-ccusage-benchmark.md`、`2026-11-10-s5-post-flip-dual-run.md`。

以下为退役前的设计，保留作历史记录。优先级：**捆绑 > 探测 > 下载**。
1. **捆绑**：CI 从 npm registry 下载 `@ccusage/ccusage-<platform>-<arch>@<version>` tarball，验 `dist.integrity`（sha512），随 GoReleaser tarball 分发；安装脚本放 `<configDir>/bin/`（`TOKENBOARD_CONFIG_DIR`，缺省即 `~/.tokenboard/bin/`）。MIT 再分发需附许可声明。
2. **探测**：PATH 上已有 ccusage 可用；版本与 client 期望不符 → stderr 告警（不拒绝）。
3. **下载**：sync/preview 时检测两者皆无 → 下载期望版本到 `<configDir>/bin/`，sha512 不符即拒用。**hook 模式禁止下载**（禁联网纪律），只用已有版本否则该 source unavailable。（当前 Go/TS collector 都没有 `doctor` 子命令。）
- 版本策略（D3）：`clients/go/internal/ccusage/version.go` 记录期望版本；升级依赖时跑 §5 门禁。期望版本一般等于 TS 侧 package.json 的版本（升级同 PR 双改）。

## 5. 依赖升级门禁（D3 的兜底机制；**2026-12-14 随 v0.7.1 整体退役，本章为历史记录**）

**v0.7.1 落地记录**：墓碑包删除后，工作区不再声明 `ccusage`，`check-deps.sh` 失去唯一的二进制来源；该脚本、`deps` job 与 `ccusage-golden` 语料随之删除（金样本自 v0.7.0 起已冻结并由 Go 测试对提交字节自校验，人工重铸按各生成器脚本头的配方用 `CCUSAGE_BIN` 执行）。以下为退役前的形态：

`clients/go/scripts/check-deps.sh`（CI 跑；已实现，金样本在 `clients/go/testdata/ccusage-golden/`）。S5 之后这层门禁的作用只剩「金样本仍能从冻结的 20.0.33 二进制复现」——客户端本身不再依赖 ccusage，CI 通过墓碑 `packages/collector/package.json` 的依赖提供该二进制：
1. 对 ccusage：取固定 fixture 会话树，用二进制跑 `claude daily --json --breakdown` / `claude session --json`（含 `--config clients/go/internal/pricing/ccusage.json`——Go 侧拷贝自 2026-12-12 起为唯一权威，collector 侧副本与其 CI diff gate 已随 v0.7.0 删除；与原采集调用同形），键序规范化后与金样本 diff；shape 变化 → 退出码 1，人工审后 `--update` 重铸。版本闸门：二进制版本必须等于金样本冻结的语料版本（`check-deps.sh` 内的字面量），否则直接拒绝。旧/新双版本对照留给 CI 传入 `CCUSAGE_BIN` 两次调用。
2. 对 Go 依赖：常规 `go build`+ 全量测试即为门禁；`go.mod` 无 pin 压力，常规 dependabot/手动升级。
3. **五个 per-adapter 生成器的 `--check` 已随 v0.7.0 退役（issue #59）**：各 adapter 金样本冻结，由 Go 测试对提交字节自校验；生成器只在人工审查后按脚本头配方重铸。退役理由与替代覆盖记录在 §7 退役条目。
- JSON 输出上游无 schemaVersion、无 CHANGELOG —— 第 1 条的 shape 门禁仍是唯一防线，不可省。

## 6. 影子验证（语义等价的保证，三层；第 2、3 层已随 v0.7.0 退役，留作历史记录）

1. **fixture 测试平移**：TS 测试的输入文件树（JSONL/SQLite）直接复用为 Go golden 输入，期望值提取为 golden JSON；按 provider 分批。
2. **`tokenboard shadow` 命令**（已实现；**2026-12-13 随 v0.7.0 整体删除**，其 CI 与 Go 侧替代门禁见下）：同 env 下运行 TS `preview` 与 Go 采集，两组快照按 snapshotKey（source/usageDate/timezone/model）排序规范化 diff（剔除 collectedAt——按 hash payload 比较），非空即 exit 1 输出结构化差异（`onlyInTs`/`onlyInGo`/`differing` 字段级；`liveWrite` 单列可归因于当天活写的行，不计入失败）。隔离方式：两侧各用独立的临时 `TOKENBOARD_STATE_DIR`（比 spec 原定的 `TOKENBOARD_SHADOW=1` no-op 写更直接：真实 cursor 完全不可达），preview 本身不上传；hook 模式由 `--hook` 显式给出、不从环境继承（不给就清掉 `TOKENBOARD_HOOK_MODE` 保证全量语义）。shadow **不占用真实的 `collector-run.lock`**（2026-10-21 修，`cd4c75e`）：两侧都不写 cursor，占锁保护不了任何东西，却会让整机的定时同步/hook 在锁上等 35s 后报「Timed out waiting for cursor lock」——当日 18:00 的定时同步就是这样失败的；代价是对比期间与并发 sync 同时读 session 文件，只读不冲突。需要 `TOKENBOARD_COLLECTOR_DIR` 指向 checkout（`packages/collector/src/cli.ts` 必须存在），子进程用 `node --import tsx`。CI 中全部 home/工具目录 env 指向 fixture（`XDG_DATA_HOME/CODEX_HOME/DSH_HOME/GROK_HOME/PI_CODING_AGENT_DIR/…`），不依赖真实用户数据。**CI 门禁已接入（2026-10-21）**：workflow 的 `shadow` job 先跑 `cmd/shadow-fixtures` 生成六个文件型源（claude-code、codex、opencode、pi、grok-build、deepseek-harness）的 fixture 树并导出 env，再逐个跑 `tokenboard shadow --source <s>`（claude-code / codex 另跑一次 `--hook`，覆盖生产实际使用的增量路径），任一 diff 即失败；`release` 以 `needs: [test, typecheck, baseline-test, skill-windows, deps, native-pricing, shadow, release-dry-run]` 为前置。antigravity 三源中 `antigravity-cli` 已进 CI（fixture 由 `cmd/shadow-fixtures -antigravity-root` 生成——与 Go-only 金样本共用 `internal/fixtures` 的同一写入器；两侧都按 HOME 解析 conversations 目录）；GUI 两源需要 language-server，暂不进 CI 门禁。**已知限制（2026-10-21 实测）**：两侧顺序扫描，正被写入的源（如活跃 Claude Code 会话）会在当天行上出现竞态差异——第二次扫描读到更多字节，pro-rata 成本分摊随之偏移；全量路径用 `--until <昨天>` 比较已沉降的日期即可。`--hook` 与 `--until` 互斥（两侧都以 usage error 拒绝：hook 的窗口来自 cursor 变更日期而非参数），所以 hook 路径的对比**无法排除当天**。当天行的活写竞态不再需要人工判断：`shadowReport.liveWrite` 按三条件自动归因（见 §11 M7「活写竞态根因」），只有无法归因的行才计入 `differing` 并 exit 1。本机真实数据验证：codex 近 14 天 3 条快照 match；claude-code 排除当天后 184 条快照 match（当天行的差异经确认为上述活写竞态，非语义缺陷）。**会话树 reparse 边界（2026-12-10）**：两个 walker 拒绝一切 `ModeIrregular`/`ModeSymlink` 条目，与 libuv 1.49.2+（Node 22.23.4/24.22.1 内置版本）「任何 reparse point 一律报 `UV__DT_LINK`」对齐（junction、volume mount point、cloud 占位文件与目录同一规则；cloud 目录占位在 Go 里是 `ModeDir|ModeIrregular`——cloud tag 不是 name surrogate，目录位保留）。mode 层看不见的残余仅两类：DEDUP tag（Go std 当普通文件 → 读取；libuv 报 LINK → TS 跳过/报错）与 AF_UNIX（Go 报 `ModeSocket` 被跳过；TS 报 LINK 带诊断跳过），两者仅在 Server dedup 卷或 `.jsonl` 命名的 socket 上理论存在，效果是「跳过 vs 报错」，不会读错数据。低于 libuv 1.49.2 的旧 Node 仍可运行（版本下限只警告），该版本下目录型 reparse 的 dirent 分类不同，双跑可能分叉，记录在案不追。allowlist/boundary 侧另有一处推断级残余：junction 目标以 volume-ID 存储时 `os.Readlink`（winreadlinkvolume 默认 1）返回 `\\?\Volume{...}` 形式，与盘符形式的配置比较可能被判 outside（fail-closed，未真机复现）。**根解析（2026-12-11）**：根路径自身或**中间组件**是 reparse 点（例如把 `~/.codex` 整体 `mklink /J` 挪盘）时，`resolveRootLinks` 从卷根逐组件 `os.Readlink` 展开（32 跳上限，自引用 fail-closed），展开完毕后再调一次 `EvalSymlinks` 做规范化收尾——Windows 上它是句柄级 realpath，会把 8.3 短名（`C:\Users\RUNNER~1` → 长名）一并展开；`EvalSymlinks` 失败（剩余组件含 cloud 占位等）则保留展开形式，由调用方 `Stat` 定夺。不能直接用 `EvalSymlinks` 的原因：它只跟随 `ModeSymlink` 组件，中间 junction（`ModeIrregular`）令其返回 ENOTDIR——Windows 上等于 ERROR_PATH_NOT_FOUND，会被 `fs.ErrNotExist` 吞成「工具未安装」而静默丢源（上游 golang/go#82447）。symlink allowlist 与 `RootBoundary` 的比较同样走这一个展开函数。
3. **生产双跑**（**2026-12-13 随 v0.7.0 退役**：`shadow-dual-run.mjs` 已删除，`status.mjs` 不再输出 `shadowDualRun` 块）：本机 crontab TS 上传 + Go shadow 7 天，人审无 diff 后切换。**已实现（2026-10-21）**：`node skills/tokenboard/scripts/shadow-dual-run.mjs` 逐源跑 `tokenboard shadow`，把每源一条 JSON 记录追加进 `~/.tokenboard/logs/shadow-dual-run.jsonl`，供人审。设计要点：不安装任何计划任务、不上传、不碰真实 cursor（shadow 两侧各用临时 state dir）；判定四态 `match`/`diff`/`not-installed`/`busy`——来源未安装不算失败（具名 `--source` 在两侧都是 fail-fast，错误文案直接匹配），与并发 sync 抢锁超时同样不算 diff，只有 `diff`/`error` 才 exit 1；`--until <昨天>` 只透传给 claude-code/codex（其余源不支持该参数），用于把正在写入的当天排除在比较之外；`--since` 缺省时按 `sync-options.mjs` 的 `readSince` 取与定时同步同一个 lookback 窗口（2026-10-21 修，`2ee83de`——此前文档写「默认取 config lookback」但代码根本没算，传给 collector 的是空值，collector 把空值当全量历史，于是双跑比的是几个月的数据、而生产只传 7 天）；`codexSymlinkRoots` 与 `TOKENBOARD_CCUSAGE_BIN` 按 `sync.mjs` 同口径注入，否则符号链接归档与两侧 ccusage 版本差异会造成假 diff。本机实测（2026-10-21）：claude-code 277 条 match、codex 3 条 match、grok-build 4 条、deepseek-harness 4 条，opencode/pi/antigravity-cli 为 not-installed。
- 限制（2026-10-21 更新）：影子默认覆盖全量 preview 语义；`--hook` 让两侧都改走 hook 增量路径，因此 hook 路径本身现在也能被门禁与双跑覆盖。仍未覆盖的是「真实 cursor 状态」——shadow 两侧都用全新的临时 state dir，测的是 hook 路径在冷 cursor 上的行为（首次运行会扫完整个 `--since` 回看窗口），而生产的热 cursor 增量（只有少量文件变更、窄 ccusage 窗口）仍靠单测 + 切换后小流量观察。（2026-11-10 补充：热 cursor 已用复用 state dir 的两次 hook 运行单独验证过 claude-code 与 codex——追加真实会话内容后，产出的绝对状态都与全新冷扫逐键、逐字段一致；见 `docs/research/2026-11-10-hot-cursor-incremental.md`。仍未覆盖的是文件 compaction/整体重写（只测了追加），以及 Windows / Linux 上的表现。2026-11-11 已在真机补上后半条：Ubuntu 24 核与 Windows amd64（管理员、MinGW gcc）上 `go vet` 干净、`go test ./... -race -count=1` 各 43 个包全绿（Windows 为原生 race 检测），Linux 的四个交叉构建与三个交叉 vet 通过、`gofmt -l .` 为空；skill 测试 871 条在 Linux 全过、Windows 862 过 + 9 条显式平台能力跳过（权限位、信号、pid 复用）；真实数据双跑 Linux 61 条快照仅 1 条 `costUsd` 差异（G2 费率边界）、Windows claude-code 与 codex（近期窗口）均 match。见 `docs/research/2026-11-11-windows-linux-verification.md`。2026-11-11 同日补上最后一项 compaction / 整体重写：claude-code 与 codex 的文件缩小、同尺寸改写（mtime 变化）、整体重写（前缀也变）三类场景，热 cursor 产出的绝对状态均与同一磁盘状态的全新冷扫逐键、逐字段一致，被删除行对应的键不再出现；唯一残余是「已确认条目 + 尺寸与 mtime 同时不变」的重写，需刻意伪造 mtime，且 TS 侧 `sameMetadata` 短路同样不检测。见 `docs/research/2026-11-11-hot-cursor-rewrite.md`。）

## 7. 灰度切换（per-source）

- config 增 `perSource: {"pi":"go","codex":"ts",...}`（缺省全 `ts`）；`sync.mjs buildSyncInvocation` 据此 spawn TS（`node --import tsx …`）或 Go 二进制；env 构造代码两端共用不复制。**已实现（2026-10-21）**：`config.mjs` 的 `readPerSource` 校验映射（`go`/`binary`→Go 二进制，`ts`/`git`→checkout，未知值 fail-closed），`resolveClientForSource` 决定每次调用的客户端——具名 source 用自身条目，未映射的 source 沿用机器级 `clientType`；`perSource` 进入 profile-scoped 键集，`status.mjs` 原样输出。
- **已知限制**：`--source all` 一次只跑一个客户端（TS collector 无"只采集这些 source"的参数，Go 侧也未扩展子集契约）。映射与 `clientType` 不一致时 `all` 运行 fail-closed 报错，提示逐 source 同步或统一映射；不会静默用单一客户端采集全部。
- 回滚 = 字段改回 `ts`（具名 source 的运行即时生效；`all` 运行要求映射与 `clientType` 一致）。**未通过 §3.2 双向兼容测试的 source 不许切**。
- 全部 source 走 Go 且稳定 2 周 → 默认值翻转为 `go`，TS collector 标记 deprecated。**已发生（v0.5.0，2026-12-11）**：缺省客户端翻转完成。
- TS collector 退役（2026-12-12 起，issue #59）：`clientType: git` 与 `perSource` 的 `ts`/`git` 条目自 v0.5.1 起弃用（对仍在 git 模式的安装，`status.mjs` 输出 `tsCollectorDeprecated` 提示与按形态而定的迁移指引；纯 binary 安装不输出；README/SKILL 公告；上游冻结回滚点分支 `ts-collector-final` 指向 v0.5.0，不移动不删除）；v0.6.0 起在 setup/sync/安装入口 fail-closed（已实现：`ts-retirement.mjs` 统一拒绝文案与迁移三步；sync 在升级步骤之后重解析——自动迁移把配置翻成 binary 时同一轮即改走二进制，仍为 git 则拒绝）、v0.7.0 删除 `packages/collector`（保留墓碑 cli 打印迁移指引）。删除之前本包仍是 `shadow` 发布门禁的依赖。阶段 2 进展（2026-12-12）：定价金样本生成器已脱钩——改由 `scripts/lib/ccusage-pricing-overrides.mts`（自 v0.5.1 树的独立副本，机械切片）生成，按接受项仅由金样本 diff 守护、跨语言活参照消失；`ccusage.json` 权威化到 Go 侧拷贝（CI diff gate 保留到删包）。`shadow` 门禁的 Go-only 替代已于 2026-12-12 上线（`TestPreviewGoldensMatchFixtures`：6 文件源 preview + claude/codex hook + antigravity-cli 快照金样本；12 工具源「未安装→空、不发起 session」为 `TestEveryToolSourceSkipsTheSessionReportOnAnEmptyDaily`；GUI 两源不进 CI）。antigravity 语料合并为单一写入器（`cmd/shadow-fixtures -antigravity-root`，shadow job 改调它，`scripts/antigravity-fixture.mts` 同批删除），金样本与 shadow 不再双写。接受项：shadow 曾以真实 ccusage 二进制对 12 个子命令名做哨兵（TS 侧「未安装」与 Go 侧「命令不存在失败」的差异）；Go-only 侧到 3b 前仍由 `check-deps.sh` 的 `gen-tool-goldens.mjs --check` 覆盖：它在真实 20.0.33 二进制上对每一源实跑 `daily`/`session` 子命令（守护的是子命令在真实二进制上可调用与报告形状，不是 TS 侧 collector 的调用代码），3b 删包时该哨兵随之退役、记录在案。shadow 本体按计划在 v0.7.0 同批删除。
- **v0.7.0 落地记录（2026-12-13）**：`packages/collector` 缩减为墓碑（provider/测试/bin 全删，留 package.json + tsconfig + 自包含 cli.ts）；旧 checkout 的自动迁移删除，`sync.mjs` 对解析到 git 的配置在构建 invocation 时即拒绝；`upgrade.mjs` 只剩 `--to-binary`（checkout 升级与 archive fallback 删除，launcher/notify/schedule 迁移并入该命令）；shadow 链（Go `shadow` 子命令、`shadow-dual-run.mjs`、CI `shadow` job 与 `release.needs` 条目、antigravity shadow 调试入口、`packages/collector/ccusage.json` 及其 diff gate）整体删除；`check-deps.sh` 的五个生成器 `--check` 退役，金样本冻结由 Go 测试自校验；`schedule.mjs`/`install-schedule.mjs` 不再注入 `TOKENBOARD_PACKAGE_MANAGER`。上文「3b 前由 gen-tool-goldens --check 覆盖 12 子命令哨兵」的接受项自此兑现为退役记录。
- **v0.7.1 落地记录（2026-12-14）**：墓碑（`packages/collector/` 三个文件）整体删除，lockfile 收缩掉 collector importer 与 `ccusage` 及其依赖；`check-deps.sh`、`deps` CI job 与 `clients/go/testdata/ccusage-golden/` 随二进制来源退役；`install-collector.mjs` 二进制化（`buildInstallCollectorPlan`/`resolveGitInstallOptions`/step runner/self-update lock 段全删），`upgrade-utils.mjs` 删除、仅存的 `hasPinnedSource`/`isDefaultBranchRef` 迁入 `setup-options.mjs`；`packageManager` 面停止读写（`readPackageManager`/`packageManagerCommand`/setup 写入/status 字段删除，profile-scoped 键位保留以冻结存量配形态）。发布说明写明：长期陈旧的 checkout 拉取本版后首轮可能一次性 ENOENT（墓碑已不存在），下一轮升级后的 skill 会给出迁移指引。

## 8. 升级通道

- GoReleaser：6 平台 tarball（3 OS × 2 arch）+ checksums.txt；`tokenboard self-update`：查 Releases → 比较 → 下载 → 验 checksum → rename-swap（新版先 `.new` 落地、`--version` 验证后替换、旧版留 backup）。
- 供应链证明（自 v0.5.0 之后的下一个 tag 起生效，2026-12-11 定稿，见 issue #59）：`release` job 在 goreleaser 发布后用 `actions/attest-build-provenance`（SHA 固定，`subject-checksums: ./dist/checksums.txt`）为 release 资产签发 build provenance；`release-dry-run` 上传同一清单，`attest-precheck` job（触发本 workflow 的 master push，以及仅限分支 ref 的手动 workflow_dispatch 演练；tag-ref dispatch 不签发，避免演练产物占用 tag 的验证身份）预检 OIDC/权限链路，使同类故障在合并日而非 tag 发布中途暴露。attestation 不进 checksums、不随客户端分发，`self-update` 只验 checksums；验证口径见 README「校验 release 产物（可选）」。已接受边界：`draft:false` 先发布后签发（签发失败重跑；工作流缺陷类失败用下一个 patch tag 收口，tag 不移动不删除）；tag 重跑会追加 attestation，旧 subject 悬空即「替换可见」（verify 只证明手头字节的来源与签发者，判断是否被替换需对比旧摘要或旧证明）；attestation 不防篡改、只让篡改可见；每次触发本 workflow 的 master push 的 precheck（以及每次分支演练）会以 snapshot 摘要向公共 Rekor 写入同名（摘要不同）记录，按摘要检索的 verify 不受影响，`--source-ref` 是区分手段。
- 定时升级路径改调 `self-update --scheduled`，**解耦 git 工作树状态**（消解「安装目录=开发仓库→脏树→升级永久跳过」死结）。
- 现存 git-clone 用户：`upgrade.mjs --to-binary` 手动迁移分支——装二进制 + `config.clientType:'binary'`，不删旧 checkout；GA 后 `clientType` 缺省 `'binary'`，但已有 checkout 且无记录字段的老安装先按 `git` 继续跑，默认 feed + 无 `perSource` 的未记录安装在 checkout 升级成功后自动迁移一次；任何已记录 `clientType`（含回滚到 `git`）都保持用户选择，不再自动迁移（自定义 feed 同样不迁移）。**2026-12-13：自动迁移已随 v0.7.0 删除——未迁移的老安装直接收到退役错误，只认显式 `--to-binary`。**
- 包管理器（brew/scoop/winget）：**发布仍延后，客户端检测已实现**（2026-12-06 用户拍板：只做检测、不发包）。检测按目录**结构**匹配（`Cellar/tokenboard/<版本>/bin/tokenboard`、`apps/tokenboard/<版本|current>/tokenboard[.exe]`，大小写不敏感、反斜杠归一，显式 Target 同样解析符号链接后判定），因此自定义 Homebrew 前缀与 `SCOOP`/`SCOOP_GLOBAL` 自定义根目录都能命中，而仅同名目录段不会误报。命中时 `self-update` 不替换二进制，退出 0、手动运行在 stderr 提示改用 `brew upgrade tokenboard` / `scoop update tokenboard`（scheduled 运行保持安静、仅 JSON 带 `managedBy`），stdout JSON 带 `managedBy`（`internal/selfupdate/package_manager.go`）；避免包管理器与 self-update 双头更新。未发布到 winget；winget/choco 布局的检测列入后续。
- 发版顺序与 changelog：tag 前先落发版提交——`CHANGELOG.md`（Keep a Changelog）的 Unreleased 段改成版本号+日期，`clientVersion`、README 徽章、SKILL.md latest release 行同步更新；tag 指向该提交，人工校验 `git show <tag>:apps/web/app/lib/version.ts`、`git show <tag>:README.md`（客户端徽章）、`git show <tag>:skills/tokenboard/SKILL.md`、`git show <tag>:CHANGELOG.md` 均已含新版本（四处一致性另由 `version.test.ts` 在 PR 阶段钉住，tag gate 同样校验）。Release 说明以 changelog 段开头：`gh release view <tag> --json body` 取原 body → 与 changelog 段拼接 → `gh release edit <tag> --notes-file` 写回（`--notes` 是整段替换，必须先保留原 body 作附录）。该顺序自 v0.4.0 之后的下一个 release 起执行；v0.4.0 的 tag 早于版本面提交与 CHANGELOG（历史例外，其 Release 说明已回填），v0.3.0 时尚无 version.ts；已发布 tag 一律不回改。

## 9. 里程碑（出口可验证）

| 阶段 | 内容 | 人日 | 出口 |
|---|---|---|---|
| M0 | 骨架 + 契约层（JSON Schema 生成、金样本、cursor 双向兼容） | 5–6 | §3.1/3.2 测试全绿 |
| M1 | upload/编排/state/锁 | 5 | fixture sync dry-run 与 TS 对照一致 |
| M2 | grok/dsh/pi/opencode + zstd 分帧 | 7 | 影子 diff=0（该批） |
| M3 | antigravity 三源 + 不落盘专项 | 10 | 同上 |
| M4 | claude-code + ccusage 集成层 | 7 | hook 离线行为验证 |
| M5 | codex 全家（context-pricing 对账最大项） | 12–14 | codex 影子 diff=0 |
| M6 | GoReleaser/self-update/skill 改造 | 6 | 干净机 install→sync→self-update 端到端 ✅（本机 stub 发布端点跑通，见 §9 末） |
| M7 | per-source 灰度 + 双跑 + 切换 | 6–7 | 全 source 走 Go，TS deprecated |

合计 ~10–11 周单人；providers 批次可并行压缩。**每批出口标准统一：Go 测试数 ≥ 对应 TS 测试数、影子 diff=0、该批 per-source 切换可用。**

## 10. 风险与缓解（top5，完整 11 项见调研报告）

1. codex 对账语义走样（高×高）→ M5 单列、逐测试平移、禁止「Go 里更好写」式语义优化
2. cursor 兼容破坏→全量重扫/漏传（中×高）→ M0 双向契约测试 + 真实数据双读验证后才许切
3. snapshotHash 漂移→check 去重失效烧 D1 配额（中×高）→ 手工拼键序 + 字节级金样本
4. 迁移期 TS 变更→影子基线移动（高×中）→ **迁移期 TS collector 冻结只收 bugfix**（硬纪律）
5. modernc/sqlite 行为差异（中×中）→ SQL 输出对照测试；硬伤再评估分平台 CGO

## 11. 当前状态与下一步

- **2026-11-15 审查修复轮（全维度 10 份独立审查的确认项，均已修）**：
  - 服务端 upsert 删掉「token 计数全等则冻结 `cost_usd`」的臂：它与同一句里无条件的 `snapshot_hash = excluded.snapshot_hash` 自相矛盾（hash 指向未落库的快照），也正是 D7 决定不加的那层保护。详见设计 spec §9.4.1 的 2026-11-15 修订与台账 §3。回归测试钉住「成本跟随 payload」，并显式钉住「hash 等于该 payload 的 hash」。**这个一致性只对 token 被替换的行成立**：同一句里的 `preserveCodexSessionOnlySql` 臂刻意保留旧 token 与旧 cost、却仍写入新 hash（它的职责就是不让无 token 的 session-only 报告清掉已有用量），所以从行重算 hash 在那一臂上本就不同——这是一条有意的例外，2026-11-16 复核后写进了 upsert.ts 与该臂的注释。
  - `/api/public/model-pricing` 的限流此前只在 `server.ts` 按**原始** pathname 精确匹配，而 Hono 会先 percent-decode 再路由，于是 `/%61pi/public/model-pricing` 绕过 120/60s 的闸（修复前实测：130 并发编码请求 → 130 次目录读取、0 次 429）。现路由内也加同一道闸；入口命中即 return，两者互斥。公开别名命中 Worker Cache 时在限流之前返回、不计费；未命中（含随机 `cursor`）才计一次。
  - `/auth/sign-out` 不再把失败的登出改写成 303：此前 429/401 会让浏览器停在「已登出」页面而会话 cookie 仍有效。**边界（2026-11-16 复核）**：better-auth 1.6.23 的 sign-out 会 catch `deleteSession` 失败并仍回 `{success:true}`，所以 D1 写入失败这一路从应用侧看不见（浏览器 cookie 仍被清，用户在本设备已登出，残留的是服务端会话行）。该错误在库内以 `Failed to delete session from database` 记日志，`wrangler tail` 可见；要从应用侧检出需反签 cookie 再回查 sessions 表，代价大于收益，故不做。
  - `warm-hooks` 在 `TOKENBOARD_HOOK_MODE=1` 下不再静默空转并打印 `{"warmed":[...]}`，两侧都改为拒绝（Go exit 2、TS exit 1，与 `--until` 的既有口径一致）。
  - hook 侧 collector 锁超时（exit 75）不再被 `sync.mjs` 归一成 1，而是透出给 `notify.mjs`，由它打 `transient` 标记、协调员安排 trailing 重试。**2026-11-16 复核修正了这条的初版**：第一版只在 `notify.mjs` 里按 `status === 75` 打标记，但 hook 链路上 `sync.mjs --hook` 早已把 75 折成 1（`canDeferScheduledRun` 排除 hook），所以标记根本不可达、重试从未发生——当时 notify 与 coordinator 两侧的测试各自打桩，中间那段真实组合没有测试，全绿是假绿。现在 `sync.mjs` 对 hook 透出 75，并补了「真实 sync.mjs + 真实客户端」的端到端验证（客户端在锁被占 35s 后 exit 75 → `executeTokenBoardSync` 抛出的 error 带 `transient: true, exitCode: 75`）。重试链加上限（`maxTransientRetries`，默认 3，尝试次数经 `TOKENBOARD_NOTIFY_TRANSIENT_ATTEMPTS` 带到下一个 worker），避免锁长期被占时每 ~95s 起一轮无人值守重试。run 仍记为 error、source 仍回队列；真实采集失败不带标记、不排重试。**未覆盖**：git（TS）客户端在 hook 下不会因锁超时返回 75（它的锁错误文案不在瞬时名单里），所以这条修复只对二进制（Go）客户端生效。
  - claude 适配器不再丢弃首行带 UTF-8 BOM 的 transcript 行（TS 侧 `TextDecoder` 会剥 BOM 并计数）。
  - **2026-11-16 全维度审查（6 个 Claude agent + 4 个 Codex，全场景）新增确认项**：
    - **本机 Go 二进制过期**：`~/.tokenboard/bin/tokenboard` 是 `vcs.revision=86f09be`（2026-11-14T16:24:52Z），落后 HEAD 12 个提交，因此不含 BOM 剥除（`0987825`）与 `warm-hooks` 拒绝（`5bbe2a5`）两个修复；skill 脚本直接跑 git checkout，所以 `b7aca92`/`0edb314` 两个 skill 修复在本机生效。二进制客户端只在发布新 tag 时才更新，这是已知机制而非缺陷，但「本机验证过某项 Go 修复」必须标明用的是哪个二进制的产物。
    - **两台远端测试机是「跑了但失败」，不是「没跑」**：Linux（172.16.81.190）自 2026-10-30 起 systemd timer 142 次启动、84 次因 Node 下限直接失败，unit 的 `ExecStart` 硬编码 v24.21.0（机器上已装 v24.22.1 但没被采用）；Windows（172.16.84.251，主机名 GZ016518DC）5 个计划任务每天照常触发、`LastTaskResult` 全为 1，且 `.cmd` 没有重定向 stdout/stderr，所以日志停在 2026-10-30，**零诊断**。两台 checkout 均为 `5563d8d`，落后 HEAD 48 个提交。修复需要用户批准（改远端 Node/重装 systemd unit/改 .cmd 重定向）。
    - **三平台构建/静态检查**：`GOOS=darwin|linux|windows GOARCH=amd64/arm64 go build ./...` 与 `go vet ./...` 全部 exit 0（vet 覆盖 `_test.go`，能发现只在某平台编不过的测试文件）。`linux/386` 编译失败（`contract.go` 的 `MaxSnapshotTokens` 无类型常量溢出），不在 goreleaser 的 3 OS × 2 arch 矩阵内。
    - **notify 原子写未在 Windows 上实测**：`rename` 走 `MOVEFILE_REPLACE_EXISTING`，覆盖本身没问题；风险来自目标被无 `FILE_SHARE_DELETE` 的句柄占用（杀软/索引器）时 `EPERM/EBUSY`，当前实现会吞掉该条诊断。Go 侧的 `renameatomic.IsBusy` 有这类重试，skill 侧没有。
    - 文档与代码的一致性、限流双计推演、绑定计数（22 = 15 列 + 6 臂 + 1 WHERE）均已逐条复核通过。
    - **2026-11-16 二轮（Codex 四方交叉）又确认并修掉 4 项**，其中前两项是上一轮修复本身的缺陷：
      1. **transient 标记不可达**（P1 级）：`sync.mjs` 对 hook 把 75 归一成 1，notify 只认 75，所以上一轮新增的重试从未发生；两侧测试各自打桩，中间那段真实组合无覆盖，全绿是假绿。已在 `26e3454` 修（hook 透出 75），并用真实客户端 + 真实锁做端到端验证。
      2. **重试上限在同进程续跑下失效**：`runNotifyCli` 的 trailing 循环复用同一 env，继承 attempt=1 的 worker 每轮都算出 2（实测序列 `[2,2,2,…]`）。`27c4602` 让循环推进 attempt；`sync.lock` 超时那条入口仍不设上限（早于本轮，单独决策）。
      3. **BOM 覆盖不全**：`paths.go` 的 session 分组探测用 `encoding/json` 直接解析行，首行带 BOM 时取不到 sessionId，文件名派生的 id 与记录 id 不一致会让该文件并入错误的 session 组，`PruneByMTime` 因此可能裁掉父会话而留下重放的子会话（重放落到父会话不再覆盖的日期）。`6e02d01` 修复。
      4. **worker 错误日志**：上一轮改成 temp+rename 反而丢并发追加（实测 `worker-B` 消失），`4a10659` 改为单次 `O_APPEND`；超限裁剪仍是 read-modify-write，窗口已写进注释。其裁剪测试原本是空转的（60 KiB 填充未超 64 KiB 上限），`82d8343` 修正。
    - **登出修复的边界**：better-auth 1.6.23 的 sign-out 捕获 `deleteSession` 失败后仍返回 `{success:true}`，因此 D1 写失败这一路应用侧看不见（浏览器 cookie 仍被清除，残留的是服务端会话行，库内会记 `Failed to delete session from database`）。要从应用侧检出需反签 cookie 再回查 sessions 表，判定为不划算，已写进 `service.ts` 注释与本节。
    - **计划任务启动失败零诊断**：Node 下限守卫在日志运行时启动前退出，Windows 调度器丢弃 stderr（自 2026-10-30 每天 `LastTaskResult: 1` 且无任何输出），launchd 同样丢弃。`b170de8` 让守卫把原因写进 `daily-sync.err.log`。
  - 私人 CF 已部署该版本（`aa570188`，2026-11-15T15:15:55Z）：health/home 200，pricing 两种拼写均为 200 且各贡献一次计数，130 并发编码请求得 119×400 + 11×429。**未上线验证**：upsert 的成本覆盖需要真实上传 token，本机没有指向 431695 的凭证，故只有 SQLite 层测试证据；登出的失败路径在线上无法从外部触发（无会话时 Better Auth 仍回 200），仅有单测证据。
- [x] 调研完成（见 research 报告）；ccusage 已升 20.0.33（2cc5249，PR #24）
- [x] **前置：与上游作者对齐（D8）** —— 开工条件。**事实状态：2026-11-23 由上游作者在 PR #28 评论正式认可**（「同意 skill 的生产采集路径切换为 Go 原生实现、删除 ccusage 获取层，原生路径作为唯一路径」）。历史沿革：实施曾在未对齐的情况下完成 M0–M6（PR #24 自 2026-10-04 起挂起），风险推迟到合并时面对，现随该认可消解。

**M4 状态（claude-code + ccusage 集成层）**：

- [x] `internal/ccusage`：`Resolve` 三层获取（`TOKENBOARD_CCUSAGE_BIN` → `~/.tokenboard/bin/ccusage` → PATH 探测 → npm 下载 + sha512 完整性校验），**hook 模式在下载层之前返回错误**（不联网）；`RunJSON` 命令层（超时具名、瞬态重试、Windows `.cmd`/`.bat` shell 引号与元字符拒绝、128MiB 输出上限）；`PackageRunner`（bunx/npm exec/pnpm dlx/npx，`--config` 拼接）；`NormalizeCcusageDailyJSON`（ordered record 保序、pro-rata 成本分摊、session 计数按报告时区、codex 总量重算）。
- [x] `internal/pricing`：模型定价目录（网络分页 + 游标环检测、24h 缓存 + ETag/304、陈旧缓存与 bundled 静态回退、hook 模式离线）、动态 ccusage 配置生成与显式配置优先级、context tier 校验。
- [x] `internal/collect/providers/claudecode`：range 与 hook 两条路径；hook 走 `sessioncursor.CollectHookIncremental` + 窄窗口 reconcile + 对账断言；`TOKENBOARD_FORCE_PACKAGE_RUNNER` 跳过二进制获取；非 hook 获取失败回退 package runner（保留 TS 无捆绑二进制的行为），hook 模式 fail-closed。
- [x] CLI 接线：`warmHookCursors`（仅无界非 hook 的 claude-code 预热高水位）、`pricingDiagnosticSink`（未定价模型按 provider 聚合，20 个上限）、`acknowledgeUploadCursors` 补上 `shouldAckCursor` 的非 Antigravity 分支（hook 模式按已上传分组清 `pendingUpload`，range 模式不动）。
- 已修复的移植缺陷（有测试钉住）：
  - `sessioncursor` 的 `ReadLines` 闭包原本删除 `scanState.unreadChangedFiles`，而 `ScanResult` 的副本在扫描结束时已拷好，导致 `Commit` 永远拒绝（「cannot commit before all changed files are read」）；改为直接写 `result`，与 TS `readChangedSessionJsonlLines` 一致。
  - cursor 条目校验曾强制 `sha256` 为 64 位 hex，而内容哈希早已切到 blake2b512（128 hex），Go 读不回自己写的 cursor；改为只要求字符串，与 TS `isValidCursorEntry` 一致。
  - `NormalizeCcusageDailyJSON` 曾把 daily 输入当 sessions 传，session 计数全错；stub 传入的普通 map 也未转 ordered record。
  - `parseJSDate` 不支持 ccusage 的显示日期（`Apr 28, 2026`），TS 的 `Date.parse(value + ' UTC')` 支持。
  - `internal/pricing` 曾用 RE2 不支持的前瞻正则做 model ID 校验，包初始化即 panic；改为等价函数。
- 与 TS 的已知边界：
  - Go 侧捆绑二进制是 spec §4 的第一层，TS 没有；非 hook 获取失败仍回退 package runner 以保持 skill 安装兼容。
  - bundled 静态配置在 Go 侧是嵌入文件，运行时落盘到 `<stateDir>/ccusage.bundled.json`；TS 从 checkout 读 `ccusage.json`。
  - Windows 的 dev/ino 由 `identity_windows.go` 给出平台回退，不与 Node 的 stat 逐位对齐。
  - **sync stdout 的 `timings` 键名不同**：TS 记录 `cursorScan`/`ccusageDaily`/`ccusageSession`/`upload`/`cursorAck`，Go 的 provider 把扫描与 ccusage 合并成一次采集，只能诚实归因 `collect`/`upload`/`cursorAck`（`internal/cli` 的 `elapsedMillis`）。skill 的 `parseSyncTimings` 接受任意合法键名，run record 只会少掉更细的拆分，不会丢整块计时。
  - **cursor 锁的心跳失败被静默忽略**：TS `withCursorLock` 在回调成功时把心跳失败抛给调用方；Go 的 `refreshMtime` 只在锁仍属于自己时刷新，失败即放弃（见 `internal/state` 注释）。后果是锁被 stale sweep 抢走后，Go 不会在写入前断言所有权（TS 有 `assertCursorWriteOwnership`）。心跳每 5s、stale 窗口 30s，触发需要连续 6 次 Chtimes 失败，属已知、可接受的偏差。
- M4 出口（hook 离线行为）：`TestHookModeNeverDownloadsCcusage`（无二进制时 hook 失败且 runner 不运行）、`TestResolveHookModeFailsClosedWithoutABinary`、`TestResolvePrefersTheBundledBinaryOverPATH`、`TestDownloadVerifiesIntegrityAndInstallsTheBinary` 覆盖获取层；`TestHookModeUsesChangedFilesToNarrowReconciliation` 等 6 条覆盖 hook 对账语义。
- **M4 影子 diff 口径（2026-10-17 实测，commit 92b6493）**：同一 Claude home fixture（两个模型、cache 读写、跨小时），`TOKENBOARD_CCUSAGE_BIN` 指向 `packages/collector/node_modules/.bin/ccusage`（20.0.33），分别跑 TS `tsx src/cli.ts preview --source claude-code` 与 Go `tokenboard preview --source claude-code`：
  - range 模式：snapshot 数组除 `collectedAt`（墙钟）外逐字段、逐序一致；未定价诊断行一致。
  - hook 模式：snapshot 一致；写出的 `claude-code-cursor.json` 除 `updatedAt` 外逐字段一致，包括 blake2b512 内容哈希（128 hex）、`endsWithNewline`、`pendingUpload`、`missingCost` 与 `lastScanHighWaterMs`（同一浮点值）。
  - hook 离线：`env -i`（PATH 无 ccusage）下 `sync --source claude-code` 报 `ccusage is not installed and hook mode does not download it`、退出码 1、不写 cursor、不联网。

**M5 状态（codex 全家，进行中）**：

- [x] 叶子层（a61dbb0、660f116）：`internal/codexusage`（legacy cached-input-folded 与 additive 两种 token 口径）、`codex/homes.go`（显式 > `TOKENBOARD_CODEX_HOMES_JSON` > legacy `CODEX_HOME` 逗号列表 + 歧义守卫）、`command_options.go`（恒 `--offline`）、`cost_projection.go`（1,000,000 定点、最大余数、按模型名破平）、`subagent_math.go`。
- [x] `attribution_cache.go` + `jsonl_reader.go`（660f116）：有界 JSONL 读取与投影校验、attribution cache（私有 0700、指纹竞态、legacy 无 dev/ino 不匹配、超限丢弃重建）。
- [x] `session_scope.go` + `session_cloner.go`（660f116）：k 路归并按相对路径合并、bounded scope、冻结副本与投影文件两种来源；Go 无 clone 原语，回退为 O_EXCL + `io.CopyBuffer` 并保留 TS 文案。
- [x] `context_pricing.go`（660f116）：规则编译、usage 提取、动态定价目录选择、指纹 memo；测试镜像 TS 的 83 条 + 7 条 table。
- [x] `hook_profiles.go`（660f116）：per-home profile cursor（`codex-cursor.profile-<sha256(home)>.json`）、legacy cursor 迁移（按 `contentHashAlgo` 分派摘要、活动路径优先于 `archived_sessions`、已持久化条目免读源文件）、`mergeCodexHookIncrementals` 的 pending 去重/对账剔除/reusable 子集。
- [x] CLI 接线（660f116、1701f94）：`warmHookCursors` 的 Codex 分支按 `ResolveHookCursorPlan` 预热每个 profile cursor；Codex hook 上传后按「文件 × cursor scope」确认（`(relativePath, sha256)` 精确匹配，清 `pendingUpload` 与 `codexContextPricingPending`），与按日分组的确认互斥；`collect.Options.HookAcknowledgement` 承接 TS 侧挂在 snapshot 上的 acknowledgement 元数据。
- [x] context pricing cursor 标记（660f116）：`sessioncursor.ContextPricingMarker` 由 codex 包 `init` 安装，`UpdateCursorFile` 对 codex 源恒调用，缺标记即报错（不静默丢 pending 修正标记）。
- 已修复的移植缺陷（有测试钉住）：
  - `sessionfile.FingerprintFile` 在新增「按算法分派」的指纹后一度把空算法映射到 legacy sha256，而扫描侧恒用当前算法，导致所有 session 读回都报 `Session file changed while reading`；`FingerprintFile` 固定传当前算法，空算法只在**记录值**分派时代表 legacy。
  - `hook_profiles` 的 legacy 迁移曾用「是否为普通文件」挑选活动/归档路径，而 TS 是「活动路径存在即优先」（符号链接/目录随后由内容比对拒绝）；按普通文件探测会让过期归档副本覆盖更新的活动会话。
  - `matchesLegacySessionContent` 必须复刻 TS 的三次 stat 一致性校验（lstat → open+stat → lstat → 读 → stat → lstat），否则文件在读取中被替换时不会 fail-closed。
- [x] subagent usage 链：`subagent_usage_child/json/cache/worker_pool/usage.go`（继承累积量扣除、跨 profile 事件去重、FIFO 缓存与指纹失效、worker pool 与 panic 拒绝、oversized 行诊断合并）。
- [x] `codex.ts` provider 编排：`provider.go`（hook / scoped / bounded / unbounded 四条路径 + 各自的单次重试矩阵 + 部分成功的 session 计数降级）+ `provider_scope.go`（session 行解析、canonical attribution 替换、scope 源稳定性断言）。
- [x] 注册：`providers.go` 引入 codex 包（`register.go` 把 `collect.Options` 适配到 `codex.Options`），`preview/sync/warm-hooks --source codex` 可用。
- 影子 diff 抓到的移植缺陷（已修，均有回归测试）：
  - **ccusage 调用漏 `--config`**：provider 直接调 `PackageRunner.RunPackageArgs`，而 TS 把 `appendCcusageConfig` 拼在 `runPackageArgs` 内部，Go 的 config 拼接在 `PackageRunner.Args` 上。结果每次 codex 调用都退回 ccusage 内置价目表，混合模型日 `deepseek-v4-flash` 成本 0.003609（Go）vs 0.005091（TS）。改为统一走 `runnerArgs`。
  - **子进程环境只传 6 个 key**：TS 传 `{ ...process.env, CODEX_HOME }`，Go 的 `environOf` 只物化 6 个变量，`npx` shim 找不到 `node`（`exit status 127`）。改为「继承进程环境 + 覆盖 codex 相关键且空值即清除」。
  - **`NormalizeSubagentSessions` 只认 `map[string]any`**：真实 runner 解码出的是 `*ccusage.orderedRecord`，投影后 `extractSubagentRows` 恒返回 0 行，subagent 修正在生产路径**从未生效**（`codex-subagent-usage-cache.json` 一直是空 `entries`），而所有 map 型 stub 单测全绿。修法：`ccusage` 导出 `OrderedObject`/`RecordWith`/`DecodeOrderedJSON`，投影与行标记都按有序对象处理（键序即文档序，多模型分摊余数依赖它）。
  - **`tagSessionRow` 丢 home 标记**：同一根因——多 profile 行打不上 `__tokenboardCodexHomeIndex`，`rowHomeIndex` 恒 -1，重复相对路径时会跨 home 误解析。
- [x] **M5 codex 影子 diff（2026-10-18，diff=0）**：自建 codex home fixture（`sessions/` 两日两会话、cached input、一个 `turn_context` 从 deepseek-v4-flash 切到 gpt-5.6-sol 的混合模型会话、一个带 `payload.source.subagent` 的子会话、一个 `archived_sessions/` 归档会话），`TOKENBOARD_CCUSAGE_BIN` 指向 `packages/collector/node_modules/.bin/ccusage`（20.0.33），两侧各自独立 `TOKENBOARD_STATE_DIR`，比较时剔除 `collectedAt`：
  - `--since all`、默认窗口、`--since 20260616`、`--until 2026-10-16`、`--since … --until …`：snapshot 逐字段一致（含 `sessionCount`，`costUsd` 逐位相等）。
  - 多 profile（`TOKENBOARD_CODEX_HOMES_JSON` 两个 home，其中一份含同名相对路径）：一致。
  - `archived_sessions` 为符号链接：无 allowlist 时两侧同一 fail-closed 文案与退出码；`TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON` 放行后一致。
  - hook 模式：以 TS 写出的 cursor 作 seed，第二轮增量 snapshot 一致，`codex-cursor.json` / attribution cache / subagent cache 除 `updatedAt` 外逐字段一致；第三、四轮（无变化）输出一致。`warm-hooks --source codex` 的 cursor 除 `lastScanHighWaterMs`/`updatedAt` 外一致。
  - 已知差异（不影响 snapshot）：Go 无 clone 原语，多打一行 `Codex copy-on-write clone is unavailable; using a bounded standard file copy` 诊断；cursor/attribution JSON 的对象键序不同（TS 固定顺序，Go 按 map 排序），逐字段一致。
- [x] M5 出口验收：`internal/collect/providers/codex` 共 379 条 Go 测试（TS codex 全家 356 条，逐文件 1:1 平移：context-pricing 90、subagent-json 28→`jsonl_reader_test.go`、codex 36、subagent-usage 31、session-scope/bounds/race 53、multi-profile-hook 26、scoped-scan 13、attribution-cache 15、session-cloner 9、subagent-cache 9、symlink/homes 13、bounded-retry+attribution-batches 7、hook-race+scoped-reconciliation 6、worker-pool 5、cost-projection/math 15）；`gofmt -l .` 干净、`go vet ./...` 通过、`go test ./...` 与 `-race`（codex/ccusage/cli）全绿、`GOOS=windows|linux go build ./...` 通过。
- 与 TS 的已知边界：
  - `codexFileStat.ctimeMs` 由反射取平台字段（Linux `Ctim`、Darwin `Ctimespec`、Windows 无），Windows 上退化为 mtime，change detection 弱于 Node。
  - Go 侧 context pricing 的规则来源是 `DefaultRules()` + 动态目录，与 TS 的内联常量表同源但表体由 `BuildCodexContextPricingRules` 生成，影子 diff 已逐模型核对（`gpt-5.6-sol` 重定价两侧一致）。

**ccusage 工具族移植（2026-10-25，关闭 PR #25 合并后的 parity 缺口）**：

- 背景：上游 PR #25 把 12 个 ccusage 工具来源（amp、droid、codebuff、hermes、goose、kilo、copilot、gemini-cli、kimi、qwen、openclaw、zcode）加进了 TS 侧，Go 契约层仍停在 9 个来源——`--source amp` 报 `Invalid source`，`--source all` 静默漏采这 12 个（不在 `AllSources()` 里，连 skip 提示都没有）。spec §1 的等价性要求因此被破坏，而金样本生成器只覆盖 hash payload，CI 钉不住。
- 契约层：`contract` 新增 12 个 `Source` 常量、`usageSources` 集合、`ccusageToolCommandNames` 映射、`CcusageToolCommand`/`CcusageToolSources`，并把 `allSources` 扩到 21 项（顺序与 usage-core 的 `usageSources` 逐位一致）。`TestUsageSourcesMatchUsageCore` 硬编码同一份 21 项序列，两侧任一改动先红。
- Provider：`internal/collect/providers/ccusagetool` 单个参数化实现服务 12 个来源，`init()` 逐个 `collect.Register`。行为对齐 TS：`<tool> daily --json` → `<tool> session --json`，`gemini-cli` 走 `gemini` 子命令，空 daily 报告直接返回空结果、不发起 session 调用；不做动态定价 prepare（TS 同样不做），ambient `TOKENBOARD_CCUSAGE_CONFIG` 仍经 package runner 传给 ccusage。
- 共享层：`sessionusage.AssertValidDateFilterRange` 从 claudecode 的私有实现上提，claudecode 与 ccusagetool 共用一份；`ccusage.HasDailyRows` 是 `hasDailyRows` 的移植，刻意比 normalize 的行提取严格（只认 `daily` 数组），否则「工具未安装」会退化成多跑一次 session。
- 验证：`ccusagetool_test.go` 9 条覆盖 TS 的 7 条用例（参数向量、gemini 映射、since/until 透传、空报告短路、非工具源拒绝）外加反向窗口拒绝与「12 个来源都已注册」；`go test ./... -race` 全绿，`GOOS=windows go vet ./...` 干净。CI `shadow` job 与 `shadow-dual-run.mjs` 的源列表都补上这 12 个。
- 证据边界：本机未安装这 12 个工具，双跑只能得到 `empty`（两侧一致的空结果）——它能抓住子命令名漂移，但**不构成有数据的等价性验证**。真实数据验证要等某台机器装了其中之一。

**M6 状态（GoReleaser / self-update / skill 改造，2026-10-18）**：

> **发版暂停（2026-10-23）**：发布通道已跑通，但客户端开发测试未完成，`v0.1.0` 已转为 draft、本机已回滚 `git`。详见「未覆盖边界」下第一条。

- [x] `internal/release`：发布通道的读侧。**不碰 api.github.com**——该端点对匿名调用按 IP 限流 60 次/小时，同一 NAT 后的多台机器共用一个额度，定时自更新会随机失败。改为走 `/releases/latest` 的 302 跳转解析 tag（最多 5 跳，超限即报循环；相对 Location 按当前 URL 解析），再按 `releases/download/<tag>/<asset>` 拼下载 URL，两者与普通资产下载同一 CDN、无配额。`/releases/latest` 的解析结果按 `stateDir/self-update-check.json` 缓存 6 小时（`repo`+有效 base URL 作身份，pin 的 tag 既不读也不写缓存；只有成功收尾的运行才记录联网解析，缓存命中但安装失败会删除该条目，缓存命中的成功不刷新时间戳以免 TTL 滑动；过期/损坏/异 feed/未来时间戳一律回落到联网），使已是最新版本的机器每个窗口最多查一次发布源——定时同步每次都会跑一次 self-update，原先等于每个 tick 一次 302 链。`Repo` 校验 owner/repo；`Platform` 只接受构建矩阵的六组（`darwin|linux|windows` × `amd64|arm64`；D4 原先写「5 平台」，已订正为 3×2=6）；`Checksums` 对畸形行 fail-closed（不是跳过）；`Verify` 要求 manifest 含该资产名（未列出即拒绝安装）。
- [x] `internal/selfupdate`：`self-update` 的写侧。顺序固定为 解析 → 下载 archive+checksums → 验 checksum → 解包 → 写 `<dir>/tokenboard.new` → 执行 `version` 验证 → rename 换入（旧版留 `.backup-<UTC>`）。先替换后验证会让机器上的 collector 彻底跑不起来，而「负责升级的东西」正是它自己，定时任务永远修不回来，所以验证必须在 swap 之前。`verifyExecutable` 按**整 token** 匹配版本号（`1.2.30` 不含 `1.2.3`），避免把截断下载当成合格版本。scheduled 路径失败时 CLI 返回 0（离线是正常状态，调度器无法处置升级失败）。
- [x] `.goreleaser.yaml`：6 平台 tarball（3 OS × 2 arch；Windows 也强制 tar.gz，因为 `extractBinary` 只读 gzip tar）+ `checksums.txt` + `-ldflags` 注入 `internal/cli.Version`。已用真实 GoReleaser v2.12.7 跑 `check` 与 `release --snapshot` 验证：产物名恰为 `tokenboard_<os>_<arch>.tar.gz`、`checksums.txt`、包内可执行文件名为 `tokenboard`，与 `release.Platform()`/`ArchiveName()`/`ChecksumsName()`/`binaryFileName()` 逐项对齐。
- [x] skill 二进制客户端（`clientType`，GA 后缺省 `'binary'`，存量按记录值保持）：
  - `scripts/client-binary.mjs`：**仅用于首次引导**（此时还没有二进制可以执行 `self-update`）。它实现与 `internal/release` 同口径的三条规则（跳转解析、无 checksums 即拒、`version` 验证后换入），解包用平台自带 `tar`（与 archive fallback 用 `unzip` 同思路）。
  - `config.mjs` 的 `readClientType`（flag > `TOKENBOARD_CLIENT` > `clientType` > `'binary'`），未知值报错而非静默按旧客户端跑；`clientType` 进入 profile-scoped 键集。
  - `sync.mjs`：`buildSyncInvocation` 在 `binary` 下 spawn `~/.tokenboard/bin/tokenboard <preview|sync|warm-hooks> --source …`，env 契约与 git 客户端共用同一份构造（`sharedEnv`），只少一个 `TOKENBOARD_CCUSAGE_CONFIG`（Go 侧自行 materialize baseline）。升级入口抽成 `runPreCollectUpgrade`：binary 走 `self-update`（hook 模式不升级），git 保持原 checkout 升级，两者失败都只告警不中断采集。
  - `install-collector.mjs --client binary` / `setup.mjs --client binary`：干净机安装直接装二进制，不 clone（git 客户端自 v0.6.0 起在这两个入口被拒绝，见 §7 退役条目）。
  - `upgrade.mjs --to-binary`：迁移分支——装二进制 + 写 `clientType: 'binary'`，**不删旧 checkout**（改回 `'git'` 即回滚）；安装失败时不改配置（否则下次 sync 会去 spawn 一个不存在的二进制）。
  - `status.mjs` 输出 `clientType`。
- 端到端实测（2026-10-18，本机 darwin/amd64，本地 stub 发布端点）：GoReleaser 快照产物 → `installClientBinary` 引导安装 → `tokenboard version` 报 `0.0.0-SNAPSHOT-cfe61a0` → 自更新到 9.9.9（校验通过、`.backup-…` 保留旧版、再次运行为 no-op）→ `sync.mjs --mode preview` 以 binary 客户端跑通（同一 grok fixture 下与 TS 侧 `--since all` 均 1 条 snapshot）。顺带修掉一个只在真实路径暴露的缺陷：binary 分支曾把 `cwd` 设成不存在的 collector checkout，spawn 报 `ENOENT` 并被读成「客户端未安装」。
- 2026-10-19 收尾修复（`34d5371`、`ae64125`、`ebbce64`）：
  - `self-update` 的 `--tag`/`--repo` 曾解析后丢弃，现在都进 `Input`，且 flag 优先于环境变量（与 skill 的 `flags['release-repo'] || env.…` 同序）。
  - 安装时指定的发布源此前只用于那一次安装，后续自动更新回落到默认仓库。现在 `migrateToBinaryClient` 把非默认的 `releaseRepo`/`releaseBaseUrl` 写入配置，`buildSyncInvocation` 经 `sharedEnv` 传给 client，`runPreCollectUpgrade` 也把 invocation 的 env 传给 self-update spawn（此前完全没传，用了 ambient env）。`release-tag` 刻意不持久化——它只钉住一次安装。
  - `swap` 注释曾声称两次 rename 之间没有空窗，实际目标路径在该窗口缺失。注释订正；skill 侧新增 `recoverOrphanedBinary`，在目标缺失时从最新 `.backup-*` 恢复（前缀取自配置路径的 basename，与 Go 的 `backupPath` 同源）。
- 2026-11-10 S5 收尾（原生采集取代 ccusage）：三个编译期开关翻到原生，`internal/ccusage/{acquire,exec,runner}` 删除，客户端不再获取/执行/分发 ccusage（§4）。随之收尾的发布与脚本改动：归档只剩 `tokenboard[.exe]` + `README.md`（`release-dry-run` 断言反向检查 ccusage 与 `LICENSE.ccusage` 不出现）；`bundle-ccusage.mjs`、`dist-ccusage/` 与 `.goreleaser.yaml` 的捆绑条目删除；`e2e-self-update.mjs` 改为「旧版留下的 ccusage 原样保留并提示一次」，本机以 goreleaser snapshot 实测通过（`0.0.0-SNAPSHOT-b5a33bc -> 9.9.9, backup kept, legacy ccusage left in place, second run a no-op`）；`sync.mjs` 只对 TS checkout 客户端注入 `TOKENBOARD_PACKAGE_MANAGER`，`shadow-dual-run.mjs` 不再钉选 ccusage 二进制。`deps` job 仍然保留，作用改为「金样本能从冻结的 20.0.33 复现」。费用口径：native 与 ccusage `--offline` 逐位一致，与在线 LiteLLM 表相差 -7.7%（`docs/research/2026-11-10-s5-flip-coverage.md`），新采集的 claude 费用改为离线口径；服务端不主动重算历史 `costUsd`，但客户端重传同一键会覆盖它（`snapshot_hash` 含 `costUsd`，见本条 §9.4.1 / 台账 §3）。
- 2026-11-10 S5 收尾后的独立审查修复（`ec027be`、`d61e326`、`c728165`、`0d735b3`、`a81450b`）：五处行为回归都在翻转时静默发生。
  - `ccusage.WithConfigArgs` 从 `runner` 包搬进 `internal/ccusage` 时丢了 `strings.TrimSpace`，`TOKENBOARD_CCUSAGE_CONFIG=" "` 会变成 `--config " "` 并从空价表计价；现双向 trim、空白即未设（`report_test.go` 7 条）。
  - 12 个工具来源翻转后构造空的 `CommandOptions{}`，原生 runner 的 `TimeoutMs > 0` 分支永不触发，`TOKENBOARD_CCUSAGE_TIMEOUT_MS` 静默失效且无 deadline；现传 `readCcusageTimeoutMs(env)`，删除无人调用的 `readPackageCommandRetries`。
  - skill 的引导安装 `client-binary.mjs` 仍在解包归档里的 ccusage 并可能因此让整次安装失败（S5 后没有任何 release 带它）；`extractOptionalEntry` 连同 `quiet` 通道一并删除，改为只在发现残留时提示一次，措辞与 Go `selfupdate` 一致。
  - `useNativeClaude` 常量与 `Options.ccusagePath` 已无读取者，删除——留一个没人读的开关只会让读者去找第二条分支。
  - 门禁加固：`TestTheRegistryBuildsNoNativeSourceFromTheCallersRunner` 用 AST 扫 `providers/`、`codex/`、`ccusagetool/` 的接收者方法，禁止读或填 `Options.Runner`（三个「默认路径」测试此前只剩空 home 断言，看不出生产路径重新长岔路）；`split_test` 报错文案不再指向已删的子包，禁用导入补上 `archive/zip`。
  - 审查另报的「工具来源 `--since` 被绕过」**证伪**：`preview --source amp --since banana` 实测 exit 1 并报 `Invalid ccusage tool since date`。
- 2026-10-21 发布链路预检：workflow 新增 `release-dry-run` job——`bundle-ccusage` + `goreleaser check` + `goreleaser release --snapshot --clean --skip=publish`，并断言产物契约（恰好 6 个 `tokenboard_<os>_<arch>.tar.gz` + `checksums.txt`；每个归档含 `tokenboard[.exe]`、`ccusage[.exe]`、`README.md`、`LICENSE.ccusage`；Linux 归档内二进制 `version` 必须是 `tokenboard (go) 0.0.0-SNAPSHOT-<sha>`，不是 `dev`）。`release` 以 `needs: [test, deps, shadow, release-dry-run]` 前置，首次真实 tag 不再是对该流水线的第一次执行。同一 job 末尾跑 `clients/go/scripts/e2e-self-update.mjs`：本地起 GitHub 形状的发布端点（`/releases/latest` 302 → tag 页 → 资产），用 snapshot 二进制作为「旧版」、用带 `9.9.9` 版本戳的重新构建作为发布资产，断言自更新完成换入、保留一份 backup、装上捆绑 ccusage、且第二次运行不再下载。首跑即抓到一个真实缺陷：`setup-node` 因 `package.json` 的 `packageManager` 字段默认启用 pnpm 缓存，缺少 `pnpm/action-setup` 时直接失败——`release` job 有同样形状，首次真实 tag 会以同样方式失败，两处已一并补上。

**2026-11-19/20 全维度复查修复（未公开发版，与 TS collector 同步）**：

- **ack 语义统一（两侧）**：cursor 确认集改为「已送达行 ∪ 永久不可上传行」——`invalid`/`before-history-window` 的 `usageDate` 永远无法上传，确认掉以免 pending 条目每轮重扫并重复告警；`too-far-future` 排除在外，保留重试。Codex 文件级确认无法辨识被丢行属于哪个文件，当本轮存在 `too-far-future` 被拒行时跳过整文件确认、退回按组确认（`cli.go` 的 `codexFutureRejected`，TS `cli.ts` 同名标志）。upload 层为此暴露完整被拒清单（TS `readUploadRejected`，Go `upload.Result.Rejected`）。
- **tools 适配器 IO 预算化**：`Options.Context` 从「仅文件间检查」扩展到单个文件与单条 SQL 语句——`readFileWithinBudget` 按 64 KiB 分块、每块前查预算（取消返回 ctx 错误，不返回半截内容）；tools 包全部 `Query/QueryRow` 改 `QueryContext/QueryRowContext`（modernc 驱动会中断语句）；`recordDatabaseReadError` 在预算取消时闭嘴（中断不是数据库损坏）。Copilot 改为 16 个一批并发 + 批间 `ContextErr()`。
- **读取失败可见（S4 计划 2026-11-20 修订的落地）**：文件/数据库**根本读不出**（权限、I/O、锁、损坏）不再静默——记录到 `tools.Options.ReadErrors`（`Identity`=全路径去重、`Line`=仅基名），provider 在 load 结束后统一打到 stderr；`no such table` 仍按「不支持 schema」安静跳过。ZCode 的 schema 探测失败也走这条通道，不再被当成空数据。
- **定价作用域**：claude 的 daily/session 各自按自身报告作用域解析 ccusage 配置；codex 静态费率保持运行时除法、上下文定价乘加一律经 `nativepricing.Product/Sum`（arm64 FMADDD 守卫；`mtime.Millis` 同样拆成可证明不融合的运算），CI 增加全模块汇编扫描门禁。
- **时区与输入**：codex 归属接受 Intl 偏移时区（`contract.LoadLocation` 统一 `"+08:00"` 这类标识）；DeepSeek Harness 的事件字段必须是真正的 JSON number（字符串不再被宽容解析）。
- **发布通道**：`internal/release` 与 skill `client-binary.mjs` 同口径拒绝 https→http 跳转（checksums 与二进制同路径，降级即可被中间人同时替换）；`TOKENBOARD_ARCHIVE_URL` 补进三处凭据剥离名单（Go `credentials.go`、TS `child-env.ts`、skill `child-env.mjs`，现为 5 键）。
- **gate 结果**：Go 全包测试、`gofmt`/`go vet` 干净、darwin+windows 构建通过；TS collector 1286 条、skill 1003 条、web typecheck 全绿。
- **2026-11-21/22 收口（多 agent + codex 连续三轮复查，`129b4ca..61ece04`）**：
  - **凭据名单第五处镜像**：维护侧 `clients/go/scripts/child-env.mjs` 与 `check-deps.sh` 曾停在 4 键、漏 `TOKENBOARD_ARCHIVE_URL`（`129b4ca` 补齐，`2d7e735` 把 check-deps.sh 纳入 `child-env.test.mjs` 漂移对照——五处名单自此全在闸门内）。
  - **stderr 脱敏组合**：`internal/redact` 包住 CLI 全部 stderr（`bb7ba2a`）；「sink 在 redactor 之上、子进程输出按任意字节块切分」的组合有专门测试钉住（`541b376`），Windows 断言平台无关化（`928e788`）。
  - **超时预算饱和（本轮关键族）**：`TOKENBOARD_CCUSAGE_TIMEOUT_MS` / `TOKENBOARD_CODEX_DAILY_TIMEOUT_MS` / `TOKENBOARD_ANTIGRAVITY_READY_TIMEOUT_MS` 一类毫秒旋钮转 `time.Duration` 时会溢出——超大值回绕成负 deadline（扫描瞬间取消）或荒谬短预算（与操作员意图相反）。修复分三处落齐：claude扫描的 2x 预算饱和（`64e1295`）、1x 报告预算提取为共享的 `ccusage.TimeoutBudget`（`b354947`）、语言服务器 ready 超时走同一助手（`61ece04`）。全仓毫秒→Duration 与 timer 构造穷尽复扫：upload 已有 clamp、sqlite/release 吃常量，无第四处。TS 侧同名旋钮是 JS 浮点、无回绕，不需对应。
  - **OTel 阶段化取消检查**：copilot `parseOtelFile` 的预算检查曾止于解码段；`collectTraceContexts`、`newCandidateSets` 的七个抑制集合扫描与发射循环现在每记录查预算、取消一律 `nil, err` fail-closed（`cb019d6`/`febb3c0`），新测试在 LF/CRLF 两种换行下把 trip 点钉遍每个检查位（`b24a5ea`）。
  - **claude 双报告预算 parity**：TS 的 `claude daily` 与 `claude session` 各有独立 `TOKENBOARD_CCUSAGE_TIMEOUT_MS`，原生单次扫描取 2x 对齐（`dea65b7`，错误文案同时报总预算与旋钮值）。
  - **web 两处**：collector 时区比对统一走 canonical 名（Intl resolvedOptions，`6268e88`；profile 页与 dashboard 不再可能各说一套，`bff8e7b`），并补「真实不一致必须渲染告警文案」的正向断言（`2b32dc5`）；公共卡片/排行榜 token 求和改 `total()` 免疫 int64溢出（`5e30b9e`），部署门禁补 `verify-public-card-index.sql`（`3cdfb94`）。
  - **文档订正**：`maxSnapshotTokens`/`maxSnapshotCostUsd` 注释如实表述单行上限与跨行求和语义（`ca8f62d`/`0601c4c`）；README/AGENTS/SKILL 十条失实口径回写（`cdc1600`，含 Node 三档下限、双客户端现状、五项 verify 门禁）。
  - **证伪与保留**：shadow stderr 绕过脱敏、slug 限流绕过、codex 非 hook ack 不对称、systemd oneshot 90s 砍同步——四条均实测证伪；arm64 FMA 融合复扫（四类 opcode）为 0。CI：`61ece04` @ run 45044103474 十项 job 全绿。
- 2026-10-20 发布链路（`.github/workflows/go-client.yml`）：
  - `test`：ubuntu/macos/windows 三平台 × `go-version-file: clients/go/go.mod`，跑 `gofmt -l`（非 Windows）、`go vet`、`go test -race`；Linux 上额外做 windows/linux/darwin arm64 交叉构建，把「3 OS × 2 arch」的另一半也纳入编译门禁。
  - `deps`：spec §5 的 ccusage 契约门禁。`pnpm install --filter @tokenboard/collector` 后跑 `clients/go/scripts/check-deps.sh`，金样本不一致即失败。本地已实测通过（`ccusage 20.0.33 output matches the goldens`）。
  - `release`：仅 `refs/tags/v*` 触发，`needs: [test, deps]`，权限 `contents: write`，GoReleaser **固定 v2.12.7** 而非 `~> v2`——archive/checksum 命名是与 `internal/release` 的契约，跨 minor 的模板变化必须是人工审视的升级。发布前先跑 `node clients/go/scripts/bundle-ccusage.mjs`（见下条）。
  - 触发条件：GitHub **不对 tag push 应用 path 过滤**（官方 workflow syntax：「Path filters are not evaluated for pushes of tags.」），所以 `push.branches + paths` 只约束分支/PR 运行，打 tag 一定会发布。
  - Windows 矩阵第一次真跑就暴露了 30 个失败（2026-10-20，commit `e2c1178`）：25 个早于 ccusage 捆绑工作——这些测试从未在 Windows 上跑过，fixture 里写死了 POSIX 假设；另 5 个来自捆绑提交。**产品代码每一条都是对的**，改的全是 fixture：捆绑 ccusage 路径用 `binaryName(runtime.GOOS)`（Windows 是 `ccusage.exe`）、codex homes 的 JSON 用 `json.Marshal` 编码（Windows 临时路径的反斜杠不是合法 JSON 转义）、home/root 期望值用 `filepath.Join`、包管理器期望值带平台后缀（`npm.cmd`/`pnpm.cmd`）、Windows shim fixture 把 argv 写文件并输出合法 JSON、`TMPDIR` fixture 补设 `TMP`/`TEMP`（`os.MkdirTemp` 在 Windows 读这两个）、可执行位断言是 POSIX 概念。
    - `selfupdate` 的 run 测试要真的执行暂存文件，而 shell 脚本 fixture 在 Windows 不是合法 Win32 程序（`%1 is not a valid Win32 application`）。为此加了一个包级 `verifyStaged` 变量作为测试替换点：Windows 换成同契约的内容检查，Unix 仍端到端跑真实的 `verifyExecutable`。
    - 5 个测试在 Windows 上按能力缺失跳过并写明原因：子进程 SIGTERM、`chmod 000` 拒访、dev/ino 文件身份（等长替换检测）、ctime 指纹。这些降级产品侧本来就有注释说明。
  - 本地复现：`goreleaser check` 通过；`goreleaser release --snapshot --clean --skip=publish` 产出 6 个 `tokenboard_<os>_<arch>.tar.gz` + `checksums.txt`，包内为 `README.md` 与 `tokenboard`，二进制 `version` 报 `tokenboard (go) 0.0.0-SNAPSHOT-<sha>`（`-ldflags` 注入生效）。
- 2026-10-20 ccusage 捆绑（spec §4 第 1 层）：
  - `clients/go/scripts/bundle-ccusage.mjs`：从 registry 取 6 个 `@ccusage/ccusage-<npm-os>-<npm-arch>@<版本>`（版本读自 `internal/ccusage/version.go`），逐个按 `dist.integrity` 的 sha512 校验后落到 `dist-ccusage/ccusage_<goos>_<goarch>/ccusage[.exe]`，另取主包 `LICENSE` 为 `dist-ccusage/LICENSE.ccusage`。npm 平台段与 Go 不同（windows→win32、amd64→x64），Windows 包内成员是 `package/bin/ccusage.exe`。
  - `.goreleaser.yaml` 用 `src: dist-ccusage/ccusage_{{ .Os }}_{{ .Arch }}/*` + `dst: .` + `strip_parent`：**`dst` 不接受模板**（实测 `ccusage{{ if … }}.exe` 被原样写成目录名），因此重命名放在 bundle 的目录布局里，归档内文件名天然就是 `ccusage` / `ccusage.exe`。
  - Go `selfupdate`：tarball 里有 ccusage 就装到 `BundledBinDir`（与 skill 引导安装同一位置），没有则跳过（旧版本发布仍可更新）。ccusage 写入失败只告警、不撤销已成功的客户端更新——探测与下载层仍覆盖该机器。
  - skill `installClientBinary`：首次引导同样安装捆绑 ccusage 到 `<configDir>/bin/` 并 `chmod 0755`；「成员缺失」的判定依赖「整个 tarball 已先过 checksums.txt」，所以 `tar` 的非零退出只可能是成员不存在。
  - 实测：bundle 后 snapshot 的 6 个归档内分别是 `ccusage`/`ccusage.exe`，`file` 报出的架构与平台一一对应，本机原生 ccusage 跑出 `ccusage 20.0.33`、`tokenboard version` 为 snapshot 版本；本地 HTTP 发布端点分别跑 `installClientBinary` 与 Go `self-update`，两者都把客户端与 ccusage 装到位并可执行。
  - 捆绑目录口径统一（2026-10-20）：`ccusage.Resolve` 原来只看写死的 `~/.tokenboard/bin`，而 skill 装到 `configDir()/bin`（`config.mjs` 的 `configDir()` = `TOKENBOARD_CONFIG_DIR || ~/.tokenboard`），`selfupdate` 则装到「客户端同级目录」——三者在设了 `TOKENBOARD_CONFIG_DIR` 的机器上互相对不上，捆绑层落空后会掉进下载层，而 hook 模式不能联网。现在 Go 侧统一走 `ccusage.BundledBinDir(env, home)`（`TOKENBOARD_CONFIG_DIR/bin`，否则 `~/.tokenboard/bin`），`selfupdate` 写同一个位置；旧安装在默认 home 下的那份仍会被找到（legacy fallback）。`TOKENBOARD_STATE_DIR` 刻意不参与：它是游标与运行锁的状态目录，skill 从不往那里装二进制。
    - 顺带修掉一个测试污染：`selfupdate` 的测试曾把 stub ccusage 写进真实 `~/.tokenboard/bin`（`BundledBinDir` 在 `CONFIG_DIR` 未设时回落到真实 home）。现在测试显式注入 `TOKENBOARD_CONFIG_DIR` 指向临时目录。
  - 同轮审查修复：
    - `bundle-ccusage.mjs` 用 `renameSync` 把临时目录里的产物移到 `dist-ccusage/`。临时目录在 `os.tmpdir()`，Linux CI 上常与 checkout 不同挂载，`rename(2)` 会 `EXDEV`；改为 `copyFileSync`。另加 `cleanOwnedOutputs`：重跑前只清理本脚本管理的路径，避免上一次失败留下的旧版本二进制被 GoReleaser 静默打包。
    - 主模块守卫改成 `realpathSync` 比较（与 `skills/tokenboard/scripts/is-main.mjs` 同口径）。原来的 ``import.meta.url === `file://${process.argv[1]}` `` 经 symlink 调用会静默不执行；实测 symlink 调用旧守卫 `matches=false`、新守卫 `matches=true`。
    - LICENSE 下载补上 `dist.integrity` 的 sha512 校验，与六个平台包同口径。
    - skill `installClientBinary` 改为**先解包 ccusage、再换入客户端**：畸形条目在机器未被改动前失败（此前会留下「已换入但安装报错」的半成品）。客户端换入后的 ccusage 写入失败只记日志、不报安装失败，与 Go `selfupdate` 一致；`install-collector.mjs` 补传 `log`，否则该警告会被默认空函数吞掉。
    - `version.go` 注释里引用的 `version_test.go` 不存在（实际校验在 `package_runner_test.go` 的 `TestPackageSpecifierMatchesCollectorPackageJSON`），已订正。
- 未覆盖边界：~~尚未打过真实 tag~~（2026-10-23 由 fork 打出 `v0.1.0`，但**已转为 draft、不对发布**，见下）、brew/scoop/winget 发布（spec §8 列为二期；检测逻辑 2026-12-06 已实现，发包延后）；~~D8（与上游作者对齐）仍未确认~~（**2026-11-23 上游作者已在 PR #28 认可，见 §11 条件 1 改判记录与上方 D8 项**）。
- **发版状态：暂停（2026-10-23）**——客户端开发与测试验证未完成，不发版。
  - **2026-11-12 更新：客户端开发已完成，fork 通道已发布 `v0.2.0`；官方通道仍暂停。**
    S1–S5 全部落地并收拢进上游 PR #28（CI 全绿），「开发与测试验证未完成」这个暂停前提已不成立。
    按本节第 5 条的操作指引，fork 作为自部署通道发布了 **`v0.2.0`**（tag 指向 `e00dcac`，
    Go client 工作流全绿后由 GoReleaser 发布，6 个平台归档 + `checksums.txt`，非 draft、非 prerelease
    ——`/releases/latest` 不返回 prerelease，用 prerelease 会让 skill 的安装路径解析不到）。
    **这是 fork 的私人通道，不是官方发布**：官方通道仍以「解除暂停的 5 个条件」为准，其中条件 1
    等上游裁决、条件 2 等真实 Antigravity 数据、条件 3 的官方资产仍不存在。
  - **本机已切到 binary（2026-11-12，观察期起点）**：`upgrade.mjs --to-binary --release-repo MisonL/TokenBoard`
    从真实 GitHub release 安装 `0.2.0` 到 `~/.tokenboard/bin/tokenboard`（`tokenboard version` 报
    `tokenboard (go) 0.2.0`），`config.json` 的 `clientType` 为 `binary`、`releaseRepo` 为
    `MisonL/TokenBoard`。切换后经 skill 跑 `sync.mjs --mode preview --source codex --since 2026-11-11`
    拿到真实快照（8 个会话、3.69 亿 tokens），证明 binary 通道在真实数据上可用。
    **回滚**：`mergeConfig({ clientType: 'git' })`（不要手改 JSON，见下条陷阱）。
  - **已执行**：`gh release edit v0.1.0 --draft` 把 v0.1.0 转为草稿。核实结果：`releases/download/v0.1.0/checksums.txt` 返回 **404**（draft 资产对外不可达），`/releases/latest` 302 → `/releases`（已无 published release），`gh api .../releases` 显示 `draft: true`。**tag `v0.1.0` 保留**（指向 `a1816f3`，含 `3aee717`）——tag 只是提交标记，草稿 release 持有它但不分发。
  - **本机已回滚**：`~/.tokenboard/config.json` 的 `clientType` 由 `binary` 改回 `git`（**必须用 `mergeConfig`**，见下条陷阱）；`resolveClientForSource` 对 claude-code / codex / all 均解析为 `git`；二进制仍留在 `~/.tokenboard/bin/` 作为再次切换的现成产物。
  - **踩到的坑（值得记）**：直接改配置文件的**根级** `clientType` 无效。本机配置有 `activeServer` + `servers` 多服务器结构，`normalizeActiveServerConfig` 会把根字段替换成 active profile 的 `profileScopedFields`，而 `clientType` 就在 profile-scoped 键集里（`config.mjs:390`）。第一次手改根字段后 `status.mjs` 仍报 `binary`，改用 `mergeConfig({ clientType: 'git' })` 才同时更新根与 profile。**回滚指令不能写成「手改 JSON」**，脚本里统一走 `mergeConfig`。
  - **无 published release 时的行为（已实测）**：`tokenboard self-update` exit 1，报 `release lookup did not land on a tag page: /MisonL/TokenBoard/releases`——**fail-closed，不会把机器误降级或误装**。而在 `sync.mjs` 里自更新失败只是 warning（`runPreCollectUpgrade` 的 catch），采集照常进行——所以即便有人留在 binary 通道，也只是每次定时同步多一行告警，不会中断上传。
  - **解除暂停的条件（缺一不可）**：
    1. 真实数据覆盖：**按 21 个来源计，当前有数据的只有 7 个**——`claude-code`（350 快照）、`codex`（4）、`grok-build`（4）、`deepseek-harness`（4）、`amp`（4）、`kimi`（2）、`zcode`（2），全部双跑 match（2026-10-25 实测，`--since all`；这是**翻转前**的口径，翻转后的复核见下两条）。另外 9 个 ccusage 工具源在本机是两侧一致的 `empty`（能证明子命令映射与「未安装→空」语义，但不是有数据的对比）；`opencode` / `pi` / `antigravity-cli` 三源目录不存在（`~/.local/share/opencode/opencode.db`、`~/.pi/agent/sessions`、`~/.gemini/antigravity-cli/conversations`）。**「9 个源里覆盖 8 个」这条原始写法的比例已失去意义**，实际口径应是「有数据的源逐个双跑 match，无数据的源明确列为 not-installed 或 empty 而不是伪装成覆盖」。
       - **2026-10-23 复核（此前把这条写宽了）**：`grok-build` / `deepseek-harness` 并非「恒 0 快照」，而是**默认 7 天窗口内无数据**：`~/.grok/sessions` 最新 `updates.jsonl` 是 2026-10-09，`~/.dsh/sessions` 最新 `session.jsonl.zstd` 是 2026-09-18。用 `--since all` 重跑后两者都拿到数据且 **match**（各 4 快照）。因此这两源在本机**是有可观测验证的**，只是必须用全历史窗口——默认窗口会静默给出「0 快照 match」这种无信息量的结果。
       - **2026-11-10 翻转后复核（口径已变，不再是「全部 match」）**：三个来源翻到原生路径后再跑真实数据双跑，`codex` preview 10 / hook 18 仍 match，`grok-build` 与 `deepseek-harness` 各 4 快照 match；`claude-code` preview 513 快照（382 匹配 + 131 差异）、hook 519 快照（384 + 131 + 4 `liveWrite`），**差异 131/131 只涉及 `costUsd`**，逐行倍率 0.50×–4.74×；`kimi` match 2；`zcode` 5 快照中 4 条只差 `costUsd`；`amp` 2 快照全部只差 `costUsd`（方向相反，Go 更便宜，0.53×/0.67×）；其余九个工具源逐个双跑均为两侧一致 `empty`。全部差异经三路对照归因到 `docs/superpowers/specs/2026-11-03-native-usage-sources-design.md` §2 G2 的在线/离线费率边界（`ccusage --offline` 与 Go 用同一份配置时逐位一致），**非语义分歧**，但 harness 按 fail-closed 判 `diff` 并 exit 1。因此本条件的判据应读作「有数据的源逐个定性：语义等价 + 差异全部落在已定义的费率口径边界内」，而**不是**沿用 2026-10-25 的「全部 match」——翻转后它已不可能为真。证据见 `docs/research/2026-11-10-s5-post-flip-dual-run.md`；差异的汇总台账见 `docs/research/2026-11-13-s5-migration-diff-ledger.md`（G2 迁移闸门与 D7「差异逐条进台账」的落点）。
       - **改判记录与备选方案（2026-11-10）**：这条判据是**在翻转后改写的**，不是一直如此，改判者应能看见。原文「全部双跑 match」在 G2 基准下无解：G2 把 parity 基准定为「冻结语料 + 服务端 override」，而双跑的 TS 侧跑的是在线 ccusage，两侧价表结构上不同，成本行必然出现差异——要求它 match 等于要求 G2 与自己矛盾。**若上游作者不接受这个改写**，唯一的替代是放弃 G2 的离线确定性、让原生侧在采集时拉在线价表；代价是：shadow 无法离线复现、同一份历史数据在不同日期算出不同成本、上传后的费用不可复算，且与「动态定价只作用于新采集、不回算历史」的既定约定冲突。因此保留改写并在 PR 中显式标注，供上游裁决；裁决前不据此解除发版暂停。**2026-11-23 裁决结果（上游 PR #28 评论 @evepupil）：认可判据改写，替代方案不采用；同日一并认可 D8（Go 原生为唯一采集路径）；并明确合并与发版分离——PR 以 merge commit 合入 master 不等于解除发版暂停，观察窗口照 spec 继续到 2026-11-28，首个上游版本号与打 tag 时机届时另定，本次不打 tag。**
    2. GUI 两源（antigravity / antigravity-ide）拿到真实 language-server 数据并双跑 match；CI 不跑 language server，这是当前唯一完全没有端到端证据的路径。（2026-11-11 进展：**SQLite 历史路由已有证据**——本机未装 Antigravity，改用按 `antigravitymeta/parser_test.go` 的 protobuf 形状合成的 `gen_metadata` 夹具，复用同一 state dir 跑两次：cold 2 行 4600 tokens → 补到 4 行 14000 tokens，与全新冷扫逐字段零差异，截断具判别力。见 `docs/research/2026-11-10-hot-cursor-incremental.md` §5。**language-server 路由仍无证据**，需要一个真实运行的 Antigravity language server，所以本条只满足一半。另记：GUI 源没有 `TOKENBOARD_*` 覆盖会话目录的入口（`cli.go:435-446` 不填 `collect.Options.HomeDir`），做对照实验须走 `cmd/tb-shadow-antigravity` 或在模块内直接调 `antigravitygui.Collect`。**2026-11-13 本机实装**：Antigravity 应用已装在 `/Users/mison/.gemini/antigravity`，登录后 `conversations/` 出现一份真实 db，`status.mjs` 的 `antigravity` hook 为 `installed-local-history`；但该 db 的 `gen_metadata` 行里没有 `chatModel`/`usage`/`inputTokens` 等任何 token 字段（protobuf 解出后逐级 grep 为空），`tokenboard preview --source antigravity` 返回空数组——**账号没有 Antigravity AI 的使用权限，会话没走到模型生成，所以没有 usage 可记**。这不是采集缺陷：本地历史路由本身可用，缺的是一次真实模型调用。需要可用账号跑一次对话才能拿到 GUI 源的真实数据；`antigravity-cli` / `antigravity-ide` 的会话目录仍不存在。）
    3. Windows 换入语义有真机验证。**2026-11-11 已补上技术证据**：在真实 Windows 主机（Windows amd64，Git Bash，管理员）上，用模拟 GitHub 布局的发布源跑通 1.0.0 → 2.0.0 换入（保留 `.backup-<UTC>`），重复运行不下载，篡改 `checksums.txt` 时 exit 1 且不换入、无 `.new` 残留，`--scheduled` 下同一失败返回 0（见 `docs/research/2026-11-11-windows-linux-verification.md` §5）。**仍未满足的部分不是换入机制**，而是真实发布通道：`v0.1.0` 仍是 draft，没有 published release 可供真实用户升级，所以本条只从「毫无证据」变成「机制已验证、通道未开放」。**2026-11-12 进展**：fork 通道已有真实 published release（`v0.2.0`），三台机器都从它完成过换入——macOS 用 `upgrade.mjs --to-binary` 安装并切换，Windows 与 Linux 真机以 0.1.9 旧二进制打真实 GitHub 端点跑 `self-update`，均得到 `{"updated": true, "version": "0.2.0"}`、保留 0.1.9 备份、重复运行不再下载，且三台机器的二进制 sha256 与对应归档解包内容逐位一致（见 `docs/research/2026-11-11-windows-linux-verification.md` §5.1）。官方通道（上游仓库）仍无 tag、无 release（**2026-11-24 起已过时**：上游已发布 `v0.3.0`，见本节 2026-12-01 更新）。
    4. ~~03:41 的 `sessionCount` 瞬态 diff 定性~~ —— **2026-10-24 已定性**：会话首条 usage 行落在两次 `session` 扫描之间（活写竞态，非语义缺陷；见 M7 台账「定性结论」）。
    5. 观察期从「真正启用 binary」起重新起算 2 周，且期间 `shadow-dual-run.jsonl` 无未定性 `diff`。本机 `clientType` 于 **2026-11-12** 切为 `binary`（`0.2.0`，releaseRepo `MisonL/TokenBoard`）；但观测 harness 直到 **2026-11-14 03:25（北京时间）** 才产出首条有效的全量七源记录，所以统计意义上的两周窗口是 **2026-11-14 → 2026-11-28**（11-12 至 11-14 只有作废的首跑与手动复验，不计入）。期间定时同步与 hook 走 Go 客户端，`shadow-dual-run.jsonl` 不得出现未定性 `diff`。**2026-12-01 更新：窗口已结束**——`observation-dual-run.jsonl` 窗口内 15 条记录、7/7 源全勤、0 `diff` / 0 `error` / `unexplainedRows=0`（末条 2026-11-30）；定时双跑运行的是已装二进制（0.2.1@`4c7886c`），HEAD 由 CI 三平台覆盖。
  - **2026-11-14 补充：本条件的日志来源已改名，且首日窗口覆盖不足。** 定时双跑从 2026-11-12 起写 `~/.tokenboard/logs/observation-dual-run.jsonl`（LaunchAgent `com.tokenboard.observation-dual-run`，每天 03:17），`shadow-dual-run.jsonl` 此后只接收手动运行，上句里的文件名应按 `observation-dual-run.jsonl` 读；`status.mjs` 的 `shadowDualRun` 现在会把最新记录早于 7 天的摘要整体略去，避免把停用的 harness 摘要当成现状。另一个必须记住的边界：03:17 时机器不开机、或那天负载使观测自行退出，就没有当天的记录，而**没有记录不等于通过**。截至 2026-11-15 共 6 条记录，其中 `sources===7` 的 3 条——11-13 03:22（codex 报 error，按上条作废）、11-14 03:25 与 11-15 03:22（均全源 0 error），另 3 条是手工单源复验，所以**有效覆盖是 2 天**。按这个出勤率 11-28 时的样本量会明显少于 14 天；做结论时先 `node -e` 数 `observation-dual-run.jsonl` 里 `sources===7` 的条数，不足以支撑「稳定 2 周」时如实写出覆盖天数。
  - **当前可交付的验证结论**：`go test ./... -race` 全绿（39 个包中 35 个有测试），语句覆盖率 **72.7%**；三 OS CI 矩阵通过；ci shadow 门禁覆盖 6 个文件型源 + claude-code/codex（含 `--hook`）+ 12 个 ccusage 工具源。这些是「代码正确性」的证据，**不等于**「产品可发布」——上面 5 条是后者。
- **上游如何接管发布（操作指引）**：前提是 PR #24（+#25）先合并进上游 master，且上游作者同意接管发布节奏——这两步都只能由上游作者本人完成。
  1. **模块路径**：`clients/go/go.mod` 是 `github.com/MisonL/TokenBoard/clients/go`，127 个文件 import 它。两个选项——(a) 保留 fork 路径（能工作，但上游发的版本内部带着 fork 模块名，只影响 `go install` / 源码引用）；(b) 一次性改名成 `github.com/evepupil/TokenBoard/clients/go`。**改名时 `.goreleaser.yaml` 的 `ldflags` 里的 `-X` 路径必须同步改**（`:36`），否则版本戳静默失效，构建出来的二进制永远报 `dev`，自更新每次都会重装同一版本。
  2. **默认发布源（已切换）**：两处硬编码已一起改为 `evepupil/TokenBoard`——`clients/go/internal/release/release.go:29` 的 `DefaultRepo` 与 `skills/tokenboard/scripts/client-binary.mjs` 的 `defaultReleaseRepo`，同一提交里同步了写死 `/MisonL/TokenBoard/...` 的测试桩（`release_test.go`、`selfupdate_test.go`、`client-binary.test.mjs`、`e2e-self-update.mjs`）。改完常量若漏改桩，测试会以「找不到 release」的形式失败，而不是给出「默认仓库改了」的提示；`release_test.go` 的 `Repo("")` 断言按常量符号比较，改值本身不会红。
  3. **改默认值会静默迁移存量用户**：`upgrade.mjs:65` 只在 `repo !== defaultReleaseRepo` 时持久化 `releaseRepo`，默认通道用户的配置里**没有**该字段。因为默认通道本来就是 fork（`MisonL/TokenBoard`，v0.1.0 为 draft、资产 404），这些机器现在每次 self-update 已经拿 404 并只告警——所以「先合默认源切换、后发上游 release」不会更糟，但仍按「先发上游资产，再合切换」的顺序最安全。
  4. **打第一个上游 tag**：`git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`（release job 现在会校验 annotated tag 与 `clientVersion`/CHANGELOG/SKILL.md/README 客户端徽章四处版本面一致，轻量 tag 或漏 bump 的发版提交会被拒）。workflow 在 `refs/tags/v*` 触发且 GitHub 不对 tag 应用 path 过滤；release job 以 `needs` 前置全部检查，任一失败只 `skipped`，不会留下半成品。
  5. **fork 上的 v0.1.0 草稿**：上游接管后应**删除**这份 draft，不要在客户端代码已经变化后再发布它——它的资产对应 `a1816f3`，与之后的代码不同步。若想把 fork 通道保留给自部署用户，则应以明确的 prerelease 标签发布，并在 README 写明「非官方通道」。
  6. **用户可自行指定 feed**：不改代码也能切换——`install-collector.mjs` / `upgrade.mjs` 接受 `--release-repo`，环境变量 `TOKENBOARD_RELEASE_REPO` 同等生效；非默认值会持久化进配置。
- **首次真实发布（2026-10-23，`v0.1.0`）**：tag 打在 `feat/model-pricing-maintenance` 分支，CI 全 8 job 通过，release 产出 6 个 `tokenboard_<os>_<arch>.tar.gz` + `checksums.txt`，资产名与 `internal/release` 的 `Platform()`/`archiveName()` 构造规则逐字一致；`checksums.txt` 为单行一文件的 sha256 清单。
  - **首跑即暴露并修掉一个缺陷**：`release-dry-run` 的版本断言硬编码 `^tokenboard \(go\) 0\.0\.0-SNAPSHOT-`，而 GoReleaser 的快照版本取自最近 tag——仓库无 tag 时恒为 `0.0.0-SNAPSHOT-<sha>`，打了 `v0.1.0` 后变成 `0.1.0-SNAPSHOT-<sha>`，于是**首个真实 tag 被自己的预检拦下**。预检此前只在无 tag 的分支上跑过，永远看不到这个分支。修复改为断言版本形态 `^tokenboard \(go\) [0-9]+\.[0-9]+\.[0-9]+-SNAPSHOT-`：两种快照形态均通过，`dev` 与裸发布版本仍被拒（`3aee717`）。
  - 发布流程需要重打 tag 时：`git tag -d v0.1.0 && git push fork :refs/tags/v0.1.0`，在新提交上重建并推送；release job 以 `needs` 前置全部检查，任一失败只会 `skipped` 而不产生 release，因此失败前不会留下半成品。
  - **版本号标识的是客户端，不是整个仓库**（2026-10-23 订正）：tag 打在**包含了大量服务端与文档提交**的分支上，首个 release 的 changelog 因此混进 646 行与客户端无关的提交。但版本语义只约束客户端——`ldflags` 打戳 `{{ .Version }}`（tag 去掉 `v`），`tokenboard version` 打印 `tokenboard (go) 0.1.0`，`selfupdate` 拿它与 `release.Version(tag)` 做**字符串**比较（`selfupdate.go:282`）。`release.Version` 只剥 `v` 前缀，所以 `v0.1.0`、`v0.1.1` 这类纯 semver tag 与打戳值逐字一致；**改动 tag 格式（加前缀、加构建元数据）必须同步改这条比较**，否则每次定时自更新都会重装同一版本。`internal/release` 的 `TestVersionStripsTheTagPrefix` 钉住该映射（2026-10-23 补）。
  - **release notes 缺切换说明**（2026-10-23 订正）：首个 release 的正文是 GoReleaser 自动生成的提交清单，不含「怎么把本机 collector 切到二进制客户端」与「服务端不在这个 release 里」，操作者只能翻仓库。`.goreleaser.yaml` 的 `release.header` 已补上这一段（tag ↔ `tokenboard version` 的映射、`upgrade.mjs --to-binary`、`--release-repo` 覆盖、回滚、服务端走 `pnpm run deploy`），下个 tag 起生效；v0.1.0 的正文**不再改写**——重新发布一次已交付的版本会让下载计数与「首个 release」记录对不上。
  - **发布应在哪一侧（2026-10-23 核对）**：上游 `evepupil/TokenBoard` **至今没有任何 tag**（`git ls-remote --tags upstream` 为空），也没有发布工作流的历史；Go 客户端（`clients/go`、`.goreleaser.yaml`、`skills/tokenboard` 的二进制通道）整体仍在上游未合并的 PR #24 里。因此由上游出正式 release 的前提是 PR #24 先合并、且上游同意接管发布节奏——这两步都需上游作者本人。当前 `MisonL/TokenBoard` 的 v0.1.0 是**私人通道**：skill 的 `defaultReleaseRepo` 指向它，供本机与自部署用户使用；它不构成正式发布，也不应被表述成「已发布给所有用户」。上游合并后应按同一 `.goreleaser.yaml` 从上游仓库打 tag 另发一版；**`defaultReleaseRepo` 的切换已备好**（见上「上游如何接管发布」第 2 条），等上游 feed 有已发布资产后再合入，避免默认通道提前指向一个空 feed。
- **2026-12-01 更新：发版暂停已解除。** 上游 `evepupil/TokenBoard` 于 2026-11-24 发布 `v0.3.0`，PR #28 于 2026-11-25 合并入 master（`a33a76fd`）；默认 release feed 指向上游，fork 通道保留 `v0.2.0`。条件 5 的两周观察窗口（2026-11-14 → 2026-11-28）已结束：`observation-dual-run.jsonl` 窗口内 15 条记录、7/7 源全勤、0 `diff` / 0 `error` / `unexplainedRows=0`（末条 2026-11-30）。注意定时双跑运行的是已装二进制（0.2.1@`4c7886c`），不是分支 HEAD；HEAD 由 CI 三平台 `-race` 覆盖。
- **2026-12-05 更新：`v0.4.0` 已发布。** A3（投递水位）/C2（outcomes）/C3（批 200）/C5（skip 开关，默认关）/D2（定价退避）/D3（缓存）/D5（deferral）随 PR #40 合入 master 后，上游切 `v0.4.0`（annotated tag → `b93b888d`，Release 工作流 11 job 全绿，6 平台产物 + checksums）。本机已用 0.3.0 的 `self-update` 实测升级到 0.4.0 并跑通真实 sync；`clientVersion` 由 PR #42 跟进为 0.4.0。
- **2026-12-11 更新：`v0.5.0` 已发布，skill 冻结窗口关闭。** 第十轮评审修复（PR #55）与发版提交（PR #56，四处版本面同一提交）合入 master 后，上游切 `v0.5.0`（annotated tag `d39a4663` → 提交 `b30328a5`，tag run `48762263050` 全 job 绿，含 `release-dry-run` 与 `Release`）。Release 产物为 6 平台 tarball + `tokenboard_skills.tar.gz`（222 KB，首个带该资产的 release）+ `checksums.txt`（7 行）；`/releases/latest` 已指向 v0.5.0。chaosyn 随合并自动部署，`/api/public/version` 报 `serverVersion 0.2.11 / clientVersion 0.5.0`，health 与排行榜正常。**升级链实测（本机即「停在 0.4.0 的存量机器」案例）**：发布后立刻跑 0.4.0 的 `self-update` 报 `updated:false`——不是缺陷，是 6 小时 release 查找缓存在发布前 23 分钟（10:00:10Z，发布 10:23:29Z）写入了 `v0.4.0`，按设计要到 TTL 过后的下一次定时运行才发现新版；`self-update --tag v0.5.0` 钉版换入成功（首跑遇网络瞬断 `context deadline exceeded`，重试即过；旧二进制留备份、遗留 ccusage 原样保留），无钉版再跑一次时旧**明文** `baseUrl` 缓存记录按 v0.5.0 的新语义判 miss、改写为 `baseUrlHash` 形态并解析到 `v0.5.0`。checkout 外 skill 树用隔离 `TOKENBOARD_SKILL_DIR` 实测 `self-update skill` 换入成功（SKILL.md latest 行 v0.5.0、60 个脚本、0 个测试文件，归档不含测试），dev checkout 未被覆写——停在 0.4.0 的存量机器现在装好 0.5.0 后跑一次 `tokenboard self-update skill`（或 pull checkout）即解除冻结。新装路径同样隔离实测：默认 feed 的 `installClientBinary` 在临时 configDir 解析/校验/换入 0.5.0；网页安装提示词默认仓库 `evepupil/TokenBoard`、`master` 不记成 pin、缺省 binary。**Linux/Windows 真机冒烟（同日）**：Ubuntu 172.16.81.190（无外网，loopback 模拟源 + 钉版）与 win11-dev（直连真实 feed，无钉版）各把 0.4.0 换入 0.5.0 成功（旧二进制留备份；Windows 运行中 exe 换名成立），`version` 均报 0.5.0；win11-dev 上夹具会话 preview 产出 101 tokens、计价 $0.000315、sessionCount 1，Ubuntu 上 claude-code preview exit 0。
- **2026-12-12 更新：`v0.5.1` 已发布，首个带 build provenance 的 release；TS collector 弃用启动。** PR #60（attestation 通道）与 PR #61（弃用公告 + 发版提交）合入 master 后，上游切 `v0.5.1`（annotated tag `a97da084` → 提交 `5036bbbe`，tag run `48926219476` 全绿——含 `release-dry-run`、`Release` 与签发步骤，`Attestation precheck` 按设计在 tag run 跳过）；同一合并的 master push run `48926186294` 上 `attest-precheck` 继 PR #60 合并那次之后第二次由合并自动触发并成功。Release 产物 8 项（6 平台 tarball + `tokenboard_skills.tar.gz` + `checksums.txt`）；`release` job 先断言 7 名清单再签发，**单条 attestation 覆盖 7 个 subject**；`/releases/latest` 已指向 v0.5.1，chaosyn 随合并自动部署，`/api/public/version` 报 `serverVersion 0.2.11 / clientVersion 0.5.1`。**首次在线验收（同日）**：`gh attestation verify tokenboard_linux_amd64.tar.gz --repo evepupil/TokenBoard --signer-workflow evepupil/TokenBoard/.github/workflows/go-client.yml --source-ref "refs/tags/v0.5.1"` 通过（README「校验 release 产物（可选）」同名口径），`--format json` 输出显示 OIDC issuer `https://token.actions.githubusercontent.com`、source repo `https://github.com/evepupil/TokenBoard`、source ref `refs/tags/v0.5.1`，`tokenboard_skills.tar.gz` 严格模式（`--deny-self-hosted-runners`）亦通过；7 行 checksums 本地 `shasum -a 256 -c` 全 OK，release 二进制冒烟 `tokenboard (go) 0.5.1`。本机 0.5.0 → 0.5.1 `self-update --tag v0.5.1` 换入成功（skill 刷新因 dev checkout 停在特性分支被守卫拒绝，报 `refusing to pull … on branch feat/ts-collector-deprecation: not the configured branch master`（repoRef 解析为 master），属预期：树内容已与 v0.5.1 等价，切回 master 后不再触发）。TS collector 自本版本起弃用（采集仍可用；对仍在 git 模式的安装 `status.mjs` 输出 `tsCollectorDeprecated`；v0.6.0 三入口 fail-closed、v0.7.0 删包——时间表、迁移与 perSource 清理见 §7 退役条目与 issue #59；冻结回滚点 `ts-collector-final` → `b30328a5`）；Release 说明已按发版流程以 changelog 段回写（原 goreleaser body 保留为附录）。
- **二进制安装与切换（2026-10-23，当日晚已回滚）**：`upgrade.mjs --to-binary` 走真实 GitHub 端点（`MisonL/TokenBoard` 的 `/releases/latest` 302 → tag 页 → 资产）安装 `0.1.0` 与捆绑 `ccusage 20.0.33` 到 `~/.tokenboard/bin/`，`config.json` 的 `clientType` 由 `git` 翻为 `binary`。安装后 `tokenboard preview --source claude-code` exit 0；`shadow-dual-run.mjs --client ~/.tokenboard/bin/tokenboard --source claude-code --until 2026-10-22` 119 快照 match。**随后因「客户端未完成开发测试验证」回滚为 `git`**（见上文「发版状态：暂停」）——二进制与捆绑 ccusage 仍留在原处，随时可再切。
**M7 状态（per-source 灰度 + 双跑，2026-10-21）**：

- [x] `tokenboard shadow` 命令（§6.2）：TS `preview` 与 Go 采集同 env 对比，按 hash payload 做键序规范化 diff，结构化输出 + exit 1；两侧独立临时 state dir，真实 cursor 不可达（2026-12-13 随 v0.7.0 删除。）
- [x] CI 门禁：`shadow` job 覆盖 grok-build / pi / deepseek-harness / opencode / claude-code / codex / antigravity-cli 七个源（`cmd/shadow-fixtures` 生成六个文件型源的 fixture；antigravity-cli 的 DB 由 `cmd/shadow-fixtures -antigravity-root` 写出（写入器已迁入 `internal/fixtures`），CI 步骤另给 HOME 覆盖），2026-10-25 起再加上 12 个 ccusage 工具源（干净 HOME 下两侧一致空，用作子命令映射的漂移哨兵）；`release` 以 `needs: [test, typecheck, baseline-test, skill-windows, deps, native-pricing, shadow, release-dry-run]` 前置。GUI 两源因 language-server 不进 CI。
  - **基线测试门禁（2026-10-23 补，`736d0bd`）**：此前 CI **从不运行 TS collector 的 1218 条测试**——`typecheck` 只证明类型自洽，`shadow` 只跑 fixture。一条破坏 collector 自身测试的改动会绿灯通过，并静默移动 shadow 的对比基线。新增 `baseline-test` job：`pnpm --filter @tokenboard/usage-core --filter @tokenboard/collector test` + `pnpm format:check`，并加入 `release.needs`。**作用域刻意只覆盖这两个包**——它们是本 workflow 的 `paths` 过滤所触发的那两个；`apps/web` 不属这条基线（2026-11-30 起由 `web.yml` 覆盖），写进来会让 job 声称的范围大于它的触发范围。
  - **手动触发（`a14d728`）**：`push` 只匹配 `master` 与 `v*` tag，feature 分支上的 workflow 改动**无法由 CI 自验证**——这正是本轮遇到的：改完 workflow 推上去，CI 一次都没跑。加 `workflow_dispatch` 后可在任意分支跑同一批 job；`release` 仍由 `if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')` 把住——dispatch 即使选择 tag ref（GitHub 允许）也不会发布，手动触发不可能发布。
  - **跨平台测试树类型检查（2026-10-23 补，`4e7af76`）**：`go build ./...` **不编译 `_test.go`**，而原生测试矩阵的每个 runner 只为自己那个 GOOS 编译——所以「某个测试文件在别的平台编不过」两边都看不见。`go vet` 会 typecheck 测试文件，按目标逐个跑即覆盖测试树。本机对 windows/amd64+arm64、darwin/arm64、linux/arm64 全部干净。**已在 CI 验证**：上游 PR #24 的 run `39958268161`（`4e7af76`）全 8 job 通过，含新增的 `collector and usage-core test`，`Release` 按 tag 条件 skip。
- [x] per-source 映射（§7）：`config.perSource` 校验与客户端选择；具名 source 跟随映射，未映射沿用 `clientType`；`all` 运行要求映射与 `clientType` 一致（TS collector 无子集参数），否则 fail-closed。
- [x] 真实数据双跑：codex 近 14 天 3 条快照 match；claude-code 排除当天 184 条快照 match（当天差异为活写竞态，已记录）。2026-10-21 复测（`shadow-dual-run.mjs`）：claude-code 277、codex 3、grok-build 4、deepseek-harness 4，全部 match；同时修掉一个真实缺陷——Grok Build 与 DSH 在未设 home 变量时扫的是 `~` 而不是 `~/.grok` / `~/.dsh`，CI fixture 永远显式设变量所以从未暴露，真实数据双跑一眼看穿（`21b9433`）。
- [x] hook 路径覆盖（2026-10-21）：`tokenboard shadow --hook` 让两侧都走 hook 增量路径，`shadow-dual-run.mjs --hook` 透传。实现时发现并修掉一个真实缺陷：Go provider 自己从 `TOKENBOARD_HOOK_MODE` 环境变量读 hook 模式，而 `--hook` 最初只设置了 `Options.HookMode`（只影响 source 展开与 fail-fast），没能传到 provider——Go 侧仍在跑全量 preview，TS 子进程却已走 hook 路径，这样的「对比」比的是两条不同代码路径。修复后本机实测 codex hook 3 条快照 match；claude-code 因当天有活跃写入单独验证。热 cursor 增量（shadow 两侧都用全新 state dir）已于 2026-11-11 补测，见 `docs/research/2026-11-11-hot-cursor-rewrite.md`。
#### Go 客户端正式转正（2026-12-06）

- **new installs**：`readClientType`/`resolveSetupInstallOptions` 缺省 `'binary'`；`--client git` 与记录值 `'git'` 保留旧路径（仅限 v0.5.x；v0.6.0 起三入口拒绝 git 客户端）。
- **存量迁移**（v0.5.x–v0.6.x 历史；相关函数已随 v0.7.0 删除）：`runUpgradeUnlocked` 在 checkout 升级成功后调用 `maybeMigrateToBinaryAfterUpgrade`——只迁移默认 feed、无 `perSource`、有 `.git` checkout 的 git 安装；安装失败告警、下次同步重试，不改已记录配置。v0.5.x 的回滚是 `mergeConfig({ clientType: 'git' })`、旧 checkout 不删；自 v0.6.0 起该回滚值会被三入口拒绝，冻结 `ts-collector-final` 树成为 git 模式参考。
- **skill 资产通道**：`.goreleaser.yaml` 的 `before.hooks` 用 `scripts/build-skills-archive.sh` 产出 `tokenboard_skills.tar.gz`（同一 tag 的 checksums 覆盖），archive 内为 `tokenboard/...`，只含 SKILL.md、agents 与非测试脚本。Go 侧 `selfupdate.SelfUpdateSkill` 复用 release 解析/校验/包管理器拒绝逻辑，换入目录并保留备份；CLI 提供 `self-update skill`，二进制自更新成功后自动调用（失败只告警）。`sync.mjs` 向 Go 客户端注入 `TOKENBOARD_SKILL_DIR`，与 launcher 的解析路径一致。
- **评审修复（2026-12-06）**：存量迁移在 self-update.lock 释放后执行（bootstrap 安装会重取同一把锁）；显式记录 `git` 不重迁移，回滚稳定；无记录但有 checkout 的旧安装按 git 跑，由迁移路径显式翻转；Go 自动刷新遇到 git checkout 内的 skill 目录不覆盖，改为快进该 checkout（仅标准 `<configDir>/TokenBoard`；异仓库或无法快进只告警，手动 `self-update skill --force` 可强制替换）；skill 自更新支持钉版 repair（等值门只拦无钉版运行）；备份只留最新一份；解包上限超限报错；换入走 renameatomic 抗 Windows 瞬时占用。
- **已知残余（P3 级）**：Go 的 skill 换入未与 TS 的 skill-swap.lock 互通（并发手动 upgrade 时版本归属可能随机，两路各有回滚、不会丢树）；新装默认 binary 时配对成功但 release 不可达会消耗配对码，重跑需新码。
- **未覆盖**：本次不发 brew/scoop 包；包管理器安装只做检测拒绝。skill 自更新发生在二进制版本变化后；同版本修复需手动 `tokenboard self-update skill --tag <该 tag>` 钉版，或随下个二进制 release 带上。位于 git checkout 内的 skill 目录不被替换（以免弄脏回滚用的工作树）：自动刷新会快进标准 TokenBoard checkout 让脚本跟随仓库，手动 `self-update skill --force` 可强制替换（checkout 变脏会阻塞之后的 git 升级）。launcher 解析 skill 目录仍是 `TOKENBOARD_SKILL_DIR` 优先、否则 `<configDir>/TokenBoard/skills/tokenboard`；非默认布局的 agent 技能管理器安装需要调度环境显式设置 `TOKENBOARD_SKILL_DIR`（P3 已知缺口）。
- **发版时序**：带 `tokenboard_skills.tar.gz` 资产的 release 与 GA 自动迁移的先后关系：原规则要求「资产 release 先于（至少同窗于）迁移合入 master」，但 GA 自动迁移（`70b2224f`，2026-12-06）实际先于 v0.5.0 合入，该要求已不可满足。后果是 2026-12-06 起被自动迁移且停在 v0.4.0 的机器 skill 树冻结（采集不受影响），v0.5.0 发布即关闭窗口。此后 checkout 外 skill 树的自动解除要等一个由 ≥0.5.0 二进制执行的更新（swap 后的刷新逻辑在执行换入的进程里：停在 0.4.0 的机器由 v0.6.0 的换入满足——0.4.0 进程做的 0.5.x 换入没有刷新步骤；已装 ≥0.5.0 的机器在 v0.5.1 起的换入即满足），或装好 v0.5.0 后手动 `tokenboard self-update skill`；旧 release 的二进制自更新成功后不会自动装 skill 资产（缺资产只告警）。

- [x] **M7 出口：Go 客户端已在本机真实运行；TS collector 自 v0.5.1 起弃用（2026-12-12，退役按 issue #59 分阶段推进）。** **2026-11-12 更新**：本机 `clientType` 已切为 `binary`（`v0.2.0`），所有源由 Go 客户端采集，TS 只保留在 checkout 里作为回滚与 shadow 对照基线。原始出口标准「全 source 走 Go，TS **deprecated**」只满足前半——TS collector 的退役是独立议题（设计 spec §3 D6 把它列为非目标），退役需要 2 周稳定观察完成（条件 5）且上游接管发布节奏。**2026-12-01 更新**：上游已合并 PR #28 并发布 `v0.3.0`（2026-11-24），发布节奏已由上游接管；TS collector 退役仍按设计 spec §3 D6 属独立议题（非目标），未在本轮启动。**2026-12-12 更新**：退役已启动——TS collector 自 v0.5.1 起弃用，时间表与范围见 §7 退役条目与 issue #59。
- [x] 逐源切换机制本身已可用（2026-10-23 实测切换并回滚）：`upgrade.mjs --to-binary` → `clientType: binary` → 所有源由 Go 二进制执行 → 当日回滚为 `git`，两条路径都在真机上走通。`perSource` 保留为逐源开关（注意：`all` 运行要求映射与 `clientType` 一致，混合映射会 fail-closed）。**切换动作本身已验证，持续运行未验证**——见下条。
- [x] 「全部 source 走 Go 稳定 2 周」：**切换于 2026-11-12，有效观测窗口 2026-11-14 → 2026-11-28**（首条有效记录起算，见下条）。本机已真实启用 binary（`v0.2.0`）；观察期内不得回滚到 `git`，且期间每次双跑不得出现未定性 `diff`。**2026-12-01 更新：窗口已结束且全程无未定性 `diff`**（见条件 5 更新），本机 binary 保持启用。
  - **2026-11-12 首次定时双跑暴露的是观测侧缺陷，不是客户端缺陷**：`com.tokenboard.observation-dual-run`（03:17）首跑记录为 `3 cost-only, 1 error, 3 match`，其中 codex 报 `Unable to inspect session directory ~/.codex/archived_sessions: symbolic links are not supported`。原因是这份观测脚本直接 spawn `tokenboard shadow`，没有像 `shadow-dual-run.mjs` 那样从配置注入 `TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON`（`config.mjs` 的 `readConfig()` 会先按 active server profile 归一化，配置里确有 `/Users/mison/.codex/archived_sessions.local`）。修法是在脚本里复用 skill 的 `readConfig()` 而不是自己再实现一份 profile 解析。2026-11-13 复跑 `OBSERVATION_SOURCES=codex` 得 **21 快照 match**，同一二进制、同一数据，只有环境变量不同——所以这次 error 不代表 Go 客户端在本机失败。**统计边界**：03:22（北京时间）那条记录作废；唯一用修复后脚本跑过的全量七源观测是**2026-11-14 03:17**（脚本于 11-13 09:4x 修好，当晚之前没有第二次定时运行），观察期从该条起算，之前的手动 `OBSERVATION_SOURCES=codex` 复验只作为修复证据，不计入观察统计。**2026-11-14 03:25（北京时间，`19:25:55Z`）首条有效记录：7 个源全部观测到，0 error**——`codex` 21 快照 match、`grok-build` 与 `deepseek-harness` 各 4 快照 match、`kimi` 2 快照 match，`claude-code` 391 快照 141 条、`amp` 2 快照 2 条、`zcode` 1 快照 4 条都只差 `costUsd`（G2 费率口径），没有出现费率口径以外的差异。
  - **全量场景 codex 曾比 ccusage 慢 4.3 倍（2026-11-12 补测，见 `docs/research/2026-11-10-native-vs-ccusage-benchmark.md` §2.3），2026-11-13 已优化**：根因是 `collectUnboundedUsageAttempt` 对同一份语料扫三遍。现在 `daily` 与 `session` 共用一次解析（`LoadGroupsPerKind` + `nativeReportRunner` 缓存），解析按文件并发（worker 上限 8，读取预算 `2*workers` 个槽位），语料降到两遍。组件级实测：40 个真实文件 584 MB，串行 8.85s → 8 路 3.24s（2.13 倍）。**全量复测已完成（2026-11-13/14，三个提交点各 5 轮中位）**：native 绝对墙钟 963.2s → 381.4s → 319.1s，对 ccusage 的倍差 3.35 → 1.82 → **1.13 倍**（第一点与 11-12 那轮的 4.3 倍不同，见报告 §2.3 的说明）；峰值 RSS 528 → 1000 → 1009 MiB——共享解析同时持有 daily 与 session 两套分组，峰值约为 ccusage 的 2 倍，流式改造没有把这个台阶消掉。发布说明应按「codex 全量已大幅收窄但仍略慢于 ccusage、峰值内存约 2 倍」表述，不能写成已追平；`docs/research/2026-11-10-native-vs-ccusage-benchmark.md` §3.7 有完整口径与作废轮次记录。claude-code 全量一直更快，不要把 codex 的结论推广到所有源。
  - **观察期有效性的证据边界**：本机有可观测数据的源是 7 个——`claude-code`、`codex`、`grok-build`、`deepseek-harness`、`amp`、`kimi`、`zcode`（后五个须用 `--since all`，默认 7 天窗口内无数据，见 2026-10-25 双跑）。其余 9 个 ccusage 工具源两侧一致空、`opencode` / `pi` / antigravity 三源的目录不存在。这些源的双跑结果不构成有效证据，其正确性只能依赖 CI fixture 的 shadow 门禁。翻转后（2026-11-10）本机仍有数据的是 `claude-code`、`codex`、`grok-build`、`deepseek-harness`、`kimi`、`zcode`、`amp` 七个，结果与口径见上一条「2026-11-10 翻转后复核」。
  - **空集匹配不再伪装成 match（2026-10-23，`0db6775`）**：上条的现象有工具层根源——`classifyShadowRun` 把「两侧一致地为零快照」也记成 `match`，于是默认窗口下 grok-build / DSH 每天都产出一条绿色记录，日志尾部看起来像这些源有覆盖。现在该情形记为 **`empty`**（`summarizeDualRun` 单独计数，exit code 仍为 0——没有东西失败，只是没有东西可比），`--help` 与 SKILL.md 都写明 `empty` 不是覆盖、要用 `--since all` 重跑该源。实跑验证：`2 match, 2 empty, 3 not installed, 0 diff`。
  - **`--summary` 补齐（同提交）**：`readRecentRecords` 及其注释声称的「趋势」此前从未接线——检查日志走向只能整跑一遍或手读 JSONL。现在 `shadow-dual-run.mjs --summary [--limit N]` 打印尾部记录的分状态计数，并列出最近的 `diff`/`error` 条目（带时间戳），不再运行任何比较。生产日志实跑输出：`19 match, 0 empty, 3 diff, 9 not installed`，三条历史 diff 正确列出。
  - **双跑趋势并入 `status.mjs`（2026-10-24）**：趋势只能靠单独跑一个命令看到，就等于日常体检看不到它——而这份趋势恰恰是「哪个源可以切 Go」的判据。现在 `status.mjs` 输出 `shadowDualRun` 块：末 50 条记录按状态计数 + 覆盖的时间跨度 + `lastDiffAt`/`lastErrorAt`。计数与时间戳由 harness 自己的 `summarizeDualRunTrend` 产出，`status` 与 `--summary` 读的是同一份实现，不会各说各话；**记录内容一律不进 status**——记录的 `message` 可能带着客户端错误原文（含本地路径），所以只留计数与时间戳。日志路径由 `dualRunLogPath()` 统一解析，`TOKENBOARD_SHADOW_DUAL_RUN_LOG` 移过位置也照样被读到；没有日志时该块整体省略，而不是报一个空趋势。本机实跑：`31 records（2026-10-21 → 2026-10-23），19 match, 0 empty, 3 diff, 9 not installed, lastDiffAt 2026-10-23T03:41:16.038Z`。
  - **`api-request-blob` 超限行与噪声过滤器拼写缺陷（2026-10-24）**：本机 `recentRuns` 的 33 次 error 追到两个真实缺陷。① Claude Code 的 `api-request-blob` 记录（请求负载 + 内容 hash，`message` 只有 `role`/`content`，无 usage）不在超限行丢弃白名单里，一个 1.15 MiB 的实例让 claude-code 的 hook 同步从 2026-10-23 起每次都失败——与 `attachment`/`result` 同一类风险（平时不可见，一超限就整源失败）。TS 与 Go 两侧白名单同步补上该类型，并各加两条测试：无 usage 时跳过、`message.usage` 存在时仍 fail-closed。真实文件直读验证：13684 行全部读完、仅跳过 1 条超限行。② `notify.mjs` 的噪声前缀写成 `/^TokenBoard model pricing /`（空格），而 collector 所有回退诊断都是 `TokenBoard model pricing: ...`（冒号），于是良性的定价回退被当成终止错误、真实失败原因被降级进 `diagnostics`——08ceca8 引入该过滤器以来 291 条 error run 的原因字段都是错的（其中 10-23/24 的 10 条真实原因是上述超限行）。前缀改为 `[: ]` 覆盖两种拼写。**验证**：TS 侧 `preview --source claude-code` 完整跑通、无超限行报错；用含修复的 Go 二进制跑 `shadow-dual-run.mjs --client <新二进制> --source claude-code --hook` 得 **334 快照 match、0 diff**（修复前的已安装发布二进制在同一命令下直接报 `oversized line with an unknown record type`，正是两台机器上「旧代码必然失败、新代码通过」的对照）。
  - **切换依据（2026-10-23）**：二进制安装后 `shadow-dual-run.mjs --client ~/.tokenboard/bin/tokenboard --source claude-code --until 2026-10-22` 得 119 快照 match（`logs/shadow-dual-run.jsonl` 的 `04:16:46Z`、`06:36:25Z` 两条）。其余六源沿用 2026-10-22 的全源复验（见下条），本次未重跑。
  - **瞬态 diff 已定性（2026-10-23T03:41:16Z，2026-10-24 定性为活写竞态）**：默认窗口（含当天）双跑 124 快照、`liveWrite` 2、`differing` 1——`claude-code` / `2026-10-23` / `deepseek-v4.1-flash`（双跑日志里记原始拼写 `DeepSeek-V4.1-Flash`）的 `sessionCount` TS=31、Go=30，其余字段一致。两侧 `getSessionCounts`/`readSessionCountModel` 逐行同构，命令参数（`claude session --json --single-thread` + 同一 range）一致；双跑窗口内没有新建会话文件（唯一 11:30:26 早于 11:34 启动），但有 34 个会话文件在活跃追加。`isLiveWriteDifference` 按设计不放行 `sessionCount`（第三条件只覆盖 token 与 `costUsd`），因此该行被计为 `diff`。

  - **定性结论：会话列表在两次 `claude session` 扫描之间增长，而非读取端解析不稳定（2026-10-24）**。本机排查锁定该桶下唯一一条「首条 usage 行落在双跑时刻」的会话——`~/.claude/projects/-Users-<user>/69cfe9f6-dd7f-41df-b067-0eb675a03eb8.jsonl`，其首条 usage 行时间戳 `2026-10-23T03:32:10Z`、模型正是 `deepseek-v4.1-flash`、文件 mtime `03:32:53Z`，落在两次 session 扫描之间。一个会话文件只有累计到首条可解析的 usage 行后才进入 `claude session` 清单（实测：把文件截断到无 usage 行它就消失，往已有文件追加一个新 `sessionId` 行却不增加条目）。所以这个会话在 Go 侧扫描时还没有 usage 行（未计入），TS 侧扫描时已有（计入）——一侧多计一条、另一侧尚未计入，且**只动该桶、token 字段全等**，与观测逐位吻合。合成 fixture 排除了「读取端解析不稳定」这条旧假设：把文件尾部截断（1/2、1/4、1/8 且无尾换行）并不改变已有会话的计数，差异来自「会话是否已产生首条 usage 行」而非「读取撕裂」。**这是活写竞态的第三种形态**（区别于 `liveWrite` 三条件覆盖的 token/成本反向）：`isLiveWriteDifference` 按设计不放行 `sessionCount`，故该行仍计 `diff`、exit 1，属 fail-closed 正确行为——会话计数增减无法用 token 单调性证明是活写，放宽需另加「差异字段仅 `sessionCount` 且两扫描间隔 ≥ 阈值」并交叉核对 mtime，当前不做。定性后端点：解除暂停条件 4 已满足（该瞬态 diff 已归因于活写竞态，非语义缺陷）。
  - **03:41 差异的进一步排查（2026-10-23T11:00Z，当时未定性、范围收窄）**：绕开 shadow harness，直接连跑 ccusage 本身——
    - 同一固定窗口连跑两次、三次成对读取，**会话归属零翻转**（57 会话 / 1858 行，`deepseek-v4.1-flash` 桶恒为 39）。这排除了「同一份输入两次解析不一致」。
    - 差异期间**只有 3 个会话在增长**（token 数变大），其余完全静止。
    - 会话内两个模型拼写（`deepseek-v4.1-flash` 与 `DeepSeek-V4.1-Flash`）在 29 个会话里同时存在，但冠亚军差距最小的也有 4.35%——**没有接近平票的会话**，所以「主模型归属翻转」需要单次写入跨过 4% 以上，与「仅 3 个会话在增长」不符。
    - 因此最可能的机制仍是**扫描时读到文件尾部不完整**（ccusage 在读取某个正在追加的 jsonl 时拿到半行/半会话），但这需要在那 3 个会话正在写入的当刻复现，本次未捕捉到。**当时的结论：未定性，但已排除「归属翻转」与「解析不确定」两条**（2026-10-24 已定性，见下条「定性结论」）。
  - **该行一度被误记为「未能复现」**：紧随其后的两次 match 用的是 `--until 2026-10-22` 沉降窗口，**不覆盖当天**，所以并没有重测这一行——正确说法是「未复测」。
  - **低负载复测（2026-10-23T13:15Z，本地 21:15，load 5.5）**：当天 load 首次落到个位数，又用默认窗口（含当天）复跑一次：125 快照 **match、0 diff、`liveWrite` 12**。这是第三次覆盖当天窗口的 match，且负载条件与 03:41 那次（load 90+，双跑与两台 shadow 并发）明显不同。**仍然不宣布已消除**：`liveWrite` 有 12 行说明当天确有并发写入，而这正是 03:41 的疑似成因；没有在写入当刻抓到，机制就还没被看到。
  - **含当天窗口复测（2026-10-23T06:56Z，本地 14:56）**：用默认窗口（含当天，lookback 口径）复跑，128 快照 **match、0 diff**——03:41 那一行这次两侧一致。这是第一次真正覆盖当天的重测；但**单次 match 不能据此宣布「已消除」**：活写竞态是随机的，03:41 那次是双跑与两台 `--single-thread` shadow 并发时出现，复测时负载已回落（load 约 25→17）。后续的 ccusage 直连排查（见上条）已排除「归属翻转」与「解析不确定」，「文件尾部不完整」当时仍未捕捉到。**当时结论维持：未定性**（2026-10-24 定性为「会话首条 usage 行落在两次扫描之间」的活写竞态）。
  - **切换后首次真实上传（2026-10-23T07:01:00Z→07:06:52Z，当日晚已回滚）**：一次 claude-code hook 触发的真实 `sync` 由 Go 二进制执行（`sync.mjs --hook` → `~/.tokenboard/bin/tokenboard sync --source claude-code`），`runs/2026-10-23T07-01-00.628Z-wdmvyt.json` 记 `status: success`，claude-code 与 codex 两个 cycle 均 `exitCode: 0`，总耗时 352 s（hook 上限 30 min）。服务端 `/api/v1/ingest/check` 对 `claude-code` / `2026-10-23` / `deepseek-v4.1-flash` 返回已有快照（`snapshotHash 5ed1a234…`），证明写入落库。**证据边界**：该快照同日 04:00 的 TS 定时同步也可能写过，`ingest/check` 只证明「服务端有这条」，不能单独归因于 Go 那次；归因依据是 15:01 前后只有 Go 客户端在跑。
  - **Go 客户端 all 源 preview（2026-10-23T07:07Z）**：`tokenboard preview --source all` exit 0，`claude-code` 产出快照；未安装的 opencode/pi/antigravity 三源按 unavailable 跳过（stderr 有 `Skipping unavailable …` 行），不是静默丢弃。
  - **已知未变的环境限制**：chaosyn 生产仍无 `/api/public/model-pricing` 路由，日志持续报 `refresh failed (HTTP 404); using bundled static pricing`，导致 41 个 Claude Code 模型无动态定价（`costUsd` 走 bundled/0）。这要等上游合并 PR #24 并部署，不在本机可修范围。
  - **切换前复验（2026-10-22，Go 侧含 `--single-thread` 的新二进制）**：`shadow-dual-run.mjs --client <新二进制>`，默认 7 天窗口（`20261015` 起，与生产 lookback 同口径），claude-code / codex 额外传 `--until 2026-10-21` 排除当天活写竞态。grok-build、deepseek-harness、opencode、pi、antigravity-cli、claude-code（111 条快照）、codex（2 条快照）全部 match，0 diff。该次复验的必要性在于 ccusage 调用参数两侧必须同步：`--single-thread` 只加在 Go 侧会造成假 diff，加在两侧则输出逐字节一致。
  - **`--single-thread` 的真实代价（2026-10-23 复测，load 25–45）**：同一固定窗口（`--since/--until 20261020`）连跑两轮，并行峰值 RSS 5.55–5.67 GB / 26–31 s，单线程 2.43–2.47 GB / 46–53 s。即内存降约 57%，墙钟升约 1.7×（不是先前在 load 800+ 时测到的 5–6×——那组数字是负载噪声，已作废）。据此判断该 flag 可安全保留：hook 的 30 分钟上限对 1.7× 有余量，而单线程把峰值压到 hook 场景可接受的水平。
  - **活写竞态根因（2026-10-22 实测定位）**：hook 口径不能传 `--until`，当天必然进对比，此前每次双跑都报 `diff`。逐层排查后确认不是移植缺陷，而是两个叠加机制：① 两次扫描顺序执行（Go 先、TS 后），当天被写入的会话文件在两次读取之间增长，后扫一侧 token 更多；② ccusage 对 `cost=0` 的模型行（订阅/免费额度，本机 7 个）由 collector 按 `父行总成本 × 该行 token / 父行总 token` pro-rata 分摊，当天总 token 变化会连带改变这些行的成本——这也解释了为何这些行在单次运行内共享同一个精确比值（4.4e-16 内一致）。两侧 `readCostUsd` 逐行等价，同一份 ccusage 输入算出同一结果；22 天里只有当天漂移，21 个已沉降日期在两次运行间完全一致。
  - **因此新增的判定（2026-10-22）**：`shadowReport.liveWrite` 把可归因于活写的行单列，`isLiveWriteDifference` 要求三条同时成立才放行——① 行日期等于该行时区的今天；② 差异字段只有 token 计数与 `costUsd`（`sessionCount`/`correction` 任一不同即不算）；③ 每个 token 字段都满足「后扫的 TS ≥ 先扫的 Go」（追加只能增加用量，反向减少说明两次读取本身不一致）。`costUsd` 不约束方向：零成本行的分摊会随分母反向移动，属同一成因。只在一侧出现的行永远不放行。任何条件不满足仍是 `diff` + exit 1。`shadow-dual-run.mjs` 记录 `liveWrite` 计数但不算失败，避免活跃机器上双跑恒红。

**本机 hook 负载实测（2026-10-21，7 天 run 记录 + ccusage 计时）**：

- 频率：7 天 458 次运行、311 次真正调用 ccusage（其余是 cooldown skip 与「无变更快速返回」），累计 634 分钟墙钟，约 91 min/天；3 天窗口内 TokenBoard 进程占墙钟 4.9%。
- 冷却有效：311 次真实重算里只有 10 次（3%）发生在「前 30 分钟已有成功记录」的情况下，即冷却机制本身没有失效。其余 301 次发生在失败之后——失败不写 `last-success.json`，冷却无从生效，这是失败放大的机制而非配置错误。
- 单次成本：`ccusage claude session` 在本机 18 GB / 10328 个会话文件上峰值 RSS **4.6–7.6 GB**、耗时 20–68 s；`claude daily` 另有 4.7 GB / 32 s。**`--since/--until` 只过滤输出、不减少扫描量**（窄窗口 68 s vs 30 天窗口 63 s，实测）。
- 失败放大的根因（2026-10-14 高峰 188 次运行 / 156 次失败）：`TokenBoard model pricing: hook mode has no usable cache` 被当作 hook 失败上抛。该行本身是「回退到 bundled 静态定价并继续」的提示，不属于致命错误；当时它让每次 hook 都 exit 1，于是冷却永不生效、重算不断。已在后续版本不再表现为失败（3 天内该错误 0 次）。
- 与采集实现无关的部分：`ccusage` 的全树扫描是外部依赖的限制，Go 侧调用同一个二进制，实测峰值 RSS 7.0 GB 与 TS 侧同量级。要真正降低内存只能等 ccusage 提供增量/流式接口，或改由 collector 自己投影——后者会偏离「两侧同口径」的迁移前提，不在本次范围。
- **已实施的优化（2026-10-21，`70f981a`，TS 与 Go 两侧同步）**：① oversized Codex 行摘要按 scan 折叠——原来一次运行打印十条近义行（日志里 3475 行、570 个连续块），现在按家族（child session / context pricing）合并成一条汇总，同时兼容「单 scan」与「across N scans」两种既有形态；② stale canonical attribution skip 折叠成计数（525 行 / 69 次运行，平均每次 7.6 行）；③ 定价目录按进程 memo——`--source all` 下 claude-code 与 codex 各加载一次，在端点无定价路由时两次请求都白付（实测每次 ~0.8 s），现降为一次（实测 2 → 1）。memo 只覆盖「本轮已尝试」这一情形：成功刷新本就落共享磁盘缓存并跨运行复用，抛错会清除 memo 以免下一个 provider 继承一次可能瞬时的失败。
- **经实测否决的两条**：① 给 claude 侧加 `--offline`——它用的是 ccusage 内置/过期价表，实测会让 GLM-5.3-Flash 成本偏低 14%、deepseek-v4.1-flash 逐日偏差，破坏 `costUsd` 口径，不能用；② 给 `ccusage` 传 `--id`/缩小窗口减少扫描量——实测不减少全树扫描（1 天窗口 68 s vs 30 天 63 s）。

- Windows 换入语义：`os.Rename` 在 Windows 上走 `MoveFileEx(..., MOVEFILE_REPLACE_EXISTING)`（Go 1.27 GOROOT `internal/syscall/windows/syscall_windows.go:357`），能覆盖已存在的目标文件；`swap` 的两步 rename 顺序（先 current→backup，再 staged→current）之所以在 Windows 也可行，是因为第一步只移动**正在运行的镜像**（Windows 允许对运行中的 exe 改名），第二步的目标 `current` 此时已不存在，不依赖覆盖语义。**2026-11-11 已在真机 Windows 上实测**（Windows amd64，Git Bash，管理员）：模拟 GitHub 布局的发布源下 1.0.0 → 2.0.0 换入成功并保留 `.backup-<UTC>`，重复运行 `updated:false` 不再下载，篡改 `checksums.txt` 时 exit 1 且二进制与目录均无残留（无 `tokenboard.exe.new`），同一失败在 `--scheduled` 下按设计返回 0。见 `docs/research/2026-11-11-windows-linux-verification.md` §5。

**M3 调研要点（2026-10-16，未写入实现）**：antigravity 三源在 TS 侧共 ~11.5k 行（含测试），分四层：

- 纯/无依赖（可直接平移，对应 Go 侧新包 `antigravityscan`）：`antigravity-file-scan.ts`（173 行，SHA-256 键 + 热/冷混合选择 + 从两端取样）、`antigravity-since.ts`（87 行，`since@时区` scope 解析 + `includesTimestamp/includesFileMtime` 谓词）。两者测试仅 3 条，但逻辑密集。
- 数据层：`antigravity-history-db.ts`（632 行，SQLite `gen_metadata.data` 投影 + cursor 高水位 + 完整目录扫描断言）、`antigravity-history-protobuf.ts`（298 行，`.pb` 解析，M0 硬约束禁止直接作上传来源）。
- Cursor 层：`antigravity-cli-cursor.ts`(543)、`antigravity-gui-cursor.ts`(543)、`antigravity-cli-db-cursor.ts`(154)、`antigravity-cli-history-authority.ts`(266)——legacy 迁移/重建/回滚。
- Provider：`antigravity-cli.ts`(250，含 CLI 源 + status line 侧约束)、`antigravity-gui.ts`(529)、language server client `antigravity-gui-client.ts`(555，JSON-RPC over stdio)。
- 注意：TS 侧 provider 把 cursor 读写内联进 `session-cursor-store.ts`，Go 侧 M0 已有 `internal/collect/sessioncursor`，三源 provider 须复用而非另写。
- 风险：protobuf 层（298 行 + 529 行测试）和 language-server 层是 M3 主体工作量；「不落盘专项」= 硬约束「raw content 不得进 cursor/snapshot/日志/payload」需逐层测试覆盖（TS 已有 antigravity-gui-parser 66 行测试 + client 631 行测试可对照）。
- [x] 数据层：`antigravityscan`（f0d7f5a + 6f478b7 目录列表 helper）、`antigravitymeta`（51b2426 parser + protobuf + 金样本级 blob 解析）、`antigravityhistory`（6f478b7），影子 diff 见下
- [x] Cursor 层（CLI 侧）：`antigravity-cli-db-cursor`（62616f9，scope 复用/迁移/剪枝 + 无锚检测逐位对齐 TS 比较）、`antigravity-cli-cursor` + `antigravity-cli-history-authority`（83c6963，event/session/aggregate 三族键 + pending 重发 + 压缩边界 fail-closed + metering version 迁移 + 全量重建 prepare/restore + 零 correction）；`antigravity-gui-cursor` 待做
- [x] 共享层：`sessioncursor.SelectPendingCursorSnapshotGroups` / `ShouldIncludeCursorSnapshot`（dcf2b51，pending 重试轮转 + 分组过滤）
- [x] **antigravity-cli 源完成、可切换**（e6a221e + f6bf049）：provider 编排（range → migration → rebuild → 读库 → push → mark → restore → 重发 → 校验 → 写 cursor，全程 fail-closed）、`collect.Options.StateDir/HomeDir` 贯通、optional-source 分类补齐三条 Antigravity unavailable 消息、`clearPendingUploadCursors` 的 Go 版（分组确认 + session marker 匹配 + 90 天保留期压缩进 daily aggregate + compacted frontier 持久化）、CLI 上传成功后确认 cursor；集成测试覆盖真实 SQLite fixture 的首跑/重发/确认/增量追加（重发**完整日总量**而非增量）/bounded 扫描 fail-closed/目录缺失 unavailable
- [x] Cursor 层（GUI 侧）：`antigravity-gui-cursor`（bb5baba，event/session/aggregate 三族键 + antigravityOrigin 标记 + bounded scope 迁移 + language-server cascade cursor/empty frontier + db 重置双重 fail-closed + 零 correction）
- [x] Provider 层（GUI）：`antigravity-gui-local-db`（e4a1086）、`antigravity-gui-environment`（unavailable 分类：DB 侧在 support.go，language-server 匹配器在 `antigravitymeta/ls_unavailable.go` 以便 CLI 复用）、`antigravity-gui` 编排 + db-reset 恢复 + partial-usage 契约（226176f）、`antigravity-gui-client`（96af34c，语言服务器进程单次 Wait 所有权 + 32MiB 限流中读）、`antigravity`/`antigravity-ide` 注册 + GUI 侧 ack（per-origin 聚合 + compacted 重放标识）
- [x] 「不落盘专项」测试覆盖（07d4e9e + 86 项 GUI 包测试）：raw content（prompt/completion/promptSections/conversationHistory/path/email）贯穿 GUI 全链后逐层断言其不存在——解析后 event、snapshot、cursor 文件、stderr 诊断、序列化 payload；SQLite 路径在 blob 层同口径钉住（prompt/path protobuf 字段与 usage 块同排）。另 `TestCollectGuiNeverPersistsRawIdentifiers` 覆盖原始 conversation/response/execution/session id 不进 cursor
- [x] 六 agent 复核修复（f372645..ecf6395）：cascade 列表只认 `.pb`/`.db` 且 stat 非 ENOENT 错误上抛（f372645）；`--since all` 下 DB 读失败先于完整性断言上抛（d28f6ba）；CLI source-failure/exit-code 契约对齐 TS（fatal 标志、concrete-source partial 上传后 exit 1、all-source fatal 失败、零 snapshot partial 仍算 collected、`ignoreLanguageServerUnavailable`）+ Antigravity 失败按 category 脱敏进调度日志（8aedd83）；partial 快照上传前逐条 Validate（805a45f）；metadata 字符串按 UTF-16 code unit 限长 + nil Env 回落进程环境（6ae34d5）；db-reset 恢复链/跨轮日总量重发/未变日不重传三条集成测试（ecf6395）；语言服务器请求门控 4 场景 + db-reset 修正语义 3 场景端到端覆盖（84dfa36、86bab96、0260ce2）；cascade 平局按原始 id（901a3c9）、PATH 查找 spawn ENOENT（a8b1a1b）、partial 路径保留扫描状态（91a91b2）、拒绝重定向 + SIGTERM 宽限关闭（c4b1ba9）

**M3 数据层影子 diff 口径（6f478b7）**：`clients/go/scripts/antigravity-fixture.mts`（该脚本已于 2026-12-12 删除，写入器并入 `internal/fixtures`；此行是当时的记录）生成 5 个 cascade DB（含 placeholder model、稀疏 usage、空 blob/NULL、损坏 blob、别名）；`antigravity-shadow-ts.mts` / `antigravity-shadow-incremental.mts` 跑 TS 侧，`cmd/tb-shadow-antigravity` 跑 Go 侧。六个场景全部一致（canonical 化后逐字段）：无界直读、有界直读（maxDbFiles=2）、三段携带状态增量（每段向 TS 自己写出的 state 追加一行到最热已处理库，另有未读库参与竞争）、删除已确认行后的 fail-closed（两侧抛同一 "metadata cursor reset detected …; rerun with --since all" 错误）。mtimeMs 必须与 Node `fs.Stats#mtimeMs` 逐位一致（写入共享 cursor 文件），故 `internal/collect/mtime` 复刻 Node 的先秒后纳秒算术；`UnixNano()/1e6` 单步除法末位差一 ulp（实测 1792153999246.4922 vs …492）。
- [x] M0 契约层（6cca203；金样本 `clients/go/internal/contract/goldens/snapshot-hash.json`，由 `scripts/clients-go-gen-goldens.mjs` 从 TS 侧再生成；cursor 双向兼容验证在 50c4157）
- [x] 确认 Go 工具链版本基线：`clients/go/go.mod` 声明 `go 1.27`，依赖为 `golang.org/x/sys` 与 `github.com/klauspost/compress`（M2 引入，Go 标准库的 `internal/zstd` 不可导入）
- [x] M1 上传/运行锁/瞬态分类/sync CLI（9286438 + 9d6f6c4 + 50c4157；provider registry 尚为空，M2 起填充）
- [x] M2 grok/dsh/pi/opencode + zstd 分帧 —— 完成：
  - [x] grok-build provider + 共用 scan/aggregate 层（bb22885）
  - [x] deepseek-harness provider + zstd 分帧（37e0aa1）
  - [x] pi provider
  - [x] opencode provider + 嵌入式 SQLite 读写（modernc.org/sqlite）
  - [x] `clients/go/scripts/check-deps.sh`（§5 依赖闸门；**本属 M4**，提前完成——金样本是 M4 编写解析器时的契约，先钉上游形状再写解析器是正确顺序）

**M2 影子 diff 口径**：每来源一个 fixture（grok：真实 `updates.jsonl` 事件形状；DSH：同目录 plain+zstd 双编码去重 + 跨帧 UTF-8 + 尾部撕裂帧 + cache read/write + 跨日期；Pi：fork 同 id 去重 + toolResult/compaction/branch_summary 三类 carrier + 跨日期；opencode：真实 `opencode.db` 行 + `gpt-4o`/`GPT-4o` 大小写排序陷阱）分别跑 `tsx src/cli.ts preview --source <s>` 与 Go `tokenboard preview --source <s>`，除 `collectedAt`（墙钟）外逐字段、逐序一致。

**M2 新增的共享层**（TS 侧分散在 `session-cursor.ts` 等文件中，Go 归入独立包）：

- `internal/collect/collate`：镜像 JS 默认 `localeCompare`。ICU 主级比较忽略大小写、次级小写在前，且标点自带主级权重（`_` 在 `-` 之前），与字节序不同；`Aggregate.Snapshots()` 与 `MergeSnapshots` 的排序若与 TS 分叉，同一批 snapshot 会以不同顺序输出，而 cursor 契约是按字节比较的。可打印 ASCII 的排序表由 Node 实测导出（见包注释），非 ASCII 退化为码点序并在注释中声明该边界。
- `internal/collect/sqlite`：移植 `sqlite-reader.ts`。嵌入式 modernc 驱动对应 `node:sqlite`，外部 `sqlite3` 二进制仍由 `TOKENBOARD_SQLITE_BIN` 强制（保持 TS 的环境契约：该变量选读法，不改变行为；空值例外——Go 注入环境约定空即未设，TS 则强制外部并对空串报错，方向安全、仅限空值场景）。两条路径均只读，且有 `-json` 输出上限对齐的字节预算检查与「两读法结果一致」的实测测试。


**与 §2 布局的已发生偏离（回写于此）**：

- cli 未用 cobra：`internal/cli/cli.go` 手写子命令分发，零第三方依赖。
- §4 的 ccusage 三层集成（捆绑/探测/下载）与 §8 的 GoReleaser/self-update 通道归 M4/M6；本轮仅提前落地了 §5 的 check-deps 闸门。
- `contract/contract.json`（JSON Schema 生成类型）未采用：契约以手写 Go 结构 + TS 生成的金样本（`goldens/`）钉住，等价性由字节级测试保证。
