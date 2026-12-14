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