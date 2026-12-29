# DeepSeek Harness 费用计价改造设计

日期：2026-12-26 · 状态：**已实现**（PR-1 #102、PR-2 #103 + v0.10.0、PR-1b（`serverVersion` 0.6.2）的存量
标记回填已落地；设计仍按第 1–17 轮评审修订，第 10、12、13、14、15、16 轮为确认轮，第 17 轮为两席各自的 delta
自查，落地之后对契约句的订正单独记在附录「修订记录」）。
「已实现」的口径与 `docs/specs/README.md` 设计记录行同源：设计稿已签字开工，PR-1 与 PR-2 的改动面都已合 master 并各自上线（PR-1 随 `serverVersion` 0.6.0 部署、PR-2 随 v0.10.0 发布），
剩余未收口项与未落地范围一律现跑，本头不写数量 —— 取法是三条命令：`git log --oneline master..HEAD`
取未合入的改动，§6 的「文案全文反查」门禁取文案落点，附录「轮次台账」取每轮判定。
（第 17 轮 B-M1：上一版这里写「也不指向文中某个位置」，可同一句就点名了 §6 与附录 —— 又是一条穷举句打脸
自己的例子；这三处是**取法**的落点，不是被引用的状态值。）
第 15 轮两席打到旧句「只有可观测面一处」（该轮一条 P2 其实就在 §1，A1-P2-2 / B-F9）；第 16 轮两席又打到
我替换上来的「以台账最后一行为准」—— 台账末行是「A2 未跑」行，不含任何未清项，而且本文的标题是
「附录：评审轮次记录 / 轮次台账」，根本没有叫「评审轮次台账」的节（A1-P2-1 / B-N1）。
判定记录要按席位算：第 6 轮三席判「可进开发，但先清 §6/§2 对撞与可观测面」、
第 7 轮两席判「改完那两处即可进开发」（都是**附条件**），第 8 轮两席判「无 P0/P1/P2，同意进入开发」；
第 9 轮两席**不一致** —— B 席判「无 P0/P1/P2，可进开发」（4 条 P3），A1 判「有 P2 一条」：
停滞信号的成因被我写成「报错被 `Promise.allSettled` 吞掉」，而 `server.ts:276-284` 对每条 rejection
都先打错误行再抛，抛错这条路并不静默。第 10 轮两席又**同时打到我的修正本身**（B 席 P2：一页一行
且要求写前发，与 `cursorAdvanced` 语义互斥，判据永不触发；A1 P2：只写一维会漏掉「命中键却零标记」
那种真正的静默）—— 两处已落文成每页写前/写后两行 + 二维判据，第 11 轮只做该 bullet 的收口确认。
第 11 轮两席一致签「可进开发」（A1 P3 5、B P3 3，全部落文进 `435db83c`）。第 12 轮是确认轮：B 席
P3 2（落 `89566fe8`）、A1 席 **P2 1 / P3 5** —— 那条 P2 出自我按 B 席可选强化写下的 `updated_at`
复核指引，方向与 `daily-self-heal.ts:34-46` 相反（游标四列与 `updated_at` 由同一条 UPSERT 写，
在前进既可能是空转推进也可能是反复重做同一页，据此关告警会把真停滞判成非停滞），连同五条 P3
在本批落文。该轮 B 席直接签「可进开发」（只挂 P3 2），A1 席判「清掉 P2-1 与五条 P3 即可签」——
**两席的判定不一样，别写成「都签了」**（第 13 轮 B 席指出我这句把它的无条件签收窄成了条件式）。
第 13 轮（确认轮）：A1 判 **P1 1 / P2 2 / P3 7 并暂不签**，B 判 **P3 6 并签**。A1 的 P1 与 B 的 P3-1 是同一处
—— 我第 12 轮给 B-P3-1 加的「空 tick 不发页行」与上一版留在后面的「空页也要发两行」直接相反，本轮并成
一条按『这一 tick 有没有活』定发行数、按 `phase` 定那一行名字的口径（第 16 轮 A1-P3-5：`git log -S` 实测
两句同在 `410dc467` 进入本文，也就是这句从写下起就把 §2 的口径复述反了，本批改 §2 时漏扫了这里）；两条 P2 是引用指向不实（我写了 DSH 路径里不存在的 `provider.go` 区间与
本文没有的「§3.3」）与 §1 全将来时（PR-1 的前两条半其实已落分支）。B 另有两条 A1 没抓到：
偶数下标规则没圈定 `dsh-usage` 阶段（report 阶段每键只有一条 UPDATE，照字面会少算一半）、
`sweep-complete` / `no-work` 两个名字没分工。以上连同台账的两处事实错（我把第 12 轮基线 hash 的尾巴写成
一串不存在的字符、把比较基线记成 `0bb8f215`）全在本轮落文。
第 14 轮 A1 又把我这条偶数下标规则**推翻**了（P1-2）：回填只对**已有摘要行**的键调 refresh，
页内语句条数本就不相等，奇偶取样在第一个缺行键之后整体错位 —— 会把某条 refresh 计入、同时漏掉它后面那条真
UPDATE，而缺摘要行的键恰恰是存量回填最典型的形状。改成构造时登记 `updateIndexes` 下标集合，
并给 §6(viii) 补一条混合页用例守它。**教训不只是这条规则错，而是「按席位记谁对谁错」不够：
落文的每一条规则本身都要能被下一轮推翻，尤其是我拿别人的修法当答案的时候。**
同一轮 A1 还判我 P1-1：我第 13 轮新加的 §1「当前落地状态」块，写的「四处硬编码文案仍未动」在
`1a42e757` 之后已经反了 —— 一个会过期的状态块比没有更坏，照它去补做会把派生句改回硬编码；
而我在同一段刚立了「不写裸行号」的规矩，本批却又写了三个错的内部锚。§1 状态块现改为只记
「哪个提交做了什么」这种不会失效的事实，剩余项一律靠 §6 的反查门禁现跑。
**PR-1 / PR-2 的改动面（§1、§3、§4、§5）第 8 轮起两席均已签**。
第 7–13 轮只有两席（A2 未跑，不是中断：我按「改动面已缩到少数落点、两席足够」逐轮收窄，这条缺席理由按
**全局** AGENTS.md §13 写在这里并落进台账，不能记成三席一致）；**第 14 轮只有 A1 一席**（B 未派 + A2 未跑，
少的那席是 B 而不是只有 A2，属控制者的记录事故，见下一句）。
第 14 轮的单席是**控制者的记录事故**、不是收窄决定：任务书与进度都写了「A1 + B 两席」，
实际从未给 B 席发过该轮任务书（`round14-B.md` 不存在）。因此第 14 轮那批落文当时没有独立复评，
改由第 15 轮两席合并确认第 13、14 两批。台账里那几行是这份席位记录在仓库内唯一的可复查副本。
第 3 轮的裁定是**缩范围**：存量标记回填从 PR-1 拆出成独立 PR-1b，排在 v0.10.0 发版之后（理由见 §2 首段与 §附录）。
需求来源：用户指令「deepseek harness 的价格不能再说不可用了，不管你用什么手段，注意要适配最新版本的情况」。
本指令覆盖仓库既有口径「Grok Build 和 DSH 不提供费用，costUsd 只能置 0」（用户当次指令优先于项目约定）。

## 问题

TokenBoard 把 `deepseek-harness`（DSH）列为费用不可用来源：采集端恒传 `costUsd: 0`，服务端 ingest 对该来源
`costUsd > 0` fail-closed（`contract.go:534`、`schema.ts:157-164`；行号以符号为准 —— PR-1 的
  `72ae02c7` / `2353fafa` 提交后两侧都各删了一行，本文引用已跟着挪过），Web/日报/排行榜/CSV/公开卡片统一显示
「DeepSeek Harness 费用不可用」。用户要求 DSH 的费用变成可用且准确。

## 调研结论（2026-12-26 实证）

1. **DSH 自报成本不存在。** npm `latest = 0.3.0-rc.5`、`alpha = 0.4.0-alpha.2`（实调 registry dist-tags）的官方
   持久化 schema 中 usage 类型只有 `inputTokens`（必填）、`outputTokens`（必填）、`cacheReadTokens`、
   `cacheWriteTokens`、`reasoningTokens`、`totalTokens`，**没有标识符形态的 cost/price/billing/quota 字段**；
   两包 `src/`、`lib/` 对 `cost` 零命中。文档散文里仍有 cost 字样（如 `docs/subsystems/token-meter.md`），
   但同文件自述 "a user-facing reference, not a billing or gating input"，属 token 计量口径而非成本字段。
   可复现证据（本机解包，`jq '.nodes|length'` 与 `shasum -a 256 docs/persistence-schema.json`）：
   `0.3.0-rc.5` = 690 节点，`4aac71549162cf0370ade1d3cdb1ae47e6fb8ef08b0a27265b4c4f3d72379981`；
   `0.4.0-alpha.2` = 695 节点，`e943f6446eeb5adb0bc941c0e11b856bf5297741a5db3de7fab3467cb7f285a6`。
   两版 `types` 中 `packages/core/session/src/types.ts#SessionHeader` 的 digest 相同：
   `41f2693ae216fdad8259fc0752d88d462a2d2de6f445fcf3694f6f8596d9b2c3`。自报路线被上游数据源本身堵死。
2. **最新版本已被现客户端支持。** 两版会话日志格式未变（上面 digest 相同）；本机实测写
   `~/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd`（2095 个文件），Go provider 的
   `maxSessionFormatVersion = 4`（`deepseekharness.go:47`）覆盖之，高于 4 继续 fail-closed。
3. **token 桶互斥语义是分档计价的前提。** 官方 `docs/subsystems/llm-streaming.md` 在 `:344` 的散文段
   与 `:350-353` 的代码块注释里各写了一次同一件事（alpha 版在 `:353` 与 `:359`）：counts are DISJOINT，`inputTokens` 只含未缓存输入，缓存读写单列，
   上游已把 DeepSeek `prompt_tokens` 里的缓存命中减出；`reasoningTokens` 已含在 `outputTokens` 内
   （provider 注释 `deepseekharness.go:576-577` 同口径）。本机 25 个 session 的 usage 对象求和佐证：
   input 约 20.4 亿、cache_read 约 25.1 亿、output 约 682 万、cache_write 为 0、reasoning 为 0
   （13106 个 usage 对象里 12490 个带 `cacheReadTokens` 键，0 个带 `cacheWriteTokens` 键）。
   这条语义必须写死：`cache_read` 目录价 0.01/百万、`input` 0.31/百万，把缓存读当输入计会把成本放大约 30 倍。
4. **当前模型名有牌价，但不是单一名字。** 本机日志以 `deepseek-v4.1-flash` 为主（60 个会话抽样：77984 次），
   另见 `gpt-5.6-luna` 等网关模型 7 次，故「目录 miss + unpriced 兜底」是常态路径而非理论路径。两个键在
   嵌入式目录都有精确条目（`internal/nativepricing/data/models-dev-pricing.json`，
   `deepseek-v4.1-flash` = `input 0.31 / output 1.23 / cache_read 0.01`，无 `cache_write`）；线上 models.dev
   的当前条目本轮未联网核，记为未覆盖。快照里的模型名经 `sessionusage.BoundedModel` 做 UTF-16 截断
   （`sessionusage.go:306-316`），截断可能把有价名变成 miss。
5. **进程内目录计价的先例现成，但成本要经过 `sessionusage` 折叠层。** `LoadEmbeddedCorpus()` +
   `WithCatalogueOverrides()` + `Cost()` 的组合见 `providers/codex/native.go:221-230`、
   `providers/ccusagetool/native.go:333-341`、`cli.go:1377-1381`、`providers/claudecode/routing.go:288-292`
   与两个 adapter（`adapters/claude/cost.go:52-56`、`adapters/codex/aggregate.go:381`）——
   非测试的 `LoadEmbeddedCorpus()` 调用点共 6 处（上轮 A1-P3-4 指出少列两处，已补；第 5 轮 A2 自行枚举复核为 6 处）。
   `claudecode/native.go:200/224` 只做 `Prepare` + `ResolveScope`，目录计价走 adapter。
   DSH 与 Pi/Grok Build 共用 `sessionusage.Aggregate` 折叠 `(usage_date, model)`，该层当前
   **既不承载 unpriced 标记、也会在 `costAvailable=false` 时丢弃成本**（见改动面 §3）。
   DSH 不走 `sessioncursor`（全包无引用），本次不涉及 cursor 往返。
6. **每轮 sync 多一次 Prepare 的代价可接受。** 现有三个 provider 各自 `pricing.Prepare`
   （`claudecode/native.go:200`、`codex/provider.go:98`、`ccusagetool/ccusagetool.go:79`），DSH 是第四个。
   本机 sync 日志显示 `using cached catalogue (9909 models)`：命中 `StateDir` 缓存时不发网络请求，
   失败另有 `catalogue.go` 的退避标记。Prepare 失败按 fail-closed 让该来源失败。

## 目标

- 新采集的 DSH 行按动态定价目录逐事件计算 `costUsd`；目录 miss 的行落 `unpriced: true` 下界。
- 服务端与 Web 不再把 DSH 列为费用不可用来源；展示消费方由 `costUnavailableSources` 常量派生。
- **存量** DSH 行（历史上由采集端无条件写 0）与引用它们的历史日报标成 `unpriced`，让界面显示
  「未定价/下界」而不是伪造的精确 `$0.00`。这一条排在 v0.10.0 发版之后单独落地（PR-1b），
  不与前两条捆在同一个 PR 里，理由见 §2 首段。
- 适配最新 dsh（0.3.0-rc.5 与 0.4.0-alpha.2 均已核实）；未来格式 >4 仍 fail-closed。

## 非目标

- Grok Build 维持费用不可用（本次只处理用户点名的 DSH）。
- 不做服务端按当前目录批量重算历史 `costUsd`（既有原则「动态定价只作用于新采集」）。
- 不改 12 个 ccusage 工具来源与 OpenCode/Pi 的自报费用口径。
- 不为 DSH 在 upsert 里开服务端特例分支（会硬编码来源列表，违反派生原则）。

## 方案对比

- **A（选定）：采集端逐事件目录计价 + `unpriced` 兜底，历史标记另走 cron 通道有界回填（独立 PR-1b）。** 计费面仍在采集端，
  与 `snapshotHash`、upsert、`/check` 的全部既有假设一致；miss 行不猜价；历史行只改「是否完整」这个标记。
- B（否决）：服务端在**读**侧按 token 桶现算成本。会造成第二个计价面：报表生成时刻的牌价与采集时刻不一致
  （历史日报随目录漂移），leaderboards/CSV/卡片/通知的 SQL 要再长一套计价分支，且与其余来源
  「客户端定价上报」的架构相悖。
- B2（否决，第 1 轮评审要求补的比较项）：服务端在 **ingest 时**按当前目录计价后落盘。避免读侧漂移，
  但仍有三处硬伤：`snapshotHash` 由客户端按自己的 `costUsd` 计算，服务端改值会让行值与自身哈希不一致
  （`/check` 只比哈希，`service.ts:35-42`，此后永不修复）；ingest 是 D1 写热路径，把 9909 条目录的
  解析放进 Worker CPU 预算；目录同步延迟会直接改变同一份上报的入账金额。
- B4（第 5 轮 A2-P2-3 要求补的比较项，**否决**）：PR-1 只放开 ingest 入账，把「费用不可用」标注留到
  PR-1b 之后再撤，从而消除中间态的显示退步。这条路不是没想过，而是**做不到**：只要 DSH 还在
  `costUnavailableSources` 里，`contract.go:534` 与 `schema.ts:157-164` 会继续对 `costUsd > 0` 的上传
  fail-closed —— v0.10.0 客户端上报的计价行会被**拒收**，不只是少个标注；`billableCostSql`
  也会把已计价的金额重新归零。要走通它就得把一个常量拆成「入账可用性」与「展示可用性」两个集合，
  而项目不变量是「费用不可用来源统一由 `costUnavailableSources` 声明、消费方必须由它派生」
  （`AGENTS.md`），拆开后 leaderboards / CSV / 卡片 / 日报每一处都要决定跟哪个集合 —— 那正是这条
  不变量当初要防的硬编码。窗口改用**时序**压：PR-1b 与发版并行开发、发布后立即上线，
  并把 §5 第 1、3、4 步紧接排列，使「伪精确」只存在于发版到 PR-1b 之间。
- C（否决）：等 DSH 上游自报成本。两版实证零字段，被动等待不满足需求；若上游将来加了 cost，
  `nativepricing` 的 ModeAuto 本就优先采信上报成本，届时接上 `ReportedCost` 另起变更。

## 设计

### 1. 服务端先行（先宽化，PR-1）

按版本兼容规则「服务端先宽化、后收紧」，以下改动先合入 master（Workers Builds 自动部署 chaosyn），客户端后发。

> **本节当前落地状态**（第 13 轮 A1-P2-2 起写，第 14 轮 A1-P1-1 更新：上一版说「四处硬编码文案仍未动」，
> 而 `1a42e757` 已经把它们改完了 —— 一个会过期的状态块比没有更坏，照它去「补做」会把派生句改回硬编码）：
>
> - 第 1 条已落地：`72ae02c7` + `a785089a`（usage-core 常量与用例）。
> - 第 2 条已落地：`2353fafa` + `e573825c`（Go 契约层镜像与 parity）。
> - 第 3 条已落地：派生标签与测试面 `c28bb3ae`；四处硬编码文案与版本面 `1a42e757`
>   （落地页那份来源清单改成由 `costUnavailableSourceNames()` 渲染，并新增一条 route 级用例守它；
>   `README.md` 的两处、`SKILL.md` 段末一句、CHANGELOG 的 `[Unreleased]` 服务端两条、
>   `docs/specs/README.md` 的设计记录行、`version.ts` 的 `serverVersion = 0.6.0` 全在该提交里；
>   `995c08f9` 再把落地页那句定成固定的 `v0.6.0` 字面量，并补上**第二条** route 级用例（结构哨兵）——
>   本行原先只列 `1a42e757`，与下面第 3 条「两条守卫」不同源（第 16 轮 A1-P3-2）。
> - 零成本接受断言已落地：`d44a84af`（usage-core **接收侧** + Go 契约**采集侧**镜像 + Web 标注层各一支，
>   附四支故障注入的红点记录）+ 其后的修复笔（`54878c31` 纠正 Go 那支的层归属注释、并让两支原本无判别力的
>   用例可红；`24a96927` 删掉一条必过的 `not.toContain`、修好注释锚；`0d4fe76e` 把该注释的名词与量词对齐）。
>   **别把三支统称「接收侧」** —— 收紧 Go `Validate()` 是采集端行为，这正是 `54878c31` 刚改掉的那个反读法
>   （第 16 轮 A1-P3-3）。
>
> 这一段的规矩：**状态块只写「哪个提交做了什么」这种不会失效的事实，不写「还剩哪几处没改」，
> 也不写「只剩一处未收口」** —— 前者每落地一笔就错一次，本块自己那句「仍未落地的只有」在第 15 轮
> 被打回（B-F8：它正是本块立的规矩禁止的形状），文档头那句「只有可观测面一处」同批被打回（A1-P2-2）。
> 未落地范围一律现跑：`git log --oneline master..HEAD`。反查本身按 §1 第 3 条末尾那句「落地时对这类文案做一次全文反查再逐条归类」重跑，
> 门禁见 §6 的「PR-1 的验收必须包含文案全文反查」条。（本文件内部指针一律用符号名不用裸行号：每改一轮就漂一次。）

1. `packages/usage-core/src/schema.ts`：`costUnavailableSources` 移除 `'deepseek-harness'`，
   `costUnavailableMessages` 删除该条目；把该常量上方注释（`:69-74`）按原因分写两类——Antigravity 三类与
   Grok Build 是「本地记录里没有成本字段且政策禁止推算」，DSH 改后不属于任一（不再列举）。
   `schema.test.ts` 同步：dsh `costUsd > 0` 与 `unpriced: true` 合法，antigravity 三类与 grok-build 仍被拒。
2. `clients/go/internal/contract/contract.go`：`costUnavailableSources` 镜像 map 删除 dsh 条目并改写其上方
   注释（`:111-115`，`:116` 起是 `var costUnavailableSources`）；`contract_test.go` 的 `usageCoreCostUnavailableSources` 镜像同步；
   补「dsh costUsd>0 通过 Validate」用例。
3. Web 展示与文案：
   - `apps/web/app/features/usage/source-format.ts`：`costUnavailableLabels` 删除 dsh 行 ——
     **已由 `c28bb3ae` 落地**（该表现占 `:4-9`，原引的 `:9` 现在是收尾的 `}`；第 13 轮 B-P3-6：
     这条删除没有可观测红绿，理由见 §2 与本节末尾，别把它当成待改项）；
     同文件 `source-format.test.ts:79,83` 的 DSH 断言一并改。
   - 硬编码文案点名 DSH「不提供费用」的四处**已由 `1a42e757` + `995c08f9` 改写完毕**（下列位置是首过定位、
     不是待办；除落地页那处改成派生，其余三处是静态文档、不派生自常量）：
     `apps/web/app/routes/index.tsx` 的落地页成本段（首过 `:252-253`；`1a42e757` 加段后为 `:254-259`，
     `995c08f9` 删一行 import 后派生清单在 `:253`、DSH 例外句在 `:255-258` —— 「裸行号每改一轮就漂」的实证）、
     `README.md:46`（首屏说明）、`README.md:128`
     （核心来源表里 `deepseek-harness` 行的「费用不可用（固定 `0` 并显式标注）」—— 第 3 轮 B 路 P1-3
     指出原清单只列了 `:46`，漏改会让来源矩阵继续给用户相反结论）、`skills/tokenboard/SKILL.md:128`。
     落地时对这类文案做一次全文反查再逐条归类（`rg -l 'deepseek-harness|DeepSeek Harness'` 与
     `rg -l '费用不可用|report no cost|不提供费用'` 取交集），本节不声称已经列全。
     其中 `docs/research/2026-11-13-s5-migration-diff-ledger.md` **不改**：它是带日期的迁移差异台账，
     属于过程记录，改它等于伪造当时的结论；当前口径由 `AGENTS.md` 与 README 承担。
   - **测试层写死来源列表与文案的断言必须同步**，否则 `pnpm test` 直接红（第 3 轮 A2-P3 补的
     `source-format.test.ts` 的整表断言已回源码确认，原稿漏了它）—— 下列行号是**首过（分支落地前）**的位置，
     其中**只有 `source-format.test.ts` 改成按用例名认**（第 13 轮 A1-P3-1 让我补现值，第 16 轮两席同时打到这些
     现值又被本批三笔测试提交顶偏 —— `d44a84af`/`54878c31`/`24a96927` 把该文件从 145 行涨到 176 行；同一批我还在
     下面把 `index.tsx` 的行号漂移写成「裸行号每改一轮就漂」的实证，却照抄了这类现值不动）；
     **其余四组的现值予以保留**，因为本批没动那四个文件，且第 17 轮两席逐处实测仍命中（B 席 sed 逐组核过）：
     `apps/web/app/features/usage/source-format.test.ts:79,83`（现属用例
     `does not mark cost-reporting sources as cost-unavailable`，DSH 就在该用例循环的来源清单里；本批另加**两支**
     同类：`falls back to the report split when the model row carries none`、
     `labels a marked deepseek-harness zero as a lower bound`（第三支
     `renders an unmarked deepseek-harness row as a plain figure` 是 `c28bb3ae` 所加，`git log -S` 单命中，
     不属本批 —— 第 17 轮两席同时打到我把来历记错）、`:108-110`（`costUnavailableSourceNames()`
     整表断言，现属用例 `lists every cost-unavailable source family once`；
     首过期望是 `['Antigravity', 'Grok Build', 'DeepSeek Harness']`，`c28bb3ae` 后为 `['Antigravity', 'Grok Build']`）、
     `apps/web/app/lib/usage-cost.test.ts:7`（未偏移）、`leaderboards/queries.test.ts:123,127`（现 `:122`、`:124-125`）、
     `public-card/service.test.ts:120,125,128,131`（现 `:119`、`:122-123`、`:125-126`、`:128-129`）、
     `apps/web/app/features/leaderboards/components/leaderboard-panel.test.tsx:168`。
   - **落地页文案有两条守卫，改这段必须同时看两条**（第 14 轮 A1-P3-2 把它补进清单，第 15 轮按 `995c08f9`
     更正对它的定性 —— 上一版说「唯一守卫」是值钉那条、并说结构哨兵不存在，三处为假，照它做的人会删掉哨兵）：
     `apps/web/app/routes/index.test.tsx:93` 的 `names the cost-unavailable sources from the shared contract`
     钉**渲染值等于集合**（`:105` 等值字面量、`:106` 等值于 `costUnavailableSourceNames().join('、')`）与
     `:110` 的 `v0.6.0` 历史字面量；`:116` 的
     `renders the source list from the contract rather than written-out copy` 才是**结构哨兵** ——
     它把契约 mock 成 `['Zephyr Watch']` 这种手写文案不可能命中的哨兵值，再断言段落跟随，所以把来源清单
     退回手写字面量会红。值钉单独确实挡不住硬编码（该用例 `:100-104` 的注释自己就写了这条局限、
     并把读者指向下面那条哨兵用例），别只依它。
   - 实现层的费用消费方确实全部由 `costUnavailableSourcesSql` / `billableCostSql`
     （`apps/web/app/lib/usage-cost.ts:4,8`）派生，无需逐处改：trend / summary / leaderboards /
     report-queries / public-card totals / deduped-daily-usage / usage service。
     `skills/tokenboard/scripts/usage-sources.mjs` 只镜像来源枚举、不含费用可用性，本次无需同步。
4. `apps/web/app/lib/version.ts`：`serverVersion` `0.5.0 -> 0.6.0`（新面 MINOR），README Server 徽章随动，
   `version.test.ts` 钉住。

### 2. 存量标记回填：拆成独立 PR-1b，本节只定契约与判据

**范围裁定（第 3 轮评审后）**：「让 DSH 费用可用」与「把历史 0 成本行标成下界」是两件事。用户点名的是前者，
落在 PR-1（服务端宽化）+ PR-2（客户端逐事件计价）。存量标记是我为了不让历史行显示成伪造的精确 `$0.00`
而加的，价值真实，但它的载体已连续三轮被独立评审否掉（第 1 轮：worker-schema 数据步骤；第 2 轮：挂进
既有日扫描；第 3 轮：独立 runner 的代价与回归面被我高估/低估各一半）。继续把它捆在 PR-1 里，只会让
「价格能不能用」被一轮历史数据清理的评审循环拖住，也违背「一个 PR 只做一件事」。因此拆成 **PR-1b**，
在 v0.10.0 发版之后单独评审、单独上线。被否掉的载体与理由保留在 §附录，避免第四次重走。

拆分顺带解决第 3 轮最难的一条：PR-1b 在**计价客户端已经发布**之后实现，`dshPricingCutoverDate`
在写代码时就是真实发布日，不再需要「哨兵值 `9999-12-31` + 成对常量 + 不变式测试」这套自我约束
（A1-P2-4 / A2-P2-2 指出的「`clientVersion` 一变，字符串比较的断言就成空断言、全历史被多标」的失效面
直接消失）。PR-1 里也不再出现任何回填代码，因此 `apps/web/app/server.test.ts:1003/:1099` 那两条针对
`runScheduledTasks` 路径的 `db.batch` 精确计数断言在 PR-1 不会被动到 —— A2-P1-2 指出的回归面
整体随本节移出 PR-1，改由 PR-1b 承担（见 §6）。

**PR-1b 的实现契约**：

- 载体：新建 `apps/web/app/features/ingest/repository/dsh-unpriced-backfill.ts`，加进 `runScheduledTasks`
  的 `Promise.allSettled` 列表（`server.ts:257` 的定义、`:262-275` 的六路形状），**每 tick 都跑、
  不受 `isDailyMaintenanceWindow` 门控** —— 理由写在 `server.ts:267-272` 的既有注释里：门控会让一轮
  大于单页预算的键空间永远只重扫第一页。照抄 `repository/backfill.ts:36` 的 `completedAt` 短路 +
  `limit + lookahead` 分页 + `runStatementBatches` 范式。
- 状态行：`usage_summary_backfill_state` 里 **`id = 'dsh-unpriced-backfill@' + dshPricingCutoverDate`**，
  代次标签**就是** cutover 常量的值，不再另设第二枚常量（第 6 轮 B 席 P2-1：rev5 改写时我把
  「两者是同一个开关」那句钉据弄丢了，两枚独立常量会留下「改了 cutover 忘了改标签 ->
  停在 `done` 静默漏标」的排序危险；初值即 PR-1b 落地那天写死的真实发布日）。
  **零迁移**，且这是该表的既有用法：既有日扫描用的就是 `id = 'daily-self-heal'`
  （`repository/daily-self-heal.ts:10` 的 `dailySelfHealStateId`），两处状态读写都按 `WHERE id = ?`
  （`backfill.ts:150-153`、`daily-self-heal.ts:142`），所以另开一行不会干扰既有 backfill 与自愈的状态。
- **状态机要写全**（第 4 轮 B 路 P2-3：第 2 轮被否的载体正是死在同一处机制缺失上）：
  `phase` 取值集 `dsh-usage` / `dsh-report` / `done`（不与既有自愈的 `summaries/totals/orphans` 共用词表，
  避免任何一方的未知值回退把另一方的行带走）；`dsh-usage` 扫尽时**清空四个游标列**再进 `dsh-report`
  （否则 report 阶段沿用 usage 游标的最后一行，会跳过 `user_id` 更小的报告）；
  `dsh-report` 扫尽写 `phase = 'done'` 且 `completed_at = tick 时间戳`；`completed_at` 非空即整轮短路。
  未知 `phase` 值一律**报错并跳过本 tick**，不静默回退（既有的 `daily-self-heal.ts:146` 那种
  「未知即回退」不能照抄到这一路 —— 它会把 `dsh-report` 读成 `summaries`，两边语义不同名却同表）。
- **重开只靠换代次，不做定时重扫**。触发者与判据（两路 P3 同点）：由**发版之后的一次代码提交**
  把代次标签改掉，判据是「发布后已过用户侧重扫窗口（`--since` 默认窗口 + 余量），且私人 CF 上
  只读计数显示 (i) `usage_date > cutover` 的旧客户端命中数仍大于 0，**或** (ii) 回填已报整轮扫尽、
  界内仍有 `unpriced = 0 AND cost_usd = 0` 且所属键有 token 量的行」——只数 (i) 会把
  §已知边界第 3 段的**迟到类**永远漏在触发条件之外（`done` 是终态，这些行不会再被任何一轮碰到）。
  负责人是本设计作者（发版说明里
  挂一条待办），不做自动重入。原设计的「`done` 之后每 30 天清游标重入」取消：谓词
  `unpriced = 0 AND cost_usd = 0` 在非覆盖索引上是一整代一次前向遍历（见下面「代价要说准」那条），
  为一个已经收敛的历史清理永久占一份 D1 读不划算。新 `id`（代次标签一变）自然重开一轮。
- **cutover 判据按本地日期，且用 `<=`**（B 路 P1-2）：`daily_usage.usage_date` 是**用户本地日**
  （`sessionusage.go:91` 按事件时区生成；`db/schema.ts:37-38` 同时存本地 `usage_date` 与 `timezone`），
  而发布日是 UTC 时刻。UTC+ 时区的用户在发布前就已经进入同名的本地日期，严格 `<` 会把这批旧客户端
  产生的行永久漏在回填之外。改成 `usage_date <= ?` 把这个窗口**缩小**、不是消除（A1-P2-2）：
  发布时刻若在 UTC 晚间，UTC+1 及以上的旧客户端仍能写出 `usage_date = cutover + 1` 的行，
  这批仍然漏 —— 与 §已知边界第 3 段是同一件事，两处口径必须一致。
  代价是发布当日本地日期上 v0.10.0 客户端写下的**真免费价**行可能与「从没算过钱」同形而被误标
  （`nativepricing/cost.go:160-173`：命中目录后走 `CostFromPricing`，算出的 0 是有效价、
  `missingPricing` 为 false）。误标方向保守（把精确 0 说成下界，不算错钱），漏标是撒谎，所以取 `<=`。
  `report` 阶段的 `report_date` 同理用 `<=` —— 它同样是本地日
  （`delivery-helpers.ts:75/78` 用 `localDateInTimezone` 生成），不是 UTC 日。
- **`usage` 阶段按逻辑键分页**（游标只有四列，`0018_usage_summary_backfill_state.sql:4-7`）：

  ```sql
  SELECT DISTINCT user_id, usage_date, source, model
  FROM daily_usage
  WHERE source = 'deepseek-harness' AND unpriced = 0 AND cost_usd = 0 AND usage_date <= ?
    AND (input_tokens > 0 OR output_tokens > 0 OR cache_creation_tokens > 0
         OR cache_read_tokens > 0 OR total_tokens > 0)
    AND (user_id, usage_date, source, model) > (?, ?, ?, ?)
  ORDER BY user_id, usage_date, source, model
  LIMIT ?
  ```

  `DISTINCT` 是必需的（第 5 轮两路指出我这段前后打脸：上一句说不去重会让「每键一条 UPDATE」不成立，
  下一句又写「每键一条 UPDATE 覆盖该键所有 device_id」）。正确的说法是：`device_id` 是主键成员
  （`db/schema.ts:35` 列、`:55-56` 主键声明），**选页**不去重会让同一逻辑键按设备行数重复出现、
  把页预算和写次数按设备数放大；加了 `DISTINCT` 之后才是「每个逻辑键选出来一次、
  一条 UPDATE 覆盖该键下所有 `device_id`」。补一条多设备分页用例（含「一条语句标完同键多设备行」的断言）。
  代价要说准（第 3 轮 A2-P1-3 撤掉了「一轮 = 一次索引序遍历」这句无据断言，第 4 轮 A2-P2-1 又指出
  新写的门禁判据太弱）。实测结论：四列 row-value 游标**能**走索引 seek —— 本机 sqlite3 3.44.3 上按
  `daily_usage` 的表形与索引跑 `EXPLAIN QUERY PLAN` 得到
  `SEARCH daily_usage USING INDEX daily_usage_logical_key_device_idx ((user_id,usage_date,source,model)>(?,?,?,?))`
  加 `USE TEMP B-TREE FOR DISTINCT`（第 4 轮 B 路用 sqlite 3.55 复核同结论）。仓内同形先例是
  `repository/daily-self-heal.ts:182-195`，它每 UTC 日就这么跑一次。
  但 seek 不等于便宜：没有任何索引以 `source` 打头（`0000`、`0004:57-59`、`0016:1-2` 三条都不是），
  `usage_date <= ?` 也不在索引约束里、只是过滤，所以**一整代 = 一次前向索引遍历，遍历量按全部来源的行计**。
  这既是「只做一代、不自动重入」的理由，也是门禁必须证明的东西。
  **门禁判据要按页型分开写**（第 5 轮两路都打在这里：我原来笼统写「计划里必须出现 `SEARCH`」，
  而首页没有下界可 seek，照字面执行会把首页判成失败）：用 Miniflare 本地 D1（与生产同引擎）
  对**两个阶段各跑三种形态** —— 无游标首页、带游标中间页、接近末尾的页 ——
  `wrangler d1 execute <db> --local --persist-to /tmp/<dir> --file <explain.sql>`：
  1. 带游标页必须出现 `SEARCH ... USING INDEX ... ((...)>(?,?,?,?))`（游标是索引范围约束），
     不能是 `SCAN` + 逐行过滤；
  2. 无游标首页允许有序索引扫描（本机 sqlite3 3.44.3 自建表实测
     `SCAN daily_usage USING INDEX daily_usage_logical_key_device_idx`，绝不允许
     `SCAN TABLE daily_usage` 这种无序全表扫）。**计划形状与 SQLite 版本、索引集合、统计量都相关**：
     A2 在自建库上拿到过 `daily_usage_user_date_idx (ANY(user_id) AND usage_date < ?)`，
     而那条索引在生产里已被 `0041_drop_daily_usage_user_date_index.sql:4` 删掉
     （现存的只有 `db/schema.ts:58/65/66` 与 `0016:1-2` 那几条），所以**不得拿自建表的计划当门禁结论**，
     一切以 Miniflare 本地 D1 / `--remote` 为准；
  3. 三种形态的计划形状对同一页型稳定（换几个游标深度复跑），且 `report` 阶段的游标页拿到唯一索引、
     无 `USE TEMP B-TREE FOR ORDER BY`；
  4. 承认并接受「遍历量按全来源的行计」—— 计划形状证明不了每页扫多少行，所以还要一条**量化判据**，
     且通道要写对（第 6 轮 A1-P2-1：我原来写「在私人 CF 上跑 `sqlite3` 侧的 EXPLAIN」，
     `sqlite3` 根本连不到 D1，等于把唯一管实际代价的一条门禁写成不可执行）：
     量化命令要照本仓 `apps/web/scripts/deploy.mjs:48` 的实际形态写全：
     `wrangler d1 execute <DB 绑定名> --remote --file <sql> --yes --config <私人 CF 目标>`，
     但**一次调用只问一条语句**（`--command` 带单条 SQL，或一个文件只放一条语句）：一个 `--file` 里放
     多条语句时，带 `--json` 返回的 `results` 只剩那一条批次汇总（`Total queries executed` /
     `Rows read` / `Rows written`），**每条 SELECT 的结果行被整个丢掉，而退出码仍是 0**（本机
     2026-12-29 实测：两条语句的 counts 文件拿不到任何计数，同一 SQL 拆成两次 `--command` 才拿到
     `dsh_rows` 等六列）。这条与下面 `--yes` 那条同族 —— 命令跑通、载荷为空，两者都会让人写下
     「已证明」而其实什么都没读到，所以拿到输出后要**确认期望的那一行真的在**，别把退出码当结果。
     两个旗标都不是装饰（第 7 轮 A1-P2-1）：`deploy.mjs:28-34` 明文记录了不带 `--yes` 时
     交互里答 "n" 会**退出码 0 且什么都没跑**（它管这叫 silent green），
     `apps/web/deploy-config.test.ts:604-610` 钉着这条；不带 `--config` 则不保证打到私人 CF ——
     目标由 `TOKENBOARD_WRANGLER_CONFIG` → gitignored 的 `wrangler.production.jsonc` 决定
     （`AGENTS.md` 的 deploy 解析顺序），裸命令可能落到 `wrangler.jsonc` 指的上游公共域名库。
     形状对照用 Miniflare 本地 D1 加合成规模。**阈值要可判**（原稿「各实测一次」只有 1 个样本，
     撑不起 P95）：每种页型采样不少于 20 页取 P95 > 2s，样本不足时退化为「任一页 > 2s」；
     或整轮按当前页速率推算 > 3 天 —— 命中即判「每页扫描量不可接受」，
     改分片（按 `usage_date` 区间推进）或另建覆盖索引（另建索引本身要过 worker-schema 登记门禁）。
  每个逻辑键一条参数化 UPDATE 覆盖该键下所有 `device_id`，**只写 `unpriced`，不动金额**。
  「按主键前缀」这个说法撤掉（A2-P2-6 / A1 上轮同点）：主键第二列就是 `device_id`
  （`db/schema.ts:55-56`），四条逻辑列不是主键前缀。
  **UPDATE 必须自带行级谓词** `AND unpriced = 0 AND cost_usd = 0`（第 4 轮 B 路 P2-1，我上轮漏了）：
  页查询按逻辑键选出键，但同一键下可能出现「A 设备行 cost 0、B 设备行已被 v0.10.0 计价 cost > 0」，
  裸按四列写会把 B 一起标成下界，与 §6 自己写的「`cost_usd > 0` 的行一律不动」直接矛盾。
  而且页查询与写 batch 之间有 ingest 竞态窗（期间可能有设备行被计价），`upsert.ts:265-268` 的 hash 守卫
  意味着这次误标**不会自愈**，所以谓词必须落在行上、不能只在选页时判一次。
  `cost_usd = 0` 留在谓词里的原由不变：它是「这行从来没被算过钱」的判别位，去掉后会把已正确计价的行永久错标。
- **同一页里调用既有 `prepareSummaryRefresh(db, key, updatedAt)` 推摘要，并传入该摘要行现有的
  `updated_at`**（`refresh.ts:11-16` 第三参可给；摘要的 `unpriced` 取 `COALESCE(MAX(设备行), 0)`，
  `refresh.ts:84/220`；「只差 unpriced 也会重写」已被
  `apps/web/app/features/ingest/aggregate-write-guards.sqlite.test.ts:152` 钉住），不手写 summary 的 UPDATE
  —— 唯一写入方仍是派生链。为什么不靠既有日扫描补：`repository/daily-self-heal.ts:57-61` 的每 UTC 日
  重扫理论上也会经 `summaryRefreshCheckSql` 发现这层差异，但那样会引入最多一天的滞后
  （这个「一天」的前提是自愈当日内跑得完全键空间；键空间大于一日预算时游标跨天续跑，
  前提一直未写 —— 第 5 轮 B 席 P3-7 与本席第 6 轮同点），且受另一路
  runner 自己的页预算约束。
- **为什么必须传原有时间戳**（第 4 轮三路各自撞到这个坑，链条已回源码逐段核）：
  `refresh.ts:236` 的 `updated_at = excluded.updated_at`（守卫里 `unpriced` 那条在 `:245`）
  意味着写入会把 `updated_at` 落成传入的 stamp，而 `daily_usage_summary.updated_at`
  有三个下游 ——
  1. `public-card/service/totals.ts:92/114` 用
     `effective_daily_usage_summary.updated_at > user_usage_totals.updated_at` 作 rollup 缓存的新鲜度闸门；
  2. `public-card/service/profile.ts:175-180` 取 `MAX(daily_usage_summary.updated_at)` 作
     `summaryUpdatedAt`，它进的是**缓存键**（见 3）；卡片上可见的 `updatedAtLabel`
     （`service/output.ts:98`）读的是 `profile.dataUpdatedAt`（`profile.ts:151` ←
     `totals.ts:85` 的 rollup 分支 `user_usage_totals.updated_at`，或 `totals.ts:102` 重算分支的
     `MAX(effective_daily_usage_summary.updated_at)`）—— 我原稿把这两条接成一跳，接错了；
  3. `server.ts:186-194` 把这两个戳拼进 Worker Cache 的 key。
  如果回填用 tick 时间戳刷新它：闸门成立而 `user_usage_totals` **不会被写回** —— 该表没有
  `unpriced` 列（`db/schema.ts:104-114`），且它的 upsert 只在四个数值列真的变了才写
  （`refresh.ts:277-286`），而回填不动任何数值。结果是这批用户的公开卡片走重算聚合分支
  （`totals.ts:96-116` 的 `UNION ALL` 另一侧），每次请求多一层 D1 读，
  **持续到他下一次产生真正的数值变化**为止（那时 totals 被重写、闸门自然合上）——
  不是「永久」，但对一个不再产生用量的账号就是永久（第 5 轮 A1 要求的限定）。
  无论哪种，这都不是「时间戳前移」这么轻的事。
  传原有 `updated_at` 则标记落地、时间戳不动，三个下游全都不受影响；语义上也说得通：
  `user_usage_totals` 不依赖 `unpriced`，这次改写对它而言不是新数据。
  **摘要行缺失的键不建行**（第 5 轮 A1-P2-1：我原来写「缺行的用户本来就在重算分支，所以建行无害」，
  方向正好说反）。闸门 `totals.ts:88-95` 的 `NOT EXISTS` 只看得见**已存在**的摘要行，
  没有摘要行的用户走的是 rollup 缓存分支；插一条带 tick 时间戳的新行会把他**推进**重算分支，
  而 `user_usage_totals` 的 upsert 只在四个数值真变了才写（`refresh.ts:283-286`），
  纯标记不产生数值变化 —— 于是这批用户也要等到下一次数值变化才追得平。
  回填「先读现有摘要时间戳、再带这个戳写」之间若有并发 ingest 把该行刷成了新戳，这次写会用旧戳覆盖
  新戳（B 席 P3-6）：判为无害 —— 该键的数值在同一批 ingest 里已被 refresh 过，标记落位后派生值正确，
  时间戳回退一格只影响「最近重算时间」这一列，下一次数值变化即恢复；不为它加锁。
  所以回填只对**已有摘要行**的键调 refresh；缺行的键仍然标设备行（这才是目标），
  摘要行交给既有派生链（ingest 或自愈）在真正产生数值变化时补出来，那时 `MAX(unpriced)` 自然带上标记。
  「最近同步」那条链不在此列：它来自 `devices.last_synced_at`，回填不碰（A1-P2-1 的字段名纠正）。
- **legacy 设备行会被摘要遮蔽，标记对它不可见**（自己回源码发现，不是评审提的）：
  派生逻辑只取 `device_id <> 'legacy'` 的行，除非该键下完全没有非 legacy 行
  （`refresh.ts:92-101`），`unpriced` 也在这个子集上取 `COALESCE(MAX(...), 0)`。
  所以同键下「legacy 行未计价 + 现役设备行已计价」时，即使回填把 legacy 行标了 1，
  摘要仍是 0。这不是漏防：那批行在这个键下本来就不进聚合（只有在「该键没有任何非 legacy 行」时
  才参与摘要，`refresh.ts:92-101`），所以也不影响任何展示数字；
  回填仍标它是为了数据一致性（避免同一来源在库里一半有一半没有），并在 §6 里显式钉住
  「标 legacy 行不改变摘要」这条语义，免得后来人以为是 bug 去加特例。
- **`report` 阶段标历史日报**（第 1 轮 B 路的 P0）：`daily_report_history` 是 point-in-time 快照，
  0043 注释写着「reports generated before this column read as 0」，解析器把缺键读成 priced
  （`report-history-parser.ts:49-50`）。分页键改用 `(user_id, report_date, schedule_slot)`
  （B 路 P2-2 成立：`0015_daily_report_history.sql:20-21` 的
  `daily_report_history_user_date_slot_idx` 恰为这三列、`:26-27` 是 `report_date` 单列；
  按 `id` 有 TEXT 主键的**单列**隐式 autoindex（实测 `ORDER BY id` 走
  `SCAN ... USING COVERING INDEX sqlite_autoindex_...`，所以「没有按 id 的索引」是错的），
  但它撑不起 `(user_id, report_date, schedule_slot)` 的三列 `ORDER BY` 与三列元组游标 ——
  本阶段直接复用现成的三列唯一索引，不需要新建索引（原来那句「跳过已处理的用户段才需新建组合索引」
  是无处落地的假设场景，第 8 轮 A1-P3-2 指出，删掉）。
  第 5 轮 B 席两次指出这句措辞失准，按此改写）：

  ```sql
  SELECT user_id, report_date, schedule_slot
  FROM daily_report_history
  WHERE unpriced = 0 AND report_date <= ? AND instr(source_split, 'deepseek-harness') > 0
    AND (user_id, report_date, schedule_slot) > (?, ?, ?)
  ORDER BY user_id, report_date, schedule_slot
  LIMIT ?
  ```

  游标列映射（`cursor_user_id` / `cursor_usage_date` ← `report_date` / `cursor_source` ← `schedule_slot`）
  写进注释并被测试钉住（这里的三列本身唯一，不需要 `DISTINCT`，与 `usage` 阶段不同）。
  匹配的列是**顶层** `daily_report_history.source_split`（`report-queries.ts:162-180` 生成，无截断），
  不是嵌套在 `top_models` 里每模型自带的 `sourceSplit`（`:190`）—— 选错列会静默漏标。
  用 `instr` 不用 LIKE，绕开 D1 的 50 字节模式串上限。
  **写形状与摘要行同策**（第 6 轮 A2-P2-1）：一条
  `UPDATE daily_report_history SET unpriced = 1 WHERE user_id = ? AND report_date = ?
  AND schedule_slot = ? AND unpriced = 0`，**不动 `updated_at`、不动 `generated_at`、
  不重写 `source_split` / `top_models`**。
  这里**刻意不带** `cost_usd = 0` —— 与 `usage` 阶段相反：混合来源的报告顶层金额本就非零
  （claude 有价 + DSH 无价），拿它当判别位会恰好跳过最需要标的那批（见 §已知边界
  「report 阶段没有金额判别位」）；`usage` 阶段用它是为了保住已计价行，两处的判据不同源，
  不要为了对称而对称。`updated_at` 这列两位评审读得不一致
  （A2 查到它被 `report-share.ts:43`、`report-history.ts:288`、`report-history-item.ts:20/43/67`
  带进行契约；A1 查到它没有任何展示 / 缓存 / 闸门消费）—— 两种读法下「不动它」都是更安全的一边，
  所以按不动写。用例条目化进 §6（第 vii）条，不再只留在这里。
  不带金额这条不是权宜，有三条源码依据（第 7 轮两席独立打到同一处，因为我上一版在这里
  同时写了「刻意不带」和「保留它」，是改上半段没删下半段的残骸）：
  1. 选页 SQL 本身没有金额条件：UPDATE 若带 `cost_usd = 0`，**绝大多数**目标行不会被标
     （只有顶层金额恰为 0 的纯 DSH 报告还会命中）而游标照常推进 —— 于是阶段会「跑完、日志正常」，
     漏标面却几乎是全部（第 8 轮 B 席指出我原写「零标记」把话说死了）；
  2. `daily_report_history.cost_usd` 是跨来源总额（`report-queries.ts:159` 的
     `SUM(aggregate_usage.cost_usd)`、`db/schema.ts:212`），真实用户几乎必有别的有价来源，
     加了金额条件就恰好跳过「claude 有价 + DSH 无价」这批本阶段的目标；
  3. 本设计的既有原则是「漏标是撒谎、误标保守」，而 §已知边界已声明该阶段拿不到金额判别位。
- **只修聚合口径，不重写 `top_models` 的嵌套 JSON**。仓库里确实有一次先例
  （`0027_daily_report_model_sources.sql:36-77` 用 `json_each` + `json_group_array` 重建 `top_models`），
  所以原稿「属另一类风险」说轻了；真正的区别是执行通道：0027 是操作员一次性评审、可 dry-run 的迁移，
  PR-1b 的同类改写要由 cron runner 逐行执行，写坏快照后没有任何回滚通道。因此 PR-1b 保留边界：
  历史日报的 DSH 模型明细仍以精确值列出。缓解走展示侧 —— `report-page.tsx:126,144-145` 与
  `report-history-card.tsx:164-168` 已有报告级下界注记，追加一句脚注「模型明细金额为快照当时口径」，
  不再重引来源硬编码列表（B 路 P2-3 的冲突展示由此收敛，而不是靠改历史数据）。
- **可观测面（第 6 轮 A1-P2-2；定位由第 9 轮 A1-P2-1 纠正，第 10 轮两席再改）**：runner 必须留最小日志，
  否则「整轮跑完」与「每 tick 正常返回却什么都没干」在外部看是同一个样子。**抛错这条路不是静默的**：
  `server.ts:276-284` 对每条 rejection 先打 `TokenBoard scheduled task failed` 再抛；
  `runScheduledNotifications`（`:339-346`）与 `runUsageSummaryBackfill`（`:348-358`）另各带一层命名包装 ——
  但**六路并非都有**，`runDailyUsageSelfHeal` 在 `:273` 直连仓储、没有包装，所以新 runner 要自己加一层。
  本节判据管的是**抛错之外**那条路，而它今天只有两种真实形状（第 10 轮 A1-P3-3 收窄）：
  **命中键 > 0 而标记行数 = 0**（行级 UPDATE 谓词整页不命中、游标照常前进 —— 正是本设计最怕的
  「跑完而绝大多数不被标」），以及**阶段判断短路**。写库失败不算第三种：`runStatementBatches` 里的
  `assertBatchSucceeded`（`repository/types.ts:84-91`）见 `success === false` 就抛。
  口径（「键序号」两席都说没定义：状态表只有四列游标 + `completed_at`/`updated_at`，
  没有计数器列，我也不打算为日志加列）：**每页两行 `info`**。写前行记 `phase` / 本页命中键数 /
  `cursor_usage_date`（本次载入的游标值）—— 放在写之前，只为让「这页确实被读到、命中多少键」
  这条事实活过写阶段的崩溃。写后行记 **`marks`（本页实际标记行数；缺值与非数值按 1 计，所以走到兜底时它是「至少这么多」而非精确行数）** / **`cursorAdvanced`** / 本页耗时；
  扫尽那一 tick（report 阶段取到键且没有下一页）另加一行 `complete`，字段是**本页**标记数 `pageMarks`
  与**本次 tick** 的耗时 `tickElapsedMs`（落文为 `dsh-unpriced-backfill complete pageMarks=… tickElapsedMs=…`；
  载入即为空的那一 tick 走 `no-work phase=dsh-report`，不发 `complete`）—— 整轮总数不在 runner 里累加，
  由读日志的一方把各页 `marks` 相加，与本节末「计数由读日志的一方做」同源。**`marks` 的定义**（第 11 轮 A1-P3-3；公式按落地代码改写，见附录修订记录）：对页内每条行级 UPDATE 结果取
  `const changes = results[index]?.meta?.changes`、
  `const raw = changes === undefined || changes === null ? NaN : Number(changes)`、
  `marks += Number.isFinite(raw) ? raw : 1` 这三行求和（与 `repository/dsh-unpriced-backfill.ts` 的
  `countMarks` 逐字一致）——
  **不能写成 `?? 1`**（第 12 轮 A1-P3-3：`??` 只挡 `undefined`，非数值会经 `Number()` 变 `NaN` 并把整页的和污染成
  `NaN`，反而比它自称对齐的 `statementChanged` 更不保守 —— 后者对非数值显式返回 `true`）。
  也不能直接用 `statementChanged`（`repository/types.ts:48-53`），
  它是**布尔**判定（`:52` 才是决定性的 `changes > 0`），给不出行数；且一条 UPDATE 覆盖同键全部 `device_id`，
  `changes` 本就可能 > 1。缺值与非数值都按 1 计（第 11 轮 B-P3-2）。两者只共享**先判值在不存在、再做
  转换**这个检查顺序，不是同一个保守方向：`undefined` 与非数值两输入下方向确实一致（`statementChanged`
  返回 `true`、`countMarks` 记 1），但 `changes` 为 `null` 时方向相反 —— `statementChanged` 走
  `Number(null) = 0` → 有限 → `changes > 0` → **false**（判「未变更」），`countMarks` 记 1。这个分歧是
  有意的，别再写成「同源」：布尔那侧判「未变更」不丢数据，该行进
  `classifyUnchangedRecords`（`repository/outcomes.ts:133`，`upsert.ts:95` 调用）用真实库存行复核；
  计数这侧是纯观测面，引擎没回报数不等于整页不命中，宁可报「至少这么多」也不把真实写入误报成停滞。
  **求和只数行级 UPDATE，不能把整页写语句一起加**（第 12 轮 A1-P3-2），
  而**「哪几条是 UPDATE」不能靠奇偶下标判定**（第 14 轮 A1-P1-2：我上一版写的偶数下标规则是错的 ——
  回填只对**已有摘要行**的键调 refresh（见 §2「所以回填只对已有摘要行的键调 refresh」那句），
  缺摘要行的键只产生一条语句，页内不是整齐交错；一个缺行键之后的下标全体移一位，
  偶数规则会把某条 refresh 当成 UPDATE 计入、同时漏掉它后面那条真 UPDATE。存量回填里缺摘要行的键
  不是边角情况，正是 PR-1b 要处理的那批历史数据）。
  **正确载体**：构造页写语句的同时登记一个 `updateIndexes` 数组 —— 每 append 一条行级 UPDATE 就
  `push(当前下标)`，`marks = Σ results[i].meta.changes`（i 取自 `updateIndexes`，缺值/非数值按上面那条兜底）。
  这样判定由构造处一次说清，不依赖「每键条数相等」这个不成立的假设，也不动「一页不跨事务」的前提
  （见「页预算与非原子性」那条：`d1MaxBatchStatements = 100`、`dsh-usage` 每键最多两条）。
  两个阶段各自的情形：`dsh-usage` 的 `updateIndexes` 是每键第一条（有摘要行时后面跟一条 refresh）；
  `dsh-report` 每键只有一条 UPDATE（上面那条 `UPDATE daily_report_history SET unpriced = 1 …`，
  没有配对的 refresh），`updateIndexes` 就是全部下标，等价于直接全数求和。
  把 refresh 改到的摘要行也算进 `marks`，第二维就在它唯一该响的场景里不响；状态 UPSERT 与任何读语句不计。
  下标能对上是因为 `runStatementBatches` 按传入顺序把每批 `db.batch` 的结果摊平进同一个数组
  （`repository/types.ts:38-46`，决定性的是 `:43` 的 `results.push(...batchResults)`），
  `results[i]` 与送进 `db.batch` 的那条写语句数组按同一下标一一对应。
  **`cursorAdvanced` 只能在写之后判**（第 10 轮 B-P2-1：我上一版把两行合并成一行、还要求它在写前发，
  自相矛盾）：选页 SQL 带 `(user_id,usage_date,source,model) > (?,?,?,?)`，本页末键必然严格领先载入
  游标，所以「算出的新游标 ≠ 载入游标」在命中键数 > 0 时**写前恒为真**，那样的判据在任何实现下
  都永不触发；能取到 false 的语义只剩「游标是否真的落库」。取值方式 = 状态行 `.run()` 返回后
  **重新读一次状态行**比四列游标（这次读是单行读，不计入下面的页写语句预算）；它挡的是**将来有人**
  给游标写加 `catch` 吞掉失败，不是今天的 D1 行为 —— 按上一条，今天写失败会抛。
  停滞判据因此是**二维**的（第 10 轮 A1-P2-1：只写 `cursorAdvanced` 一维会漏掉本设计最怕的那种静默），
  **两维各自独立计数，且都以「本页命中键数 > 0」为前提**：连续 20 行写后日志满足
  `cursorAdvanced = false`（游标没真落库），或连续 20 行满足 `marks = 0`（有活可干却一行没改）。
  每 tick 一页，`*/15` 节奏下约 5 小时。
  **第一维为什么也要 `命中键数 > 0`**（第 12 轮 B-P3-1：我原先写成无条件，那会把「本来没活」当成停滞）：
  载入即为空**且本页也没取到键**的 tick（即下面「本页无键」的一种；第 16 轮 A1-P3-4 收紧措辞，
  否则粗读会把「载入游标是否为空」当触发条件，做出「首轮空游标但有键时不发页行」的实现）四列游标写回还是空，
  重读比出来就是 `false` —— 这种 tick **不发页级两行**，
  改发**一行**，并把**两维计数清零**。两个名字要有分工，不能当同义词轮着用（第 13 轮 B-P3-1）：
  `phase != done` 而本页无键 = `no-work`（阶段还没走完、这页没活）；
  `phase == done` 后的 tick = `sweep-complete`（整轮已扫尽，§6(iv) 要求它**零写**，所以它连状态行都不碰）。
  同理下面那句「扫尽那一 tick 重读比出 `cursorAdvanced = true`」只在**本轮处理过至少一个键**时成立，不是无条件。
  三个口径要写死（第 11 轮 A1 对任务书第 3 条的直答）：**「本页命中键数」按 `keysToRefresh.length` 计**
  （照 `repository/backfill.ts:64-67`，为判 `hasMore` 多取的 `limit + backfillLookahead` 那一行不得计入）；
  **「连续 20 行」限定在同一个 `phase` 内**，出现一行 `no-work` / `sweep-complete` 就把两维计数清零；
  **发几行由「这一 tick 有没有活」定**（第 13 轮 A1-P1-1：上一版这里写「空页与扫尽那一 tick 也要发两行」，
  与上面那句「不发页行」直接相反，两句按哪边写都会做出不同实现）—— 本轮处理过键的 tick（含把最后一个键
  做完、顺带扫尽的那一 tick）发写前/写后两行；**本页无键的 tick**（载入游标是否为空都一样）只发上面那一行
  （`no-work` 或 `sweep-complete`，按 `phase` 定）。上一版这里写的是「**载入即为空**的 tick」，
  罩不住 §6 (ix) 第一个夹具造的那一类 —— 载入游标已指向末页之后、本页无键（第 15 轮 B-F2）；
  上面命名规则那句「`phase != done` 而本页无键 = `no-work`」用的本来就是「本页无键」这个判据，两处现已同源。
  读日志的一方靠**有没有那一行**区分「没活」与「没跑」，不靠页行里的某个 0 —— 空 tick 已经没有页行了。
  后一维不会误报尾页与并发抢改：选页谓词与行级 UPDATE 谓词同源（usage 侧 `unpriced = 0 AND cost_usd = 0`、
  report 侧 `unpriced = 0`），所以键既然进了页，让它进页的那一行在同 tick 内必被标、`marks ≥ 1`；
  真出现 `marks = 0` 只有两种来源 —— 页读到页写之间几百毫秒的并发抢改（该键下一轮就不再被选中，连不到 20 次），
  或谓词/绑定写错（**这正是本判据要抓的**）。已被抬价的行根本不进 SELECT，不会贡献假命中。
  扫尽那一 tick 写的是「清空四列游标 + 切 `phase`」（§2 阶段机；`backfill.ts:73-79` 同形），
  重读比出来 `cursorAdvanced = true`，所以这个字段读作「游标确实被写过（含换代清空）」而不是「往后挪了」。
  **写阶段直接抛错的页走不到写后行**，那一类靠 runner 自己的命名错误包装行（照
  `server.ts:339-346` / `:348-358` 的先例）与 `wrangler d1 execute` 读状态行发现，
  不算这条页级判据的覆盖范围，别在文档里把它记成这条判据挡住的场景。
  「有活没干」这一维从页级日志读；另一路是 `wrangler d1 execute` 直接读状态行的四列游标与
  `updated_at`（已列进 §5 第 5 步的只读计数清单），两条都只有私人 CF 够得到。
  **不要用 `updated_at` 去区分「停滞」与「反复重做同一页」**（第 12 轮 A1-P2-1：我上一版这句话给反了，
  照它值守会把真告警关掉）：状态行的四列游标与 `updated_at` 由**同一条 UPSERT** 写
  （`repository/daily-self-heal.ts:34-46` 的 `writeStateSql`，`updated_at = excluded.updated_at` 与游标列并列），
  所以「`updated_at` 每 tick 前进、四列游标不动」**恰恰就是**每 tick 重做同一页 —— 它是本判据要报的形状，
  不是排除条件。要分清「没活干」与「有活不推进」，看的是那一 tick 发的是 `no-work` / `sweep-complete`
  一行（没活）还是页级两行（有活）；`updated_at` 只能用来确认「runner 确实还在跑」。
  **计数由读日志的一方做**：runner 不持久计数器、也不自己报警 —— 状态表没有计数器列，
  为「连续 20」加一列不值当，看的人按该 lane 最近 20 行判断即可（第 9 轮 A1-P3-3）。
  不用「游标位置 20 tick 未变」那种写法：单个 `usage_date` 下可能有几百个键，正常推进本来就会跨
  20 tick 不动，那种判据会把健康扫描误报成停滞。若要把位置也记进日志，只能记四列游标的摘要
  （如 sha256 前 8 位），不能记原值。
  脱敏按 `AGENTS.md` §16：只记计数与日期边界，**不记 `user_id`、不记模型名原值**
  （实测 `apps/web/app` 非测试代码 23 处、`skills/tokenboard/scripts` 非测试 `.mjs` 58 处
  `console.*`，两处**均无一处**带 userId —— 原稿那个「20 处」是没取源的数，第 8 轮两席都点到；
  这里要与现状一致 —— 我原稿写「记游标末值」，
  而 usage 游标末值就是 `(user_id, usage_date, source, model)`，同句自相矛盾，第 7 轮 A1-P3-3）。
  谁来读这条信号：**私人 CF 上看 `wrangler tail` / 日志控制台**；chaosyn 侧本机账号读不到日志，
  所以那边的停滞只能靠「本人账号的历史行是否变成下界」间接判 —— 这条写进 §已知边界，
  不当作已被观测覆盖的项。
  同类 runner 的可见面先例是 `repository/daily-self-heal.ts:88/:109/:121` 的返回计数与
  `server.ts:276-284` 对每条 rejection 打的错误行，以及两处命名包装
  （`server.ts:339-346` / `:348-358`）。chaosyn 侧看不到这些日志仍是既成事实（§验收）。
- **页预算与非原子性**：`d1MaxBatchStatements = 100`（`repository/types.ts:15`），每键**最多**两条写语句
  （行级 UPDATE + summary refresh；缺摘要行的键只有一条 —— 见「所以回填只对已有摘要行的键调 refresh」那句，
  也正是它推翻了按奇偶下标取 UPDATE 的想头），所以页大小取 **40 键 ≤ 80 条**，保证「一页不跨事务」。
  上一版写「每键两条」，与本节开头刚论证的前提相反（第 15 轮 A1-P3-3 / B-F3）。
  算法与既有 `repository/daily-self-heal.ts:13-15` 一致（`dailySelfHealOrphanLimit = 50`：两语句一键，
  取 batch 上限的一半）。取 40 而不是 50 是给每页的**两次分块读**留吞吐余量
  （读走 `.all()`、不占 batch 的 100 条语句预算，所以这不是语句数约束，是单 tick 工作量约束）
  —— 原稿说「给读留位」把两件事混成一件，第 5 轮 B 路指出。
  **但读语句受的是另一条上限**：`d1MaxBoundParameters = 100` 是**每条语句**的绑定数上限
  （`repository/types.ts:14`），按既有键集合谓词的形状（`refresh.ts:63` 的
  `(user_id = ? AND usage_date = ? AND source = ? AND model = ?)` 串 `OR`，每键 4 个绑定）
  算，仓库自己定的分块是 `summaryRefreshCheckChunkSize = 24`（`types.ts:30-32`，
  `(100 - 1) / 4` 取整）。所以「取现有摘要时间戳」不能一条读完 40 键，要按 24 分块 = **每页两次摘要读**（另有可观测面那**一次状态行重读**，单行读、不占此预算）；
  写 batch 里每条语句自己的绑定数（UPDATE 约 7、refresh 是 9，`refresh.ts:15`）都远小于 100，不受影响。
  **状态行写是 batch 之后独立的 `.run()`**（照 `daily-self-heal.ts:79` 的 `writeState` 形状，
  原稿「同事务里的状态行写入」说法撤回，A2-P3）：页写与游标写不原子，崩在中间会重跑同一页 ——
  这必须无害，所以两条写都要幂等：设备行 UPDATE 自带 `unpriced = 0` 谓词（重跑命中 0 行），
  summary refresh 是按同一批设备行确定性重算（重跑同值）。补一条用例：同一页连跑两次，结果与跑一次相同。
- **验收**（B 路 P2-5，按可用通道收窄）：chaosyn 的 D1 与 Worker 日志本机账号都够不到，
  「整轮跑完」在那边不可证明 —— 这条写进边界，不假装能验收。可证明的两件事：
  （1）部署证据用 `/api/public/version` 与页面 footer 的 `serverVersion`，不是「页面看着正常」；
  （2）runner 的完整收敛（谓词不再命中、分页推进、换代次重开）在私人 CF
  （`tokenboard.431695.xyz`，本机有 D1 权限）上用只读计数脚本证明，chaosyn 上只做本人账号的抽样。

### 3. 客户端计价（PR-2，发版 v0.10.0）

改动面（第 1 轮评审 A1/A2/B 三路都指出原设计的落点不成立，现按实际数据通路改写）：

- `clients/go/internal/collect/providers/deepseekharness/deepseekharness.go`
- `clients/go/internal/collect/providers/deepseekharness/register.go`
- `clients/go/internal/collect/sessionusage/sessionusage.go`（共享层，Pi / Grok Build 同用）
- `clients/go/internal/collect/providers/deepseekharness/deepseekharness_test.go`、
  `sessionusage_test.go`、preview 夹具与金样本

1. **计价落点在折叠之前，逐事件计价。** DSH 的 usage 样本先经 `inheritedCut` 剔除、再按
   `foldUsage(events, cut, sessionID)` 结算成 `[]foldContribution`（每个 contribution 是一条最终
   `sessionusage.Event`，含自己的 `OccurredAt` 与 `Model`）。在两条 `aggregate.Add` 之前计价：
   v2+ 走 `foldUsage` 返回的 `contribution.event`（Add 在 `:401`），v0/v1 走 `logEvent.usageEvent`
   （Add 在 `:391`），两处都要接。按折叠后的行计价会拿单一时刻套全天量，对带峰谷牌价的模型误差可达 2 倍。
2. **`sessionusage` 必须能带标记。** 现在 `NewAggregate(..., false)` 使 `Add` 根本不写 `CostUSD`
   （`sessionusage.go:105-107/119`），且 `Event` / `aggregateRow` / 快照组装（`:150-167`）里
   **没有 `Unpriced` 字段**——按原设计只改 provider 会得到「DSH 费用恒 0 且无标记」，静默空转。
   四条改动：`Event` 加 `Unpriced bool`；`aggregateRow` 加同名字段并在 `Add` 里取 OR；
   DSH 的 `NewAggregate` 第 4 参改 `true`；`Snapshots()` 仅在 `costAvailable` 为真时把 `row.unpriced`
   带上 `contract.Snapshot.Unpriced`——只有 `costAvailable=false` 的来源会撞上 usage-core 对该标记的
   fail-closed（`contract.go:541-545`，即 Grok Build；Pi 是 `true`，发出标记本就合法）。
3. **计价接线**与 `ccusagetool/native.go:324-346` 同形，但错误一律向上抛，不吞：
   `pricing.Prepare(pricing.PrepareInput{Endpoint: env("TOKENBOARD_ENDPOINT"), StateDir,
   HookMode: env("TOKENBOARD_HOOK_MODE") == "1", ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"),
   Fetcher: options.PricingFetcher, Stderr})` → `ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})`
   → `LoadEmbeddedCorpus()` → `corpus.WithCatalogueOverrides(scope.Overrides,
   prepared.CatalogueExactOnlyModelIDs)` → `nativepricing.Cost(...)`。
   两处返回的 error 都要判（`corpus.go:189` / `overrides.go:56`），Prepare 失败让来源失败而不是回退 0。
   `WithCatalogueOverrides` 按 `codex/native.go:225`（调用在 `:226`）与 `ccusagetool/native.go:337`（调用在 `:338`）的写法加
   `len(scope.Overrides) > 0` 守卫：它是 Corpus 的方法，每次调用要深拷贝 9909 条目录，无 override 时
   没理由付这份钱。已核实**没有**该守卫的既有调用点是三处（第 3 轮 A1-P1-1：我原稿写「只有
   `cli.go:1381`」，是同一个穷举论断第三次出错）—— `cli.go:1381`、`claudecode/routing.go:292`、
   `adapters/claude/cost.go:56`。只报已核实实例，不声称列全。PR-2 不顺带给它们补守卫
   （那会把「DSH 计价」扩成一次跨 provider 的重构），三处记进 §已知边界。
   `Scope{Agent: "dsh"}` 未知 agent 命中 root defaults 层，用户仍可用 `commands["dsh daily"]`
   （`scope.go:107` 按 `Agent + " " + Report` 取键）单独给 DSH 配 overrides。
4. **mode 恒用 `nativepricing.ModeCalculate`，不沿用 `toolCostMode`。** 实现里 `ModeDisplay` 在
   `cost.go:146-149` 直接返回 `(reportedCost(u), false)`，而 DSH 的 `ReportedCost` 恒 nil——
   配了 root `defaults.mode: "display"` 的机器会把所有 DSH 行写成精确 `$0.00` 且不打标，
   正是本设计要消灭的形态。DSH 没有自报成本，display 对它无可承载语义，故强制走目录；
   补一条用例钉「config 里 mode=display 时 DSH 仍按目录计价」。
5. **`nativepricing.Usage` 映射**（`cost.go:34-41`）：`Input` / `Output` / `CacheCreate5m = cacheWriteTokens`
   / `CacheRead = cacheReadTokens` / `ReportedCost = nil`，`at = event.OccurredAt`，`fast/flex = false`。
   `reasoningTokens` 已在 `outputTokens` 内，不重复累加（`deepseekharness.go:574-581` 现有口径）。
   DSH 的 cache write 无 5m/1h 拆分，全记 5m 档（`cost.go:26-30` 规定的无拆分口径）；
   这个口径的方向**分两种情形**：目录未发布 `cache_write` 时 5m 档取 `input * 1.25`
   （`corpus.go:612`）、1h 档恒为 `input * 2.0`（`cost.go:51/70`），故全部记 5m 会偏低（下界方向）；
   目录**发布了** `cache_write` 时两个档没有大小关系，方向不确定，不能写成「下界」。
   本机实测 cache_write 为 0，两种情形今天都还是零流量分支，方向性影响只存在于别的网关配置。
   `occurredAt` 进 `FindAt` 后自动吃 deepseek-v4 峰谷牌价
   （`pricing_at.go:34-40` 只认 `deepseek-v4-flash` / `-pro`；`deepseek-v4.1-flash` 不在表内 → 静态价）。
6. **计价用的模型名要与入库名一致**：传 `sessionusage.BoundedModel(event.Model)` 的结果
   （`Add` 内部也是这个名字，`sessionusage.go:92`）。`Cost` 对空名返回 `(0, false)` 不是 miss
   （`cost.go:155-159`），但 `BoundedModel` 永不为空（空/非字符串都归 `UnknownModel` = `unknown`，
   `sessionusage.go:306-316`），而当前目录里没有任何含 `unknown` 的键（实测空集）→ 走 miss → 打标。
   这句是数据依赖的：`Cost` 守卫空名正因为 fuzzy 匹配会把通用词命中到 `@` 前缀键（`cost.go:155-159`），
   所以目录同步后要复核。补用例：
   空名与被截断的长名都必须落 `unpriced: true`，不得静默记 0。
7. `missingPricing == true` -> 快照 `unpriced: true`、`costUsd` 取已定价部分。整行同一个 `(date, model)`，
   所以不存在 claude 那种「父行分摊」需求；跨天/跨峰谷由逐事件计价解决。
8. **wiring 补齐**（B 路 P1-4）：`collect.Options` 已有 `StateDir` / `EndpointOrigin` / `EnvValue`
   `StateDir` 在 `collect.go:32`、`EndpointOrigin` 在 `:48-51`、`EnvValue` 是 `:122-124` 的方法，
   但 DSH 的 `register.go:16-24` 只往下传 Timezone/Since/Stderr/Env。两点必须照 claudecode 的形状补齐：
   `StateDir` 为空时要走同一回退（`claudecode/native.go:184-186` 的 `state.ResolveDir(env, homeDir)`），
   否则 preview 路径指向空目录、拿不到 catalogue 缓存；测试注入用的 `PricingFetcher` 也不在
   `collect.Options` 上（它是 `claudecode.go:37-38` 那种包内 Options 字段），DSH 同样要在自己的
   `Options` 里开注入口，不能指望从 `collect.Options` 拿到。
   本步把 `StateDir`、`Endpoint`、`PricingFetcher`（测试注入用）接进 DSH `Options`（`:77-95`），
   否则计价会用错状态目录、且隔离测试无法注入定价环境。
9. 快照 hash 自然随 `costUsd` / `unpriced` 变化（`HashPayload` 已含），服务端 upsert 覆盖是既有语义。
10. 每日未定价行的 stderr 提示沿用 claude `reportUnpriced` 口径（仅在 endpoint 配置存在时播报）。

### 4. 文档与版本面

- **文案要按阶段分三版写**（第 4 轮两路独立命中同一处：A1-P1-1 与 B 路 P1 收敛在这一点上，
  我原稿那句「客户端自 v0.10.0 起按目录逐事件计价 / 更早客户端上报的 0 成本行按未定价下界显示」
  在 PR-1 落地那一刻两个子句都是假的 —— `version.ts:26` 的 `clientVersion` 还是 `0.9.0`，
  而写标记的 PR-1b 已被拆到发版之后）。同四个落点
  （`AGENTS.md` 两句、`skills/tokenboard/SKILL.md:128`、`README.md:46` 与 `README.md:128`、
  `apps/web/app/routes/index.tsx` 的落地页成本段 —— 整段现 `:252-259`，其中派生清单在 `:253`、
  要改的 DSH 例外句在 `:255-258`）各自在三个阶段改一次（第 17 轮 B-M4：上一版把「成本段」写成 `:255-258`，
  名与区间不对齐）：
  1. **PR-1**：只说服务端能力，并**明写这是中间态**。口径：
     「DSH 不再是费用不可用来源：`serverVersion 0.6.0` 起服务端接受它上报的成本；
     计价客户端尚未发布，此间 DSH 行显示为 0 成本且**不再带「费用不可用」标注**，
     待 v0.10.0 客户端与标记回填落地后转为下界显示」。
     这一版必须把「变差」讲白：撤 `costUnavailableSources` 同时撤掉 `billableCostSql`
     （`apps/web/app/lib/usage-cost.ts:8-14` 的 `CASE WHEN source IN (…) THEN 0`）与
     `formatSourceCostNote` 两道保护，历史行是从「诚实的不可用」退到「伪精确的 `$0.00`」，
     不是延续现状 —— §已知边界第 1 段按这个措辞写。
     **本版的实际落地文案比上面这段口径多写了两层**（第 17 轮两席都把这条列为未覆盖，我本轮自己逐句对齐）：
     (a) 明确「也不再享受把不可用来源从**费用合计与排名**里剔出的计价口径」（**只有 `README.md:46` 写了**：
     `skills/tokenboard/SKILL.md:128` 的英文段实际没有这一层，本行原写「两处都写了」与实文不符，PR-1b
     落文时按实文订正（见附录「修订记录」）；§已知边界第 1 段本来就有这条，此前只有 §边界有、§4 没有）；
     (b) 明确「**金额本身不变**（存量行的 `cost_usd` 一直是 0），变的是『这不代表完整账单』那层披露」
     （`README.md:46` 括注、CHANGELOG 第二条同此）。另外 `SKILL.md` 那份是**英文**段落，
     改写时别按中文句对位。Task 8 与 PR-1b 改这四处时要按**已落地的这版**为基准增删，不要退回本节
     这段更短的口径 —— 那会把两道保护的披露删掉。
  2. **发版提交（v0.10.0）**：`AGENTS.md` 只改 **`:183`** 一句（「Grok Build 和 DSH 不提供费用…」）——
     原稿说「两句」不准：`:184` 是通用的 `costUnavailableSources` 派生不变量、`:174` 讲 Antigravity，
     两句都不该动（第 6 轮 A2-P3 指出）。改成「DSH 按内置目录逐事件计价，目录 miss 落 `unpriced` 下界；
     计价客户端发布之前产生的历史 0 成本行仍显示为精确 0，标记回填随后落地」。
     同批改 `docs/specs/go-client-spec.md` 的 DSH 段与 `docs/model-pricing.md`
     （新增一条：DSH 是第 **7** 处非测试的嵌入式目录计价调用点，见 §调研结论 5 的 6 处枚举，
     exact-only 与目录行选择规则同样适用），以及 `deepseekharness.go:6-8`、`contract.go:111-115`（`2353fafa` 后该注释已改写成
     「the three Antigravity histories and Grok Build」，map 从 `:116` 起）、
     `schema.ts:69-74` 三处注释与 `TestNeverReportsCostForDeepSeekHarness`（`:398-408`）
     这条会随行为失效的测试 —— 其中 **`schema.ts:69-74` 与 `contract.go:111-115` 两处注释已在 PR-1
     改完（`72ae02c7`、`2353fafa`），不属发版提交待办**（第 12 轮 A1-P3-1 的后半句，本轮补落文）；
     发版提交真正要改的只剩 `deepseekharness.go:6-8` 包注释与该测试（Task 6 Step 5）；CHANGELOG 落 `[0.10.0]`，同提交改 `clientVersion = 0.10.0`、
     README Client 徽章、SKILL.md latest release 行。
  3. **PR-1b**（原先没有归属，A1-P1-1 附带指出）：标记真正落地时要再改一次同一批文案，把
     「仍显示为精确 0，回填随后」换成最终口径「历史 0 成本行按未定价下界显示」，并在 CHANGELOG
     该段写明受影响范围（DSH 的存量行与引用它们的历史日报）。
     承诺要限定，别写「公开卡片不受影响」这种整句（第 5 轮 A1-P2-1 / B 席同点）：
     标记本身**就是要**改展示（费用变成下界标注）；不受影响的只是
     **摘要 `updated_at`、公开卡片的新鲜度闸门与缓存键**这条链，依据是 §2 的
     「传摘要行原有 `updated_at`」+「缺摘要行的键不建行」。
- `docs/specs/README.md` 索引加本设计行（状态先 draft，实现完改 implemented）。
- CHANGELOG：PR-1 落 `[Unreleased]` 的服务端段（只写宽化，并**写明中间态是显示精度的退步**，
  见上面第 1 版口径），发版提交的 `[0.10.0]` 段见上面第 2 版；PR-1b 的标记回填单独占一个
  `[Unreleased]` 段，随它自己的部署落地。

### 5. 发布顺序与验收

1. PR-1（宽化 + `serverVersion 0.6.0` + 文档）合 master -> Workers Builds 自动部署 chaosyn。
   **PR-1 里不含任何回填代码**（第 3 轮裁定，见 §2）。
2. chaosyn 的部署证据走可见面：`/api/public/version` 与页面 footer 的 `serverVersion` 报 0.6.0
   —— 这才是「目标提交已上线」的证据；`/api/v1/health` 的 `schema.ready === true` 只是 schema 侧
   sanity（回填不在其语义内）。此时本人账号 dashboard 上的历史 DSH 行会变成**精确 `$0.00` 且不再带
   「费用不可用」标注** —— 这是 PR-1 有意造成的显示精度退步（诚实的不可用 -> 伪精确），
   窗口一直持续到 v0.10.0 客户端铺开与 PR-1b 回填落地，见 §4 第 1 版口径与 §已知边界第 1 段。
3. PR-2（Go 逐事件计价 + `sessionusage` 标记 + 测试 + goldens 重铸）过全部门禁后合 master。
4. 发版提交（四处版本面 + 按 §4 第 2 版改文案，含「历史行暂显精确 0、回填随后」）
   -> annotated tag `v0.10.0` -> release ->
   从 release 装一遍验证 -> Release Notes 回写 -> 本机 `tokenboard self-update --tag v0.10.0`
   实测一轮 sync：DSH 行 `costUsd > 0`，与目录单价手算对得上（本机 25 个 session 粗算
   632.8 + 8.4 + 25.1 = **666.3 美元**；cache_write 档贡献 0 是因为该桶本身为 0，不是「未计入」；
   只做数量级对照，不做逐位对照）。
5. **PR-1b（历史标记回填）在 v0.10.0 发布之后单独评审、单独上线**：那时 cutover 常量就是真实发布日，
   不需要哨兵。上线同批要带上 §4 第 3 版文案与它自己的 CHANGELOG 段（第 6 轮 A2-P3 指出
   §5 漏了这一步，导致 §4 的第 3 版没人认领）。先在私人 CF（`tokenboard.431695.xyz`，本机有 D1 权限）过完 §2 列的硬门禁
   （`EXPLAIN QUERY PLAN`、`<=` 边界、页预算、`db.batch` 计数回归），再用 `wrangler d1 execute` 的只读
   计数证明整轮收敛（谓词不再命中、分页推进、换代次重开，以及 §2 停滞判据要的那次状态行读 ——
   四列游标与 `updated_at`，chaosyn 侧本机账号做不到、只做本人账号抽样）—— 所有远端只读计数一律用
   `wrangler d1 execute <DB> --remote --yes --config <私人 CF 目标>` 配 **`--command` 一条语句**
   （或一个文件只放一条语句的 `--file`），**一次调用只问一条**：多条语句共用一个 `--file` 时，
   `--json` 的 `results` 只剩批次汇总（`Total queries executed` / `Rows read` / `Rows written`），
   每条 SELECT 的结果行被静默丢掉而退出码仍是 0（本机 2026-12-29 实测，见 §2 门禁判据 4）—— 拿到输出后
   要确认那一行真在，否则就是「什么都没读到」被读成「已证明收敛」。
   旗标口径同 §2 门禁判据 4（不带 `--yes` 会 silent green，不带 `--config` 可能打错库）。
   chaosyn 的 D1 与 Worker 日志本机账号
   都够不到，那边只做本人账号抽样；「整轮在 chaosyn 跑完」无法证明，写进边界而不是假装验收得下来。

   取数 SQL（**拆成两次调用**，每次只发下面一条；谓词刻意不带 `LIKE`/`GLOB` —— D1 对模式串有 50 字节
   上限，`instr()` 不受它管）：

   ```sql
   -- 第 1 条：收敛与重开计数。usage_pending / report_pending 归零 = 整轮扫尽；
   -- usage_pending > 0 而游标不动 = §2 的停滞；usage_keys_pending 与第 2 条的 phase 合起来读，
   -- 就是 §已知边界第 3 段**迟到类**的探测器（见本节末尾）。
   SELECT
     (SELECT count(*) FROM daily_usage WHERE source = 'deepseek-harness') AS dsh_rows,
     (SELECT count(*) FROM daily_usage WHERE source = 'deepseek-harness' AND cost_usd = 0
        AND unpriced = 0 AND usage_date <= '2026-12-28') AS usage_pending,
     (SELECT count(*) FROM daily_usage WHERE source = 'deepseek-harness' AND unpriced = 1) AS usage_marked,
     (SELECT count(DISTINCT user_id || '|' || usage_date || '|' || source || '|' || model)
        FROM daily_usage
       WHERE source = 'deepseek-harness' AND cost_usd = 0 AND unpriced = 0
         AND usage_date <= '2026-12-28'
         AND (input_tokens > 0 OR output_tokens > 0 OR cache_creation_tokens > 0
              OR cache_read_tokens > 0 OR total_tokens > 0)) AS usage_keys_pending,
     (SELECT count(*) FROM daily_report_history
       WHERE instr(source_split, 'deepseek-harness') > 0 AND unpriced = 0
         AND report_date <= '2026-12-28') AS report_pending,
     (SELECT count(*) FROM daily_report_history WHERE unpriced = 1) AS report_marked;

   -- 第 2 条：§2 停滞判据要的那次状态行读（四列游标 + updated_at；行不存在 = 这一代还没开跑）。
   SELECT id, phase, cursor_user_id, cursor_usage_date, cursor_source, cursor_model,
          completed_at, updated_at
     FROM usage_summary_backfill_state
    WHERE id = 'dsh-unpriced-backfill@2026-12-28';
   ```

   这一段同时是 §已知边界第 3 段**迟到类**的探测器与 `CHANGELOG.md` 重开判据 (ii) 的取数入口：
   `usage_keys_pending > 0` 且第 2 条已显示 `phase = 'done'`，就是「界内还有行没被标、而这一代已经收口」，
   按 §2「重开只靠换代次」走一次代码提交。
6. 任何一步失败按发版规则回滚或修复重发，不留不可下载版本。

### 6. 测试与门禁清单

- Go：`cd clients/go && go test ./... -race -count=1`，另按客户端约定补
  `go vet ./...` 与 `GOOS=windows go build ./...`。
- DSH 新用例：可定价模型 -> `costUsd > 0`；目录 miss -> `unpriced: true`；
  root `defaults.mode: "display"` 下仍按目录计价；`overrides` 命中改价；exact-only 键不被别的键顶替；
  空名 / 超长被截断名 -> 打标不静默记 0；cacheWrite 全按 5m 档；Prepare / WithCatalogueOverrides
  任一失败 -> 来源失败；跨峰谷窗口的同模型多事件 -> 各自按发生时刻计价。
  **`LoadEmbeddedCorpus` 失败这条只做行为、不做用例**：三支的 error 都必须向上抛、都不静默回退零成本，
  要求写在 §3 第 3 条「计价接线与 `ccusagetool/native.go:324-346` 同形，但错误一律向上抛」；先例实测是 `ccusagetool/native.go:333-336`（`LoadEmbeddedCorpus` 的 error
  直接 return）与 `:337-342`（`WithCatalogueOverrides` 同形），`nativepricing/corpus.go:186-190` 的注释写明
  「every failure is returned as an error」，`pricing/config.go:102` 的 `Prepare` 在 `:115-116` 抛错。
  真实目录已 embed 进二进制，加载失败只可能是构建期的嵌入资源损坏或读盘/解析出错（两种都走同一个 error 返回）；
  `nativepricing` 里有一个未导出的测试缝
  `loadCorpus(fsys fs.FS)`（`corpus.go:194`，`LoadEmbeddedCorpus` 直接调它，靠替换 `fsys` 测坏语料），
  但 provider 侧的 `LoadEmbeddedCorpus()` 调用本身没有注入点，为这一支再往生产路径塞可覆盖的 var
  接缝不划算 —— 这条裁定写在计划 Task 6 Step 1 的用例表里，所以用例只落另两支真能注入的入口：坏 `TOKENBOARD_CCUSAGE_CONFIG` 触发
  `Prepare`、被 `nativepricing/overrides.go:56` 转 `:60-72` 逐条拒的条目触发 `WithCatalogueOverrides`（`:70` 取字段、`:71-72` 才是 `return Corpus{}, fmt.Errorf(...)` 的拒点），
  `LoadEmbeddedCorpus` 一支记为**未覆盖 + 代码走查**
  （第 13 轮 A1-P2-1：我上一版把依据写成 `provider.go:91-94,99-101,105-112` 与「§3.3 明确不做」——
  DSH 路径没有 `provider.go`，本文也没有 §3.3 这个小节号，两处都没法复查）。
- 共享层回归：`sessionusage` 的 pi（`costAvailable=true`，无 miss）与 grokbuild（`false`）行为不变，
  且 `costAvailable=false` 时绝不发出 `unpriced`（否则 `contract.Validate` 该拒绝）。
  同一 `(date, model)` 内一行 miss、一行有价 -> 快照打标且 `costUsd` 只是已定价部分。
- **PR-1b 的回填用例**（新文件 `apps/web/app/features/ingest/dsh-unpriced-backfill.sqlite.test.ts`，
  先红后绿；整个文件随 PR-1b 走，不在 PR-1）：cutover **当日**及其之前且 `cost_usd = 0` 的 DSH 设备行
  被标（钉 `<=`，把 UTC+ 时区的漏标窗口缩小、不是消除，见 §2 与 §已知边界第 3 段）；
  cutover 之后、或 `cost_usd > 0` 的行一律不动；
  四桶有量但 `total_tokens = 0` 的行也要标（钉住谓词不只依赖 total）；反向同理，四桶全 0 而
  `total_tokens > 0` 的键也要标（钉住 `OR total_tokens > 0` 这一臂——usage-core 不要求 total 等于四桶之和，
  删掉该臂时其余用例仍全绿，所以两向都得钉）；同键多设备行在一页里只出现一次
  （钉 `DISTINCT`）；**混合值键**（同键下 A 设备行 `cost_usd = 0`、B 设备行 `cost_usd > 0`）只标 A ——
  钉的是 §2 新加的 UPDATE 行级谓词，光靠选页时判一次挡不住（B 路 P2-1，缺这条用例就是漏防）；
  分页推进与游标续跑（含 `report` 阶段 `(user_id, report_date, schedule_slot)` 到四列游标的映射）；
  阶段切换时四个游标列被清空（否则 `user_id` 较小的报告被跳过）、未知 `phase` 是报错跳过而不是静默回退
  （不复用 `repository/daily-self-heal.ts:146` 那个「未知即回退」的白名单）；
  40 键一页时单页写语句数小于 `d1MaxBatchStatements`；同一页连跑两次与跑一次结果相同
  （页写与游标写不原子的幂等前提）；换掉代次标签就重开一轮（不再有 30 天自动重入，也别把它加回来）；
  同页调用 `prepareSummaryRefresh` 时传入摘要行**原有的** `updated_at`，断言标记落地而
  `daily_usage_summary.updated_at` **不变**，并顺带断言公开卡片仍走 rollup 缓存分支
  （`public-card/service/totals.ts:92/114` 的闸门为假）—— 三路评审都撞在这个坑上，
  只断言「派生值一致」挡不住时间戳被推走；**摘要行缺失的键既不建行也不 refresh**
  （与 §2 成对的断言：查该键在 `daily_usage_summary` 里仍无行、而设备行已被标记）——
  第 6 轮 B 席拦到这里残留的旧说法「缺行才用 tick 时间戳建行」，与 §2 正面对撞；
  历史日报侧只补标记：断言 `top_models` 的嵌套 JSON 逐字节未被改写（这条边界是被声明的，不是巧合）；
  同键下「legacy 行 + 已计价的现役设备行」时，标 legacy 行**不改变**摘要
  （钉 `refresh.ts:92-101` 的遮蔽语义，防止后来人把它当 bug 修成来源特例）；
  取现有摘要时间戳的读按 `summaryRefreshCheckChunkSize = 24` 分块（钉每条语句 100 绑定上限，
  不是一页一条读完 40 键）。
- **PR-1b 的收敛用例**（A2-P1-1 与 B-P1-1 要求把竞态写成可验证规则）：同一 payload
  （token 桶、`costUsd`、`unpriced` 全同）重传后，服务端已标的 `unpriced = 1` 必须保留
  —— `upsert.ts:265-268` 的 WHERE 让 UPDATE 整条跳过，所以「旧客户端每轮把标记覆回 0」不成立；
  行内容真的变了，就以客户端自己发的标记为准，v0.10.0 已计价的行不得被回填结果挡住。
- **PR-1b 还要钉的三条**（第 5 轮 B 席 P3-6 / P3-7 与 A1-P3-7）：
  （i）runner **每 tick 都跑、不受 `isDailyMaintenanceWindow` 门控** —— 这条要能被测试抓住
  （断言一个非维护窗口的 tick 也会推进游标），否则实现里顺手加门控不会变红；
  （ii）`instr` 命中的是**顶层** `source_split` 而不是 `top_models` 的嵌套 `sourceSplit` ——
  夹具必须造一份「只在 `top_models` 里出现 DSH、顶层没有」的对照行，选错列的用例才会红；
  （iii）「一条 UPDATE 覆盖同键全部 `device_id`」与「行级谓词只标 cost 0 的行」两条要在同一个用例里成立。
  另补六条（第 6 轮 B 席 P3 起逐轮累积；第 8 轮 B 席指出「另补两条」实际挂了三条，第 9 轮 B 席又指出改成
  「三条」后已挂 (iv)–(vii) 四条，第 10 轮 B 席新增 (viii)，第 13 轮 A1-P3-7 新增 (ix)
  —— 这类计数必须按条目数数出来，不能抄上一轮的数）：（iv）`done` 之后的 tick 必须**零写**（断言 `db.batch`/`run` 未被调用，
  而不是只断言返回值 0 —— 否则「短路后仍然扫一遍」这种实现不会被抓住）；
  （v）阶段切换发生在同一次调用内还是下一次调用内要说清并钉住（本设计取「同一次调用内只推进一个阶段，
  切换留到下一次 tick」，与 `repository/daily-self-heal.ts:88/:109/:121` 的每 tick 一阶段一致）。
  （vi）**顶层 `cost_usd > 0` 且 `source_split` 含 DSH 的报告必须被标**（第 7 轮 A1-P3-4）：
  这条用例专门挡住「日后有人为了与 `usage` 阶段对称，把 `cost_usd = 0` 加回 report 的 UPDATE」——
  加了它这条用例就会红（现在的用例两边都不红）。
  （vii）**report 的 UPDATE 不得改 `updated_at` / `generated_at`**：断言标记落地而这两列逐字节不变
  —— §2 的写形状承诺，第 8 轮 B 席指出它原先只写在正文、没条目化成可写的用例。
  （viii）**停滞判据两维都要能被用例抓住**（第 10 轮两席；形状按第 11 轮 A1-P3-4 改成故障注入）：
  `cursorAdvanced` 维 —— 夹具里把游标写吞掉、runner 仍正常返回，断言写后那行为 `false`
  （按「算出的新游标 ≠ 载入游标」写的实现这行永远为真，判据形同虚设、用例也会跟着假绿）；
  `marks` 维**不能靠并发抢改造**（sqlite 测试是单线程的，而且选页与 UPDATE 谓词同源，正常实现根本产不出
  「命中却不标」）—— 改为**故意写坏绑定**：让行级 UPDATE 的 `usage_date` 绑成页里不存在的日期
  （或加一条永不成立的条件），使选页命中 N 个键而 UPDATE 命中 0 行，断言这行报 `marks = 0` 而不是键数。
  观察通道沿用本仓既有写法：`vi.spyOn(console, 'info'/'error')` 捕获后按消息内容断言，
  先例见 `apps/web/app/db/worker-schema.sqlite.test.ts:462,469-470,488`（那里 spy `console.error`
  并断言某条命名消息出现 / 不出现）。`marks` 取数口径按 §2 的可观测面（只对构造时登记进 `updateIndexes` 的那些语句求和，缺值按 1 计），
  不是 `statementChanged`（那是布尔）。
  同时断言写前那行在命中键数 > 0 时已发出（崩在写阶段也留痕）。
  **并且必须有一页把「有摘要行的键」和「缺摘要行的键」混在一起**（守第 14 轮 A1-P1-2：页内条数不等时，
  任何按奇偶或每 N 条取样的实现都会错位）：断言这一页的 `marks` 等于两条真 UPDATE 影响的行数之和，
  既不是键数的一半、也不是把 refresh 计入后的偏大值。缺这条，奇偶取样那种写法能通过前面所有用例，
  却在存量回填最典型的形状上报错数。
  （ix）**空 tick 与有活 tick 的发行数必须是可断言的两种形状**（守第 13 轮 A1-P1-1 并出来的那条口径）：
  造一份「载入游标已指向末页之后、本页无键」的状态行，断言那一 tick 的 `console.info` 里**只出现**
  `sweep-complete` / `no-work`、**不出现**页级两行；再造一份「本页有 N 个键且这是本轮最后一页」的状态，
  断言它照发两行。缺这条守卫的话，实现给空 tick 照旧印页行也不会变红，第 12 轮 B-P3-1 那个假停滞链就回来了。
- **旧状态行永不清理**，列为接受项（第 6 轮 A1-P3-4 / A2-P3-2：全仓没有删
  `usage_summary_backfill_state` 行的路径，`backfill.ts` 与 `daily-self-heal.ts` 都只 upsert）。
  换代次会留下一枚历史行，最多几枚，量级无害；不去新建清理逻辑（多一条删除路径的风险大于收益）。
- **PR-1 的验收必须包含文案全文反查**（A1 上轮提的口径，第 5 轮指出我只写在 §1 没进 §6）：
  改完后跑 `rg -l 'deepseek-harness|DeepSeek Harness'` 与
  `rg -l '费用不可用|report no cost|不提供费用'` 取交集，命中集逐条归类为「已改」或
  「不改 + 理由」，并把这份清单贴进 PR 描述；`pnpm test` 绿不能替代它（文案不派生自常量）。
- **PR-1 不动** `runDailyUsageSelfHeal` 的三阶段，也不动既有
  `apps/web/app/features/ingest/daily-self-heal.sqlite.test.ts:81-93`（写死「walks its three phases
  over three calls」与多处 `toBe('done')`）。PR-1b 往 `runScheduledTasks` 加一路 runner 时，
  `apps/web/app/server.test.ts:1003`（`db.batch` 恰好 1 次，注释 "One batch from the summary backfill"）
  与 `:1099`（`(4)` 次）的精确计数断言会受影响，必须一并改 —— 原稿「零回归、不动既有测试」的说法撤回。
- preview goldens：`clients/go/internal/cli/testdata/preview-goldens/deepseek-harness.json` 必须重铸
  （`UPDATE_PREVIEW_GOLDENS=1 go test ./internal/cli -run TestPreviewGoldensMatchFixtures`）并逐行 diff 审查；
  夹具语料现在全部早于 `deepSeekV4PricingCutoffMillis = 1786896000000`（2026-08-16T16:00Z），
  要补一条 cutoff 之后、跨峰谷窗口的 `deepseek-v4-pro` 事件，否则金样本永远覆盖不到峰谷分支。
- TS：`pnpm --filter @tokenboard/usage-core test`；Web 侧
  `pnpm --filter @tokenboard/web test -- app/db/worker-schema.sqlite.test.ts`（本设计不该再改它，
  跑它是为了证明没有回归）与 `pnpm test`、`pnpm typecheck`、`version.test.ts`、`deploy-config.test.ts`。
- skill：`node --test skills/tokenboard/scripts/*.test.mjs`（SKILL.md 文案改动后跑一遍）。
- 真机：升级 v0.10.0 后跑一轮 `sync`，核 DSH 行费用与 `unpriced`，再抽查 dashboard / 排行榜 / CSV /
  公开卡片 / 历史日报的展示口径。

## 已知边界与接受项

- **三段窗口**，方向各不相同，逐条写清（A1-P2-3：原稿把最后一段写成「cutover 之后写入的行」，
  按 `usage_date` 说才是 `usage_date > cutover`）：
  1. PR-1 合入到 v0.10.0 发布之间：**显示精度比现状退步**（第 4 轮 A1-P1-1）。撤 `costUnavailableSources`
     同时撤掉 `billableCostSql`（`apps/web/app/lib/usage-cost.ts:8-14`）与 `formatSourceCostNote`
     两道保护，旧客户端上传的 `costUsd = 0` 行不再被标成「费用不可用」，而是显示成伪精确的 `$0.00`；
     回填此时还没上线（已拆到 PR-1b，排在发版之后）。这是为了守住「服务端先宽化」而主动接受的窗口，
     缩短它的办法是让 PR-2 与发版紧接 PR-1（见 §5 第 1、3、4 步），而不是回退宽化。
  2. v0.10.0 发布到 PR-1b 上线之间：新客户端的行正常，未升级用户的行仍是精确 `$0.00`。
  3. PR-1b 之后仍剩下的：回填覆盖 `usage_date <= 2026-12-28`（选页按四桶或 total_tokens 任一有量挑键、
     `cost_usd = 0` 的行；同键零桶兄弟行随键一并被标）与 `report_date <= 2026-12-28`
     （顶层 `source_split` 含 DSH）。两类界外行都不会被补标 —— `usage_date > cutover`
     且由未升级客户端写入的行只能靠客户端升级消除，`report_date > cutover` 的报告同理。再加**第三类
     界内残量：整轮扫尽之后才上传的界内行**。一条 `usage_date <= cutover` 的行如果落在回填跑完之后，
     永远等不到标记 —— `phase = 'done'` 是终态、游标只前进不回退（见上面 §2「重开只靠换代次」），
     所以它显示成没有标注的精确 `$0.00`，与界外行同一个漏标方向，同样只能靠换代次重开补标。这一类
     此前不在任何文案里（五个用户面读起来都像「界内必被标」），而重开判据原本只数
     `usage_date > cutover` 的命中，等于连「该重开了」的信号都看不见；判据已同时数「界内仍
     `unpriced = 0 AND cost_usd = 0` 且所属键有 token 量」的行（§2 同条与 `CHANGELOG.md` 的
     `[Unreleased]`）。为这一类加周期性重扫仍然否掉（成本，理由见 §2「代价要说准」那条），CAS 式重入
     不属本次修复 —— 代价写在这里：状态行 UPSERT 没有 CAS，两个 isolate 在同一 tick 读到同一页时结果
     仍然一致（行级 UPDATE 自带 `unpriced = 0` 守卫，标记不会重复计），但若一方已推进到 `done`、
     另一方仍持旧页，后者的无条件写会把 `phase` 退回上一代。后果是**整代重跑一遍**：幂等、不会写坏
     任何值、多打一行 `complete`、多吃一份 D1 读。这与仓内 `backfill.ts`、`daily-self-heal.ts` 的状态
     写同形状（都是无条件 UPSERT），15 分钟 cron 上的跨 isolate 并发本就罕见，所以按裁定不做 CAS，
     不做的前提是这条代价有人看得见。
  接受：不做服务端按来源特例（会硬编码来源列表），也不为此推迟宽化（会违反「先宽化后收紧」）。
- **服务端改 `unpriced` 会让行值与该行 `snapshot_hash` 的 payload 不再一致**（`snapshotHashPayload`
  含 `unpriced`，`schema.ts:195-210`），而 `/check` 只比哈希（`ingest/service.ts:35-42`）。
  第 3 轮 B-P1-1 要求把竞态规则写全，而不是只声明例外。三条收敛规则（两条已被 §6 的用例钉住）：
  1. 同 payload 重传：`upsert.ts:265-268` 要求哈希不同才更新 -> UPDATE 整条跳过 -> 服务端的标记存活，
     `/check` 也不会把它判成缺失，不产生重复上传（B-P1-1 的「反复覆盖、重复上传」在两处守卫下不成立，
     我回源码核过）。
  2. 行内容变化（新客户端计价、或该日继续产生用量）：以客户端自己发的标记为准，这是正确的让位。
  3. 被 2 改回 0 且确实该标的行：靠下一次换代次的回填重扫（不做定时重扫，见 §2）。
  这是本设计有意造成的例外：动的是「完整性标记」，不是 token 或金额，`snapshotHash` 仍是行身份，
  不改身份/金额语义。这也是它与被否决的 B2 的区别 —— B2 改的是**入账金额**，会让行值与自身哈希在
  每次 ingest 上都不一致，且金额随目录同步漂移。若将来有代码假设「行业务值 == 该 hash 的 payload」，
  这批行会绊倒它：写在这里作为该假设的例外清单。
- **哨兵值取消**：回填拆到 PR-1b 之后，实现时已有真实发布日，`dshPricingCutoverDate` 不再取
  `9999-12-31`，也就不需要「成对常量 + 不变式测试」这套自我约束。代价是历史标记的落地时间整体后移：
  PR-1 到 PR-1b 之间，历史行一律按精确 `$0.00` 显示（见上条第 1、2 段）。
  两个方向都写清：`usage_date <= cutover` 会把发布当日本地日期的真免费行也可能标成下界（保守），
  而 `usage_date > cutover` 的未升级客户端行不会被标（漏标）。
- **`cost_usd = 0` 与「真实免费价」同形**（B-P2-4）：`nativepricing/cost.go:160-173` 命中目录后
  走 `CostFromPricing`，算出 0 也是有效价且 `missingPricing` 为 false，所以一个真免费模型的行与
  「从没算过钱」的行在 D1 里长得一样。改用 `<=` 之后，发布当日本地日期上 v0.10.0 客户端写入的
  真免费行会被误标成下界。影响方向是保守的（把精确 0 说成下界，不算错钱）。
  能消除它的判据是 `device_installations.client_version`（migration 0044 起随 ingest 刷新）join
  `daily_usage.device_id`，但 SQL 里要比 semver（`'0.10.0' < '0.9.0'` 字符串序是反的），
  且没有 installation 行的设备会被整批漏掉；`client_version` 本身可空（`0022_device_installations.sql:7`
  是 `client_version TEXT`，无 NOT NULL），空值既可能是旧客户端也可能是没上报 —— 所以 PR-1b 先用
  「谓词窄 + 方向保守」承担，版本判据作为可选改进记在这里。
- **`report` 阶段没有「这份报告的金额本来是否完整」的判别位**（第 4 轮 A1-P2-3）：
  `daily_report_history.source_split` 只有每个来源的 token（`report-queries.ts:162-180`），
  没有每个来源的金额，所以没法判「这份报告的 DSH 部分当时是有价的」。
  于是 `report_date = cutover` 且由计价客户端产生的**完整**报告也会被标成下界 —— 方向同样是保守的
  （说「金额可能偏低」而实际不偏低），代价是这类报告的费用注释失真一次。
  A1 建议用 `generated_at` 做判据，**不采纳**：日报是按日生成的，发布之后生成的报告仍可覆盖
  cutover 之前的用量，按 `generated_at` 过滤会把这批漏掉，而漏标比保守误标更坏。
- **两个阶段的量级判别位不对称**（复审 opus 席提出，与上一条同族）：`dsh-usage` 的选页带
  「所属键有 token 记录」这一条件（`input` / `output` / `cache_creation` / `cache_read` /
  `total_tokens` 五个 OR），`dsh-report` 的候选**没有任何 token 量条件** —— 只看
  `unpriced = 0 AND report_date <= ? AND instr(source_split, 'deepseek-harness') > 0`。于是一份
  DSH 份额实际为 0 token 的报告也会被标成下界。方向同样是保守误标（把精确说成下界），不是漏标。
  用 `json_each(source_split)` 在选页里比出该来源的 `totalTokens > 0` 来挡这批**评估后不做**：每页要多
  一次 JSON 展开、把一条本来有界的索引扫描换成逐行展开，换来的只是消掉一类方向无害的误标，不划算；
  记在这里，别让下一个人以为两阶段的保守误标范围一样大。
- **历史日报只补标记、不重算金额**：0043 已确立日报是 point-in-time 快照、标记无法事后重算，
  所以这里只把「当时这份报告的费用是下界」补上，报告里的金额保持当时的口径。
- **峰谷与 v4.1 静态价是待核项，不是结论**：`deepseek-v4.1-flash` 不在 schedule 表内 → 走静态目录价
  （`pricing_at.go:34-40/165-172`）。若 DeepSeek 官方对 v4.1 也有分时牌价，静态价会系统性偏。
  发版前对照官方价页核一次，结果写进发版说明；纠错走目录侧，不在 DSH provider 里做例外。
- **目录里 deepseek 系价格若有误**，本方案按目录面值入账，不在采集端打补丁。
- 未来 dsh 会话格式 >4：继续 fail-closed 报来源失败，发版周期跟 npm latest 核对。
- **PR-2 不顺带给既有调用点补守卫**：`cli.go:1381`、`claudecode/routing.go:292`、
  `adapters/claude/cost.go:56` 三处 `WithCatalogueOverrides` 无 override 时也照付深拷贝
  9909 条目录的钱。改它们属另一件事（跨 provider 的性能修整），本次只做「新代码带守卫」。
- **DSH 不参与 v0.8.0 的网关路由归因**：开关与账本 join 在 `internal/collect/routing_switch.go`
  与 `internal/collect/routing/`，provider 侧只有 `providers/claudecode` 导入了 `collect/routing`
  （`native.go:24`、`routing.go:9`），`deepseekharness` 包无该依赖。本次逐事件计价不改变这一点；
  反过来说，路由归因引入的 model 别名也不会流进 DSH 的计价键。
- **chaosyn 侧的回填可观测面为零**：§2 的页级两行日志与那条二维停滞判据（两维都以「本页命中键数 > 0」为前提：
  连续 20 行 `cursorAdvanced = false`，或连续 20 行 `marks = 0`；本页无键的 tick 只发一行
  `sweep-complete` / `no-work` 并把两维清零，不参与计数），
  在本机账号够不到 Worker 日志的上游部署上**没有读者**，那边只能靠本人账号历史行是否变成下界间接判。
  也就是说「PR-1b 在 chaosyn 静默卡住」是一个已知且无法主动发现的状态，接受它是因为没有权限通道，
  而不是因为它不会发生（第 7 轮 B 席 P3 / A1-P3-3 同点）。
- 未覆盖：线上 models.dev 当前条目、chaosyn 生产库行数与回填实际耗时、`mode: "display"` 的真实用户
  触达面、chaosyn 上回填整轮是否跑完（本机账号无 D1 与日志权限，见 §5 第 5 条）。

## 附录：评审轮次记录

### 被否掉的载体（三轮独立评审各自否掉一版，留原文避免第四次重走）

第 1 轮否掉的 **worker-schema 托管步骤承载回填**，四条依据：

1. `worker-schema.ts:227` 无条件给每步生成 `probeSql(step.targets)`，数据步骤没有「表 + 列」可填，
   产出的探针是 `SELECT () AS ok`（语法错误）-> 探针抛错 -> `schema.ready` 变 `null`，
   把一条告警通道变成常红。
2. 与 `worker-schema.sqlite.test.ts:240/291-303/322-329` 三道断言正面冲突（每步必须声明 targets、
   探针必须可跑、门禁集合必须与 `verify-worker-schema.sql` 整集合相等）。
3. 与 `apps/web/deploy-config.test.ts:548` 的门禁集合比对冲突。
4. 该机制的语义是「补列」，被设计成在**每个请求入口**与每个 cron tick 幂等应用
   （`apps/web/app/server.ts:50` 在任何路由读列之前、`server.ts:260` 在 cron 开头；
   `health.ts:33` 只是只读探针的上报侧），把一次历史 UPDATE 放进去等于把它挂进读热路径。

第 2 轮否掉的 **给 `runDailyUsageSelfHeal` 加第四个阶段**，四条依据（路径已修正为
`apps/web/app/features/ingest/repository/daily-self-heal.ts`，原稿引文漏了 `repository/`）：

1. `0018_usage_summary_backfill_state.sql:4-7` 的游标只有四列、无 `device_id`，五元组键集游标存不下。
2. 每个阶段各自 `return`（`:88/:109/:121`），一个 tick 只推进一个阶段，
   所以「标完紧接着推到摘要」不成立。
3. 跨天重启入口硬编码 `phase = 'summaries'`（`:57-61`），`readState` 又把未知阶段静默退回
   `'summaries'`（`:146`）-> 新阶段跑完永不重入。
4. 新阶段若排在 `summaries` 前，会让全平台自愈停摆若干天；既有
   `daily-self-heal.sqlite.test.ts:81-93` 明确钉着「三阶段、三次调用后 done」。

第 3 轮不再换载体，而是**换范围**：回填整体拆成 PR-1b，排在 v0.10.0 发版之后
（裁定与理由见 §2 首段）。顺带消失的三个复杂度：哨兵常量、成对版本号不变式测试、30 天自动重入。

### 轮次台账

| 轮次 | 被评稿基线 | 行数 | 评审者 | 报告 | 结论计数 |
| --- | --- | --- | --- | --- | --- |
| 1 | `9622fd256bd8b4383512a39063dba02123a8e4ef` | 177 | A1 只读 subagent（事实与代码一致性） | `/tmp/dsh-design-review/round1-A1.md` | P0 1 / P1 3 / P2 5 / P3 3 |
| 1 | 同上 | 177 | A2 只读 subagent（机制与项目约定） | `/tmp/dsh-design-review/round1-A2.md` | P0 0 / P1 5 / P2 8 / P3 2 |
| 1 | 同上 | 177 | B codex 0.180.0 只读（`-c project_doc_max_bytes=0`，独立整份评审） | `/tmp/dsh-design-review/round1-B.out` | P0 2 / P1 8 / P2 3 / P3 1 |

| 2 | `e2c6f876e0e53833d4aa02c9b05533419d725f5f` | 327 | A1 原评审者续跑（只读 delta + 新内容） | `/tmp/dsh-design-review/round2-A1.md` | P0 2 / P1 4 / P2 5 / P3 3 |
| 2 | 同上 | 327 | A2 原评审者续跑（只读 delta + 新内容） | `/tmp/dsh-design-review/round2-A2.md` | P0 0 / P1 5 / P2 7 / P3 4 |
| 2 | 同上 | 327 | B codex 原会话 resume（只读） | `/tmp/dsh-design-review/round2-B.out` | **未产出**：0.180.0 在 748,994 token 处 `stream disconnected`，退出码 1、无报告 —— 按约定该轮 B 座不算完成，第 3 轮换**新 codex 会话**顶替并在下表注明 |
| 3 | `44ca952eaf162214a60fa7e23aac0482e471890d` | 382 | A1 原评审者续跑（只读 delta + 新内容） | `/tmp/dsh-design-review/round3-A1.md` | P0 0 / P1 1 / P2 4 / P3 4 |
| 3 | 同上 | 382 | A2 原评审者（中途 `API Error: unexpected EOF`，按指令只补写报告、不重做核证） | `/tmp/dsh-design-review/round3-A2.md` | P0 0 / P1 3 / P2 6 / P3 5 |
| 3 | 同上 | 382 | B 新 codex 会话顶替（0.180.0，read-only，`-c project_doc_max_bytes=0`） | `/tmp/dsh-design-review/round3-B.out` | P0 0 / P1 3 / P2 5 / P3 0 |
| 4 | `1f9f76a33f161ea453ba0d61759c7b612f8bca2b` | 517 | A1 原评审者续跑（只读 delta，比较基线 `44ca952e`） | `/tmp/dsh-design-review/round4-A1.md` | P0 0 / P1 1 / P2 3 / P3 5 |
| 4 | 同上 | 517 | A2 原评审者续跑（只读 delta） | `/tmp/dsh-design-review/round4-A2.md` | P0 0 / P1 0 / P2 5 / P3 7 |
| 4 | 同上 | 517 | B 座 codex 0.180.0 整份 delta：218,709 token 处 `stream disconnected`、无报告 —— 该次不算完成 | `/tmp/dsh-design-review/round4-B.out`（空） | 未产出 |
| 4 | 同上 | 517 | B 座换窄口径重试（只评 §2）：59,435 token 后同样断流（`Reconnecting 1/5…5/5`）—— 仍不算完成 | `/tmp/dsh-design-review/round4-B2.out`（空） | 未产出 |
| 4 | 同上 | 517 | **B 座换人**：按全局 §13（同一轮反复中断就换 Claude Code 顶上）改用 Claude 新只读子代理，brief 不带任何前席结论 | `/tmp/dsh-design-review/round4-B3.md` | P0 0 / P1 1 / P2 3 / P3 7 |
| 5 | `004d7a97ce45242d8af66ad93f53de65db8cc31c` | 636 | A1 原评审者续跑（只读 delta，比较基线 `1f9f76a3`） | `/tmp/dsh-design-review/round5-A1.md` | P0 0 / P1 0 / P2 1 / P3 7 |
| 5 | 同上 | 636 | A2 原评审者续跑（只读 delta） | `/tmp/dsh-design-review/round5-A2.md` | P0 0 / P1 0 / P2 3 / P3 6 |
| 5 | 同上 | 636 | B 席（续用第 4 轮换人的 Claude 只读子代理；codex 连续两轮 0 字节未产出） | `/tmp/dsh-design-review/round5-B.md` | P0 0 / P1 0 / P2 0 / P3 9 |
| 6 | `2b7ea908f732a374e8aa6a13bd1ea9e5790381c3` | 710 | A1 原评审者续跑（收口：三态 + 能否进开发） | `/tmp/dsh-design-review/round6-A1.md` | P0 0 / P1 0 / P2 2 / P3 4 |
| 6 | 同上 | 710 | A2 原评审者续跑（收口） | `/tmp/dsh-design-review/round6-A2.md` | P0 0 / P1 0 / P2 1 / P3 5 |
| 6 | 同上 | 710 | B 席（Claude 换人席，第 5–6 轮同一席） | `/tmp/dsh-design-review/round6-B.md` | P0 0 / P1 1 / P2 1 / P3 4 |
| 7 | `37f45fe6c7021ce4cca26eec84bacfb7c36c4fd5` | 774 | A1 原评审者续跑（确认性：只判第 6 轮六处修订） | `/tmp/dsh-design-review/round7-A1.md` | P0 0 / P1 1 / P2 1 / P3 4 |
| 7 | 同上 | 774 | B 席（第 5–7 轮同一席） | `/tmp/dsh-design-review/round7-B.md` | P0 0 / P1 1 / P2 1 / P3 5 |
| 7 | 同上 | 774 | A2 席**未跑**（非中断：我把该轮收窄成两席，理由与影响写在文档头，按 §13 记为缺席而不是漏记） | 无 | 不适用 |
| 8 | `3edda4f5975d25f25b94a13bac7bbcd9394a4c33` | 819 | A1 原评审者续跑（确认性：只判第 7 轮六处修订） | `/tmp/dsh-design-review/round8-A1.md` | P0 0 / P1 0 / P2 0 / P3 4 |
| 8 | 同上 | 819 | B 席（第 5–8 轮同一席） | `/tmp/dsh-design-review/round8-B.md` | P0 0 / P1 0 / P2 0 / P3 6 |
| 8 | 同上 | 819 | A2 席**未跑**（同第 7 轮：该轮只核六处落点，两席足够，理由写在文档头） | 无 | 不适用 |
| 9 | `bfd1b8e5caceb869d2743d635f2b8819cd17c93e` | 833 | A1 原评审者续跑（确认性：只判第 8 轮十条 P3） | `/tmp/dsh-design-review/round9-A1.md` | P0 0 / P1 0 / P2 1 / P3 3 |
| 9 | 同上 | 833 | B 席（第 5–9 轮同一席） | `/tmp/dsh-design-review/round9-B.md` | P0 0 / P1 0 / P2 0 / P3 4 |
| 9 | 同上 | 833 | A2 席**未跑**（确认轮，两席足够） | 无 | 不适用 |
| 10 | `b0905a590c7defb9d07ac33b51370b81bc294846` | 874 | A1 原评审者续跑（确认性：只判第 9 轮八条） | `/tmp/dsh-design-review/round10-A1.md` | P0 0 / P1 0 / P2 1 / P3 4 |
| 10 | 同上 | 874 | B 席（第 5–10 轮同一席） | `/tmp/dsh-design-review/round10-B.md` | P0 0 / P1 0 / P2 1 / P3 2 |
| 10 | 同上 | 874 | A2 席**未跑**（确认轮）；另有独立**计划评审席**并行评 `docs/superpowers/plans/2026-12-27-dsh-cost-pricing.md`（只覆盖 `b0905a59` 那份 blob `f04b434a…`；此后计划又改了多笔，笔数按 `git log --oneline b0905a59..HEAD -- <plan 路径>` 现取），已按新 blob 补 delta 复核 | `/tmp/dsh-design-review/round10-plan.md` | 首过 P1 2 / P2 6 / P3 10；**delta 复核另引 P2 3（N1/N2/N3）+ P3 4（R1–R4），并判 P2-2 半改、P2-5 处理一半** —— 全部落文于 `42decd76` 与 `fc7cc3fe`，第 2 轮复核基线 `fc7cc3fe`（blob `a2e902ba…`，612 行） |
| 11 | `8af474714cca138bc36bdacf104b82ceac27524b`（blob `4b63d79d…`，912 行；delta 比较基线 `2a689a69`） | 912 | A1 原评审者续跑（只判 §2 可观测面 + §6(viii) + 三处 `server.ts` 区间） | `/tmp/dsh-design-review/round11-A1.md` | P0 0 / P1 0 / P2 0 / P3 5 |
| 11 | 同上 | 912 | B 席（第 5–11 轮同一席） | `/tmp/dsh-design-review/round11-B.md` | P0 0 / P1 0 / P2 0 / P3 3 |
| 11 | 同上 | 912 | A2 席**未跑**（收口轮，范围只有 §2 可观测面 + §6(viii)，两席足够；第 13 轮 A1-P3-5：文档头把 11 并进两席轮次时漏了这行，现补） | 无 | 不适用 |
| 11 | 同上 | 912 | 基线之后我自改若干笔（doc 侧 `0bb8f215`/`23ab3d64`/`435db83c`，另有源码与计划侧提交）—— **完整清单按 `git log --oneline 8af47471..HEAD` 现取，不在表里手写**（第 12 轮 B-P3-2 与 A1-P3-5：我手写两次都数错，第二次漏了 `06ce2718` 与 `72ae02c7`），两席当轮判定不覆盖它们 | 无 | 第 12 轮基线 = `435db83c` |
| 12 | `435db83ce2accc4f268b531356bd0b6541197ffc`（blob `2bc144ea…`，933 行；delta 比较基线 `8af47471`，见任务书 `brief-round12.md:6`；第 13 轮 A1-P3-3 / B-P3-5：我原先把 hash 尾巴写成 `a4c7f2a6…`——`git rev-parse` 查无此串，并把 `0bb8f215` 记成比较基线，那只是窗口里第一笔动 doc 的提交） | 933 | B 席（第 5–12 轮同一席，只判第 11 轮八条） | `/tmp/dsh-design-review/round12-B.md` | P0 0 / P1 0 / P2 0 / P3 2 |
| 12 | 同上 | 933 | A1 原评审者续跑（只判第 11 轮八条 + 窗口内源码提交的引用漂移） | `/tmp/dsh-design-review/round12-A1.md` | P0 0 / P1 0 / **P2 1** / P3 5 |
| 12 | 同上 | 933 | A2 席**未跑**（确认轮，两席足够，理由同第 7–9 轮）；本批修订（P2-1 + 五条 P3）落在 `89566fe8` 之后的 doc 提交 = 下一行（第 13 轮）基线格所记 `42decd76`（blob `0df1c2d2…`，962 行）—— 按「落文写在仓库里」的约定，自指不了就指下一行，不再押仓库外的进度文件 | 无 | 第 13 轮只做这一批的 delta 确认 |
| 13 | `42decd76296c19e688007c09cae1d3ac0aca4d07`（blob `0df1c2d2…`，962 行；比较基线 `435db83c`，两席 brief 同口径） | 962 | A1 原评审者续跑（确认轮：只判第 12 轮七条 + 窗口内源码提交带出的引用漂移） | `/tmp/dsh-design-review/round13-A1.md` | **P1 1 / P2 2 / P3 7**，暂不签「可进开发」 |
| 13 | 同上 | 962 | B 席（第 5–13 轮同一席） | `/tmp/dsh-design-review/round13-B.md` | P0 0 / P1 0 / P2 0 / P3 6，签「可进开发」 |
| 13 | 同上 | 962 | A2 席**未跑**（确认轮，两席足够）；本批落文 = doc `410dc467`（blob `11e8a495…`，1012 行），同窗另有 `fc7cc3fe`、`1a42e757` 两笔非 doc 提交，完整清单现取 `git log --oneline 42decd76..410dc467`（第 16 轮 A1-P2-2 顺带指出原句「一笔提交」也不成立）。**条数一律从报告文件的判定行现取，不许手写**：本行原写「十一条」，是把 `round13-A1.md:89` 那条自标「备注（不计缺陷）」也算了进去 —— 判定行 `round13-A1.md:95` 实为 P1 1 / P2 2 / P3 7（第 15 轮两席同时抓到；本表第五次手写计数错） | 无 | 第 14 轮只做这一批的 delta 确认（该轮实际单席，见下面第 14 轮行） |
| 14 | `410dc467b34c236d6ae61d319aecb2d758c08ec8`（blob `11e8a495…`，1012 行；比较基线 `42decd76`） | 1012 | A1 原评审者续跑（确认轮：只判第 13 轮 A1 十条 + B 六条） | `/tmp/dsh-design-review/round14-A1.md` | P0 0 / **P1 2** / P2 1 / P3 3（判定行 `round14-A1.md:100`），**不签** |
| 14 | 同上 | 1012 | **B 席未派**（控制者记录事故、非收窄决定：任务书写了两席而实际从未发出，`round14-B.md` 不存在） | 无 | 本批落文 `71ccee23`（blob `afa3c734…`，1048 行）改由第 15 轮合并确认 |
| 14 | 同上 | 1012 | A2 席未跑（确认轮收窄） | 无 | 不适用 |
| 15 | `71ccee23022afda7f41c382d4581303e659b41b1`（blob `afa3c734…`，1048 行；比较基线 `42decd76`，**合并覆盖第 13、14 两批落文**） | 1048 | A1 原评审者续跑 | `/tmp/dsh-design-review/round15-A1.md` | P0 0 / P1 0 / P2 2 / P3 6，**条件式签**：落掉这 8 处即签「可进开发」，不再开全量轮 |
| 15 | 同上 | 1048 | B 席（第 5–13、15 轮同一席） | `/tmp/dsh-design-review/round15-B.md` | P0 0 / P1 0 / P2 2 / P3 7，**不签（差三处点名，落掉即签）**；F2/F7/F8 是 A1 清单外独立扫到 |
| 15 | 同上 | 1048 | A2 席未跑（确认轮收窄） | 无 | 本批落文 = doc `0500260b`（blob `fa0571b051c55cac9429b8b4b492b0d6a48c4b79`，1070 行）；同一窗口另有测试三笔（`d44a84af`、`54878c31`、`24a96927`）与计划三笔（`46333186`、`c1296df6`、`46efafb1`），完整清单现取**闭区间** `git log --oneline 71ccee23..0500260b`（第 17 轮两席同时打到两处：原写「计划两笔」却列三个哈希，且窗口用 `..HEAD` 会随 HEAD 前移而多算 —— 现在取给 9 笔而非该行的 7 笔）。**落文提交一律写在仓库里**，不再押仓库外的进度文件 —— 第 14 轮那次「记录与实情不一致」正是靠外部副本兜的（第 16 轮 A1-P2-2） |
| 16 | `0500260b92b0f869f4f55019b9332620920c2432`（blob `fa0571b0…`，1070 行；比较基线 `71ccee23`） | 1070 | A1 原评审者续跑（delta 确认：只判第 15 轮那批 13 处落点） | `/tmp/dsh-design-review/round16-A1.md` | P0 0 / P1 0 / **P2 2** / P3 6，**条件式签**：落掉 P2-1、P2-2 两句即无条件签，P3 顺手清，不必再开全量轮 |
| 16 | 同上 | 1070 | B 席（第 5–13、15、16 轮同一席） | `/tmp/dsh-design-review/round16-B.md` | P0 0 / P1 0 / P2 0 / P3 4，**条件式签**：落掉 N1–N4 即签，不再开全量轮 |
| 16 | 同上 | 1070 | A2 席未跑（确认轮收窄） | 无 | 本批落文 = 下一轮行的基线格（自指写不了，故按此约定；窗口现取闭区间 `git log --oneline 0500260b..9e9d914f`） |
| 17 | `9e9d914fd609cc5fc57f51df31a6fe42fc4e58cb`（blob `a73dce9f914eebcf02280e1a7fee63fc5b6dbc95`，1091 行；比较基线 `0500260b`，**只发 delta 自查、不重扫整稿** —— 两席第 16 轮各自承诺「落掉即签、不必再开全量轮」） | 1091 | A1 原评审者续跑 | `/tmp/dsh-design-review/round17-A1.md` | P0 0 / P1 0 / P2 0 / P3 5，**无条件签「可进开发」**；三处「更进一步」处置全判对，并自证「本批 blob 写不进自己」这条约定无更优解 |
| 17 | 同上 | 1091 | B 席（第 5–13、15–17 轮同一席） | `/tmp/dsh-design-review/round17-B.md` | P0 0 / P1 0 / P2 0 / P3 6，**无条件签「可进开发」**；M1（穷举句自打）与 M4（锚名不副实）是 A1 清单外独立扫到 |
| 17 | 同上 | 1091 | A2 席未跑（确认轮收窄） | 无 | 本批落文 = doc `bbdd8923`（blob `d8a9ef7342d79ba53c295db7fc43b607a5476980`，1108 行），窗口闭区间 `git log --oneline 9e9d914f..bbdd8923`。本行原写「= 下一轮行的基线格 + `..HEAD`」，是同一批刚改掉的那个开区间形状又漏在最后一格（第 18 轮自查抓到，属我自己回读，非评审席） |

### 各轮结论与裁定

第 2 轮的两条 P0 与 A2 的 P1 独立收敛在同一处：我第 1 轮改出来的 §2 载体仍不成立
（五元组游标装不进四列游标列；谓词丢掉 `cost_usd = 0` 会把已计价的历史行永久错标）。
A1 并撤回它自己第 1 轮的一条误报（`WithCatalogueOverrides` 并非三处都无条件调用），
我回源码确认 `codex/native.go:225`、`ccusagetool/native.go:337` 确有守卫（调用点分别在 `:226`、`:338`）。

三路独立收敛、且我已回源码逐条复核成立的三条：

1. 计价结果会被 `sessionusage.Aggregate` 丢弃（`costAvailable=false` 不写成本，且该层无 `unpriced` 承载）。
2. `ModeDisplay` 在 `ReportedCost == nil` 时返回 `(0, false)`，不打标——配了 `mode: "display"` 的机器
   会产出本设计要消灭的伪精确 `$0.00`。
3. worker-schema 的数据步骤会把一个语法错误探针（`probeSql([])` = `SELECT () AS ok`）带进
   `schema.ready` 这条告警通道，并与 `worker-schema.sqlite.test.ts:240/291/322` 三道断言冲突。

原设计据此重写：§3 的落点从「快照组装处」改到「折叠前逐事件计价 + 共享层承载标记」，
并补上原稿漏掉的历史日报标记、硬编码文案面与 provider wiring。
§2 的载体换了两次：第 1 轮后改成「挂进既有日扫描」，第 2 轮两路评审独立证明它也站不住
（状态表只有四列游标、每 tick 只推进一个阶段、跨天重启硬编码在 `summaries`、
新阶段前置于 `summaries` 会让全平台自愈停摆若干天），最终定为 §2 的独立 cron runner。B 路的 P1-5（`total_tokens > 0` 漏行）与
A1 的 P2-1（`lnSql` 应为 `billableCostSql`）等逐条修订见正文；A1 的 P3-2（"全包 0 命中"口径过宽）
与 B 的 P1-7（外部证据不可复核）通过收窄表述与在 §调研结论 1 写入包内文件 sha256 解决。

第 3 轮没有新的 P0，剩下的全是「我对自己的机制论述不严格」这一类：A1-P1-1 是我第三次把同一个
穷举论断（`WithCatalogueOverrides` 谁没加守卫）写错，A2-P1-1 是同一段里拿 `upsert.ts:265-268` 的
hash 守卫同时论证两件相反的事（`contract.go:200-232` 的 `HashPayload` 不含 `collectedAt`，
同 payload 重传根本不会触发 UPDATE，所以「30 天重开」的理由不成立），A2-P1-2/B-P1-3 是我把
「零回归」与「文案清单已列全」当成结论写而没有取证。逐条裁定与修订见
`/tmp/dsh-design-review/rounds.md`；落到正文的主要是：§2 整体拆成 PR-1b 并把「一轮 = 一次索引序遍历」
换成 `EXPLAIN QUERY PLAN` 硬门禁、谓词改 `<=` 并说明 UTC+ 漏标与真免费价的取舍、
`report` 阶段改按 `(user_id, report_date, schedule_slot)` 走既有唯一索引、SELECT 补 `DISTINCT`、
页大小定 40 键、`source-format.test.ts:108-110` 与 `README.md:128` 补进改动面、
`server.test.ts:1003/:1099` 的计数回归从「无」改成「有、归 PR-1b」。
B-P1-1 提出的「不要用第二个列承载 / 存 `collectedAt` 重算 hash」不采纳：那要动 schema、hash 语义
与所有 hash 守卫，代价远大于一个历史标记；改为把三条收敛规则写全并补两条用例（§已知边界第 2 条）。

第 4 轮三路（A1 / A2 / 换人后的 B）独立收敛在同一条上，这也是本轮唯一的 P1：
§4 给 PR-1 的文案里有两句在 PR-1 落地那一刻就是假的，而且把「显示精度退步」写成了「仍是精确 0」，
读起来像延续现状。修法是按阶段拆三版口径，并把 PR-1b 自己的文案与 CHANGELOG 归属补上。
其余修订：§2 的 UPDATE 必须带行级谓词（选页判一次挡不住混合值键与 ingest 竞态，B 路 P2-1）、
`prepareSummaryRefresh` 改为传入摘要行**原有**的 `updated_at`（三路从不同角度撞到这个坑：
推时间戳会让公开卡片走重算分支（到他下一次产生数值变化为止；不再产生用量的账号即为永久），
而 `user_usage_totals` 既没有 `unpriced` 列、其 upsert 又只在四个数值变化时才写）、
状态机补全 `phase` 词表与切换时清游标、
页写与游标写不原子所以两条写都要幂等、`<=` 的措辞从「消除漏标」改成「缩小」、
EXPLAIN 门禁改成两条写实判据并把 report 阶段一并纳入、若干路径与行号更正
（`public-card/service/`、`daily-self-heal.ts:146`、`report-history-parser.ts:49-50`、
`ccusagetool` 守卫在 `:337`、`0018` 游标列在 `:4-7`）。
代价与判据取证：四列 row-value 游标能走索引 seek（本机 sqlite3 3.44.3 实测，第 4 轮 B 席用 sqlite 3.55 复核同结论，
仓内先例 `repository/daily-self-heal.ts:182-195`），但没有任何索引以 `source` 打头，
所以「一整代 = 一次按全来源计的前向遍历」，这正是「只做一代、不自动重入」的根据。

第 5 轮三路都没有 P0/P1，P2 全部集中在「我把机制说得太满」这一类，且第三次出现同一形状：
结论正确但边界夸大。具体是 —— 首页没有下界可 seek，我却把门禁写成「计划必须出现 `SEARCH`」，
照字面执行会把首页判成失败；「摘要行缺失的用户本来就在重算分支」方向说反（`totals.ts:88-95` 的
`NOT EXISTS` 只看得见已有行，插一条带新戳的行反而把他**推进**重算分支），
于是 §4 的 CHANGELOG 承诺也不成立，改成「缺摘要行的键不建行」；「永远追不平」要限定成
「到下一次数值变化为止，不再产生用量的账号才是永久」。另外 §5 第 4 步仍留着「发版提交收紧成最终口径」，
是第 4 轮那条 P1 的同一错误类换了位置复发 —— 我改了 §4 正文没改 §5 摘要。
B 席判 §2 契约已闭合到可开工（行级谓词与四逻辑列可一条 UPDATE 表达、传原有 `updated_at` 做得到、
分块 24 的算术成立、状态机自洽），并把 EXPLAIN 结论逐字复现。
我自己回源码另补两处：`refresh.ts:236/:245` 的行号、legacy 行的遮蔽语义
（`refresh.ts:92-101` 只在「该键无任何非 legacy 行」时才纳入 legacy 行）。
A2 提的「只放开 ingest、标注留到 PR-1b」补成 §方案对比 B4 并否决：只要 DSH 还在
`costUnavailableSources` 里，`contract.go:534` 会直接**拒收**计价行而不只是少标注，
要走通必须把一个常量拆成两个，违背「消费方由单一常量派生」的项目不变量。

第 6 轮三席都没有 P0，一致判「可以进开发」，但拦下的东西正好说明为什么收口轮不能省：
B 席打到我**自己改漏**的一处正面矛盾 —— rev6 把 §2 改成「缺摘要行的键不建行」时，
没回头扫 §6，那里还留着上一版「缺行才用 tick 时间戳建行」，两条按哪边写都会错。
A1 打出我门禁里唯一管实际代价的那条判据**写成了不可执行的通道**（「在私人 CF 上跑 `sqlite3`
的 EXPLAIN」—— `sqlite3` 连不到 D1），并指出全文没有 runner 的可观测面规格，
于是「跑完」与「每 tick 报错被 `Promise.allSettled` 吞掉、游标原地不动」在外部同形。
（这句成因在**第 9 轮被 A1-P2-1 推翻**：`server.ts:276-284` 对每条 rejection 都先打错误行再抛，
抛错根本不静默；判据改为针对「正常返回却不推进」，修法见 §2 可观测面与本节末。）
A2 补上 §2 只给摘要行定了时间戳策略、没给 `report` 阶段定同一条
（`daily_report_history.updated_at` 被 `report-share.ts:43` 等带进行契约，两席读得不一致，
按「不动它」这个更安全的一边写）。三者的共同点：都是**上一轮修订的落点没扫全**，
不是新的判断错误 —— 这也是我把 §6 与 §2 的成对断言写成显式用例的原因。
代次标签与 cutover 常量合并成单一来源（`id = …@' + dshPricingCutoverDate`），
旧状态行不清理列为接受项，门禁量化补上阈值（单页 P95 > 2s 或整轮 > 3 天）。

第 7 轮是确认性复核，两席却同时打到**我自己留下的残骸**：上一批我在同一个 bullet 里先写
「`report` 阶段刻意不带 `cost_usd = 0`」、后面又留着旧版「这里保留它」的四行 —— 改了上半段没删下半段。
这是「修订落点没扫全」同一错误类**第四次**出现（前三次：§6 的建行旧说、§5 第 4 步口径、
`0018` 行号只改正文没改附录），所以我把它写进记忆而不是只修这一处：批量改文档时，
每个改动点都要连带 grep 一遍同义词与引用它的测试清单条目。
取舍本身两席都判「不带」是对的，并给出三条源码依据（选页无金额条件 -> 带谓词会零标记却照常推进游标、
`cost_usd` 是跨来源总额、本设计原则是漏标比误标坏）；§6 补一条「顶层金额 > 0 且含 DSH 的报告必须被标」
的用例，挡住日后有人为对称把谓词加回去。
另一条 P2 是命令旗标：`wrangler d1 execute --remote` 缺 `--yes` 与 `--config` 时，
本仓 `deploy.mjs:28-34` 记录过「交互答 n 也退出码 0、什么都没跑」的 silent green，
`deploy-config.test.ts:604` 钉着这条 —— 门禁命令照抄会拿到一个绿的假结果。
其余修订：`0041_drop_daily_usage_user_date_index.sql` 文件名、P95 的样本量口径、
可观测面「记游标末值」与「禁记 userId」的同句自撞、chaosyn 侧停滞信号无读者列为已知边界、
autoindex 句第四次收窄。
第 8 轮两席判「无 P0/P1/P2，同意进入开发」，A1 4 条 P3、B 席 6 条 P3；A2 席未跑（该轮只核六处落点，
两席足够，缺席理由同时写在文档头与台账）。十条 P3 全在措辞与计数层：「键序号」在契约里没有定义、
`deploy-config.test.ts:604` 应写成 `:604-610`、autoindex 句里多余的假设场景、「另补两条」实挂三条、
`report-queries.ts` 的引用行号（A1 给 `:159`、B 席给 `:160`，回源码取 `:159`，别照 B 席改）。

第 9 轮是确认轮，两席结论不同：B 席判「无 P0/P1/P2，可进开发」（4 条 P3 —— `cursorAdvanced` 段残留
被同一 bullet 明文否决的旧判据句、§6 计数、台账缺第 8 轮行、「唯一外部特征」过断言），A1 判
**有 P2 一条**。那条 P2 打在成因上：我把停滞信号写成「报错被 `Promise.allSettled` 吞掉」，而
`server.ts:276-284` 对每条 rejection 先打 `TokenBoard scheduled task failed` 再抛；六路里五路另有命名包装
（`:339-346` / `:348-358` 等），`runDailyUsageSelfHeal` 在 `:273` 直连仓储 —— **抛错这条路根本不静默**，
判据管的是它之外那条「正常返回却不推进」
（读页成功、写库分支被吞、阶段判断短路）。连带两条硬要求落进 §2：页级 `info` 必须在**写库之前**发出
（放在写之后，一个总在写阶段炸的页会一行日志都不产生，判据恰好在最需要它的场景永不触发），
「连续 20」由读日志的一方数、runner 不持久计数（为这一行日志给状态表加列不值当）。
B 席那四条与 A1 的三条 P3 同因 —— 「同一个 bullet 改了上半段没删下半段」这一错误类再度复发
（两席分别计为第四、第五次，我不取其中较低的数）。修法分两批：B 席四条落 `328f7c9a`，
A1 的 P2 与「谁数 20 tick」落本轮修订；§已知边界的 chaosyn 条与第 6 轮叙述里的旧措辞一并跟着改，
别只改 §2 那一段。
第 10 轮两席的结论一致地指向「修完的这一版本身还有一处不成立」，这是本轮唯一但同源的缺陷：
我把一页日志压成一行、要求它在写库之前发出，同时又要它携带只有写后才知道的字段。
修法（每页写前/写后两行、`cursorAdvanced` 由状态行写后重读、`marks` 取 `meta.changes`、判据取二维）
同时吸收 A1 的三条 P3：`server.ts` 的区间起止（`:276-284`、`:339-346`、`:348-358`）、
「六路都有命名包装」的过度断言（`runDailyUsageSelfHeal` 在 `:273` 直连仓储）、
以及「写库分支被吞仍正常返回」与 `assertBatchSucceeded`（`repository/types.ts:84-91`）冲突 ——
今天写失败会抛，所以真正要挡的是「命中键却零标记」与将来的吞异常，不是 D1 丢写。

### 修订记录

本节签过的契约句在落地期间被改过时，逐处在这里登记「日期 + 改了哪句 + 为什么」，正文只留改后的句子。
第 1–17 轮的判定见上面的「轮次台账」与「各轮结论与裁定」。

- 2026-12-28 · 文档头状态行：「**部分实现**（… PR-1b 存量标记回填未落地）」改成「**已实现**（PR-1 #102、
  PR-2 #103 + v0.10.0、PR-1b（`serverVersion` 0.6.2）的存量标记回填已落地）」。原因：PR-1b 的 runner 已进本分支
  并随 `serverVersion` 0.6.2 部署，旧句的「未落地」成了假事实；「剩余未收口项一律现跑」那条取法不变，故只换状态值
  与三段归属，同段的评审轮次叙述照旧。三段归属里 PR-1b 用 `serverVersion` 0.6.2 而不是「本 PR」指代——
  后者在合并后就指不到东西了。
- 2026-12-28 · §已知边界「三段窗口」第 3 段：原句只写「`usage_date > cutover` 且由未升级客户端写入的行
  不会被补标」，没有给出回填真正覆盖的范围。改成先写覆盖（`usage_date <= 2026-12-28`，选页按四桶或 total_tokens
  任一有量挑键、行级谓词 `unpriced = 0 AND cost_usd = 0`，同键零桶兄弟行随键一并被标；report 侧
  `report_date <= 2026-12-28`、顶层 `source_split` 含 DSH），再写窗外残量。原因：契约只说「按 cutover 收口」，
  读者会把它读成行级筛选或读成「界内全覆盖」，两个方向都和落文不符——前者漏掉同键零桶兄弟行，后者把窗外的
  旧客户端行算进来，属本设计最怕的漏标方向撒谎。选页条件写「四桶或 total_tokens 任一有量」而不是「四桶有量」：
  落文谓词是五个 OR（`input` / `output` / `cache_creation` / `cache_read` / `total_tokens`，
  `repository/dsh-unpriced-backfill.ts:79-80`），而 `packages/usage-core/src/schema.ts` 并不要求
  `total_tokens` 等于四桶之和，所以只有 `total_tokens` 有量的键同样入选——写「四桶」会把覆盖面说得比代码窄。
- 2026-12-28 · §2 可观测面「整轮结束再加一行总数与累计耗时」：改成实际落文的字段——扫尽那一 tick 的
  `complete` 行携带**本页** `pageMarks` 与**本次 tick** 的 `tickElapsedMs`，整轮总数由读日志的一方累加
  （同节「计数由读日志的一方做」早已定这条，两处现已同源）。原因：原句字面要一个整轮总数行，
  照它实现要么给状态表加计数器列（该节明确否掉过），要么让 runner 自己跨 tick 累加；
  载入即为空的收尾 tick 走 `no-work` 不发 `complete`，也一并写清，免得读日志的一方把缺行当停滞。
- 2026-12-28 · §4 第 1 版补记的 (a) 层「`README.md:46`、`skills/tokenboard/SKILL.md:128` 都写了」：
  订正为「只有 `README.md:46` 写了」。原因：SKILL.md 那份是英文段落，落地文案里既没有 (a)「不再享受把
  不可用来源从费用合计与排名里剔出」也没有 (b)「金额本身不变」两层，原句把 README 的独有披露记成两处共有；
  PR-1b 的第 3 版文案据此只把 (a)(b) 逐字留在 `README.md:46`，其余四个面不新增这类话术。
- 2026-12-28 · §6「PR-1b 的回填用例」：清单原来只签了「四桶有量但 `total_tokens = 0` 的行也要标」这一向，
  补上反向一条（四桶全 0 而 `total_tokens > 0` 的键也要标）。原因：落地时 `dsh-unpriced-backfill.sqlite.test.ts`
  只有前者，删掉候选谓词里的 `OR total_tokens > 0`（`repository/dsh-unpriced-backfill.ts:80`）全套用例仍绿，
  而这正是文案改口后宣称的覆盖面（选页是五个 OR）——没有能变红的用例，文案就是在替代码许一个没人守的诺。
  新增用例 `marks a row whose only token signal is total_tokens` 已按先红后绿落文，变异证据记在提交正文。
- 2026-12-29 · §已知边界「三段窗口」第 3 段 + §2「重开只靠换代次」判据：第 3 段原来只列两类界外残量，
  补上**第三类：整轮扫尽之后才上传的界内行**（`phase = 'done'` 是终态、游标只前进不回退，所以这类行
  永远碰不到任何一轮，显示成无标注的精确 `$0.00`）；同时把 §2 的重开判据从只数 `usage_date > cutover`
  扩到再数「界内仍 `unpriced = 0 AND cost_usd = 0` 且所属键有 token 量」。原因：whole-branch 复审
  （opus 席 P2-2）指出五个用户面把「界内必被标」说满了，而迟到这一类此前在文档里根本没有落点；判据
  不跟着扩的话，这类行连触发换代次的信号都没有 —— 与本设计最怕的漏标方向撒谎同源，属第 17 轮之后
  再次出现的「落点没扫全」。runner 不改（周期性重扫按成本否掉、CAS 重入不属本次）。当下行为由新增用例
  `leaves an in-window row uploaded after the sweep finished unmarked` 钉住，将来要改这些语义必须显式改它。
- 2026-12-29 · §已知边界新增一条「两个阶段的量级判别位不对称」：usage 侧选页有五 OR 的 token 量条件、
  report 侧候选没有任何量级条件，所以 DSH 份额为 0 token 的报告也会被标。原因：原文只签了「没有金额
  判别位」那一条，读者会以为两阶段的保守误标范围一样大；`json_each(source_split)` 挡这批在评估后不做
  （每页多一次 JSON 展开、换掉的是一类方向无害的误标），理由随条目落文。
- 2026-12-29 · §2 门禁判据 4 与 §5 第 5 条的远端取数配方：原句写「所有远端只读计数一律用
  `wrangler d1 execute <DB> --remote --file <sql> --yes --config <私人 CF 目标>`」，而那个形态对**多条
  语句**是错的 —— 一个 `--file` 放多条 SELECT 时，`--json` 返回的 `results` 只剩批次汇总
  （`Total queries executed` / `Rows read` / `Rows written`），每条 SELECT 的结果行被整个丢掉，退出码
  仍是 0（私人 CF 2026-12-29 实测：两条语句的 counts 文件读不出任何计数，同一 SQL 拆成两次 `--command`
  才拿到 `dsh_rows` 等六列与那条状态行）。改成「一次调用只问一条 + 核返回里那一行在不在」，
  `--yes`、`--config` 两条告诫原样保留。同一批把 §5 第 5 条的取数 SQL 落成代码块（六列计数 + 状态行读，
  谓词只用 `instr()`、不碰 D1 的 50 字节 LIKE/GLOB 上限；两条语句在按全部 migration 建好的本地库上
  分别跑通），并写明它同时是 §已知边界第 3 段**迟到类**的探测器与 `CHANGELOG.md` 重开判据 (ii) 的
  取数入口。原因：这条通道决定「整轮收敛」被怎么证明，配方写错会让执行者拿着一份没有数字的输出写下
  「已证明收敛」—— 与它自己警告过的 `--yes` silent green 同族，只是这次旗标配全了照样拿不到载荷。
- 2026-12-29 · §2「`marks` 的定义」与 §已知边界第 3 段的 CAS 那句：前者原写
  `const raw = Number(result?.meta?.changes); marks += Number.isFinite(raw) ? raw : 1`，这串在仓库里已经
  不存在，而且**正好重新编码了实现刚修掉的 `null` 缺陷**（`Number(null)` 是 0、有限，缺数会被算成 0 个
  标记）；配套那句「与 `statementChanged` 对这两种输入返回 `true` 的保守方向一致」在修复后对 `null`
  已经为假（`statementChanged` 判「未变更」）。改成与 `countMarks` 逐字一致的三行，并把方向关系写成
  实情：只共享「先判值在不存在、再转换」的顺序，`undefined` / 非数值同向、`null` 反向，且反向是有意的
  （布尔那侧靠 `classifyUnchangedRecords` 用真实库存行复核、不丢数据；计数那侧是观测面，宁可报下界）。
  后者原来只有一句「CAS 式重入不属本次修复」而没有代价，补上被否之由的量化面：无 CAS 的无条件 UPSERT
  在跨 isolate 时可能把 `phase` 退回上一代，后果是整代重跑（幂等、不写坏值、多一行 `complete`、多一份
  D1 读），与 `backfill.ts`、`daily-self-heal.ts` 同形状。原因：整份 §2 是被实现照抄的契约，签过的公式
  落后于代码就是让下一位实现者把 bug 抄回来 —— 落地那一版同步了计划文件里逐字引用的同一串，却没扫
  spec 这个落点，属本文件自己数次记录过的「修订落点没扫全」错误类再一次出现，两席复审与实现方都漏了。
