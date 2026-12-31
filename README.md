<div align="center">

<a href="https://tokenboard.chaosyn.com/">
  <img src="docs/assets/tokenboard-banner.svg" alt="TokenBoard — 多用户 AI 算力用量统计与研究型遥测平台" width="100%" />
</a>

<br />

<img src="apps/web/public/logo.svg" alt="TokenBoard Logo" width="32" height="32" align="absmiddle" /> &nbsp; **TokenBoard** — 多用户 AI 算力用量统计与研究型遥测平台 · Multi-User AI Token Telemetry Observatory

[![Live Demo](https://img.shields.io/badge/Live-tokenboard.chaosyn.com-6C50F6?style=flat-square&labelColor=121116)](https://tokenboard.chaosyn.com/)
[![Sources](https://img.shields.io/badge/AI%20Tools-21%20Sources-E2492C?style=flat-square&labelColor=121116)](#21-个工具源适配矩阵)
[![Stack](https://img.shields.io/badge/Edge-Cloudflare%20Workers%20%2B%20D1-C04BD9?style=flat-square&labelColor=121116)](#架构与原理)
[![Server](https://img.shields.io/badge/Server-v0.7.1-121116?style=flat-square&labelColor=E8E6EF)](#版本与结构)
[![Client](https://img.shields.io/badge/Client-v0.11.0-6C50F6?style=flat-square&labelColor=121116)](#本机采集机制与隐私护栏)
[![Privacy](https://img.shields.io/badge/Privacy-Zero%20Prompt%20Upload-121116?style=flat-square&labelColor=E8E6EF)](#隐私与安全护栏)

统一采集 **Claude Code、Codex、Antigravity、OpenCode、Pi、Grok Build、DeepSeek Harness** 等 **21 个本地 AI 编程工具**的 Token 吞吐、Prompt Cache 命中率与计费开销；边缘托管于 Cloudflare Workers + D1，提供研究型私有看板、公开排行榜、每日 Webhook 报告与可嵌入的 GitHub README SVG 卡片。

[在线体验](https://tokenboard.chaosyn.com/) · [核心特性](#核心特性) · [架构与原理](#架构与原理) · [21 工具源矩阵](#21-个工具源适配矩阵) · [快速开始](#快速开始) · [README SVG 卡片](#公开展示与-github-readme-svg-卡片) · [每日 Webhook 报告](#每日-webhook-报告) · [采集与隐私护栏](#本机采集机制与隐私护栏) · [开发与部署](#本地开发与生产部署)

</div>

---

## 为什么需要 TokenBoard？

在多 Agent 协同编码的日常工作流中，开发者往往同时在多台设备、多个本地 AI 编程工具之间切换，算力与成本观测随之面临三个常见痛点：

- **算力数据割裂**：Claude Code、Codex、Antigravity、OpenCode、Pi、Copilot 等工具各自将日志存放在不同的 JSONL、SQLite 或压缩文件中，无法一眼看清个人全周期与当月的真实消耗分布。
- **仅看总 Token 容易失真**：多轮 Agent 会话里 Prompt Cache 读取占比往往高达 80%–95%+；不区分「总 Tokens / 不含缓存读 / 缓存命中率」，就无法判断真实的新增上下文成本；同时部分工具并不提供官方计费，强行用定价表推算反而会产生失真账单。
- **隐私与维护负担**：直接上传原始对话日志存在代码与密钥泄漏风险，而自建重型统计服务又带来高昂的运维与数据库成本。

**TokenBoard 的解法**：在用户本机通过轻量采集器（Go 单二进制原生采集或 Node.js 采集器）**只读取并投影脱敏后的每日聚合指标**（Token / 模型 / 日期 / 会话数），绝不读取或上传任何对话正文、代码路径或明文 Token；托管端基于 **HonoX + Cloudflare Workers + D1** 运行，开箱提供研究型遥测看板、公开排行榜、每日机器人日报以及可嵌入 GitHub README 的矢量卡片。

---

## 核心特性

- **21 个本地 AI 工具源统一计量（支持 Go 进程内原生采集）**
  - 原生覆盖 **9 个核心工具源**（Claude Code、Codex、Antigravity CLI / GUI / IDE、OpenCode、Pi、Grok Build、DeepSeek Harness）与 **12 个工具族来源**（`amp`、`droid`、`codebuff`、`hermes`、`goose`、`kilo`、`copilot`、`gemini-cli`、`kimi`、`qwen`、`openclaw`、`zcode`）。
  - Go 客户端（`clientType: binary`，缺省且唯一安装）在进程内直接读取全部 21 个来源，**不下载、不执行、不分发 `ccusage`**；Node.js 采集器（`clientType: git`）已随 v0.6.0 退役、包主体已随 v0.7.0 删除、墓碑已随 v0.7.1 移除：setup 与安装入口拒绝整体 git 安装，sync 拒绝任何解析到 git 客户端的配置（含 `perSource` 中残留的 `ts`/`git` 条目），也不再自动迁移，见 [issue #59](https://github.com/evepupil/TokenBoard/issues/59)；迁移用 `node skills/tokenboard/scripts/upgrade.mjs --to-binary`（`perSource` 映射需清理，升级命令不重写它；多服务器配置下 `perSource` 是 profile 级字段，脚本用 `mergeConfig` 清理，手改根级会被 active profile 覆盖）；冻结回滚参考点为上游分支 `ts-collector-final`（指向 v0.5.0，保持不动）。

- **全口径算力审计与透明计费原则**
  - 全站看板、明细、排行榜、公开 JSON、日报与 SVG 卡片统一呈现 **总 Tokens、不含缓存读、Prompt Cache 命中率与复用倍率**。
  - 动态模型定价目录从 `https://models.dev/api.json` 定时同步至 D1 并通过 `/api/public/model-pricing` 分发；对于不提供官方费用的来源（Antigravity 三端、Grok Build），全站显式标注「**费用不可用**」，绝不以 `$0.00` 混淆完整账单或用 credits 虚构推算。**DeepSeek Harness 自 `serverVersion 0.6.0` 起不再属于该集合，自客户端 v0.10.0 起按内置定价目录逐事件计价**（每个事件按自己的发生时刻查表，目录缺价的模型落 `unpriced` 下界显示）；更早客户端上报的历史 0 成本行，只有在重扫窗口内被新客户端重新上报的那些会变成计价值，窗口外的仍显示为精确 `$0.00`（金额本身不变——存量行的 `cost_usd` 一直是 0——变的是它们不再带「费用不可用」标注、也不再享受把不可用来源从费用合计与排名里剔出的计价口径），这批行的未定价标记回填随后落地。

- **研究型数据可视化与公开展示**
  - **私有控制台与排行榜**：400 格交互单位矩阵图（支持按模型、工具源、Token 类型动态重组）、多维度明细钻取、CSV 导出、每日/每月公开排行榜。
  - **520×220 GitHub README SVG 卡片**：固定矢量规格、零内联 `style`（严格 CSP 兼容）；上方为「大字数字 + 细线描述」指标带，下方嵌入 48 列**热力图式模型单元矩阵**，占比低于 5% 或超出主力梯队的长尾模型自动归并为「**其他 N 个模型**」，支持浅深双主题、三种版式、中英文与自定义指标排序。

- **多平台加密 Webhook 日报与可撤销分享页**
  - 原生支持 **企业微信（WeCom）、钉钉（DingTalk）、飞书（Feishu）、Lark** 四个机器人平台，Webhook 地址与签名密钥均以 32 字节密钥加密存储在 D1 中。
  - 支持按用户时区与星期配置每日最多 4 个推送时段，附带仅含聚合快照的公开日报分享页（支持全局开关、单条撤销与保留期控制）。

- **面向 Cloudflare 免费额度与低侵入本机运行优化**
  - 新采集器按 200 条/批分片上传，结合 `/api/v1/ingest/check` 跳过未变化快照；后端提供 D1 汇总缓存（`user_usage_totals`、`daily_usage_summary`）与有界 cron backfill。
  - 本机 Hook 采用信号合并、15 分钟冷却、临近定时任务跳过、**主机资源压力守卫**（内存 / Swap / Linux PSI / 负载）与持久故障 10 分钟退避，绝不拖慢日常开发机器。

---

## 架构与原理

<img src="docs/assets/tokenboard-arch.svg" alt="TokenBoard 系统架构图" width="100%" />

<details>
<summary>查看 Mermaid 文本版架构图</summary>

```mermaid
flowchart LR
    subgraph Sources["21 个本地 AI 工具源"]
        S1["Claude Code / Codex<br/>JSONL 会话日志"]
        S2["Antigravity CLI / GUI / IDE<br/>本地 SQLite 元数据"]
        S3["OpenCode / Pi / Grok / DSH<br/>只读 SQLite · JSONL · zstd"]
        S4["12 个工具族来源<br/>amp · copilot · gemini-cli 等"]
    end

    subgraph Local["本机采集器 & Skill 协调层"]
        C1["Go 原生客户端 / Node.js 采集器<br/>标准化 UsageSnapshot + 哈希去重"]
        C2["Hook 协调与运行护栏<br/>sync.lock · 冷却合并 · 资源守卫 · 退避"]
        C3["动态定价本地缓存<br/>model-pricing-cache.json"]
    end

    subgraph Edge["Cloudflare Workers + D1 边缘后端"]
        W1["HonoX Web & API<br/>Better Auth · Zod · 严格 CSP"]
        W2["D1 + Drizzle<br/>daily_usage · summary · totals"]
        W3["Cron Triggers (*/15 * * * *)<br/>有界 Backfill · 定价同步 · 日报调度"]
    end

    subgraph Surfaces["多终端展示与分发"]
        U1["私有控制台 & 公开排行榜<br/>400 格单位矩阵 · CSV 导出"]
        U2["GitHub README SVG & JSON<br/>/api/public/:slug.{svg,json}"]
        U3["每日 Webhook & 快照页<br/>企微 · 钉钉 · 飞书 · Lark"]
    end

    S1 --> C1
    S2 --> C1
    S3 --> C1
    S4 --> C1
    C2 --> C1
    C3 --> C1
    C1 -- "HTTPS POST /api/v1/ingest<br/>(仅脱敏汇总快照)" --> W1
    W1 --> W2
    W3 --> W2
    W1 --> U1
    W1 --> U2
    W3 --> U3
```

</details>

---

## 21 个工具源适配矩阵

### 核心来源（9 项）

| 来源标识 (`source`) | 本地读取位置与环境变量覆盖 | 费用口径 | Notifier Hook |
| --- | --- | --- | --- |
| `claude-code` | `~/.claude/projects/**/*.jsonl`（`CLAUDE_CONFIG_DIR`、`CLAUDE_HOME`） | 支持计费（含动态定价） | `~/.claude/settings.json` `hooks.SessionEnd` |
| `codex` | `~/.codex/{sessions,archived_sessions}/**/*.jsonl`（`CODEX_HOME`、`TOKENBOARD_CODEX_HOMES_JSON`） | 支持计费（含动态定价） | `~/.codex/config.toml` `notify` |
| `antigravity-cli` | `~/.gemini/antigravity-cli/conversations/*.db` token 元数据 | 费用不可用（固定 `0` 并显式标注） | `~/.gemini/antigravity-cli/settings.json` `statusLine.command`（仅显式 opt-in 写本地诊断日志，不参与上传） |
| `antigravity` | `~/.gemini/antigravity/conversations` token 元数据 | 费用不可用（固定 `0` 并显式标注） | 无（定时 / 手动同步） |
| `antigravity-ide` | `~/.gemini/antigravity-ide/conversations` token 元数据 | 费用不可用（固定 `0` 并显式标注） | 无（定时 / 手动同步） |
| `opencode` | `~/.local/share/opencode/opencode.db`（支持 `XDG_DATA_HOME`；SQL 内 `json_extract` 只读投影） | 自报费用 | 无 |
| `pi` | `~/.pi/agent/sessions/**/*.jsonl`（`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`） | 自报费用 | 无 |
| `grok-build` | `~/.grok/{sessions,archived_sessions}/**/updates.jsonl`（`GROK_HOME`） | 费用不可用（固定 `0` 并显式标注） | 无 |
| `deepseek-harness` | `~/.dsh/sessions/**/session[.v<N>].jsonl[.zstd]`（N≥1；`DSH_HOME`、`DSH_SESSION_ROOT`；同一会话目录取最高代数） | 按内置定价目录逐事件计价（客户端 0.10.0 起），未命中落未定价下界；更早客户端上报、未被重扫覆盖的存量行仍显示为精确 `$0.00`，待标记回填 | 无 |

### 工具族来源（12 项）

`amp` · `droid` · `codebuff` · `hermes` · `goose` · `kilo` · `copilot` · `gemini-cli` · `kimi` · `qwen` · `openclaw` · `zcode`

- Go 客户端（`clientType: binary`）在进程内复刻 `ccusage 20.0.33` 的读取与计价逻辑并逐行与冻结基线对齐；Node.js 采集器（`clientType: git`）已退役（保留至 v0.7.0 删除）。
- 未安装的工具在 `--source all` 运行时自动跳过，不视为错误；真读不到东西时按影响面分三层上报，都不静默：
  - **整源不可用**（本机没有这个工具的存储）→ stderr 的 `Skipping unavailable <source> source: …`，本轮不算该源采到，也不记故障。
  - **有界扫描剪掉了一段目录树**（目录列举被系统拒绝，或撞上深度/条目上限）→ 这一轮照常交付，stderr 播一行 `Partial <source> source: scan gap (N item(s) pruned: …)`，并由 `tokenboard status` 计入 `partialSources`。一处例外：`openclaw` 自有的会话树 walk 把被拒的列举当整源失败上报（`Skipping openclaw source: …`，进 `degradedSources`），只有深度/条目上限记为剪枝；工具族共用的 `adapters/tools/discover.go` 三条剪枝（深度、条目、被拒的列举）全部走这一层。
  - **单个文件读不到**（权限、I/O）→ 只有工具族（含 copilot）的适配层走这一层：stderr 记一行 `Failed to read …`，只给人读，不进状态文件，也不进 `degradedSources`/`partialSources`，丢的是那一个文件的行，其余照常。同样是一个文件读不到，别的来源不是这个形状：claude-code 会让整源失败并计入 `degradedSources`（stderr 是 `Skipping claude-code source: …`），`pi` 与 `grok-build` 则把它算进上一层那条剪枝行的条目数，因此进 `partialSources`。
  - Antigravity 三源整体失败时不产上面任何一种行：它们走专用诊断 `Antigravity collection: source=… status=failed category=…`（`cli.go:1756-1759`），且带 `fatal: true` 让整轮判失败，因此**既不进 `degradedSources` 也不进 `partialSources`**——这两个列表为空只代表「没有源以那种形状被跳过」，不代表每个源都采全了。
  - 这三层不是「任何读取异常都会报错」：仍有「读不到就当没有」的形态存在，例如 copilot 的 `session-state` 根列不出来时按没有会话处理。逐处三分清单见 `docs/specs/go-client-spec.md` §3 第 5 条。
- 工具族来源不安装 Hook，且不支持 `--until` 窗口参数。

---

## 快速开始

### 1. 网页端配对并安装本机采集器（推荐）

打开已部署的 TokenBoard 实例（例如 [tokenboard.chaosyn.com](https://tokenboard.chaosyn.com/)），使用 GitHub 登录后进入安装向导：

```txt
https://tokenboard.chaosyn.com/settings/install
```

1. 填写设备名称（安装 Go 单二进制 `binary`；Node.js `git` 检出已随 v0.6.0 退役，无法再选择）。
2. 复制页面生成的安装提示词，粘贴到 **Codex** 或 **Claude Code** 中由 Agent 自动执行。
3. 安装脚本会自动完成设备配对、写入 `~/.tokenboard/config.json` 与本机恢复凭证 `~/.tokenboard/device-link.json`、注册定时任务与通知 Hook，并执行首次同步（可加 `--skip-initial-sync` 跳过首次同步）。

> 安装表单会自动读取浏览器 `Intl.DateTimeFormat().resolvedOptions().timeZone` 写入 IANA 时区，仅当浏览器无法提供有效时区时才回退 `UTC`。

### 2. 本机常用运维命令

```bash
# 查看本机采集器、设备身份、Hook、计划任务与最近同步状态（输出自动脱敏）
node skills/tokenboard/scripts/status.mjs

# 手动触发全来源同步（默认回看本地 7 天；--since 支持 YYYYMMDD / YYYY-MM-DD / all）
node skills/tokenboard/scripts/sync.mjs --mode sync --source all

# 卸载计划任务与 Hook（按需保留或清理配置与状态）
node skills/tokenboard/scripts/uninstall.mjs
node skills/tokenboard/scripts/uninstall.mjs --remove-config
node skills/tokenboard/scripts/uninstall.mjs --all
```

Go 单二进制客户端安装与采集均不依赖任何包管理器；`TOKENBOARD_PACKAGE_MANAGER` 与 `--package-manager` 随 v0.7.1 退役——不再注入、读取或校验，`status.mjs` 也不再输出；存量 config 里的该键原样保留但无任何执行路径。

### 3. 校验 release 产物（可选）

自 v0.5.0 之后的下一个 release tag 起，release 资产附带 GitHub build provenance（构建来源证明；记录存放于仓库的 attestation 服务，经在线检索核验，不是资产内的文件）。下载方可在资产所在目录、已登录 GitHub CLI 的环境里独立验证产物确由本仓库的发布工作流从对应 tag 构建：

```bash
# 自下一个 release tag 起签发；示例版本按实际替换
tag=v0.5.1
gh attestation verify tokenboard_linux_amd64.tar.gz \
  --repo evepupil/TokenBoard \
  --signer-workflow evepupil/TokenBoard/.github/workflows/go-client.yml \
  --source-ref "refs/tags/$tag"
```

严格模式可追加 `--deny-self-hosted-runners`。`checksums.txt` 本身不是签发对象；`tokenboard self-update` 只校验 `checksums.txt`，不读取 provenance，上述验证属带外核验。v0.5.0 及更早的资产没有 attestation 记录；fork/镜像自建签发渠道的产物需把 `--repo` 与 `--signer-workflow` 一并指向实际签发仓库（纯字节镜像转发上游资产时仍核上游证明）。

---

## 公开展示与 GitHub README SVG 卡片

用户资料**默认私有**。登录后前往 `/settings/profile` 开启公开分享与排行榜参与，即可获取两个公开接口：

```txt
GET /api/public/:slug.json
GET /api/public/:slug.svg
```

将下方 Markdown 粘贴到你的 GitHub Profile 或项目 README 中即可实时展示：

```md
[![TokenBoard](https://tokenboard.chaosyn.com/api/public/<your-slug>.svg)](https://tokenboard.chaosyn.com/)
```

### 卡片能力亮点

- **固定 `520×220` 矢量规格与严格 CSP 兼容**：零内联 `style=` 属性，直接适配 GitHub Camo 代理与深浅双主题渲染。
- **大字数字 + 热力图式模型矩阵**：
  - 上半区采用大字数值优先的细线指标带（百万以上自动压缩为 `1.55B` / `482.9M`，下方紧跟指标名称与缓存倍率/当月开销等辅助说明）；
  - 下半区嵌入 48 列热力图式模型单元矩阵，占比低于 **5%** 或超出前 4 个主力模型的长尾模型自动归并为「**其他 N 个模型**」（英文卡片显示 `Other N models`）；若暂无模型分布则自动退化为同构的 Prompt Cache 复用热力矩阵。
- **完整可视化定制**：支持中英文、浅/深主题、三种版式（均衡四格 / 宽幅三列 / 紧凑六格）、自定义标题与副标题、指标排序与隐藏、右上角可选更新时间与「今日」时区标注、实时私有预览及一键恢复默认（损坏配置自动安全回退，不会破坏设置页）。

---

## 每日 Webhook 报告

登录用户可在 `/settings/notifications` 添加每日定时推送机器人，支持配置服务商、加密 Webhook URL、可选签名密钥、时区、推送星期以及每日最多 **4 个本地发送时段**（默认 `18:00`）。

启用前请先为 Worker 写入 32 字节 Base64 加密密钥：

```bash
openssl rand -base64 32
pnpm --filter @tokenboard/web exec wrangler secret put WEBHOOK_ENCRYPTION_KEY
```

### 支持平台与投递形态

| 平台 | 允许的 Webhook Host | 消息形态 | 跳转按钮 / CTA 行为 |
| --- | --- | --- | --- |
| **企业微信 (WeCom)** | `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?...` | 按企微字节上限裁剪的 Markdown | 内联日报快照链接，未开启分享时回退排行榜链接 |
| **钉钉 (DingTalk)** | `https://oapi.dingtalk.com/robot/send?...` | 支持加签的 `actionCard`，保留 `TokenBoard` 关键词以兼容关键词校验机器人 | `singleTitle` / `singleURL` 按钮，并在裁剪区外保留内联兜底链接 |
| **飞书 (Feishu)** | `https://open.feishu.cn/open-apis/bot/v2/hook/...` | 飞书交互卡片 2.0（支持可选签名校验） | 卡片按钮 `open_url`，优先打开日报详情页，回退排行榜 |
| **Lark** | `https://open.larksuite.com/open-apis/bot/v2/hook/...` | 交互卡片 2.0（支持可选签名校验） | 同飞书，优先日报详情页，回退排行榜 |

### 去重、重试与快照分享权限

- 推送内容包含总 Tokens、不含缓存读、缓存命中率、计费开销、会话数、来源占比、Top 模型及日报快照链接；手动测试推送会显式标注为预览。
- 定时发送按「订阅 × 报告日期 × 时间槽」幂等去重，失败最多重试 3 次；Cron 时间以 UTC 触发，用户推送时间按各自订阅时区实时换算。
- 日报历史仅保存聚合快照，不存原始明细。用户可在 `/settings/notifications` 一键关闭全局匿名访问或撤销单条分享链接；匿名访问 `/reports/daily/:id` 需同时满足全局开启、链接未撤销且在保留窗口内（默认 30 天，由 `TOKENBOARD_DAILY_REPORT_HISTORY_DAYS` 控制）。

---

## 本机采集机制与隐私护栏

### 隐私与安全护栏

- **严格零正文上传**：所有本地读取器仅提取 `token`、`model`、`timestamp`、去重哈希与会话数；绝不读取或上传任何对话正文、Prompt/Completion、工具参数、本地路径、邮箱或明文上传 Token。
- **最小读取面**：OpenCode 通过只读方式打开 SQLite 并在 SQL 内部使用 `json_extract` 投影字段，完整消息 blob 从不进入采集器进程；SQLite 优先使用 Node 内置 `node:sqlite`，缺失时回退 `sqlite3`（可用 `TOKENBOARD_SQLITE_BIN` 显式指定）。目录扫描严格限制深度、不跟随符号链接并跳过超限文件，但「撞上上限」与「列举被拒」在各处的处置并不一致，别把它读成只有 DeepSeek Harness 是例外：DeepSeek Harness 的压缩日志超限、目录扫描被深度/条目上限截断、以及列不出来的会话目录都会让该来源失败（不静默丢数据），普通日志流式读取、不设大小上限；Antigravity 三端（CLI / GUI / IDE）同样把目录列举超过条目上限和被系统拒绝的列举当硬失败——该路径连「目录不存在」也先转成 error，再由 `--source all` 认成未安装跳过；其余有界扫描按「上限」与「被拒」分得很开：`sessionwalk`（Claude Code / Codex 的钩子增量）与 openclaw 自有的 walk 撞上深度或条目上限只剪掉那段子树并播 `Partial …` 行，可被系统拒绝的那次列举仍会让这一轮该源失败；工具族共用的 `adapters/tools/discover.go` 则三条剪枝（深度、条目、被拒的列举）全部记为 gap、该轮照常交付。逐处三分清单见 `docs/specs/go-client-spec.md` §3 第 5 条。
- **子进程凭据剥离**：调用第三方工具或升级脚本前自动剔除 `TOKENBOARD_UPLOAD_TOKEN`、`TOKENBOARD_PAIRING_CODE` 等敏感环境变量；上传请求强制 HTTPS（仅 loopback 放行）且禁止自动跟随重定向。
- **敏感设备凭据保护**：`~/.tokenboard/device-link.json` 为本机敏感恢复凭据，安装流程永不打印 claim，设备重连必须显式传入 `--use-device-link`；历史无 `device_id` 的旧 Token 归入 `legacy` 设备并在汇总视图中自动去重。

### 增量同步、冷却与防抖策略

- **时间窗与分片**：定时与手动同步默认回看本地 7 天；`--since all` 触发显式全量历史回填；Hook 模式仅增量尾读 Claude Code / Codex 追加写入的 JSONL 后缀并按变更日期对账（文件截断、替换或游标缺失时自动回退全文件扫描）。
- **批大小与变更检测**：新采集器每批最多上传 200 条快照，并通过 `POST /api/v1/ingest/check` 跳过未变动记录；服务端仍向后兼容旧版 500 条批量请求并在内部自动分片落库。
- **Hook 合并与冷却**：各来源信号原子写入 `~/.tokenboard/notify.signal.d` 合并去重，与定时/手动任务共用 `sync.lock`；运行期间收到的信号在默认 15 分钟冷却后合并为单次尾随同步（`TOKENBOARD_NOTIFY_COOLDOWN_MS` 可设 `60000`–`7200000`）。距离下一次定时同步不足 30 分钟的 Hook 触发会自动跳过。
- **主机资源压力守卫**：当主机剩余内存 `< 10%`、Swap 已用 `>= 90%`、Linux I/O PSI `>= 60` 或单核负载 `> 2` 时，自动跳过本次 Hook 扫描并保留信号交由定时任务采集。负载取 1 分钟与 5 分钟均值中较小的一个，因此一次编译或安装不会把整晚的采集掐掉，持续满载仍会拦截。硬信号超标一律拦截；**探针读不出数值不等于机器健康，但也不等于机器忙**——守卫把两个问题分开答：本轮该不该因压力延后只由真实超标决定（什么都没超标就照常采集，哪怕某个探针坏了），软信号超标时能不能靠"硬信号看着没事"换取放行才要求硬证据确实读到（取不到就拒让步，跳过原因 `hard-signals-unreadable`，用来区分「机器确实忙」与「我们查不出来」）。本机确实没有这项信号不算查不出来：macOS 报 `total = 0.00M`（未配置 Swap）、Linux `SwapTotal: 0` 或内核没有 PSI、Windows 没有负载均值，都记为不适用、照常放行。macOS 的 swap 探针按 `/usr/sbin/sysctl` → `/usr/bin/sysctl` → `/sbin/sysctl` → `sysctl` 依次尝试。代价写清楚：一台探针长期失灵、又真的满载的机器，钩子仍然永远采不到（定时任务兜底），这是明确接受的遗留——未经验证就起多 GB 扫描的风险更高，且它现在可诊断：`tokenboard status` 的 `recentRuns.hardEvidenceMissing` 会点出**最近 7 天窗口内出现过失灵**的是哪几个信号（窗口并集，不是此刻状态：探针恢复后该字段仍会在窗口内继续出现，直到那次失灵滑出 7 天），`skippedReasons` 里 `hard-signals-unreadable` 单独计数；Windows 因为没有软信号，内存探针坏掉时只能靠这两个字段发现。负载属于软信号，当距上次成功采集已达陈旧度窗口时不再拦截，以免满载机器永远采不到数据；「上次成功采集」同时看 Hook 与定时任务两侧的记录，定时那一轮若把本来源记为未采完则不算（未采完=该轮 `degradedSources` 里有它；**被剪枝不算进这一条**，见下）。阈值与窗口可调：`TOKENBOARD_RESOURCE_MEMORY_FREE_MIN_PERCENT`（默认 `10`）、`TOKENBOARD_RESOURCE_SWAP_USED_MAX_PERCENT`（默认 `90`）、`TOKENBOARD_RESOURCE_IO_AVG10_MAX`（默认 `60`）、`TOKENBOARD_RESOURCE_LOAD_PER_CPU_MAX`（默认 `2`，允许小数）、`TOKENBOARD_RESOURCE_STALE_AFTER_MS`（默认 `172800000` 即 48 小时，正整数毫秒；距上次成功采集超过它，软信号不再拦截）、`TOKENBOARD_RESOURCE_WAIVER_GAP_MS`（默认 `1800000` 即 30 分钟，正整数毫秒；两次软信号放行的最小间隔），或设 `TOKENBOARD_RESOURCE_GUARD=off` 关闭整道闸。这七个（含 `TOKENBOARD_RESOURCE_GUARD`）都是**仅环境变量**，与 `notifyCooldownMs`/`notifyFailureBackoffMs` 不同，写进 `config.json` 不生效。默认间隔 30 分钟意味着最坏情况下每个陈旧窗口约 48 次多 GB 扫描/天（每 30 分钟一次），调小 `TOKENBOARD_RESOURCE_WAIVER_GAP_MS` 会等比放大。放行时刻记在状态目录的 `starvation-attempt.json`，与 `last-failure.json`（端点失败退避）分开，纯锁竞争不写后者；节流记录写不进去时**不授予让步**（跳过原因 `waiver-unavailable`），以免让步退化成每次钩子都放行。`tokenboard status` 的 `recentRuns` 在被节流时会多出 `skippedSinceLastSuccess`、`skippedSinceLastSuccessReasons`、`lastSkippedAt`、`lastSkippedReason`，放行那一轮记 `starvationWaiver`，读不到的信号记 `hardEvidenceMissing`（**最近 7 天窗口内**出现过的信号名并集，不代表此刻仍在失灵；只含信号名，不带路径或错误原文；词汇表以外的名字并入 `hardEvidenceMissingOther` 计数而不回显），这些键只在有话可说时出现。成功记录的时刻若晚于本机时钟，不会被当成「最近采过」：饥饿提示照旧给出，`lastSuccessAt` 仍原样回显那条时刻，并额外给 `lastSuccessInFuture: true` 作为机器可读标记（读的人不必自己比时钟）。探针彻底跑不起来（抛错）时守卫仍然放行，以免一台机器因为守卫本身坏掉而完全采不到。
- **定时轮次的采集完整性**：`tokenboard status` 的 `scheduledSync` 用**两列**回答「这一轮采全了吗」：`degradedSources` 是整源没采（该源本轮交付 0 行），`partialSources` 是有界扫描剪掉了条目（交付了大部分，但有一段目录树或个别读不到的日志一条没入账）——两者语义不同，永不合并。`complete` 只在**两列都为空**时为 `true`；行里两列都没有时不输出 `complete`（未知，不等于未完成）。这一判读有版本边界，而边界现在落在一个已发布的版本上：**v0.11.0 是首个会播 `Partial <source> source: scan gap (…)` 行的客户端 release**——v0.11.0 及以后，`partialSources: []` 才等于「这一轮被看着扫完且没剪枝」；v0.10.0 及更早的客户端根本不播那行，那里的空数组只说明「没人报告过剪枝」，此时 `complete: true` 不能读成「没被剪枝」（把 `[]` 与「键缺失」区分开的版本能力门仍未实现，属另一条目）。`partialSources` 的 `reason` 只取 `depth`/`entries`/`rootcut` 三个词的规范拼接（七个闭集字符串），计数 `<n>` 是**被剪枝的条目数**（一个被跳过的目录，或一个读不到的会话日志）——不是目录数，也不是丢了多少行，来源同样是 slug，客户端原文（含会话目录路径）一律不落状态文件。若客户端用了本 skill 还不认识的词或来源（新版本先行），该行不会被静默丢掉：它计入 `partialOther`（只有条数、不 echo 原文），同样把 `complete` 压成 `false` 并计入覆盖判定。三处消费方的判定是**有意不对称**的：上报与「夜采是否覆盖了这个 hook 信号」都算未采完（剪掉的子树正是要补的，判成覆盖等于永久丢数据，代价是多一次重试扫描；**若剪枝是稳态的，比如同一棵超深目录天天都在，这批重试不会把债补平**——受夜采窗口约束，最多收敛到每天约 4 次重试，这是有意接受的代价，稳态剪枝要在源头清掉那棵目录），但饥饿计时（`lastVerifiedScheduledCollectMs`）仍把这轮算成采集成功——否则天天被剪枝的机器会每个放行间隔起一次多 GB 扫描（最坏约 48 次/天），等于用扫描风暴换掉一种饿死；可见性靠上报解决，不靠放行频率解决。
- **持久故障退避与定时重试**：Hook 因不可达端点或 provider 错误失败后进入默认 10 分钟退避（`TOKENBOARD_NOTIFY_FAILURE_BACKOFF_MS` 或配置项 `notifyFailureBackoffMs`，支持 `60000`–`7200000` 或 `0` 关闭），纯锁竞争不触发退避且维持 1 分钟重试；定时任务遇锁超时最多在进程内间隔 1 分钟重试 5 次。
- **多配置路径与日志轮转**：Codex 多配置目录路径包含逗号时使用 `TOKENBOARD_CODEX_HOMES_JSON` JSON 数组替代 `CODEX_HOME`；日志文件位于 `~/.tokenboard/logs/daily-sync.{out,err}.log`，单文件上限 1 MiB、保留 7 天。

---

## 本地开发与生产部署

### 版本与结构

```text
TokenBoard/
├── apps/web/               # HonoX + Cloudflare Workers Web 看板、API、SVG 卡片与 D1 Migrations
├── packages/usage-core/    # 跨端共享的 21 来源枚举、UsageSnapshot Schema、哈希与标准化逻辑
├── clients/go/             # Go 原生客户端（21 源全进程内采集、动态定价、自更新；shadow 对拍已于 v0.7.0 删除）
├── skills/tokenboard/      # Codex / Claude Code 安装、同步、Hook 协调、压力守卫与定时任务脚本
├── scripts/                # 跨端契约与定价金样本生成脚本
└── docs/                   # 架构设计、Go 客户端规格、动态定价文档与生产演练记录
```

### 运行环境要求与本地测试

要求 Node.js **`^22.23.4 || ^24.22.1 || >=26.12.1`**；低于该范围时 setup、sync、安装与升级脚本只打印警告、不阻塞执行（这些版本缺少 CVE-2026-111497 及 TLS 主机名校验修复，sqlite/zstd 支撑的来源可能采集失败，建议尽快升级）。

```bash
# 安装依赖与本地开发
pnpm install
pnpm dev

# 全仓测试、类型检查与构建
pnpm test
pnpm typecheck
pnpm build

# 运行 Skill 协调脚本测试（Ubuntu / Windows 跨平台覆盖）
node --test skills/tokenboard/scripts/*.test.mjs

# 运行 Go 客户端全量竞态测试
cd clients/go && go test ./... -race
```

### 生产部署（Cloudflare Workers + D1）

复制模板 `apps/web/wrangler.production.example.jsonc` 为本地忽略文件 `apps/web/wrangler.production.jsonc`，填写自定义域名路由、规范 `BETTER_AUTH_URL` 与 D1 数据库 UUID 后，使用仓库内置的守卫脚本手动发布：

```bash
pnpm run deploy
# 或直接指定 Web workspace：
pnpm --filter @tokenboard/web run deploy
```

> **注意**：必须执行 `pnpm run deploy`（直接写 `pnpm deploy` 会被 pnpm 内置命令拦截）。当存在未应用的 D1 migration 时，**严禁直接运行裸 `wrangler deploy`**。chaosyn 生产由 Cloudflare Workers Builds 在 master 合并提交上自动部署，不经过 `deploy.mjs` 的 migration 与校验序列；因此带 schema 变更的合并必须先按 expand-contract 把向后兼容的 migration 应用到库上再合并（旧代码必须能跑在新 schema 上）。`pnpm run deploy` 的严格顺序（配置校验 → 构建 → 执行远端 D1 Migration → 校验关键表结构 → 发布 Worker）继续用于需要手动控制的发布（如私人 Cloudflare 测试目标）。

#### 必需的 Worker Secrets

| Secret | 用途 |
| --- | --- |
| `BETTER_AUTH_SECRET` | Better Auth 会话签名密钥 |
| `GITHUB_CLIENT_ID` | GitHub OAuth 应用 Client ID |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth 应用 Client Secret |
| `WEBHOOK_ENCRYPTION_KEY` | 32 字节 Base64 Webhook URL 加密密钥 |

#### 手动部署环境变量

| 变量 | 用途 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账号 ID |
| `CLOUDFLARE_API_TOKEN` | 具备 D1 编辑与 Worker 发布权限的 API Token |
| `D1_DATABASE_ID` | 生产环境 D1 数据库 UUID |

#### 部署配置变量（`wrangler.production.jsonc`）

| 变量 | 默认值 | 说明 |
| --- | ---: | --- |
| `TOKENBOARD_WORKER_ROUTE` | 必填 | 生产自定义域名主机名 |
| `BETTER_AUTH_URL` | 必填 | 规范 `https://...` 站点源地址 |
| `TOKENBOARD_COLLECTOR_REPO_URL` | 必填 | 必须是项目默认仓库 `https://github.com/evepupil/TokenBoard.git`（可省略 `.git` 或带尾斜杠）。部署校验会拒绝 fork / 镜像地址 |
| `TOKENBOARD_COLLECTOR_REF` | 必填 | 必须是项目默认分支 `master` 或 `main`。部署校验会拒绝固定分支或 tag |
| `TOKENBOARD_DAILY_REPORT_HISTORY_DAYS` | `30` | 日报快照保留天数（`1`–`31`） |
| `TOKENBOARD_WEBHOOK_LOG_RETENTION_DAYS` | `90` | Webhook 投递日志保留天数（`1`–`365`） |
| `TOKENBOARD_WEBHOOK_CRON_BATCH_SIZE` | `5` | 每次 Cron 最多投递条数（`1`–`50`） |
| `TOKENBOARD_USAGE_SUMMARY_BACKFILL_LIMIT` | `50` | 每次 Cron 最多回填的 summary key 数（`1`–`500`） |
| `TOKENBOARD_USAGE_SUMMARY_STRICT` | `false` | 仅在历史 summary 回填完成后设为 `true`。chaosyn 生产已于 2026-12-05 在 `wrangler.jsonc` 置 `true`；本地 `pnpm preview` 读同一配置会跟随，需要旧读法时用 `.dev.vars` 覆盖为 `false` |
| `TOKENBOARD_MODEL_PRICING_SYNC_ENABLED` | `true` | 是否启用每日 `models.dev` 定价同步至 D1 |
| `TOKENBOARD_MODEL_PRICING_SYNC_INTERVAL_HOURS` | `24` | 定时定价同步间隔小时数（`1`–`168`） |
| `TOKENBOARD_MODEL_PRICING_SOURCE_URL` | `https://models.dev/api.json` | 模型定价目录源地址，详见 [动态模型定价说明](docs/model-pricing.md) |

生产配置校验同时要求：`workers_dev: false`、HTTPS 协议的 `BETTER_AUTH_URL`、合法生产路由与 D1 UUID、`TOKENBOARD_COLLECTOR_REPO_URL` / `TOKENBOARD_COLLECTOR_REF` 必须是项目默认仓库与默认分支（v0.6.0 起 git 模式客户端已退役，安装页无法表达 fork 源或固定分支）。fork 部署保留这两个默认值；安装页不会生成自定义 feed 参数，需要从自家 release 安装二进制时，手动在 `setup.mjs` / `install-collector.mjs` 命令上追加 `--release-repo` / `--release-base-url`。其余校验包括 `*/15 * * * *` 通知 Cron 触发器以及合法数值范围的保留/批处理参数。如遇未先执行 D1 migration 就误发布导致的故障，请参照 [生产恢复演练手册](docs/reviews/UPSTREAM-PRODUCTION-RECOVERY-2026-07-16.md) 处置。

---

## 延伸阅读

- [动态模型定价目录与缓存机制](docs/model-pricing.md)
- [Go 客户端架构与跨端协议规格](docs/specs/go-client-spec.md)
- [设备身份配对与安全重连设计](docs/architecture/device-identity-reconnect-plan.md)
- [生产环境 D1 迁移故障恢复手册](docs/reviews/UPSTREAM-PRODUCTION-RECOVERY-2026-07-16.md)
- [仓库架构与贡献者指南 (AGENTS.md)](AGENTS.md)

## 参与贡献

欢迎通过 Issue 或 Pull Request 参与改进：

1. Fork 本仓库并创建特性分支（`git checkout -b feat/your-feature`）。
2. 提交前请确保改动范围对应的单测与类型检查全部通过（`pnpm typecheck && pnpm test`；涉及 Go 客户端请额外运行 `cd clients/go && go test ./... -race`）。
3. 在 PR 说明中附上改动范围、验证命令及界面/Webhook 实机验证截图。
