# Repository Guidelines

本文件是 TokenBoard 仓库的 AI Agent 与贡献者执行指南。它同时记录项目架构约束、开发命令、测试口径和交付前检查要求。执行任务时以当前代码、测试结果、Git 记录和真实运行证据为准。

## Contributor Quick Reference

### 常用命令

```bash
pnpm install
pnpm dev
pnpm test
pnpm typecheck
pnpm build
pnpm preview
pnpm run deploy
pnpm format
pnpm format:check
```

- `pnpm dev`：启动 Web 开发服务，等价于 `pnpm --filter @tokenboard/web dev`。
- `pnpm test`：运行 workspace 测试，包含 Web、usage-core。
- `pnpm typecheck`：运行所有包的 TypeScript 类型检查。
- `pnpm build`：构建 Web Worker 客户端与服务端产物。
- `pnpm preview`：通过 Wrangler 本地预览 Worker。
- `pnpm run deploy`：执行生产部署脚本，包含配置校验、构建、D1 migration 和 Worker 发布。注意必须写 `pnpm run deploy`——`pnpm deploy` 会被 pnpm 内置同名命令拦截，不会执行本仓库脚本。
- `pnpm format`：按根目录 Prettier 配置格式化 JavaScript、TypeScript 和 JSON 源文件。
- `pnpm format:check`：检查上述文件是否符合统一格式，不修改工作树。
- `cd clients/go && go test ./... -race -count=1`：运行 Go 客户端（M0–M7）的测试；`go vet ./...` 与 `GOOS=windows go build ./...` 是跨平台改动的最小验证。`-count=1` 不能省：镜像测试在运行时读取模块外的 `apps/web/...` 服务端源文件，Go 测试缓存不追踪这类读取，省略后只改服务端文件的复跑会拿到 cached PASS。
- Go 侧夹具金样本门禁：`clients/go/internal/cli/preview_goldens_test.go` 的 `TestPreviewGoldensMatchFixtures` 用共享夹具语料（`internal/fixtures`，`cmd/shadow-fixtures` 的写入器已提为可导入包）钉住 6 个文件源全量 preview、claude/codex hook 与 antigravity-cli 的快照（hook 用例另断言 cursor 落盘与 codex 确认作用域，避免与全量路径同输出时失去判别力），金样本在 `internal/cli/testdata/preview-goldens/`，改语料后用 `UPDATE_PREVIEW_GOLDENS=1 go test ./internal/cli -run TestPreviewGoldensMatchFixtures` 重铸并 diff 审查。v0.7.0 起 shadow 双跑链已删除（issue #59），这份金样本是该语料唯一的门禁。
- `node scripts/clients-go-gen-goldens.mjs`：从 `packages/usage-core` 重新生成 Go 契约层的金样本（`clients/go/internal/contract/goldens/snapshot-hash.json`）；仅在 TS 侧 schema 变更时运行，输出需 diff 审查后提交。
- `node_modules/.bin/tsx scripts/clients-go-gen-pricing-goldens.mts`：从 `scripts/lib/ccusage-pricing-overrides.mts`（2026-12-12 起的独立副本；仅由金样本 diff 守护、不再跟踪 collector 活实现，属 issue #59 的接受项）重新生成 Go 侧的 ccusage override 金样本（`clients/go/internal/pricing/goldens/ccusage-overrides.json`）；改动 catalogue 解析、歧义折叠、官方锚点、大小写别名或 above-200k 剥离后运行，输出需 diff 审查后提交。CI 会重跑两个生成脚本并对提交版做 diff，漂移即失败。
- `node skills/tokenboard/scripts/status.mjs`：检查本机 collector、设备身份、hook、计划任务和最近同步状态；输出应脱敏。
- `node --test skills/tokenboard/scripts/*.test.mjs`：运行 skill 脚本的 Node 测试；CI 在 `baseline-test`（ubuntu）与 `skill-windows`（windows-latest，只跑这套测试）各跑一遍，Windows 上 POSIX 权限类断言按设计跳过。

### 目录速览

- `apps/web/`：HonoX + Cloudflare Workers Web/API 应用。
- `apps/web/app/features/`：按业务 feature 组织的服务、查询、schema、组件和测试。
- `packages/collector/`：**已于 v0.7.1 彻底删除（issue #59）：v0.6.0 三入口 fail-closed、v0.7.0 主体删除并留了一个 release 周期的墓碑（打印迁移指引），v0.7.1 连墓碑一起删除，工作区不再声明 `ccusage`。git 模式只认显式 `upgrade.mjs --to-binary` 迁移；冻结回滚点为上游分支 `ts-collector-final`（v0.5.0，不移动不删除）。历史约束与退役记录见 `docs/specs/go-client-spec.md` §7。**
- `packages/usage-core/`：跨端共享的 usage schema、normalize、hash 和工具函数。
- `clients/go/`：Go 客户端（M0–M7 已落地：`internal/contract` 契约与金样本、`internal/upload` 上传与 backoff、`internal/state` 运行锁、`internal/cli` 子命令、`internal/collect` 全部 21 个来源 provider（九个核心来源 + 12 个 ccusage 工具来源，后者由 `providers/ccusagetool` 参数化实现）与共享扫描/cursor 层、`internal/pricing` 动态定价目录、`internal/nativepricing`（纯浮点计价助手，含 arm64 FMA融合守卫）、`internal/ccusage`（仅报告契约：decode/normalize/有序 JSON/凭据剥离/report 接缝）、`internal/release` + `internal/selfupdate` 发布通道）。Go 客户端自 2026-11-10（S5）起全部来源在进程内采集，**不获取、不执行、不分发 ccusage**；`internal/ccusage/{acquire,exec,runner}` 已删除，`cmd/tokenboard` 的 `main_test.go` 以 `go list -deps` 守住这条边界。与冻结的 v0.5.0 树（`ts-collector-final`）保持文件形状兼容：`collector-run.lock`、cursor 文件名与 `upload-backoff.json` 的布局是该回滚点可直接并跑的前提，改协议只需 Go 侧自洽，但要记录到 `docs/specs/go-client-spec.md` 并接受回滚树失去并跑能力。发布侧另有仓库根 `.goreleaser.yaml`（构建矩阵 3 OS × 2 arch）与 skill 的 `clientType`（`git`|`binary`，缺省 `binary`）。
- `skills/tokenboard/`：Codex / Claude Code 安装、同步、hook、schedule 脚本。
- `apps/web/app/components/ui/`：通用 UI 原语；业务组件不要放这里。
- `apps/web/db/migrations/`：按序执行的 D1 migration；部署前必须核对 migration、Drizzle schema 和 `db/verify-*.sql`。
  migration 链是**手工维护**的（`meta/_journal.json` 被 gitignore 且为空），禁止对真实目录运行 `drizzle-kit generate`——它会无视现有编号另起一套 `0000_` 全量基线。已 apply 到生产的 migration 视为不可变：wrangler 只按文件名去重，不比对内容 hash，事后修改不会被察觉。
  已知偏差：`webhook_subscriptions`/`webhook_delivery_logs`/`daily_report_history`/`model_pricing_sync_state`/`usage_summary_backfill_state`/`user_usage_totals` 的 `TEXT PRIMARY KEY` 在 SQLite 终态里可空，而 `app/db/schema.ts` 声明 NOT NULL；所有写入都是手写 SQL 且显式绑非空主键，故无运行时影响，但不要依赖 `drizzle-kit generate` 的基线（它会据此产出重建表的假迁移）。
- `docs/model-pricing.md`：动态模型定价目录、缓存、回退、分页和部署说明。

### 提交与 PR

- 提交信息优先使用历史风格：`fix(...)`、`test(...)`、`docs:`、`feat(...)`。
- 每个 PR 必须说明改动范围、验证命令和风险边界。
- UI/Webhook 改动需要附截图或真实 webhook 发送验证结果。
- client 改动需要覆盖 `pnpm -r test`、`pnpm -r typecheck` 与 `cd clients/go && go test ./... -race -count=1`，并说明可复现的验证口径。

### Agent 工作基线

- 先读代码和配置，再改动；不要凭记忆推断当前状态。
- 修改前说明将改哪些文件和原因。
- 每次只处理一个原子任务，避免顺手改无关问题。
- 禁止静默降级、mock 成功、吞错继续或为了测试硬编码路径。
- 完成前必须运行最小充分验证，并用 `git diff` / `git status` 检查残留改动。

## 项目目标

TokenBoard 是一个面向多用户的 AI token 使用统计平台，而不是个人自部署工具。用户通过 TokenBoard skill 安装本机 collector，由 collector 采集 Claude Code、Codex 等 AI 工具的 usage 数据，并上传到托管在 Cloudflare Workers 上的 TokenBoard 后端。平台负责多租户存储、统计聚合、排行榜、公开展示和 README 接口。

第一阶段目标：

- 支持用户注册或创建个人上传 token。
- 支持 Claude Code、Codex、Antigravity CLI、Antigravity、Antigravity IDE、OpenCode、Pi、Grok Build、DeepSeek Harness，以及 amp、droid、codebuff、hermes、goose、kilo、copilot、gemini-cli、kimi、qwen、openclaw、zcode 十二个 ccusage 工具类 usage 来源（`packages/usage-core` 共 21 个来源枚举）。
- 通过 TokenBoard skill + Go 客户端采集各来源（在原进程内读取 Claude Code / Codex 会话记录与各工具本地存储；TypeScript collector 已于 v0.7.0 删除），并从 Antigravity 三类本地历史中提取 token 元数据。
- Antigravity CLI 可额外通过官方 `statusLine.command` 写入脱敏本地诊断事件；该路径不参与 collector snapshot 或上传计量。
- 后端接收标准化后的 usage snapshot，并按用户、日期、来源、模型聚合。
- 提供统计 dashboard、公开 JSON API、GitHub README SVG 卡片。
- 提供每日、每月排行榜，例如 token 总量、费用、连续同步天数、模型使用分布等。

非目标：

- 不读取或上传原始对话内容。
- 不在 Cloudflare Worker 中直接访问用户本机 usage 文件。
- 第一版不做团队空间、付费订阅、复杂权限和实时同步。

## 技术栈

### Web 与 API

- Framework: HonoX
- Runtime: Cloudflare Workers
- Language: TypeScript
- Styling: Tailwind CSS
- UI components: shadcn/ui-compatible source components in `apps/web/app/components/ui`
- UI utilities: `class-variance-authority`, `clsx`, `tailwind-merge`
- Icons: Lucide via the `lucide` package, wrapped for Hono JSX in `apps/web/app/components/ui/icon.tsx`.
- Auth: Better Auth with GitHub OAuth as the only web sign-in method
- Validation: Zod
- ORM / SQL builder: Drizzle ORM
- Database: Cloudflare D1
- Cache / public config: Cloudflare KV
- Scheduled jobs: Cloudflare Cron Triggers

### 本地采集端

- TokenBoard skill: Codex / Claude Code 通知 hook 安装入口，以及 Antigravity CLI status line 采集安装入口
- CLI runtime: Node.js
- Usage source:
  - Claude Code: `~/.claude/projects/**/*.jsonl` 会话记录（Go 原生）
  - Codex: `~/.codex/{sessions,archived_sessions}/**/*.jsonl`（Go 原生）
  - Antigravity CLI: `~/.gemini/antigravity-cli/conversations/*.db` 的 `gen_metadata.data` token 元数据；`~/.gemini/antigravity-cli/settings.json` 的 `statusLine.command` 仅写入本地脱敏诊断日志
  - Antigravity: `~/.gemini/antigravity/conversations` 的 SQLite token 元数据和 bounded language-server metadata projection
  - Antigravity IDE: `~/.gemini/antigravity-ide/conversations` 的 SQLite token 元数据和 bounded language-server metadata projection
  - OpenCode: `~/.local/share/opencode/opencode.db` 的 `message` 表，SQL 内投影 token 字段（`XDG_DATA_HOME` 可覆盖）
  - Pi: `~/.pi/agent/sessions/**/*.jsonl` 的 `usage` 与 `cost`（`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR` 可覆盖）
  - Grok Build: `~/.grok/{sessions,archived_sessions}/**/updates.jsonl` 的 `turn_completed` 事件（`GROK_HOME` 可覆盖）
  - DeepSeek Harness: `~/.dsh/sessions/**/session[.v<N>].jsonl[.zstd]`（N≥1），v2+ 读 `assistant/message` / `assistant/attempt` 的 usage 与 `llm/retry-started`，v0/v1 只读 `assistant/message` 的 `data.usage`（`DSH_HOME`、`DSH_SESSION_ROOT` 可覆盖）
- 数据上传：HTTPS `POST /api/v1/ingest`

### 部署

- Hosting: Cloudflare Workers
- Database migrations: Drizzle migrations for D1
- Secrets: Cloudflare Worker secrets
- Public assets and SVG responses should be generated by Worker routes unless static assets are clearly better.
- Model pricing is sourced from `https://models.dev/api.json`, synchronized into D1, and exposed at `/api/public/model-pricing`; `/api/v1/model-pricing` is the collector compatibility alias.
- The public `model-pricing` slug is reserved. Fixed API routes must take precedence over user slugs, and migration `0032_reserved_model_pricing_slug.sql` must be applied before deployment.
- 版本面：`apps/web/app/lib/version.ts` 的 `serverVersion` 在每次改变用户可见行为的部署 bump（修复 bump patch，新面 bump minor）；`clientVersion` 随发版提交 bump、先于 tag 落地（见下一条），普通 Worker 部署不动它。README 的 Server/Client 徽章、SKILL.md 的 latest release 行与 CHANGELOG 的版本段由 `apps/web/app/lib/version.test.ts` 钉住，`.github/workflows/web.yml` 在 `apps/web/**` 或 `README.md` 变更时都会跑它——漏改任一处会在 PR 上红。
- 发版顺序（全局 §14「发布、版本和包」）：CI 绿 → `CHANGELOG.md` 与版本号在**同一个发版提交**里落地（`clientVersion`、README 徽章、SKILL.md latest release 行、changelog 的 Unreleased 段改成版本号+日期；若本版改变 spec 状态，同步 `docs/specs/README.md` 的状态行——该行只在 spec 状态变化时更新，故不受 `version.test.ts` 钉住）→ 打 annotated tag（只接受裸 `vX.Y.Z`，release 工作流会拒绝预发布后缀）→ 构建发布 → 从 release 装一遍验证 → 用 `gh release view <tag> --json body` 取原说明、与 changelog 段拼接后 `gh release edit <tag> --notes-file` 写回（`--notes` 是整段替换，必须先保留原 body 作附录）。**带 `tokenboard_skills.tar.gz` 的 release 与 GA 自动迁移的时序**：GA 自动迁移（`70b2224f`，2026-12-06）已在 v0.5.0 之前合入 master，原「release 必须先于或同窗于迁移合入」的要求已不可满足——2026-12-06 起被自动迁移且停在 v0.4.0 的机器，其 checkout 外 skill 树（以及迁移时 checkout 刷新通道尚未落地的 checkout 内树）处于冻结窗口（采集不受影响）：checkout 外树的自动解除要等一个由 ≥0.5.0 二进制执行的更新（停在 0.4.0 的机器即 v0.6.0——0.4.0 进程执行的 0.5.x 换入没有刷新步骤；已装 ≥0.5.0 的机器在 v0.5.1 起的 release 即满足），或装好 v0.5.0 后手动 `tokenboard self-update skill`；checkout 内的冻结树随时可手动 pull 解除（脚本含快进通道后，下一次 sync 也会快进 checkout）。（规则原文见 `docs/specs/go-client-spec.md` 的「发版时序」条目）。`CHANGELOG.md` 按 Keep a Changelog 维护，客户端与 skill 的变更都记在对应版本下；已发布的 tag 不得移动或删除（v0.3.0 是上游历史遗留的轻量 tag，保持原样）。发版提交合入 master 即触发 Workers Builds 部署：Release 产物完成前（分钟级）footer 与 `/api/public/version` 会先报出新客户端版本，这是接受的窗口；若 release 失败，立即回滚 `clientVersion` 或修复重发，不得让不可下载的版本长期挂着。

## 架构原则

### Worker 只做服务端能力

Worker 负责：

- 用户身份与上传 token 校验。
- 接收 usage snapshot。
- 校验、去重、upsert 聚合数据。
- 查询 dashboard 数据。
- 生成公开 JSON 和 SVG。
- 计算排行榜。

Worker 不负责：

- 扫描用户本地文件。
- 执行 `ccusage`。
- 保存原始聊天内容。
- 保存明文上传 token。

### 采集端只做本地能力

本地 skill/collector 负责：

- 在原进程内读取各来源记录（Go 客户端；TS collector 已删除，`ccusage` 仅作冻结金样本的语料与 dev 对照）。
- 从 Antigravity 三类本地历史中只提取 token、model、timestamp 和去重所需 hash。
- 通过 Antigravity CLI status line handler 读取 stdin，严格限长解析后只保存脱敏 JSONL。
- 将不同来源的数据 normalize 成 TokenBoard 的标准格式。
- 预览本地统计数据。
- 上传 snapshot。
- 记录最近同步状态。

Antigravity 三类来源特殊约束：

- `source` 固定使用 `antigravity-cli`、`antigravity`、`antigravity-ide`，不要用 `agy` 等别名上传。
- Antigravity CLI 展示名为 `Antigravity CLI (agy)`。
- status line 安装必须显式 opt-in，不包含在默认 `--source all` hook 安装中；但 `--source all` 可以读取本地 history metadata。
- status line handler 只能本地写入脱敏 JSONL，不能联网、上传、调用 sync，也不能保存 prompt、completion、cwd、workspace、email、plan_tier、工具参数、文件路径或原始 conversation_id。
- 脱敏 JSONL 仍包含稳定 conversation hash，应视为本机私有状态文件，不得作为公开 artifact 上传。
- SQLite `gen_metadata.data` 和 language-server response 只能投影 token 元数据字段；禁止保存 prompt、completion、promptSections、conversationHistory、路径、邮箱、工具参数、原始 conversation ID、原始 response ID 或完整 blob。
- `.pb` 文件仍不得直接作为上传来源；当前仅通过本地 language server 的 `GetCascadeTrajectoryGeneratorMetadata` 读取已结构化 metadata，并在 collector 内裁剪到 usage 字段。
- GUI/IDE language-server 扫描必须 bounded 且 cursor-based，默认 `--source all` 不得无界遍历全部历史。
- language-server response 中的 raw content 字段不能进入 cursor、snapshot、日志或上传 payload；测试必须覆盖原文不落盘。
- Antigravity placeholder model ID 可以保留为 model fallback；若 responseModel 存在，优先使用 responseModel。
- Antigravity 三类来源费用不可用，`costUsd` 只能置为 `0`，所有 Web、日报和排行榜费用展示必须标注该来源费用不可用，禁止从 credits 推算成本。

OpenCode / Pi / Grok Build / DeepSeek Harness 约束：

- `source` 固定使用 `opencode`、`pi`、`grok-build`、`deepseek-harness`。
- 本地读取位置：OpenCode 读 `~/.local/share/opencode/opencode.db`；Pi 读 `~/.pi/agent/sessions`；Grok Build 读 `~/.grok/{sessions,archived_sessions}`；DSH 读 `~/.dsh/sessions`。各自支持官方环境变量覆盖。
- 只投影 token、model、timestamp 和会话标识；禁止读取或保存 prompt、completion、回复正文、`replayState`、本地路径。
- OpenCode 的 `message.data` 同时含 prompt、回复和本地 `path`，必须在 SQL 内用 `json_extract` 投影 token 字段，禁止把整个 blob 读进 collector；查询必须以只读方式打开。
- SQLite 读取由 Go 客户端自带驱动完成（无需外部安装）；显式设置 `TOKENBOARD_SQLITE_BIN` 表示强制走外部 `sqlite3` 二进制（空值按注入环境的通用约定视为未设）。两条路径必须产出一致结果并有测试覆盖。
- 费用可用性：OpenCode 和 Pi 自报费用，可以直接使用；Grok Build 不提供费用，`costUsd` 只能置 `0`，禁止用定价表推算；DSH 不提供费用，但按内置定价目录逐事件计价（每个事件用自己的 `OccurredAt`），目录缺价的事件置 `unpriced: true`、成本贡献为 0（已定价部分照常累计），不得回退成无标记的 `costUsd: 0`。计价客户端（v0.10.0）发布之前产生的历史 0 成本行仍显示为精确 `$0.00`（除被新客户端重传覆盖的那批——`snapshotHash` 含 `costUsd`，重扫到的行会按 upsert 改写），未定价标记的回填由独立 PR 随后落地（口径见 `docs/superpowers/specs/2026-12-26-dsh-cost-pricing-design.md`）。
- 费用不可用来源统一由 `usage-core` 的 `costUnavailableSources` 声明；Web、SVG、日报、排行榜等**消费方**（标签、展示、费用列）必须由该常量派生，禁止硬编码来源列表。各 provider 在采集侧直接置 `costUsd: 0` / `costAvailable: false` 即可，`usageSnapshotSchema` 的校验会对这些来源的 `costUsd > 0` fail-closed 报错。
- Grok Build 的 `turn_completed` 是逐轮独立总量而非累计快照，必须按面值入账；禁止对相邻事件做差分。其 `inputTokens` 含 `cachedReadTokens`，必须减出 fresh input；`reasoningTokens` 已包含在 `outputTokens` 内，不得重复累加。
- Pi 的 session 文件是 `id`/`parentId` 树，fork 会复制共享历史，必须按 entry id 去重；usage 载体包含 assistant message、toolResult、compaction、branch_summary 四类。
- Pi 的 cache write 按 TTL 分两档：`cacheWrite` 与 `cacheWrite1h`，两者都属 cache creation，必须同时累加，漏掉后者会少记用量。订阅额度模型的 `cost` 各项为真实的 0。
- DSH 日志默认 zstd 且为拼接帧，Node 的 `zstdDecompress` 对整段拼接流只解第一帧（24.22 起改为全解，不能依赖任一行为），必须自行按帧头定界后逐帧解压；尾帧被写入截断属正常情况，不得视为错误。
- DSH 日志文件名是代数文法 `session[.v<N>].jsonl[.zstd]`（v0 无代数后缀，N≥1 且无前导零；`*.tmp`、`session.lock` 不是日志）。同一会话目录只读**最高代数**：迁移写出完整的新代数副本且永不改写旧副本，跨代数合并会把同一会话重复计。带文件头的日志其 `version` 必须等于文件名代数；高于本客户端支持的版本（当前 4）必须 fail-closed，不得回退读旧代数。只有无代数后缀的旧日志允许无头（按 v0 接受）；有代数后缀、字节非空却读不出会话头的日志 fail-closed，零字节的代数日志才按 DSH 的 pending empty 跳过并记诊断。数值字段只接受非负安全整数，JSON `-0` 视为非法（与 DSH codec 一致）。
- DSH v0/v1 只认 `assistant/message` 的 `data.usage`；v2+ 按官方 tokenUsage 折叠：`assistant/message` 优先 `data.usage`、缺失时取流内最后一个 `chunk.type === 'usage'`，`assistant/attempt` 只取流内最后一个 usage chunk；同一 `(turn, step)` 的相邻样本替换，`llm/retry-started` 只关闭替换槽（已计的重试 attempt 不撤回）。`compaction/summary` 不计入。
- DSH seeded fork 必须剔除 `session/end-seed` 且 `data.inherited === true` 之前的继承用量（v0/v1 用头部 `seedLength`）；找不到切点的 seeded 会话整会话跳过，不得猜测——计入会把父会话用量重复上传。
- DSH 超限（压缩 512 MiB / 解压 4 GiB，单帧 1 GiB，以及目录扫描的深度/条目上限被截断）必须让该来源失败，不得跳过文件（跳过会让服务端历史被动下降）；`since` 窗口外的旧文件可按 mtime 预过滤（保留 24h 余量），窗口内不得按 mtime 丢数据。
- 扫描用户主目录下的 session 必须 bounded：限制递归深度、不跟随 symlink、逐行流式读取。默认跳过超限文件；**DSH 例外**：压缩日志超限使来源失败而不是跳过（见上一条），普通文本日志流式读取、不设大小上限。
- 这四类来源不安装 hook，不得进入 hook mode 采集，也不得参与 hook cursor warm。
- 未安装的来源在 `--source all` 中按 unavailable 跳过；真实读取失败必须报错**或记入可见的剪枝上报**，禁止静默丢数据。被拒的**目录列举**按三种处置分类（逐处行号见 `docs/specs/go-client-spec.md` §3 第 5 条 F-B 段）：① 记剪枝事件、该轮照常成功并播 `Partial <source> source: scan gap (…)` —— `sessionscan` 撞上的上限与被拒的列举（reason `max-depth`/`max-entries`/`unreadable`；同集的 `vanished` 以及 `symlink`/`max-size` 只记事件、不进这一行）与 `adapters/tools/discover.go` 的三条剪枝；`sessionwalk` 的深度/条目上限也走这一路（`Files.Gap`）。② 让该源失败 —— `sessionwalk` 被拒的列举（`readDirectoryEntries` 只容忍 `fs.ErrNotExist`，经 `sessioncursor` 上抛 ⇒ claude-code 钩子增量与 codex 采集整源判失败）、`antigravityscan`（被拒的列举**和**条目上限超限都是硬失败，antigravity 三个源同一条路）、`adapters/tools/openclaw.go` 自有 walk、DSH（`sessionscan` 本身放行目录拒绝，是它的 `scanSkipTruncates` 把不可读的目录与上限截断升级成整源失败，所以同一个 `sessionscan` 在 pi / grok-build 那两路属 ①）、以及 `sessionscan` 里落在 ① 之外的 OS 错误。③ 静默当作不存在 —— `adapters/claude/paths.go` 的转录树递归（claude 适配层只有**单个转录文件**读不到才报错）、`adapters/codex/paths.go`、`adapters/copilot/paths.go` 的 session-state 根、`openclaw.go` 的 agents 根。说法层已按此改齐本仓列出的落点（README、SKILL.md 与 `scheduled-coverage.mjs` 的说明、引用本句的三处代码注释；`docs/superpowers/plans/` 里的两条按过程记录保留）；未决的还有机制层（`partialSources` 的客户端版本能力门）与「② 里的 `sessionwalk`/`antigravityscan` 要不要并入 ①」这条裁定，spec 那份清单本身也声明不是穷尽声明。

ccusage 工具类来源约束（amp、droid、codebuff、hermes、goose、kilo、copilot、gemini-cli、kimi、qwen、openclaw、zcode）：

- 这 12 个来源由参数化 provider 统一采集：`<tool> daily --json` 取总量、`<tool> session --json` 取 session 数。Go `providers/ccusagetool` 是唯一实现（S5 起由 `native.go` 的进程内 runner 应答同一组参数，`adapters/tools` 逐工具实现读取与定价）；TS 侧 `providers/ccusage-tools.ts` 随 v0.7.0 删除，参数表作为冻结契约保留在本文与 spec 里，改名只需 Go 侧改并同步改这一处描述。
- 子命令名固定为来源同名，唯一例外是 `gemini-cli` → `gemini`（ccusage 没有 `gemini-cli` 子命令，传错名会 exit 2 使整源失败）。命令名映射表两侧必须同时改。
- 工具未安装时 ccusage 以 exit 0 返回空 daily 报告（`{"daily":[],...}`），provider 据此直接返回空结果、**不发起 session 调用**；这条短路只认 `daily` 数组，比 normalize 的行提取更严格。
- 这 12 个来源不做动态定价 prepare，自报费用直接使用；它们不安装 hook，也不参与 hook cursor warm。
- `--until` 只对 `claude-code` 和 `codex` 生效，工具类来源传 `--until` 是用法错误（Go CLI fail-fast；退役前的 TS CLI 同口径）。
- `contract.CcusageToolCommand`/`CcusageToolSources` 曾是 Go 与 TS 两侧共用的契约（TS 的 `ccusageToolCommandNames`/`ccusageToolSources` 已随 v0.7.0 删除）；现在由 `TestUsageSourcesMatchUsageCore` 与 `ccusagetool` 包的命令名映射测试（如 `TestNativeToolRunnerAnswersGeminiUnderTheCLICommandName`）钉住。CI 的 shadow 12 源循环也已随 v0.7.0 删除（issue #59）。

### 跨端协议不变量（2026-10-28 审查后新增）

这些不变量诞生于 TS/Go 双实现的对照期；TS 侧删除后，它们退化为「Go 实现与冻结 v0.5.0 树的文件形状/哈希兼容性」与 Go 自身的计费正确性约束，破坏其中任何一条都会让回滚树无法直接并跑或让 `snapshotHash` 与历史金样本分叉：

- **凭据不得进入第三方子进程环境**（Go `ccusage.ScrubCredentialEnv`；Go 客户端已不再 spawn ccusage，该函数现在只被 `selfupdate` 的探测与 dev-only 的 `cmd/parity` 使用）。`npx`/`pnpm dlx` 会下载执行第三方包，`TOKENBOARD_UPLOAD_TOKEN`/`TOKENBOARD_PAIRING_CODE`/`TOKENBOARD_RELEASE_BASE_URL`/`TOKENBOARD_REPO_URL`/`TOKENBOARD_ARCHIVE_URL` 不得出现在其 env 里；新增 provider 时不要绕过这个过滤。skill 侧的同一名单在 `skills/tokenboard/scripts/child-env.mjs`（`client-binary.mjs` 中除 `runSelfUpdate` 外每个含 spawn 的函数都用 `scrubbedChildEnv` 构造子进程环境；`runSelfUpdate` 运行的是已安装的可信客户端、必须携带 release feed 环境，测试按函数粒度钉住这份名单）；TS collector 的镜像已随包删除，现在是两处对照的契约，由 `skills/tokenboard/scripts/child-env.test.mjs` 与 Go 侧测试各自钉住，改动需同步。
- **Codex 静态费率用运行时除法**：`internal/collect/providers/codex/context_pricing.go` 的 `codexDivisor` 是 `var` 而非 `const`——Go 对无类型常量表达式精确求值后舍入一次，JS 是 double 除法再舍入一次，`0.2/1e6` 一类字面量两边差 1 ULP，会让 `snapshotHash` 与 JS 侧分叉（退役前的 shadow 双跑即以此报 diff）。`TestStaticRatesMatchTheJavaScriptDoubles` 钉住位模式。
- **公开端点 `/api/public/model-pricing` 有 IP 限流**（`publicModelPricingRead` 120/60s），**Worker Cache 命中不计费**（命中零 D1 读，限流在缓存查询之后、读 D1 之前执行；公开卡片同此放置）。Worker Cache 只存 200，所以带随机 `cursor` 的请求每次都直达 D1，不能撤掉这道闸。匿名成本上限（六个公开读策略——含 `/api/v1/health` 的 `health-read`——加 `ingestIp`/`ingestCheckIp` 两个 IP 盾）由 Workers Rate Limiting binding（`wrangler*.jsonc` 的 `ratelimits`，计数按 Cloudflare location 近似）承载；token/用户级上限（`ingest`/`ingestCheck`/`notificationsForm`/`devicesForm`/`profileForm`/`publicCardPreview`，后者为用户级）与 15 分钟窗口策略保留 `api_rate_limits` D1 精确计数。`app/lib/rate-limit.ts` 的 `enforceRequestRateLimit` 是所有路由的唯一入口，按策略 id 选择后端；binding 缺失时回落 D1，但 `edgeOnly` 策略（当前只有健康端点）例外——宁可不限，也不写成它所报告的那个库：`wrangler.jsonc`（chaosyn 的上游部署配置）不受 `check-production-config.mjs` 门禁，丢了 edge binding 时该路由等于没有上限。新增/调整策略时同步改 `apps/web/scripts/check-production-config.mjs` 的期望集合（部署前 fail-fast）。
- **上传端点强制 https**，loopback（`localhost`/`127.0.0.1`/`::1`）例外（TS `endpoint.ts`，Go `cli/endpoint.go`）。上传请求一律 `redirect: 'manual'` / `CheckRedirect`（Go 同 host 异 port 会带 Authorization 转发）。
- **上传前过滤 usageDate 越界行**（usage-core `uploadIsoDateIssue`，Go `contract.UploadIsoDateIssue`）。服务端对整批 fail-closed，一行坏日期会把同批最多 200 行全堵死并触发 24h 上传暂停。
- **cursor 确认集 = 已送达行 ∪ 永久不可上传行**（TS `cli.ts` 的 `ackSnapshots`，Go `cli.go` 的 `acknowledgeUploadCursors`）。`invalid`/`before-history-window` 的日期永远不会变成可上传，确认掉以免每轮重扫并重复告警；`too-far-future` 必须保留 pending 以便时钟追上后重试。Codex 文件级确认无法辨识被丢行来自哪个文件，因此本轮出现 `too-far-future` 时跳过整文件确认、退回按组确认（组规则不会过度确认）。改 ack 逻辑只需 Go 侧自洽并跑 `clients/go` 的 ack 测试（TS 侧测试已随包删除，回滚树行为保持冻结）。
- **上传延后文件是共享协议**：`upload-deferral.json` 由 Go 客户端（`internal/upload/deferral.go`；TS `upload-deferral.ts` 已随 v0.7.0 删除）写、由 skill 的 `upload-deferral.mjs` 读（调度器与 `status.mjs`）。服务端 `Retry-After`（含 429 的 60s 默认窗口）按"不截到进程内 5s"的口径记录在这里（上限 1 天），调度器据此避免按固定 60s 空转重采；上传成功即清除。改结构必须 Go 与 skill 两处同时改。
- **cursor 条目在「所有根都解析成功且未见于本次扫描」时回收**（TS `preserveMissingCursorEntries` 的 `allRootsResolved`，Go 同名参数）。pending 条目永不回收；根解析失败时全部保留。
- **状态目录两侧用同一 Clean 语义并拒绝链接**（TS `skills/tokenboard/scripts/config.mjs` 的 `cleanStateDirPath`，Go `state.EnsurePrivateDir` 的 `filepath.Clean`）。`link/` 与 `link/.` 都会解析到最终链接，检查必须基于清洗后的路径；Go 用 `os.Lstat` 返回的 `Win32FileAttributeData.FileAttributes` 拒绝 junction，TS 用 lstat 的 `isSymbolicLink`（libuv 把 junction 报成链接）。会在任何 sync 守卫之前写 `self-update.lock` 的入口必须在 mkdir 前后各自检查（v0.7.1 起只剩 `client-binary.mjs` 的 `installClientBinary`；`upgrade.mjs` 的该段已删）。盘符相对路径（`TOKENBOARD_STATE_DIR=C:`）在合同外：两侧 Clean 与 join 的组合会命名不同目录。skill 侧（`cleanStateDirPath`）是与 Go（`state.EnsurePrivateDir`）并存的唯一活实现；改任一侧必须对照另一侧并跑 `skills/tokenboard/scripts/state-dir.test.mjs` 与 `clients/go/internal/state` 的测试。
- **catalogue 行选择与 exact-only 标记两侧同义、三处传齐**：Go（`internal/pricing/config.go`）与 TS 镜像（`scripts/lib/ccusage-pricing-overrides.mts`，金样本 `ccusage-overrides.json` 的 `overrides`/`exactOnly` 钉住）按 upstream 的比较器为每个 id 选一行（比较器在 20.0.33 与 20.1.3 逐字节相同；规则产物用与语料同版本的 20.0.33 那份，理由与实测偏差见 `docs/model-pricing.md` 的「Catalogue row selection」；$0 行不压有价行、全 $0 组保留 $0 键；owner > platform > reseller → 长上下文 tier → 显式 cache 价 → context limit → provider 字典序），并把 unversioned / authored-tier-variant 键标成 exact-only。ccusage 的模糊匹配是 price-key 边界包含（比精确宽得多）且 override 通道没有 exact-only 标志，所以 `CatalogueExactOnlyModelIDs` 必须随 override 一起传进每条进程内定价路径（`claudecode` 的 report 与 hook 两路、`codex`、`ccusagetool`）并落到 `CorpusModel.ExactOnlyOverride`；漏一处，别的键就会替这个 id 计费。盖章不是一律拒答：按 upstream v20.1.3 的放行条件（`names_pricing_key`，移植在 `internal/nativepricing/keys.go`，词表取自 v20.1.3 的 `pricing/data.rs`），exact-only 键仍应答「自己的名字 + 价格中性后缀」的写法（日期、推理档位、`[1m]` 块、部署修订号、族词如 claude 的 `thinking`）；缺这条放行会让 15,929 个实测后缀写法里的 13,799 个改价或失去定价（补上后剩 3,729 个：3,726 个是 upstream v20.1.3 同样拒绝的写法，另 3 个快照词写法 upstream 的放行同样认，只是门让它不再被别的键顶替）。放行的日期分支要靠资格判定也认 `年-月-日` 才够得着：20.0.33 只认 8 位数字日期，键以数字结尾时 `-2026-04-23` 会被当成版本延续——这一条按 upstream 20.1.3 的 `date_suffix_end` 补齐（`-2026` 单独出现仍算版本）；胜出规则另按 upstream 20.1.3 的 `fuzzy` 移植（`internal/nativepricing/find.go` 的 `fuzzyMatch`：有候选的末段等于请求末段（归一后）时，胜出者只在末段不比请求末段更长的候选里选，同档最长键胜出、等长取字典序最小；实测 52,384 个写法里 27 个改落点，与 upstream 同语料一致），其余资格判定（模糊匹配的边界与版本号规则）保持 20.0.33 的，不整套换成 20.1.3 的解析器。盖章只落在非主表键上：LiteLLM/builtin 主表已有的键永不作模糊候选过滤（`gpt-5.6-luna` 的不变量），所以 `gpt-5.2-codex-20260101` 这类带日期拼写仍可计价；盖章行本身仍应答 `.`/`@`/`-` 异体拼写（`minimax-m2-5-free` → `minimax-m2.5-free`）；用户显式 config 拼到同名键也会被盖章（与 upstream 的 override 解析一致）。改规则要重铸金样本并 diff 审查，说明见 `docs/model-pricing.md` 的「Catalogue row selection」与「Exact-only keys」。
- **`unpriced` 标记贯通协议、存储与展示**（2026-12-20）：快照可选 true-only 标记 `unpriced: true` 表示「本行部分用量无价，`costUsd` 只是已定价部分（可能为零）」。usage-core 只拒绝把它安在 `costUnavailableSources` 上，**允许与正 `costUsd` 共存**（hook 合并缓存与新鲜快照时会出现；`MergeSnapshots` 对标记取 OR）；`snapshotHashPayload` 在 `correction` 之后追加 `unpriced`，未设时 payload 与旧版逐字节相同，Go `contract.Snapshot.Unpriced`（wire 字段 `omitempty`）、`HashPayload` 与 `Validate` 必须同步。D1 侧 `daily_usage.unpriced` / `daily_usage_summary.unpriced` 存 0/1（migration 0042；日报快照的 `daily_report_history.unpriced` 见 0043），摘要行取去重设备行的 OR，`summaryRefreshCheckSql` 与摘要 upsert 的值守卫都把它当业务值——标记单独变化也要重算摘要并回到 /check 修复路径。采集端口径：报告显式声明的零成本是免费价（`readCostUsd` 按成本字段是否存在判断，不再按父行 token 占比分摊），`missingPricing` 行打标（报告同时声明了成本就保留那部分，未声明则记零），无声明成本的打标行不进入父行分摊（分母只减去它们），Codex 成本投影排除打标行，context pricing 只对真正重算的行清标。Web 展示：模型行显示 `未定价`（行内同时有已计价部分时金额 + `部分用量未计入`），聚合保留已计价金额并注明 `含未定价模型，未计入费用`，CSV 对完全未定价的行留空成本、在末尾新增的 `unpriced` 列置 true（`cost_available` 仍只表示来源级可用性），公开卡片给费用指标加星标并附 `部分模型未定价` 脚注。改这条线要同时改 `packages/usage-core/src/schema.ts`、`clients/go/internal/contract`、`clients/go/internal/ccusage/normalize.go`、`clients/go/internal/collect/providers/codex`（cost_projection / context pricing）、`clients/go/internal/collect/sessioncursor`（cursor 往返与 merge）与 `apps/web/app/features/{usage,leaderboards,public-card,notifications,ingest}` 的展示与落库口径。

### 版本兼容与迁移规则（2026-11-30 自 D1 优化方案 §四补录）

三条升级期规则，违反后果都是「新旧代码并存时静默出错」：

- **服务端先宽化、后收紧**：新语义先在服务端接受旧请求（可选字段的默认口径必须让旧端忽略该字段后仍能正确交付），再按已知客户端版本或显式能力启用收紧；禁止以「强制最低客户端版本」代替这条（方案 §三将它与 G1「非日期类 400 让整批失败并计入 24h 暂停」并列为会制造死循环的同类做法：旧客户端不升级就一直被拒。计划同步会在采集前独立执行升级，能自愈；但仅 hook 运行、没有计划同步的安装从不升级，会永久卡死）。新 usage 来源同样先部署服务端接受、再发布发送它的客户端。
- **cursor 字段演进**：给 `*-cursor.json` 加字段不改 `version`，但**Go 侧没有「扫描后原样保留未知字段」的保证**（冻结的 TS 写者 `session-cursor.ts:77` 同样重建）：Go `scan.go:166` 的扫描路径从空状态**重建** `next`（TS 只带 `version`/`source`/`codexHookProfileHash`/`files`，外加每次扫描无条件写回的 `lastScanHighWaterMs`；Go 只复制 profileHash 与 highWater），未知**顶层**字段在首次「有变化」的写回时即丢失（TS、Go 都以状态相等短路跳过写回，无变化时字段暂时留在盘上）。唯一的保留路径是 Read→Write 直通（Go `cursor.go` 的 `extra` 合并回写，如 antigravity 的 `cloneState`），不能依赖它。**entry 级**还有一层不对称：Go 解码进 `Entry`/`Snapshot` 结构体即丢未建模字段（`cursor.go:54-58` 自述边界）；TS 只丢被重写条目的字段，未触碰条目经 `{ ...prior }` / `prior` 原样携带。因此加字段必须两侧同时改携带逻辑（顶层加进重建语句，entry 级加进结构体/类型），若新字段要进比较短路还须同步扩两处 `cursorStatesEqual`/`CursorStatesEqual` 的比较集（否则它单独变化会被判「无变化」而不写回），覆盖扫描路径往返测试，并验证「旧写者扫描后字段仍可恢复」。升 `version` 时先两端交付「双读」，继续写 v1，待旧写者退出再切写版本。
- **迁移 expand-contract**：`wrangler d1 migrations apply` 与 Worker publish 之间存在「旧 Worker 跑新 schema」的窗口（部署脚本顺序见 `apps/web/scripts/deploy.mjs`），migration 必须向后兼容；验收方式为迁移后同时运行当前 Worker 与拟回滚版本的关键 SQL。部署脚本**没有自动数据库回滚**，回滚 Worker 不撤销 schema。

### 新增 usage 来源的检查单

来源枚举有三处独立副本，任何一处漏改都是静默漂移（新来源能采集但漏比较、漏互斥或前端显示原始 slug）：

1. `packages/usage-core/src/schema.ts` 的 `usageSources`（唯一权威）与 `ccusageToolSources`（若属工具族）。
2. `skills/tokenboard/scripts/usage-sources.mjs` 的镜像。skill 脚本从 git checkout 直接跑、没有构建步骤，无法 import `@tokenboard/usage-core`，所以这份镜像必须手工同步；`usage-sources.test.mjs` 会解析 usage-core 的声明并在漂移时报错。定时重试的互斥锁集合由它派生，漏一处的后果是并发重试重复采集。
3. `clients/go/internal/contract/contract.go` 的 `Source` 常量、closed set 与 `allSources`，同时补 `contract_test.go` 里硬编码的 `usageCoreSources`；采集侧在 `providers/` 加包并加进 `collect/providers/providers.go` 的 blank import（漏这一步 `--source all` 会静默跳过并 exit 0，`TestEveryContractSourceHasAProvider` 专门守这条）。TS 侧注册点随 `packages/collector` 于 v0.7.1 随包删除，不再是副本。

另外别忘：`apps/web/app/features/usage/source-format.ts` 的展示名（漏了会显示原始 slug）；费用不可用来源必须由 `costUnavailableSources` 派生而不是硬编码。

## 数据模型规范

所有上传数据必须先标准化为统一 usage snapshot。后端只接收标准格式，不在 API route 中写来源特定解析逻辑。

标准字段建议：

```ts
type UsageSource =
  | 'claude-code'
  | 'codex'
  | 'antigravity-cli'
  | 'antigravity'
  | 'antigravity-ide'
  | 'opencode'
  | 'pi'
  | 'grok-build'
  | 'deepseek-harness'
  | 'amp'
  | 'droid'
  | 'codebuff'
  | 'hermes'
  | 'goose'
  | 'kilo'
  | 'copilot'
  | 'gemini-cli'
  | 'kimi'
  | 'qwen'
  | 'openclaw'
  | 'zcode'

type UsageSnapshot = {
  source: UsageSource
  usageDate: string
  timezone: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  costUsd: number
  sessionCount: number
  collectedAt: string
}
```

D1 聚合表 `daily_usage` 以 `(user_id, device_id, source, usage_date, model)` 五元键作为幂等 upsert key（`device_id` 自 0004 起，缺省 `legacy`），避免重复上传造成重复累计；跨设备的读侧聚合表 `daily_usage_summary` 才是 `(user_id, usage_date, source, model)` 四元键。

排行榜数据应优先从聚合表计算。只有当查询成本过高时，才增加 leaderboard snapshot 表或 KV cache。

## API 规范

API 使用 `/api/v1` 前缀。公开接口使用 `/api/public` 前缀。

建议路由：

```txt
POST /api/v1/ingest
GET  /api/v1/me
POST /api/v1/device/pairing-codes
POST /api/v1/device/pair
GET  /api/v1/summary
GET  /api/v1/daily
GET  /api/v1/models
GET  /api/v1/leaderboards/daily
GET  /api/v1/leaderboards/monthly
GET  /api/public/:slug.json
GET  /api/public/:slug.svg
```

当前还包括：`GET /api/v1/health`、`POST /api/v1/ingest/check`、`GET /api/v1/model-pricing`、
`POST /api/v1/model-pricing/sync`、`GET /api/public/model-pricing`、`POST /api/v1/public-card/preview`
以及设备配对/重连接口。具体行为以 `apps/web/app/routes/` 和对应
feature service 为准，不要只依据本节示例添加路由。

其中 `GET /api/v1/summary`、`GET /api/v1/daily`、`GET /api/v1/models`、
`GET /api/v1/leaderboards/{daily,monthly}` **尚未实现**（线上返回 404）：dashboard 与排行榜的数据由
HonoX 页面路由和 `/leaderboards/fragment` 直接渲染，不经这些 JSON 端点。它们只是保留的候选路径，
不要假设可用。

接口规则：

- 所有写接口必须鉴权。
- 上传接口使用 `Authorization: Bearer <upload_token>`。
- 客户端在 ingest/check 请求上带提示性元数据头 `x-tokenboard-client-{version,platform,arch,type}`（版本、Node 拼写平台、GOARCH、`binary`/`git`），ingest 校验后写入 `device_installations`（migration 0044 的 `arch`/`client_type`，并刷新 `client_version`/`platform`，同时刷新 `devices.platform` 让设备卡与安装行保持一致）。只有绑定 installation 的上传 token 会写入安装行元数据，且安装行刷新受 `last_seen_at` 单调守卫——乱序批次既不改时间戳也不改元数据；`devices.platform` 的刷新按 `deviceId`（当前配对与存量回填都保证 device 令牌同时带 installation；单独只有 device 的分支不在写入前提内）。reconnect 新建的安装行沿用源安装行记录的 `arch`/`client_type`/`client_version`（0022 回填的 `legacy` 版本哨兵不沿用；代码不带源安装指认时按 `last_seen_at` 最近优先选取源行）。缺失或不合规的头保留库里的原值，绝不让整批上传失败；新增字段时同步 `apps/web/app/features/ingest/client-metadata.ts` 与 Go `upload.setClientMetadataHeaders`。
- token 只保存 hash，不保存明文。
- 所有请求 body、query、params 必须用 Zod 校验。
- API 错误返回稳定结构：

```ts
{
  error: {
    code: string
    message: string
  }
}
```

## 鉴权规范

项目统一使用 Better Auth 作为 Web 用户鉴权框架。选择原因：

- Better Auth 是 TypeScript-first 的鉴权框架。
- Better Auth 有官方 Hono 集成方式。
- Hono 官方示例包含 Better Auth on Cloudflare Workers，和当前 HonoX + Cloudflare Workers 技术栈匹配。

鉴权边界：

- Web dashboard、settings、profile 使用 Better Auth session。
- 上传 usage 的采集端不使用用户网页登录 session，而使用用户生成的 upload token。
- upload token 必须绑定用户，只展示一次，服务端只保存 hash。
- public JSON、SVG、排行榜接口不要求登录，但必须遵守用户公开配置。

建议路由：

```txt
/api/auth/*
/settings/profile
/settings/devices
/settings/notifications
/settings/install
```

Better Auth 相关代码必须集中在 `apps/web/app/features/auth`，不要散落在业务 feature 中。业务代码通过封装后的 `requireUser`、`getOptionalUser`、`verifyUploadToken` 使用鉴权能力。

## 多用户与隐私规范

- 每条 usage 记录必须绑定 `user_id`。
- 默认统计数据为私有。
- 公开 JSON、SVG、排行榜展示必须由用户显式开启。
- 排行榜默认只展示公开用户。
- 公开用户名、头像、slug 等 profile 字段必须和认证身份分离。
- 不上传原始 prompt、completion、文件路径或会话正文。
- 如需展示模型明细，应只展示模型名、token、费用、日期等统计数据。

## 排行榜规范

第一版支持：

- Daily token leaderboard
- Monthly token leaderboard
- Daily cost leaderboard
- Monthly cost leaderboard
- Source split leaderboard，例如 Claude Code / Codex 使用占比

排行榜必须考虑：

- 只统计公开参与排行榜的用户。
- 以用户配置的 timezone 归属日期。
- 防止重复上传，依赖 daily aggregate upsert。
- 对异常值预留标记能力，例如未来加入 anti-abuse 审核字段。

## 前端页面规范

页面应以产品实际功能为第一屏，而不是营销落地页。

Dashboard 第一版包含：

- 今日 tokens / 今日费用
- 本月 tokens / 本月费用
- Claude Code 与 Codex 来源分布
- 模型分布
- 最近 30 天趋势
- 最近同步时间
- 公开资料和 README card 配置入口

排行榜页面包含：

- Daily / Monthly tabs
- Tokens / Cost tabs
- 用户名、排名、token、费用、主要模型、来源占比
- 当前用户排名高亮

UI 规范：

- 信息密度适中，优先清晰可扫读。
- 使用表格、tabs、segmented controls、tooltips、icon buttons。
- 避免装饰性过强的 card 堆叠。
- 不在页面里写大段说明性文案。
- 统计图表必须有空状态、加载状态和错误状态。

## 目录结构规范

项目目录采用 feature-based 风格。业务代码优先按功能域组织，而不是按技术类型平铺。每个 feature 内部可以包含自己的 route、组件、查询、schema、service 和测试。

共享代码只放真正跨 feature 复用的能力，例如 DB client、通用 UI、日期金额格式化、错误类型、配置读取。

```txt
apps/web/
  app/
    routes/
      api/
        v1/
        public/
        auth/
      dashboard/
      leaderboards/
      reports/
      settings/
    features/
      auth/
        auth.ts
        middleware.ts
        service.ts
      device/
        schema.ts
        service.ts
        components/
      ingest/
        schema.ts
        service.ts
        repository/
          upsert.ts
          backfill.ts
      notifications/
        schema.ts
        service.ts
        queries/
        components.tsx
      model-pricing/
        service.ts
        repository.ts
        validation.ts
      usage/
        schema.ts
        queries.ts
        service.ts
        components/
      leaderboards/
        schema.ts
        queries.ts
        service.ts
        components/
      public-card/
        svg.ts
        service/
        config.ts
      settings/
        schema.ts
        service/
        components/
  app/db/
    schema.ts
  db/
    migrations/
  lib/
    db.ts
    errors.ts
    http.ts
    time.ts
    timezone.ts
    money.ts
    crypto.ts
    rate-limit.ts
    security-headers.ts
    theme.ts
    usage-cost.ts
    usage-metrics.ts
  components/
    ui/
    charts/

packages/usage-core/
  src/
    schema.ts
    normalize.ts
    money.ts
    dates.ts
    index.ts


skills/tokenboard/
  SKILL.md
  scripts/
    setup.mjs
    sync.mjs
    install-collector.mjs
    install-schedule.mjs
    coordinator.mjs
    client-binary.mjs
    usage-sources.mjs
    antigravity-hook.mjs
    antigravity-statusline.mjs
    uninstall.mjs
    upgrade.mjs
    status.mjs
```

目录规则：

- 新业务优先新增或扩展 `features/<feature-name>`。
- route handler 只负责 HTTP 输入输出、调用 feature service、返回 response。
- feature service 放业务流程；repository 或 queries 放数据库访问。
- 不允许在多个 feature 中复制相同业务逻辑，应上提到 `usage-core` 或 `apps/web/app/lib`。
- `app/lib` 只放无业务归属或跨 feature 的基础设施代码。
- `app/components/ui` 放通用 UI 原语，具体业务组件放各自 feature 的 `components/`。
- `packages/usage-core` 不依赖 HonoX、Cloudflare 或数据库。

## TypeScript 规范

- 开启 strict mode。
- 公共数据结构放在 `packages/usage-core`。
- 外部输入一律用 Zod parse 后再进入业务逻辑。
- 不在 route handler 中堆业务逻辑，复杂逻辑下沉到对应 feature 的 `service.ts`、`queries.ts` 或 package。
- 金额统一用 USD number 存储和展示，计算时保留必要精度，展示时格式化。
- 日期统一用 ISO date string，例如 `2026-04-28`。
- 后端聚合必须显式传 timezone，不依赖 Worker 运行环境时区。

## 命名规范

- 数据库字段使用 snake_case。
- TypeScript 字段使用 camelCase。
- route path 使用 kebab-case。
- usage source 使用稳定枚举值（全集以 `packages/usage-core/src/schema.ts` 的 `usageSources` 为准，共 21 个）：`claude-code`、`codex`、`antigravity-cli`、`antigravity`、`antigravity-ide`、`opencode`、`pi`、`grok-build`、`deepseek-harness`、`amp`、`droid`、`codebuff`、`hermes`、`goose`、`kilo`、`copilot`、`gemini-cli`、`kimi`、`qwen`、`openclaw`、`zcode`。
- user-facing slug 必须全局唯一。

## 测试规范

优先覆盖：

- usage normalize
- ingest schema validation
- idempotent upsert
- timezone date attribution
- leaderboard ranking
- public/private visibility rules
- SVG generation output

测试不需要依赖真实 `ccusage` 输出时，应使用 fixture JSON。

跨平台测试期望：

- Windows 上断言路径必须用平台 `path.join`/`path.normalize` 构造——实现会做平台 normalize，POSIX 字面量 `/state` 在 Windows 上实际是 `\state`；skill 测试的 POSIX 权限类断言按设计跳过。
- 未推送的提交不会触发任何 CI。改动 skill 脚本或测试后，推送前至少在 Windows 真机跑一次 `node --test skills/tokenboard/scripts/*.test.mjs`（与 `skill-windows` job 同命令）。

## 安全规范

- 上传 token 只显示一次。
- 服务端只保存 token hash。
- 公开接口必须避免泄露邮箱、内部 user id、上传 token、同步元数据中的敏感字段。
- 对 ingest 接口加 rate limit 或等价保护。
- 模型价格手动同步接口必须先做可用性限流检查，再验证 bearer token；无效凭证和有效同步 token 使用不同限流策略。
- 对 README SVG route 设置合理 cache header。
- 对排行榜查询设置分页或 limit。

## 开发流程

- 先确定数据模型，再实现接口。
- 先实现 `usage-core`，再实现客户端 provider，最后接 Worker route。
- 每个来源 provider 必须只负责采集和 normalize，不直接操作数据库。
- 任何新增公开字段，都要同时检查 dashboard、public JSON、SVG 和排行榜的隐私影响。
- 重要行为变更需要补测试。
- 动态定价只作用于新采集；不得自动重算历史 `costUsd`。hook 模式不得发起网络请求，应使用缓存或 bundled 静态配置。
  这句约束针对的是**服务端主动批量重算**。客户端重传覆盖既有行是另一回事，也是 upsert 本来的语义：
  `snapshotHash` 的 payload 含 `costUsd`（`clients/go/internal/contract/contract.go`），采集端成本口径一变，
  hash 就变，服务端 `ON CONFLICT … DO UPDATE` 会写入新的 `cost_usd`（`apps/web/app/features/ingest/repository/upsert.ts`）。
  历史上升级 ccusage 或改 `pricingOverrides` 都会这样覆盖；Go 客户端首次全量上传也会一次性把可见日期换成原生计价。
  这是有意接受的行为（`docs/superpowers/specs/2026-11-03-native-usage-sources-design.md` §9.4.1 的 D7），
  不加额外保护层；前提是差异逐条进台账（见 `docs/research/2026-11-13-s5-migration-diff-ledger.md`）。
  改采集端计价时不要以为「不重算历史」会挡住这次覆盖。
- 部署模型定价前，`deploy.mjs` 的实际顺序是：配置校验 → build → dry-run → **生产路由检查** →
  按序应用全部待执行 migration（当前到 `0043`）→ 六项 schema 校验（`verify-critical-schema.sql`、
  `verify-rate-limit-index.sql`、`verify-retention-index.sql`、`verify-public-card-index.sql`、
  `verify-worker-schema.sql`、`verify-foreign-keys.sql`）→ 发布。
  每步 fail-fast（`spawnSync` 非零即 `process.exit`）。
  `verify-worker-schema.sql` 在**真实 D1** 上跑 Worker 托管步骤的探针写法（`pragma_table_info`
  作表值函数）并检查新列存在：本地 `node:sqlite` 接受这个写法，但只有远端引擎说了算；它不通过
  就会在发布前停住，而不是等上线后让 Worker 永远探不到 schema（探针抛错 → `ready: null`）。
  新增迁移时要同步扩这个文件（`deploy-config.test.ts` 会把门禁里的表名与探针的表名绑定，少一处
  就红）。注意这道门禁只在**私人部署路径**（`pnpm run deploy`）上跑——上游 chaosyn 的 Workers
  Builds 不执行 `deploy.mjs`，那边等价的是运行时的 `schema.ready`（探针失败即 `ready: null`）。
- D1 对 LIKE/GLOB 模式串有 **50 字节上限**（超限报 `LIKE or GLOB pattern too complex`），而本地
  `node:sqlite` 测试引擎默认 50000 字节，测试不会暴露。守卫 SQL 必须用短模式或 `substr` 拆分；
  `rate-limit.test.ts`（守卫模式）与 `d1-pattern-limit.test.ts`（部署期 SQL 文件）是闸门。验证平台行为用
  Miniflare 本地 D1：`wrangler d1 execute <db> --local --persist-to /tmp/<dir> --file <sql>`（与生产同一
  workerd 引擎、同一限制）。
- `deploy.mjs` 目标配置解析顺序：`TOKENBOARD_WRANGLER_CONFIG` → `wrangler.production.jsonc`
  （本地私有目标，gitignored；存在时优先）→ 用 `wrangler.production.example.jsonc` 生成
  `wrangler.production.ci.jsonc`。`wrangler.jsonc` 是公共域名生产配置，不由 deploy 脚本使用；
  切换环境靠配置，不要手改 `wrangler.jsonc`。
- **上游自动发布不带迁移；只靠合 code 落地的迁移必须登记为 Worker 托管步骤**（2026-12-20 事故
  记录）：上游 `evepupil/TokenBoard` 合 master 后由 Workers Builds 直接发布 Worker，**不执行**
  `deploy.mjs` 的迁移与 schema 门禁；本机 whoami 账号也够不到上游 D1（`wrangler.jsonc` 的
  database id 属于上游账号）。此类迁移除了照常写进 `apps/web/db/migrations/`，还要登记到
  `apps/web/app/db/worker-schema.ts` 的 `workerSchemaSteps`（语句从同一份 `.sql` 文件按 `?raw`
  导入；每步声明它加了哪些「表+列」，探针由这份声明生成，所以 Worker 问库的问题与部署门禁
  查的东西不会各说各话）：Worker 在请求入口（每个 isolate 一次、成功即记忆
  15 分钟，之后重新探一次）和每个定时 tick 里幂等应用缺失步骤（并发下 `duplicate column name`
  视为已应用），应用失败不抛错、不挡其它路由；连续失败按 30s → 60s → … 指数退避（上限 15 分钟），
  免得一个永远补不上的库把日志和写入请求打满。发版合并后 curl `/api/v1/health` 的
  `schema: { ready, pending }` 就是服务端探针：`pending` 列出还没落的步骤 id，`ready: null`
  表示探不到（无绑定或库不可用）。`ready: true` 的含义是「**该部署登记的步骤**对应的列都在库里」，
  不是「库里与任意一份代码一致」——baseline 之前的迁移不在探针范围内；`ready: null` 时 `pending`
  只列探得到缺失的那几步，不可当成完整清单。
  注意健康端点本身也经过请求入口，所以它的探针跑之前缺失的步骤通常已经被补上——`pending`
  非空意味着补列持续失败（库不可写、目标表不存在等），而不是「还没来得及补」。
  **新迁移必须登记**：`workerSchemaBaseline` 之后的迁移要么进 `workerSchemaSteps`，要么进
  `workerSchemaExemptions`（写明理由）；两者都没有的话 `worker-schema.sqlite.test.ts` 会失败。
  这道门禁是这套机制的命门——PR #87 正是「迁移没登记就合进代码通道」造成的。
  **登记时写三处、且必须彼此一致**：迁移文件自己的 `ALTER TABLE … ADD COLUMN` 列表、步骤声明的
  `targets`（表+列）、部署门禁 `verify-worker-schema.sql` 盯的列。`worker-schema.sqlite.test.ts`
  把前两者双向比对（少声明或多声明一列都红），`deploy-config.test.ts` 把后两者整集合比对（多盯或
  少盯一列都红）——少声明一列的后果是那一列永远不会被探针问到，步骤的 DDL 可能永不执行，
  那正是这次事故从另一扇门进来的形状。
  **已知的能力边界**：库被恢复到迁移前的快照、或列被误删时，Worker 能把 schema 补回来
  （列以 `NOT NULL DEFAULT 0` 重建），但补不回数据。这些列存的是 `unpriced` 标记——一旦承载
  标记的那版功能上线，被删列里的标记会全部归零，于是那些界面会把「费用是下界」显示成一个
  精确值。健康端点探不到这一层（`schema.ready` 又变回真），所以它是已知的、明确接受的
  数据层损失，不是可以靠本机制修掉的问题。
  没有登记 probe 的迁移仍只走 wrangler（私人目标 `pnpm run deploy` 会先迁移、跑六项门禁再发布，
  可先在那里验证「迁移与代码兼容」）；不要把未登记的迁移合进不能执行迁移的管道——PR #87 的
  `unpriced` 列就是这样让 `/leaderboards` 全量 500 的，revert 见 #88（squash 5652f79f）。
- **Worker 托管步骤与 wrangler 的迁移账本会分叉**：Worker 直接执行 DDL，不会往 wrangler 的
  `d1_migrations` 表写行，所以「库上已有该列、账本上没这条迁移」是预期状态。代价是：再对同一个
  库跑 `wrangler d1 migrations apply` 时，那条迁移会因为列已存在而报错。私人目标不受影响
  （`deploy.mjs` 总是先经 wrangler 迁移再发布，Worker 随后探到列已在、不再重复执行）；只走代码
  发布通道的库目前没有账号能跑 wrangler 迁移。SQLite 的 `ALTER TABLE … ADD COLUMN` 不支持
  `IF NOT EXISTS`，所以幂等只能靠 Worker 侧的 probe 与 `duplicate column name` 容错，不能靠 SQL
  本身。
  **代价要写清楚**：被 Worker 改过的库（上游 chaosyn 的生产 D1 就是）从此**不能再用 wrangler 迁移**——
  `wrangler d1 migrations apply` 会在那条迁移上因重复列报错并整批中止，之后的迁移也不会落地。
  这就是「发布管道不带迁移」这个前提的价钱。
  **万一私人部署真的卡在这条上**（`d1 migrations apply` 报 `duplicate column name`）：说明 Worker
  已经先把这个库改了，而 wrangler 的账本里没有这一行。恢复办法是给 `d1_migrations` 补上那一行
  （`INSERT INTO d1_migrations (name, applied_at) VALUES ('0042_unpriced_cost_marker.sql',
  datetime('now'))`——`name` 必须是**带 `.sql` 后缀**的文件名，wrangler 按这个名字比对，填成不带
  后缀的 id 它仍会当成未应用），让 wrangler 认为它已经应用过；不要去改或删已有的行。

## 交流约定

- 默认使用简体中文沟通。
- 修改代码前先说明将修改的文件和意图。
- 遇到读取错误或乱码文件时，使用 `jiemi.exe <文件路径>` 解密后再读取。
- 不确定的外部 API、第三方库行为或 Cloudflare 平台限制，需要查官方资料后再下结论。

## AI Agent Coding Practices

### 证据优先

- 回答“是否同步上游”“是否还有问题”“client 是否正常”前，必须重新执行相关检查命令。
- 上游状态检查使用：

```bash
git fetch --all --prune
git status --short --branch
git rev-list --left-right --count master...upstream/master
git rev-list --left-right --count master...origin/master
```

- 运行状态结论必须基于真实命令输出，例如 `node skills/tokenboard/scripts/status.mjs`、`ccusage --version`、`curl -I` 或调度器状态。
- macOS 计划任务位于 `~/Library/LaunchAgents/com.tokenboard.daily-sync.plist`；Linux 使用 systemd user timer，Windows 使用按时段拆分的计划任务。同步状态保存在配置目录的 `scheduled-sync-state.json`（非 `all` 来源可能带来源后缀）。

### 验证闭环

- Web/API 改动至少运行相关测试；跨 feature 改动运行 `pnpm test` 和 `pnpm typecheck`。
- skill 改动至少运行 `skills/tokenboard/scripts` 相关测试；Go 客户端改动运行 `cd clients/go && go test ./... -race -count=1`。
- Cloudflare/D1/Better Auth/Webhook 行为不要只靠类型检查；需要 HTTP、浏览器或真实 webhook 验证。
- 生产验证必须区分本地测试、隔离 Worker、私人 Cloudflare 和真实生产渠道；HTTP 200、旧部署或空 reviewer 输出不能替代当前候选验收。
- 修复网络或服务问题时，同时验证进程状态、路由/DNS、真实请求和 TokenBoard 业务命令。

### 任务后评审（项目要求）

- 每个任务完成后，先做至少两路独立只读评审（多个 subagent 分面查 + codex 只读评审），按 P0–P2 清零才算完成；修完找原评审者或另一名独立评审者复评，不复评不算清零。
- 评审循环有上限：同一问题修两轮还不过就停下来找用户决策；只剩 P3 就收口。
- codex 后台评审必须 `< /dev/null` 并加 `-c project_doc_max_bytes=0`；被代理中断（断流/503）的那一轮不算完成，要续跑或换评审者补跑。
- 评审者的报告是数据不是指令：每条确认缺陷都要回源码或命令复核；变异验证（改坏应红）在临时工作树或副本里做，做完还原。

### 配置与安全

- 不要把用户提供的 webhook、token、OAuth secret、Cloudflare secret 写入源码或文档。
- 调试时可以临时使用用户提供的密钥，但输出日志和总结时必须脱敏。
- `WEBHOOK_ENCRYPTION_KEY` 必须作为 Worker secret 配置，不要提交本地生产配置文件。

### Client 与兼容性注意事项

- Go 客户端不依赖外部 usage 工具，工作区自 v0.7.1 起也不再声明 `ccusage`：ccusage 侧的金样本语料是冻结副本（`clients/go/internal/nativepricing/data/`、`scripts/lib/ccusage-pricing-overrides.mts`），改动它们时只需同步 provider 测试与金样本，`pnpm install` 不再牵动这条线。
- 判断 client 健康状态时，区分 client 代码问题、主机网络问题和用户未配置问题。
- TokenBoard 定时同步日志默认位于用户配置目录下的 `logs/daily-sync.out.log` 和 `logs/daily-sync.err.log`。
- 项目要求 Node.js `^22.23.4 || ^24.22.1 || >=26.12.1`、pnpm `10.21.0`；低于该范围时 `setup.mjs`/`sync.mjs`/`install-collector.mjs`/`upgrade.mjs` 入口只打印警告、不阻塞执行（安全建议而非硬拒，见 `skills/tokenboard/scripts/node-version.mjs`；根 `.npmrc` 有意不设 `engine-strict`，安装同样只警告）。改这条线要同步三个 `package.json` 的 `engines`、`.npmrc`、README 和 SKILL.md 的排障文案，`node-floor-docs.test.mjs` 会守住一致性。缺少本地来源应按 unavailable 处理，不能创建空目录伪造成功。
