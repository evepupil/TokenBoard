# 2026-12-14 全维度审查台账（fix/audit-2026-12-14，v0.5.0..7ab8287e）

审查范围：v0.5.0 之后的四个 release 跨度（v0.5.1 attestation、v0.6.0 TS fail-closed、v0.7.0 墓碑化+shadow/git 路径删除、v0.7.1 墓碑与 ccusage/deps/packageManager 面删除），共 20 个提交、291 个文件。审查目标为已发布树（7ab8287e）。

审查路线：三路独立只读 Claude 评审（正确性/悬空引用、安全/兼容、测试/CI），外加一路 codex 只读评审。codex 通道两次中断（第一次断流，续跑时 403 账户余额不足），按既有约定不计完成，改由一名全新的整枝对抗评审者替代其视角；全部发现经人工回源码复核后修复，修复提交再交原三路复评。

结论：0 P0 / 0 P1；1 项 P2；P3 若干（含范围外既有项）。本轮按用户要求 P0–P3 全清零（确属有意设计的以 Ruling 记录）。

## 一、P2（已修）

### P2-1 部署校验放行安装页无法表达的 collector 源（v0.6.0 起的集成缺口）

- 证据：`check-production-config.mjs` 只校验 repo URL 形状（任意 GitHub owner/repo）与 ref 非空；`install-command-commands.ts` 对非默认 repo URL/ref 生成 `--repo-url`/`--repo-ref`；`setup-options.mjs` 的 `hasPinnedSource` 用精确字符串比较（默认值带 `.git`），pinned → `resolveSetupClientType` 返回 `git` → setup 在配对前以退役错误退出。配置打成 fork/mirror 或 pinned ref 时 `pnpm run deploy` 全绿，但安装页生成的命令必然失败。
- 修复（`aa234cdb`）：
  - `check-production-config.mjs` / `write-production-config.mjs` 要求 repo URL 归一化后等于项目默认、ref 为 `master`/`main`，错误信息给出 release feed 迁移路径。
  - `setup-options.hasPinnedSource` 与 `install-command-commands` 对「默认 URL 少 `.git`/多尾斜杠」按同一源处理，避免把自身默认误判为 pin。
  - 新增负向测试（生成器与检查器都拒绝 fork/pinned ref），受影响的既有生成器测试改用项目默认值。
- 覆盖：`deploy-config.test.ts` 63/63、`install-command.test.tsx` 21/21、`setup-options` 新增归一化用例（红先绿后）。

## 二、P3（全部处理）

| # | 位置 | 处理 |
|---|---|---|
| 1 | `client-binary.mjs` `assertReleaseBaseUrl` 对畸形 URL（`https//user:secret@host`）回显原值 | `a1c8e185`：解析失败只报期望形状；测试补畸形拼写。红先绿后 |
| 2 | 版本面门禁不覆盖 `docs/specs/README.md` 状态行，而 AGENTS 发版清单要求每次更新 | `6716834f`：AGENTS 改为「若本版改变 spec 状态」的条件句，并移除不存在的 `CHANGELOG` 头句要求；`version.test.ts` 注释说明该行有意不钉 |
| 3 | AGENTS 声称 `upgrade.mjs` 会写 `self-update.lock`，v0.7.1 已删该段 | `6716834f`：改名为唯一写者 `client-binary.mjs` 的 `installClientBinary` |
| 4 | `deferral.go` 注释仍称与已删的 TS collector 共享 `upload-deferral.json` | `6716834f`：改为只提 skill 读取方，注明 TS 副本随包删除 |
| 5 | `installWindows`/`installMac` 在 packageManager 注入删除后仍 `readConfig` 而无读者 | `6716834f`：删除两处死读取；测试 harness 改供 `timezone` |
| 6 | `resolveReleaseFeed` 仍返回 git 安装记录器时代的 patch/remove 死契约 | `6716834f`：返回收敛为 `{repo, baseUrl}`，注释说明记录职责在 `client-binary` 的安装解析器；测试同步 |
| 7 | `notify.mjs` 噪声前缀仍接受无人产生的 `TokenBoard upgrade skipped:`；测试夹具是虚构消息 | `6716834f`：前缀去 `upgrade`；夹具改为真实 binary-recovery 行 |
| 8 | `setup.test.mjs` 注释称 activation 分支会写 packageManager | `6716834f`：改为 scheduleTimes/updatedAt |
| 9 | 多处注释把已删 TS 实现当参照 | `6716834f`：child-env（子进程现为 tar/已安装客户端）、sync（子进程是客户端，孙进程为 sqlite3/statusline）、setup-options（改指 Go `endpoint.go`）、client-binary（改指 Go `internal/renameatomic`）、Go `endpoint.go`（改指 skill setup 边界） |
| 10 | 生成器注释声称 `--check` 是 CI 门禁，CI 自 v0.7.0 起不再重铸 | `6716834f`：gen-claude / gen-native-pricing 注释改为人工门禁并注明 CI 停止时间 |
| 11 | `go-client.yml` 注释称只有 fetch-native-pricing 有 CI 测试、`-count=1` 理由是文件在 Go module 外 | `6716834f`：注明 child-env.test.mjs 同行运行；`-count=1` 理由改为运行时读夹具文件不被缓存跟踪 |
| 12 | `ccusage/credentials_test.go` 注释称与 TS 名单交叉校验 | `6716834f`：改为 skill 名单 + AGENTS 的双方契约 |
| 13 | 自定义 `collectorDir` 的安装经 launcher 迁移后定时任务指向默认布局，每次 exit 75（范围外既有） | `25ca28bb`：launcher 先读 recorded `config.collectorDir`、再读 env，镜像 sync 的优先级；新增 launcher 测试（红先绿后） |

## 三、Rulings（有意保留，不修）

- **`baseline-test` job 显示名仍含 "collector"**：改名会破坏上游分支保护里 required-check 的名称匹配；紧邻注释已写明实际覆盖范围。成本：一个失真的展示名。
- **Antigravity original-statusline 命令继承调用方环境**：运行的是用户自己配置的命令（不是下载代码），可能依赖其环境变量；正常安装不会把 token 导出到 shell。成本：用户显式导出 `TOKENBOARD_UPLOAD_TOKEN` 时第三方命令可见之，属用户自担。
- **fork 的 `master` 是旧血缘镜像**：与上游历史不同源，强推属破坏性操作；发版与 PR 均不依赖它。

## 四、审查路线与替代

- codex 首轮在输出报告前断流，续跑时 403（账户余额不足）。两轮均不计完成；由全新的整枝对抗评审者替代 codex 视角，覆盖同一范围与修复提交。
- 三路原评审者对修复提交复评；本轮以复评为准记录最终状态。

## 五、验证

- `node --test skills/tokenboard/scripts/*.test.mjs`：1160/1160（新增四类测试均先红后绿：畸形 release URL 泄露、缺 `.git` 的默认源被判 pin、生成器/检查器拒绝 fork 源、launcher 读取记录 collectorDir）。
- `apps/web` 定向 vitest：`deploy-config` 63/63、`install-command` 21/21、`version` 6/6。
- `pnpm typecheck`、`pnpm format:check`：通过。
- Go 定向：`go test ./internal/upload ./internal/cli ./internal/ccusage` 通过；`gofmt -l` 空。
- `check-production-config.mjs` 对私有生产配置 exit 0（默认值部署不受新规则影响）。

## 六、第二轮复评新增项（2026-12-14，提交 1130f3b9 / 60e45535）

首轮修复交回三位原评审者与一名整枝对抗评审者复评。新增 2 项 P2（部署校验与实际安装页之间的不一致）与一组 P3，全部在本轮修复；复评时也确认首轮各项修复成立。

| # | 位置 | 处理 |
|---|---|---|
| 1 | 部署脚本先跑形状正则再归一化，拒绝尾斜杠与 `.git/` 拼写（P2，实测 generator/checker exit 1） | `60e45535`：形状检查前剥离尾斜杠；新增三种合法拼写的正向用例 |
| 2 | checker 先 trim 再校验，而安装页不 trim，带空白的手写配置全绿但提示词必然失败（P2，实测） | `60e45535`：页面统一 trim URL/ref；新增带空白用例（红先绿后） |
| 3 | 校验放行 `main`，但 git 引导仍拉 `refs/heads/main`（上游只有 `master`）（P2，实测） | `60e45535`：默认分支 ref 归一为 null，走 `ls-remote --symref HEAD` 路径；新增 master/main 断言（红先绿后） |
| 4 | 真正上线的 `wrangler.jsonc` 只校验键存在，无人钉值（P2/P3） | `60e45535`：readiness 用例直接钉默认 URL 与默认分支 |
| 5 | 默认仓库常量在页面、生成器、检查器、skill 两处及导航/本地适配器各有一份（P3） | `60e45535`：跨文件字面量守卫，任一处漂移即红 |
| 6 | `assertReleaseBaseUrl` 的协议分支仍回显 `id:secret@host`（P3，实测泄露） | `1130f3b9`：错误统一只报期望形状；测试补 `glpat-…` 形态（红先绿后） |
| 7 | `sync` 的 `TOKENBOARD_SKILL_DIR` 回退不跟 `config.collectorDir`，手动同步刷新错目录（P3） | `1130f3b9`：回退改用记录的 checkout；新增两条用例（红先绿后） |
| 8 | launcher 的 `TOKENBOARD_COLLECTOR_DIR` 回退无测试，`recordedCollectorDir` 不读 active server profile（P3） | `1130f3b9`：profile 回退 + 两条用例（红先绿后） |
| 9 | 生成器 env 透传用例改用 `master` 后失去判别力（P3） | `60e45535`：改用 `main` 并断言生成值 |
| 10 | README 部署变量说明未跟上「必须项目默认」的新规则（P3） | `60e45535`：表格与校验段同步，写明 fork 保留默认值、用 release feed |
| 11 | `sync.mjs` 两处注释把 status-line 命令写成客户端孙进程（实属 Antigravity CLI）；`child-env.mjs` 称只有两类子进程；`setup.test.mjs` 称 activation 分支写 `updatedAt`（P3） | `1130f3b9`：分别改为真实孙进程（sqlite3 / Antigravity language server）、列全 spawn 面、去掉 `updatedAt` |
| 12 | `serverVersion` 未随安装页行为变化 bump（P3） | `60e45535`：`0.2.12`，README 徽章同步 |

### Rulings（第二轮）

- **旧 vendored launcher 收不到本修复**：`<configDir>/bin/tokenboard-launcher.mjs` 由 `sync --scheduled` 刷新，而卡死的旧 launcher 恰好挡住了这次刷新；受影响机器（手写 `config.collectorDir` + 旧 launcher）需手动重跑一次 setup/upgrade 或 refresh-notify-handler。没有已发布脚本会写 `config.collectorDir`，受影响面仅限手写/遗留配置。成本：这类机器在手动介入前仍每次 exit 75。
- **`.git/` 只在部署脚本侧放宽，`isDefaultCollectorRepoUrl` 的归一化顺序保持不变**：页面与 setup-options 的归一化本就先剥尾斜杠再剥 `.git`，与脚本一致；不为大小写变体放宽（`GitHub.com`/owner 大小写仍按 pin 拒绝）。

## 七、第二轮验证

- `node --test skills/tokenboard/scripts/*.test.mjs`：1164/1164。
- `apps/web` 定向 vitest：`deploy-config` 65/65、`install-command` 22/22、`version` 6/6。
- `pnpm typecheck`、`pnpm format:check`：通过。
- 新增用例均先红后绿：尾斜杠部署、空白 URL、默认分支引导、release URL 泄露、sync skill 目录、launcher env/profile。

## 八、第三轮对抗复评（2026-12-14，提交 4bc0f0f1 之后）

第二轮的对抗评审覆盖 `f9cceb49..ded07bee`：0 P0/P1，2 项 P2，10 项 P3（其中 3 项已被 4bc0f0f1 修掉）。本轮修复余下各项：

| # | 位置 | 处理 |
|---|---|---|
| 1 | 三个及以上尾斜杠的默认源被部署校验放行、页面按默认抑制 `--repo-url`，而 git 克隆 `TokenBoard///` 实测 404（P2） | 页面把默认源统一输出为规范拼写 `defaultCollectorRepoUrl`；新增 `///` 用例 |
| 2 | 默认分支归一为 null 后克隆由 `--depth 1 --no-checkout` 退化为全量克隆（P2，行为/性能回归） | 无 ref 的克隆改回 `git clone --depth 1`（不带 `--no-checkout` 时浅克隆落在 origin 默认分支）；显式 ref 仍走 `--no-checkout` + 解析 |
| 3 | `sync` 的 `config.collectorDir` 未 trim（P3，手写配置下刷新路径指空） | `configuredCollectorDir` 统一 trim，repoDir 与 skillDir 共用；新增带空白用例 |
| 4 | Go `selfupdate` 只读根级 `collectorDir/repoRef`，profile-only 手写配置下与 launcher/sync 分歧（P3） | `readCollectorCheckoutConfig` 按 `activeServer/servers` 覆盖（profile 为对象才覆盖，null/非对象保持根值）；新增 Go 用例 |
| 5 | `status.mjs` 用 `redactUrlCredentials` 打印已存储的 `releaseBaseUrl`，`id:secret@host` 形态仍泄露（P3，实测） | 只输出可解析的 `scheme://host`，其余输出 `(invalid)`；新增泄露用例（红先绿后） |
| 6 | `sync` 注释把 language server 写成 hook 路径孙进程（P3） | 改为「sync 子进程；自动 hook 路径（只收 claude-code/codex）不经过 language server，手动 `--hook` 搭配非 hook 来源仍可能触发」的准确措辞 |
| 7 | README 说 fork「改用自家 release feed」，但安装页不生成 feed 参数（P3） | 写明需手动在 setup/install-collector 追加 `--release-repo` / `--release-base-url` |
| 8 | `docs/specs/go-client-spec.md` 对 skillDir/launcher 解析的描述落后于本轮实现（P3） | 更新为 config.skillDir → collectorDir（profile 优先）→ 环境 → 默认布局，并注明 Go pull 同序 |
| 9 | 字面量漂移守卫对将来的常量收敛不友好（P3） | 保留并记入 Ruling：脚本是带副作用入口，跨文件守卫只能读源码字面量；收敛常量时同步改守卫 |

第三轮验证：`node --test skills/tokenboard/scripts/*.test.mjs` 1170/1170、`go test ./internal/selfupdate` 通过；`deploy-config` 65/65、`install-command` 22/22、`version` 6/6；`pnpm typecheck`、`format:check` 通过。全量 skill 套件在一次高负载运行中 `mergeConfig preserves concurrent server profile updates across processes` 失败一次，单跑与复跑均通过（既有并发用例对调度敏感，非本轮改动引入），此处如实记录。

### Rulings（第三轮）

- **`assertReleaseBaseUrl` 不再输出任何 host**：错误只报期望形状。为保留诊断而输出 `parsed.hostname` 会把 `id:secret@host` 的 userinfo 暴露为 host，输出 `parsed.protocol` 又可能带出 `glpat-...:` 这样的凭据；调用方上下文（flag 名）已足够定位。成本：错误行少了目标主机提示。
- **字面量漂移守卫继续读源码**：`check/write-production-config.mjs` 是执行即校验的入口脚本，导入会触发副作用；在脚本内拆出可导入常量属于结构调整，不在审计范围。守卫的脆弱性在收敛常量时以一次测试更新为代价。
- **裸 `master`/`main` 一律视为默认分支**：安装页不再表达「恰好叫 main 的自建分支」；`refs/heads/main` 仍是显式 pin。受支持的部署里默认仓库只有 master，fork 源已被部署校验拒绝。成本：自定义 fork 的裸 main 语义不可表达。

## 九、最终放行复评（2026-12-14，提交 3cee20d1）

一位全新独立评审者按放行口径复查 `7ab8287e..dcc6746e` 并实际运行定向套件与安装命令/部署校验矩阵：0 P0/P1/P2，3 项 P3。处理：

| # | 位置 | 处理 |
|---|---|---|
| 1 | `status.mjs` 的 releaseFeed 注释仍说走通用脱敏（实现已改为 origin/(invalid)） | `3cee20d1`：注释改为 origin/(invalid) 口径 |
| 2 | split 安装（`TOKENBOARD_STATE_DIR` 与 `TOKENBOARD_CONFIG_DIR` 分离）launcher 从 state 目录读 config.json，漏掉记录的 collectorDir（既有边界，非回归） | `3cee20d1`：config.json 改从 `TOKENBOARD_CONFIG_DIR` 读；新增 split 用例（红先绿后） |
| 3 | 畸形 `servers` 形状（数组/非对象）下 Go 与 Node 的 profile 覆盖方向不同 | 当轮按 Ruling 保留；对抗复评指出这是新引入的窄口径回归后，已在 `054b940e` 改为逐字段解码（见第十节） |

同轮验证：skill 全量 1171/1171、Windows 真机 1160 通过 / 11 跳过 / 0 失败；评审方另跑 `deploy-config` 定向、status/sync/launcher/antigravity 197 项与 Go `internal/selfupdate`，均通过。

### Rulings（最终放行）

- **畸形 `servers` 形状**：当轮先按 Ruling 保留，复评指出窄口径回归后改为逐字段解码（见第十节）。

## 十、对抗复评确认与收尾（2026-12-14，提交 054b940e）

原对抗评审者复查 `dcc6746e` 后确认第二轮各项修复均成立（0 P0/P1/P2），并指出 3 项收尾 P3（其中 split 安装修复不完整、Go 畸形容器为 172efeb1 新引入的窄口径回归）与 3 项既有/措辞项。全部处理：

| # | 位置 | 处理 |
|---|---|---|
| 1 | STATE-only split 安装下 launcher 仍从 state 目录读 config.json，而 sync/Go 读 CONFIG_DIR 或 `~/.tokenboard` | `054b940e`：configFileDir 统一为 CONFIG_DIR → `~/.tokenboard`；新增 STATE-only 用例（假 home）并给既有 launcher 用例补 CONFIG_DIR 隔离 |
| 2 | Go 对畸形 `servers`/`activeServer`/profile 类型的严格解析会丢弃根值（新引入） | `054b940e`：改为逐字段 RawMessage 解码，非对象容器保留根值、对象 profile 缺键清空根值，与 Node 同序；BOM 剥离；新增 8 个畸形形态 + BOM 用例（红先绿后） |
| 3 | sync 的 env `TOKENBOARD_COLLECTOR_DIR` 未 trim（repoDir 与 skillDir 不对称） | `054b940e`：repoDir 复用 trim 后的 env；新增用例（红先绿后） |
| 4 | spec 误称 launcher 读 `config.skillDir` | `054b940e`：改为 sync 与 launcher 各自顺序，注明 launcher 不读 config.skillDir |
| 5 | ledger「hook 只可能走 sqlite3」过满（手动 `--hook` + 非 hook 来源） | 改为「自动 hook 路径不经过 language server」 |
| 6 | status 对 `releaseRepo` 原样回显（既有） | `054b940e`：非 owner/name 形状输出 `(invalid)`；新增用例 |
| 7 | 非默认源带 `///` 页面不清理（既有，非受支持部署） | Ruling：部署校验拒绝 fork/镜像源，此类配置无法到达安装页 |

同轮验证：skill 全量 1174/1174、Windows 真机 1163 通过 / 11 跳过 / 0 失败；`go test ./internal/selfupdate` 通过、`gofmt -l` 空；web 定向 93/93；`pnpm typecheck`、`format:check` 通过；CI 12 项全绿。

### Ruling（第十轮）

- **非默认 collector 源不做页面侧清理**：受支持的部署只允许项目默认仓库（部署校验 fail-fast），非默认源只可能来自手写配置；页面保留其原始拼写以免掩盖配置错误，setup 也会因 git 退役拒绝。成本：非受支持配置的错误信息来自 setup，而不是页面。