# Web 查询缓存与限流加固：审查台账（2026-12-03）

分支 `perf/web-query-cache`（基于 `fix/upgrade-chain-hardening` 的 `e4e3393b`）。本文记录
Web 侧往返优化、八轮多路审查的确认项与修复、有意接受的边界，以及部署与三平台联调口径。

## 1. 改动范围

- 每页串行 D1 往返收敛：auth 边界单次读 profile（`requireUserWithProfile`），详情/CSV/
  install/notifications 复用该行；公开卡片 miss 复用入口已读的 profile 行；首页样例卡懒构建。
- 缓存：排行榜 30 秒 Worker Cache（键含 viewer 哈希，命中仍计费）；公开 pricing 命中
  Worker Cache 时不触达 D1、不计费；公开卡片缓存键含 profile/summary 时间戳，撤权即换键。
- 限流：`lib/rate-limit.ts` 由「先 SELECT 再 UPSERT」改为**单条**带 `WHERE count < max` 守卫的
  upsert（拒绝零写，拒绝者仅多一次 `SELECT reset_at` 取准确 `Retry-After`）；Better Auth 登录
  限流存储复用同一 SQL 片段。
- 版本面：`serverVersion` 0.1.3，README Server 徽章同步（`version.test.ts` 钉住）。

## 2. 八轮审查的确认项与修复

每轮为 3 路只读 agent（分面/回归/对抗）+ codex 只读评审；确认项修复后复评。

| 轮次 | 确认项（摘要） | 修复 |
| --- | --- | --- |
| 1–2 | 限流窗口时间戳形状不精确；坏值可能锁键到每日 prune | GLOB/正则锚定 `.mmmZ`，补 `julianday IS NULL` 修复分支 |
| 3 | service 层 slug 守卫无测试；auth 限流存储与 lib 规则不一致 | 补用例；`windowExpiredSql` 导出并复用 |
| 4 | hour-24 时间戳会被 SQLite 折算为次日并锁键；auth 修复断言只钉 `count` 分支 | 时钟位收紧到 `(?:[01]\d\|2[0-3])`；断言落库 `reset_at` |
| 5 | NUL 截断、BLOB 存储类绕过形状；20–23 点分支无覆盖 | `typeof <> 'text'`、BLOB 字节长度、晚间活窗口用例 |
| 6 | Feb 30/Apr 31 被两侧解析器同归一化为未来窗口 | `strftime` 回显 + `toISOString` 往返比较 |
| 7 | **P0**：D1 的 LIKE/GLOB 模式串 50 字节上限（node:sqlite 不强制），旧 91 字节模式会让所有冲突路径 upsert 在生产 500 | 拆成 `substr` 短模式（43/20/17/28 字节），加模式长度闸门与部署 SQL 扫描 |
| 8 | 闸门对小写/绑定式/拼接写法漏检；截断测试只设上限 | 关键字计数 + 禁止 `||`；钉住 39/40/41 字节与 CJK 切点 |

补充：`apps/web/app/features/usage/service.ts` 的详情搜索按 UTF-8 字节截断到 40（D1 LIKE
模式上限的同类修复，基座既有问题）；`skills/tokenboard/scripts/sync-runner.test.mjs` 的
状态目录期望改为平台 `path.normalize`（Windows 上 `/state` 实际是 `\state`）。

## 3. 有意接受的边界

- `pruneExpiredRateLimits` 只按 `julianday` 清理：可解析为未来的损坏行驻留到下次被消费修复；
  加 `NOT GLOB` 会破坏 0033 表达式索引计划。
- `count` 列被带外写成 TEXT：探针放行、守卫 fail-closed 拒绝，窗口到期即修复，无预算绕过。
- 时钟或窗口终点跨出 0000–9999：写入 27 字节值，限流每请求重置（坏时钟，不可达）。
- 详情搜索超长时截为 40 字节前缀匹配（返回超集）；`instr()` 可取消限制但改变搜索语义。
- 排行榜 30 秒缓存同时是撤权窗口；公开卡片 `cache.match` 异常会 500（基线结构）。
- 排行榜缓存键使用合成主机名（`https://cache.tokenboard.internal/...`），Cloudflare 文档未
  禁止跨主机 key，但生产命中率需在真实流量下观测。

## 4. 验证口径

- Web：`vitest run`（139 文件 / 1244 用例）、`tsc --noEmit`、Prettier、`pnpm build` 全绿。
- SQLite/D1 语义：守卫 SQL 在 node:sqlite 与 Miniflare 本地 D1（`wrangler d1 execute <db>
  --local --persist-to /tmp/<dir> --file <sql>`）上逐存储类核对；D1 的 50 字节模式上限用
  50/51 字节边界实测。变异验证覆盖每个形状分支与测试闸门（去分支即红）。
- 三平台：macOS / Ubuntu 172.16.81.190 / Windows 172.16.84.251，`go test ./...` 各 44 包全绿；
  skill 套件 macOS/Linux 1082、Windows 1071 + 11 项 POSIX 跳过；三端访问部署实例 health 200。
- 部署：私人 CF（`tokenboard-independent`，配置文件解析见 AGENTS.md）升级到 HEAD，deploy
  全流程通过；冒烟含健康检查、公开页面、公开 pricing 的冲突路径（真实 D1 计数累加）。

## 5. 后续

- 生产（chaosyn）部署需单独授权，部署后按 AGENTS.md 的冒烟清单验证限流 429/计数、排行榜
  缓存命中与公开卡片撤权。
- 合并顺序：`fix/upgrade-chain-hardening` 先入 master，`perf/web-query-cache` 在其上。
