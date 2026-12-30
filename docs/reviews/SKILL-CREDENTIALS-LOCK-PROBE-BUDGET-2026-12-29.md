# Skill 凭据锁探针预算修复 — 评审记录与登记的后续项（2026-12-29）

被评稿：分支 `fix/credentials-lock-liveness`，提交 `0ecce9fe`、`df3f574f`（第一轮）与
`c9cf897b`、`873b816c`（第二轮），基线 `b0827e73`（master）。
评审材料、diff 包与席位报告原文在 plan workspace `.superpowers/sdd/2026-12-29-catalogue-and-lock/`
（git-ignored，不落仓库）；本文件是结论与登记项。

## 修的是什么

生产机器上 `credentials-lock.test.mjs` 的 pid 复用用例在高负载 Windows runner 上随机报
`Timed out waiting for TokenBoard credentials lock`。根因两条，缺一不可：

1. 恢复路径对**自己那次** pid 又重探一次启动身份——身份在等待时钟开始之前就算好并写进了自己的记录，
   重探纯属多余，而 Windows 上它是 PowerShell 启动。
2. 等待预算 `lockWaitTimeoutMs = 2_000` 恰好等于身份探针超时 `processIdentityTimeoutMs = 2_000`，
   所以一次慢探针就能吃光整个预算，`while (Date.now() < deadline)` 在迭代**开头**判定 → 零重试。

修复：照 `coordinator-lock.mjs:407-411` 已有的同 pid 短路补上 `startIdentityForPid`，
并把预算抬到 6 秒，用导出的常量把算式钉成契约。运行语义（互斥方向、记录格式、文件名）未变。

## 席位结论

| 席位 | 视角 | 结论 |
| --- | --- | --- |
| B1（Claude） | 互斥组合穷举、重入、缓存来源、算式、测试可红性、注入缝 | P0 0 / P1 0 / P2 1 / P3 3 |
| B2（Claude） | 三平台探针耗时、根因 vs 现象、文字声称有没有证据 | P0 0 / P1 0 / P2 0 / P3 6 |
| B3（Codex） | 原定的机制席 | **被渠道中断，无最终报告，不计入清零依据**（见下） |
| B4（Claude，替补） | 崩溃残留、租约归属、对抗输入、三套锁一致性、回滚树兼容、CI 预算 | P0 0 / P1 0 / P2 2 / P3 3 |

B1 与 B4 报的那条 P2（预算注释少算一次身份探针、契约漏了 `tasklistTimeoutMs`）由第二轮
`c9cf897b` / `873b816c` 修掉：注释改为如实描述「自 pid 冷缓存一轮最多两次身份探针 + 一次存活探针」，
契约补成两条可各自独立变红的断言。控制者机械核验第二轮的 `.mjs` 非注释增删行只含三类改动
（`export` 关键字、测试签名 `(t)` / `t.skip(...)`、新断言）。

换人记录：B3 席 `codex exec --sandbox read-only`（codex-cli 0.180.0）跑 47 分钟、15 次连接重连、
stdout 始终 0 字节，中止时转录末尾为 `turn interrupted` / `tokens used 569,648`，无报告产出。
按 AGENTS 第 13 节，被渠道中断的那一轮不算完成，故补派 B4（Claude）承担该席。

## 验证口径

- 定向 `node --test skills/tokenboard/scripts/credentials-lock.test.mjs` → 6/6，exit 0
- 全量 skill 套件在三个环境复跑：本机 macOS 1205/1205；整仓副本在真机 Windows
  （win11-dev，node v24.24.0）→ exit 0、1205 tests / 1194 pass / 0 fail / 11 skipped；
  第一趟搬运只带 `skills/tokenboard` 时红的 5 条是搬运缺仓库根文件所致，与代码无关
- 四个新用例在真 Windows 的实测耗时本身就是证据：无探针恢复 292ms、一次不确定探针后可重试 2170ms
  （确实烧完一次探针仍赶得上第二次）、外生活锁保持互斥 6025ms（吃满预算）、预算契约 0.5ms
- 故障注入矩阵（B1 留档）：去短路 → 恢复用例红；预算改回 2000 → 重试用例与契约同时红；
  fail-open（unknown 当 dead）→ 互斥用例 33ms 内红并抢锁，证明「未知必须保留锁」这条方向被钉住

## 登记的后续项（本 PR 不做，按历史问题另开）

以下四条均为**本 diff 未引入**的先存状况，逐条给依据与判据，交给维护者排期。
指向 `credentials-lock.mjs` 的位置一律用符号锚点（函数名 + 语句原文）而不是数字行号——
本分支三轮改动已证明数字行号会随注释增删漂移；其余文件的数字行号按本文件提交时点标注，
那些文件本分支未改动。

1. **`.pending-*` / `.stale-*` 崩溃残体无人回收。** `credentials-lock.mjs` 里
   `acquireCredentialsLock` 的 `const pendingPath = \`${lockPath}.pending-…\`` 与
   `removeCredentialsLock` 的 `const quarantinePath = \`${lockPath}.stale-…\`` 生成这两类文件；
   全仓检索 `pending-` / `.stale` 在 `uninstall.mjs`、`status.mjs`、`sync.mjs`、`coordinator.mjs`
   零命中，也没有测试断言它们会被清掉。B4 实测确认残体**不阻塞**后续 acquire（锁位正常），
   属累积性状态目录卫生问题。建议：acquire 成功后 best-effort 清扫本 pid 名下的旧 `.pending-<selfpid>-*`。
2. **凭据锁路径不在拒链守卫的覆盖面内。** skill 侧真正的 lstat 拒链是 `state-dir.mjs` 的
   `assertStateDirNotSymlink`，全仓只有 `client-binary.mjs:702`、`:704` 调用（即项目约定里
   「先于 sync 守卫写 `self-update.lock` 的入口」）；`config.mjs:53` 的 `cleanStateDirPath`
   **只做路径清洗、不拒链**，而 `resolveStateDir` 的默认分支直接返回 `join(homedir(), '.tokenboard')`
   （`credentials-lock.mjs` 里 `withCredentialsLock` 开头那句 `mkdirSync(root, …)` 之前也没有链接检查）。
   所以这不是违反既有不变量——既有不变量的承诺范围本来就只写到那一个入口。是否把拒链扩到
   凭据锁（前提已是攻击者能写用户 0700 状态目录）由维护者定；Windows junction 在 mjs 侧无等价检查
   （Go 侧 `EnsurePrivateDir` 用 FileAttributes 拒），同一修复面。
3. **锁路径被替换成目录时抛裸 `ERR_FS_EISDIR` 并永久残留隔离目录。**
   `credentials-lock.mjs` 里 `removeCredentialsLock` 与 `restoreCredentialsLock` 末尾各一处
   `rmSync(quarantinePath, { force: true })` 只吞 ENOENT。
   coordinator 侧有显式 directory fence 可对照。
4. **「6 秒」是循环判定预算，不是用户可感上限。** `credentials-lock.mjs` 里
   `acquireCredentialsLock` 的 `while (Date.now() < deadline)` 只在迭代开头检查，在途探针不会被打断，
   开时钟前那次身份探针本就不计预算；B4 实测等待 6617ms、理论上界约 10 秒。基线同形（2s + 4s），
   本次只是绝对值放大。第二轮的注释与 CHANGELOG 已按「约 6 秒、可超出」措辞处理。

另有两条本 diff 相关的**已裁定不做**项：自 pid 冷缓存的重复 spawn（要重设注入缝才能测）、
以及把瞬时存活探针挪到身份探针之前（最常见的「持有者已退出」因此可降到 ~0ms，需新用例）。

## 补充实测：旧预算在并发写者下会真的丢请求（2026-12-30，控制者执行）

评审时「真机上表现为设备配对、token 轮换与写配置失败」被指出是调用链推演而非观察，
本轮补一个可复现的行为测量，把「2 秒预算容不下几个排队写者」这件事变成可核对的数：

harness 用**两棵树各自的 `credentials-lock.mjs`**（只换实现，不换测量方式）起 10 个并发子进程，
每个进入 `withCredentialsLock` 后持锁固定时长，统计被「Timed out waiting for TokenBoard
credentials lock」判掉的个数。

| 树 | `lockWaitTimeoutMs` | 持锁 300ms | 持锁 600ms |
| --- | --- | --- | --- |
| `b0827e73`（修复前） | 2000 | 6 成功 / **4 超时** | 4 成功 / **6 超时** |
| `b5ea0587`（本分支） | 6000 | **10 成功 / 0 超时** | **10 成功 / 0 超时** |

算术自洽：10 个排队写者串行需要 `10 × 300ms = 3s`，已超出 2 秒预算，尾部 4 个必然被丢；
持锁 600ms 时需要 6 秒，丢 6 个。6 秒预算在两种时段下全部吸收。

**边界要说清**：这是人为加重的并发（真实凭据写入是毫秒级），所以它证明的是
**旧预算只有大约 6 个排队写者的余量**、几乎没有安全边距，而不是现网超时率；
也不是同一 pid 短路在起作用（这里每个写者是独立进程，短路不参与）——
两条修因中承载本结果的是预算那一半，与前面「只去重探不够」的判定一致。
结论影响面：`CHANGELOG.md` 里「可表现为设备配对、token 轮换与写配置失败」一句
从此有了机制级实测支撑（仍无该三症状的生产事件日志，故措辞保持「可表现为」）。
