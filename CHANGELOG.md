# Changelog

## [Unreleased]

### Added
- 【`cpx status` 能看到正在抓什么】列出每个运行中的代理正在抓的会话、进行中和已完成的请求数、写过记录的每个文件的大小和最后写入时间，以及抓取目录的磁盘占用。`cpx status --watch`（或 `--watch=5`）每 2 秒（或指定秒数）刷新一次，并显示两次刷新之间新写入的字节数，Ctrl+C 退出。最近的抓取仍然只显示 8 个，同时给出总数
- 【清理与磁盘占用上限】新增 `cpx prune`：按「超过多少天没改过」（`--days`）或「总占用超过上限」（`--max-size`）清理抓取文件，只删已压缩归档、没有代理在写的会话，先列出来确认后再删（`--dry-run` 只列不删，`--imported-only` 只删已经导入 insight 的会话）。`cpx config max-size 5GB` 设置占用上限，会话结束时超过上限就自动清理，最近 7 天内的会话不会被自动删（`cpx config keep-days` 可调）
- 【`cpx list` 按项目筛选】会话信息文件里记下抓取时 agent 的工作目录，`cpx list --project <目录关键字>` 只列这个目录下的会话
- 【失败响应的原因也落盘】模型服务返回限流、鉴权失败、网关报错时，抓取记录的 `x_lake.data.error` 里带错误的类别和原因（`type` / `message`）；响应体不是这些写法时保留开头一段原文（`excerpt`）。200 的响应流里夹的 error 事件同样记录。写入前经过脱敏。正常响应没有这个字段，抓取文件格式不变

### Fixed
- 【opencode 续抓不再重复落盘】opencode 用 `--continue` / `--session` 续抓同一个会话时，只写新增的消息：历史消息不再整批重写一遍，轮次号接着上一次的往下排，子代理 meta 的 `toolUseId` 能补上（增量状态从已有的捕获文件重建）
- 【Ctrl+C 不再丢进行中的记录】cpx 收到 Ctrl+C / SIGTERM 后不再直接退出：第一次只记下「被中断」，等 agent 自己退出后再停代理、压缩、导入；agent 还活着时代理保持运行，agent 后面的请求不会打到已停的端口。需要立刻结束整个 cpx 就再发一次信号
- 【上游断流不再被当成正常结束】模型服务中途断开时，agent 收到的是连接错误而不是一个内容不全的「正常响应」，可以触发 SDK 的重试；agent 取消请求后代理不再替它把上游读到底
- 【会话标识校验】`x-session-id` / `x-parent-session-id` 里带 `../` 这类路径字符的值不再拼进落盘路径，对应的记录保留在主会话文件里
- 【npm 安装的 cpx 转发信号】`kill <cpx 的 pid>` 时信号会传给 cpx 本体，不再留下 cpx、代理和 agent 的孤儿进程
- 【仓库路径含空格也能启动】`cpx-cli` 里解释器的路径加了引号
- 【排障 dump 不留明文密钥】dump 模式落盘的地址、请求头和请求体都经过脱敏；键名以 `_token` / `_secret` / `_password` / `_api_key` / `_key` 结尾的值也会被遮蔽
- 【压缩档损坏不再丢整次记录】续抓时已有的压缩档解不开，会把它改名留作现场并从空文件继续写，同时给出告警
- 【install.sh 不覆盖别人的 cpx】安装位置已有不属于本包的 `cpx` 时不覆盖，改装到下一个目录或明确报错；`npm install` 失败且依赖不完整时如实报错，不再以成功退出

## [v0.1.19] - 2026-11-26

### Fixed
- 【重启重放读取超大捕获不再失败】重启重放按行读取历史捕获，不再把整个文件一次读成单个字符串（明文/解压后超过 512MB 会超出单字符串上限而失败）；历史捕获读不出或解压失败时显式告警，不再静默（静默时重放会空态起步，把旧消息当新消息再落盘一遍）
- 【同名 subagent 工具不再被误登记为派发】派发工具名归一（`subagent` → `Agent`）只对 dsh 生效；claude 会话里同名的自定义/MCP 工具不再被误登记为子代理派发

## [v0.1.18] - 2026-11-23

### Fixed
- 【子代理派发关联跨进程失守（孤儿泳道根治）】派发关联状态（agentDispatch 派发登记 / pendingSubMeta 挂起回填 / subIdForAgentId 成员头索引 / metaWritten 写一次守门）此前全部活在代理进程内存，会话跨多代理进程（resume / 长会话重启）时内存回填态失守：子代理首轮请求先落盘、meta 三字段全空挂起，父侧派发在**新进程**才到场——挂起集已随旧进程蒸发，meta 永不升级，insight 建桥三路（toolUseId 映射 / task_id 提取 / 时间邻近——resultJson 非空被失败守卫挡死）全断，后台子代理成孤儿（现场 solo:8ae4a944：44 派发 2 孤儿，69M/520M tokens 无归属）。架构级根治（新模块 `claude-linkage.ts`，原则「**盘上捕获文件是唯一真源**」）：① 派发登记启动重放——进程首见会话即从主/子捕获 jsonl（三形态透明解压）重放 Agent tool_use（dsh 别名归一与落盘同构，live 观察与重放产出同一登记表），wire 到场只做增量，不另造登记文件、无双写一致性；② meta 幂等升级写——write-once 改 null→有值补位（永不覆写非空字段），盘上 meta 即挂起状态，新派发到场（observeDispatch → 补链）与重启扫描（bootstrap → heal）两条路径共用同一升级写；③ 成员头跨进程稳定——`x-claude-code-agent-id` 落盘 meta（claudeAgentId），agentId 索引以盘上 meta 种子，compact 改写 msgs[0] 后的续会路由不再散落 sub-unknown 文件；④ meta 契约扩展（cc-subagent-meta 加字段不升版）——`task`（首个非空任务文本定格，升级写安全键：续会改写 msgs[0] 时不用新文本查别的派发）、`claudeAgentId`、`idSource: 'fileStem'`（规范 id 语义声明，claude 捕获文件名 id 恒为规范 id、成员 id 只是关联别名）。真机验证：solo:8ae4a944 现场捕获件（44 子代理 / .7z 压缩态 / 孤儿 meta 全空）单条 emit 触发 bootstrap 即完成两孤儿补链（toolUseId/name/task 全部落盘）；UT 新增 claude-linkage 6 例（重放种子 / 挂起补链 / 老格式 meta 回捕获文件回读 / 成员头续会路由 / 升级不覆写 / .7z 重放），claude-emitter 37 例 + 全量 UT 352 例 + e2e 全绿
- 【重启重放整批重发根治（背景事件噪声源头）】wire-input 增量去重三态（multiset 计数 `emittedCounts` / 注入指纹 `emittedInjections` / 轮次号 `roundCount`）此前全部活在代理进程内存，进程重启（resume / 换机器重开）即清零——新进程把重放的消息历史整批当新消息再落盘：现场 solo:8ae4a944 四次重启各倾泻 338/341/354/610 行（主捕获 25%+ 是重放副本），31 个后台代理的完成通知被放大成 214 条重复「背景事件」（单代理 32 条 = 9 次 SendMessage 续跑真轮次 + 重放副本），轮次号也从 0 重复编号。架构级根治（新模块 `claude-emit-state.ts`，与 claude-linkage 同源原则「**盘上捕获文件是唯一真源**」）：捕获行就是已发出的增量——进程首见捕获文件时重放既有行精确重建三态（user/system 行按 `message.{role,content}` 重算 hash 计数 = 已捕获副本数；注入指纹全量行重算 md5、`[已压缩]` 标记行读落盘指纹；轮次号 = assistant 行计数），此后 wire 增量与重放同构、只发新货；`textOf`/`isInjectionText` 收编 emit-state（live 发射与盘上重放同键）；逐行重放原语 `forEachCaptureLine` 下沉 writer（linkage / emit-state 共用）；.7z 压缩态 bootstrap 透明解压。UT 新增 claude-emit-state 5 例（重放不重发 / multiset 语义跨进程保持 / roundIndex 跨进程连续 / dedup 指纹重建不回退全量 / .7z 重放），全量 UT 357 + e2e 70 全绿

## [v0.1.17] - 2026-11-19
### Fixed
- 【codex 配置作用域失配（issue #156：harness 隔离 CODEX_HOME 下自定义 provider 场景报错）】根因实证链：客户称 codex 新版 `-c` 是「替换层」被实验否定（宿主 config 完整时按键合并正常），真因是 cpx 硬编码读**操作员** `~/.codex/config.toml` 而 harness 给子 codex 隔离了 `CODEX_HOME`——cpx 为子进程「看不见」的 provider 注入 base_url-only 覆盖 → codex 0.169 加载期就地新建无 `name` 残缺条目 → 校验失败整场崩溃（本地 0.169 逐字复现 + 加 name 即过）。架构级根治（新纯函数模块 `codex-overrides.ts`，四原则全实验钉死）：① **作用域同构**——codex 路径发现（config.toml / auth.json）全部经 `codexHome()` 单点（`$CODEX_HOME` → `~/.codex`），`agent-upstream.ts` 的 chatgpt 检测同源；② **配置层同构**——argv `-c` 覆盖层纳入发现（分层归并：子命令位胜全局位、同位后者胜，0.169 实验 E1/E2；`-c v`/`-cv`/`--config v`/`--config=v` 四形态全收，实验 F1/F2；`--` 之后不解析，实验 F3）；③ **注入自足**——config 层隧道从 base_url-only 升级为全字段回放（`name` 必带、缺失 fallback id；`env_key`/`wire_api`/`requires_openai_auth` 尽收尽回放），注入产物独立通过加载校验并保留鉴权语义，不再依赖子进程已有同名条目可合并；④ **改写优于竞争**——argv 层已有的 provider `base_url` / `openai_base_url` token 就地改值（位置与 flag 形态原样保留），不赌 codex 的 `-c` 优先级规则（0.162→0.169 已变过一次：全局位整组丢弃规则消失）。副产品：harness 靠 `-c` 注入活跃 provider 的场景（宿主 config 里没有该条目）从「结构上不可见 → 直连零捕获」修复为「token 改道 → 正常捕获」；cpx 永不改动用户的活跃 provider 选择（argv 声明 `model_provider` 时不再落入 cpx_proxy 劫持分支）
- 【claude 配置作用域失配（同类问题，一并根治）】`CLAUDE_CONFIG_DIR` 重定位配置宇宙时（实测 claude 2.1.278：指向空目录即 "Not logged in"，凭据/配置随目录迁移），cpx 此前硬编码读操作员 `~/.claude/settings.json`（user 层）与 `~/.claude/projects`（原生转录）——harness 隔离场景会解析出错误上游（镜像契约破坏）。现 user 层经 `claudeConfigDir()` 单点（`$CLAUDE_CONFIG_DIR` → `~/.claude`），原生转录路径同步收口
- 【opencode 作用域审计结论：无此类问题】XDG 三目录（config/data/cache）已 env-aware、项目级配置已 cwd 遍历、`OPENCODE_CONFIG` 实测不被 opencode 读取（无此作用域机制）——opencode 发现层无需改动，审计结论记录在案

## [v0.1.16] - 2026-11-17
### Changed
- 【仓间零依赖收口】vitest 收编为本包 devDependency（此前未声明，运行时借兄弟仓 insight 的二进制、缺失时替兄弟仓 npm install——两仓工具面耦合）：`resolve_vitest` 去掉 `../insight` / `../context-insight` 双名探测与兄弟仓自愈安装，vitest 缺失一律本包 `npm install`；bootstrap 回归锁重写为双锁——行为锁（无兄弟仓布局下自愈闭环 exit 0 + npm 落点断言）与静态哨兵（脚本文本零借用路径 + package.json 必须声明 vitest，防回潮）。fresh clone 单仓 `npm install && npm test` 即可全量跑通，不再要求 insight 并排 checkout

### Fixed
- 【被包裹 agent 的退出码被吞】cpx 自身进程退出码此前不透传被包裹 agent 的退出状态——agent 失败退出后 cpx 仍 0 退出，脚本/CI 无从感知。现 cpx 退出码与被包裹 agent 保持一致
- 【捕获故障中断流转发】捕获/落盘链路出错时流转发此前被连带中断——被包裹 agent 侧会话异常断流。现捕获故障隔离：本地捕获失败不再影响流转发
- 【provider 配置 JSONC 尾逗号解析失败】opencode 的 provider 配置文件带尾逗号（JSONC 合法形态）时解析报错、provider 发现中断（issue #111）。现按 JSONC 容错解析
- 【--model=provider/model 长等号形态漏识】provider 发现只认 `--model provider/model` 与 `-m=…` 两种形态，`--model=provider/model` 漏识——无其他 provider 时预检拒绝会话、有其他 provider 时显式指定的反而缺席（issue #113）。现三种形态同识

## [v0.1.15] - 2026-11-11
### Fixed
- 【codex 子命令位 -c 丢弃全局位隧道（sandbox 等场景捕获零落盘）】codex 0.162 的 exec 内部经 in-process app-server 建会话（rpc thread/start），配置分层「替换而非合并」：子命令位（exec/resume/… token 之后）一旦出现任何用户 `-c`（如 `-c sandbox_mode="workspace-write"`，与键值无关、read-only 同样触发），全局位的 `-c` 整组被丢弃——cpx 注入的 base_url 隧道静默失效、请求直连真 upstream、捕获零落盘（`no capture file produced`）。三重铁证钉死：死端口探测（全局位死端口 + 子命令位任意 `-c` → 请求仍成功）、RUST_LOG=debug（thread/start 会话的 base_url 为真实网关）、连接级监视（零 proxy 流量、与常驻 app-server daemon 无关）。修法（`codex-args.ts` 纯函数模块）：隧道 `-c` 改注入**子命令位**——子命令 token 之后、与用户自己的 `-c` 同层按键覆盖共存（同层任意顺序实测共存）；子命令集合运行时探测 `codex --help` 的 Commands: 段（含 `[aliases: e]` 别名与描述折行），全局位带值 flag（-c/-p/-s/-m/-C…）先于子命令时跳值定位，TUI（无子命令）维持全局位前置，探测失败 fail-safe 回退全局位（行为等同修复前）。真机验证：带 `-c sandbox_mode` 的会话捕获 0KB → 16.8KB 正常落盘导入
- 【codex 系统提示并存形态短路（技能清单被吞）】wire 三形态实测钉死后 `systemPromptOf` 收敛合并语义：instructions 与 developer 消息并存（客户网关形态——instructions=基座 + developer=skills_instructions 技能清单块）时原实现短路只取 instructions，技能清单块整体丢失 → insight Skills 覆盖卡降级「系统提示未含 skills 注入段」。现三形态统一合并：instructions 与 developer 全取拼接，互相包含（超集重叠容灾）时取超集去重；developer-only / instructions-only 两形态行为不变
- 【工具时长倒挂归零（时间轴语义修正）】ProxyRecord 新增 `lastByteAt`（客户端感知的响应结束 = 最后一次 res.write；非流 = completedAt）：completedAt 是记录 finalize 时刻，含 wire dump I/O 等尾段开销——SSE 客户端收到终止事件即执行工具并发起下一请求、不等流关闭，用 completedAt 当响应结束会出现「下一轮 receivedAt 早于上一轮 completedAt」的倒挂（真机实测 31ms），下游 tool_use → tool_result 行时间跨度变负、工具时长被 clamp 成 0。两个 emitter（codex/claude）的 assistant 行时间戳改用 `lastByteAt ?? completedAt`，`latencyMs` 同步改末字节口径（turn 时长不再虚含尾段 I/O）
- 【codex 捕获 reasoning token 丢失】cc-wire-round 信封补 `reasoningTokens`（opencode-emitter 既有同款单点通道）：responses 重组器虽已把 `output_tokens_details.reasoning_tokens` 归一进 usage 块，但 insight 的 mergedReasoning 只认信封通道——不写此处 deepseek/qwen 系思考模型的 Turn reasoningTokens 恒 0（真机实测 197 → 0 落库）

## [v0.1.14] - 2026-11-09

### Added
- 【E2E 全面覆盖（会话级深水区）】新增 8 spec / 22 用例，e2e 12 文件 37 用例 → 20 文件 59 用例：
  - 对话连续性：多轮增量（回显不重落 / roundIndex）、/resume 侧滚动双文件、注入去重 [已压缩] 占位（env override）、title-gen 零捕获
  - 子代理四形态（统一 <父sid>/subagents/ 布局）：claude（Agent 派发 + **异步回填竞态**——子代理 emit 先于父派发收集，meta 挂起后补写）、opencode（x-parent-session-id 声明式 + task 族派发）、codex（spawn_agent + function_call_output 富化 + **父守卫** + **压缩 resync** 锚失配 multiset 差分）、dsh（wire 自描述框架标签 + body 血缘）
  - provider 隧道全链路：注入反解 → /<pid>/ 前缀剥净直达上游 → 捕获；cannbot UA 分流（协议≠框架）
  - 韧性六件：上游 5xx 透传零吞、SIGINT 收尾（130 + 占位/清单清理 + `cpx status` 活会话观测）、1MB 大体量双向保真、gzip 请求体（转发字节不动 + 捕获透明解压）、并发到达序（落盘序=到达序≠完成序）、陈旧占位启动清扫
  - CLI 面：--version/--help（版本单源）、completion 词表 + __complete、list（framework/protocol 列 + at-rest）、config dedup on 热开关文件联动
  - harness 三扩展：protocolAgent（五模式 × 请求序列/并发/gzip/延时）、剧本队列（同路由差异化应答）+ 应答延时、startCpx（信号操控会话）
- 【E2E 测试框架（insight 架构同款）】`tests/e2e/` 收编为 harness + spec 两层：`harness/` 六件套（constants 单一事实源 / sandbox 环境隔离五件套 / upstream-stub 三协议剧本桩+请求台账 / fake-agent 三标准件 / capture 断言+验收哨兵 / session 旅程驱动），spec 一律引用不自带。既有 8 个 ad-hoc e2e 中 7 个收编（cannbot-pack 为产物审计不涉进程，保持原样），环境纪律统一补齐（出口代理剥净、agent 端点发现变量默认剥除、XDG 配置面隔离）
- 【协议旅程补全】新增三协议全链路 spec：anthropic（流式+非流，sid 头路由 vs 钉定占位清理的双向证明）、responses（codex 通道 thinking/text/tool_use 三态块）；透传保真 + 密钥零泄漏成对断言（上游台账逐字节对账 + 认证头到达 + 捕获全文零机密）；会话生命周期退出链（.sids manifest 消费 → 7z at-rest + governed 标记 → mock insight 导入契约）；e2e 覆盖 8 文件 32 用例 → 12 文件 37 用例
- 【验收哨兵】claude-jsonl 消费契约哨兵（每行可解析 + 形状齐备 + x_lake 声明信封——insight 零改动消费的生产者侧锁）随所有旅程 spec 生效
- 【泄漏进程不变量】`run-tests.sh e2e` 收尾 pgrep 自查本仓 `src/server.ts` 零存活（fail-fast，防「用例全绿但机器漏僵尸代理」的静默劣化）
- 【一条命令门禁】`npm test` = ut + e2e 全覆盖（原 `test:all` 退役，新增 `test:ut` 快速回路）
- 【套件架构文档】`tests/e2e/README.md`：真栈映射表、harness 清单、哨兵语义、spec 矩阵、已知陷阱（responses 转发剥 /v1、vitest worker 死锁、at-rest .7z 等）

### Fixed
- 【兄弟仓路径可移植性】`writer-compression` 源级锁硬编码 `../insight`，独立 checkout 名 `context-insight` 下必红——双名探测 + 缺席 skipIf（run-tests.sh 的 vitest 借用同步补第二候选）

## [v0.1.12] - 2026-10-27

> 更名说明：npm 包主体自本版起为 `context-cpx`（命令仍为 `cpx`，捕获目录 `~/.context-insight/proxy/`）；`cannbot-proxy` 转为同内容变体包。捕获格式契约与 insight ≥ v0.2.41 配套。

### Changed
- 【品牌主体更名】环境变量前缀 `CANNBOT_*` → `CONTEXT_*`（变体包保持旧前缀）；数据目录随 insight 迁移至 `~/.context-insight/`
- 【wire 扩展信封单轨】扩展信封键 `x_cannbay` 更名为 `x_lake`，仅写新键；旧键捕获由新版 insight 按无扩展导入
- 【文档更新】README 与设计文档按新品牌与现行为全面更新
- 按成员身份归档子代理捕获流：同一成员重启续跑不再裂成无归属新文件（与 insight 的桥接/时间线展示配套）
- 后台（异步）派发的子代理 meta 补齐派发 id/名称/类型：子代理先于父响应落盘时先记空值、派发到达后回填重写，桥接不再依赖兜底路径
- 【包瘦身】设计文档（docs/）不再随 npm 包发布，安装体积更小（运行时行为不变）

### Fixed
- 【旧键 meta 显示丢失】改名前落盘的本地捕获 meta 用旧信封键，`cpx list` 的框架/协议列与捕获退出的 governed 标记对旧捕获静默失效——meta 读侧统一走新旧双键兼容读（新键优先；捕获行扩展仍按单轨新键不回退）
- undici 6.28.1 → 6.29.1：闭环 CVE-2026-109869（7.5 High）/ CVE-2026-109924（5.9 Medium）

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)。

## [v0.1.13] - 2026-10-31

### Changed
- 【版本定版】版本号升至 0.1.13；README 安装路径适配独立仓库结构，注释勘误与子代理编号空值兜底
- 【网关语义对齐】cannbot 内建 provider 的网关上游不再内置公网默认网关（公共化决策：网关地址属于部署环境，不随包分发）：未配置 `provider.cannbot.options.baseURL` 时启动即 fail-fast 退出并给出配置指引（指向全局配置根与私有化手填），绝不静默直连零捕获；IT 锁「未配置 fail-fast / 已配置放行」双门

## [v0.1.11] - 2026-10-21

> 对齐说明：npm v0.1.10 为 0.2.38 撤回重发的换号版，未含 v0.1.9 的 codex 捕获修复；本版起 npm 产物与 git master 对齐。

### Added
- 【上游解析统一（镜像契约）】各族上游解析收编为单点 `agent-upstream.ts`，解析链与 agent 自身配置源优先级同构，启动日志逐路标注来源 `(source: …)`；claude 族补齐进程 env `ANTHROPIC_BASE_URL` 与 project 级 settings 两层，openai/generic 补齐 `OPENAI_BASE_URL` env 层，codex 补齐 config.toml 顶层 `openai_base_url`（采纳时剥尾部 `/v1`）
- 【anthropic 族 cpx 旋钮】`CANNBOT_PROXY_ANTHROPIC_UPSTREAM` 置顶 claude/dsh 解析链（与 openai 族既有旋钮对称）
- 【上游解析 IT 矩阵】13 用例 e2e：假 agent 按各族真实端点发现机制取址 → 真实 POST 会话 proxy → 命名假上游记录命中，锁定全部层级序

### Fixed
- 【claude 进程 env 上游被无视（客户案）】settings.json 无 env 段 + 进程 env `ANTHROPIC_BASE_URL` 的场景此前硬编码回退官方地址，代理转发到错误上游
- 【codex RESPONSES 旋钮被覆写】`CANNBOT_PROXY_RESPONSES_UPSTREAM` 此前被 chatgpt auth 检测以 `process.env` 突变覆盖（旋钮应为最高层）；突变本身移除，四路上游显式传参
- 【dsh 缺 cpx 旋钮】`CANNBOT_PROXY_ANTHROPIC_UPSTREAM` 此前对 dsh 不生效

### Changed
- 【dsh 子代理建链】dsh 子代理捕获写入 `<父sid>/subagents/` 布局（与 claude 一致），insight 零改动即可发现子代理
- 【dsh 捕获 profile】新增 `cpx dsh`：复用 anthropic 协议链路，会话按 dsh 专属头命名，框架标记为 dsh

## [v0.1.9] - 2026-10-10

### Added
- 【codex 自定义 provider 隧道】`~/.codex/config.toml` 的 `[model_providers.*]` 自定义网关全部可捕获，转发与直连字节级同构
- 【codex 多子代理捕获】spawn 任务文本指纹路由，主 / 子线程独立文件，派发关联自动富化
- 【codex reasoning 完整度】thinking 块（OpenAI 规范与网关双命名）与 reasoning_tokens 计费通道全量捕获
- 【网络场景矩阵全覆盖】proxy 出口遵循 HTTP(S)_PROXY / NO_PROXY，agent→proxy 本地跳自动直连
- 【wire dump 排障模式】`CANNBOT_PROXY_DUMP_DIR` 原始双向落盘（敏感头打码），与捕获管线分离

### Changed
- 【insight 发现契约升级】自动导入目标从固定端口改为自动发现，多人服务器上各自对准自己的实例

### Fixed
- 【codex spawn 双形态未识别（0.162）】双形态归一识别，子代理独立成文件、meta 富化恢复，主文件零污染
- 【codex 系统提示词捕获缺失】developer 消息形态的系统提示词随捕获落盘，不再恒空
- 【codex 长会话压缩丢失】锚点验证 + 内容指纹重同步，上下文压缩边界零丢失
- 【codex 子代理首轮误路由】按请求到达序落盘，竞态时序下子代理首轮不再误入主线程

## [v0.1.8] - 2026-09-30

### Added
- 【压缩格式升级 gzip → 7z】压缩率提升 30-50%，存量 `.gz` 永续可读

### Changed
- 【信封双名（与 insight 同步）】扩展字段新键 x_lake 双写过渡，存量数据零迁移

### Fixed
- 【opencode 2.x 内建 provider upstream 失明】已登录的官方 provider 恢复正常转发
- 【opencode 2.x 捕获 0 字节】2.x 客户端-服务端架构下的注入失效已修复
- 【WSL 上跑测试弹出浏览器空页】测试期不再弹浏览器
- 【OpenAI 协议思考流捕获丢失】思考内容与正文一并捕获
- 【findProxyProcs 全布局失明】status / --kill / 清扫恢复正常
- 【空壳会话泄漏】信号退出不再残留 0 字节占位捕获

## [v0.1.7] - 2026-09-20

### Fixed
- 【wire 捕获 usage 记账缺失（GLM 类 anthropic 兼容网关）】此类网关把最终全量 usage 放 `message_delta`（`message_start` 只给占位 `input_tokens:0`），流重装器此前只抄 `output_tokens`——input/cache_read 全记 0，同会话 wire 捕获与原生 transcript 的 token 对账差数倍。现按非零数值字段合并（零值不覆盖，防病态 delta 抹掉 message_start 已有真值）；官方流行为不变

## [v0.1.6] - 2026-09-18

### Fixed
- 【项目级 provider 发现缺失——opencode 捕获 0 字节（客户现场 huoshan-ai-gateway 回归）】provider 发现链此前只有三个来源（`-m` / auth.json / 全局配置根 `~/.config/opencode`、`~/.config/cannbot`），项目级 `.opencode/opencode.json[c]` 从未被扫描：用户模型走项目级配置定义的 provider（huoshan-ai-gateway → volceapi）时，baseURL 未被重定向、opencode 直连上游、proxy 颗粒无收。修复 `opencodeConfigRoots`：新增 `opencodeProjectConfigRoots`（从 cwd 逐层向上到最近的 git 目录，每层产出 `<dir>` 与 `<dir>/.opencode` 两个候选根，覆盖 opencode 文档「先在 cwd 找、再向上到 git 根」的遍历语义），并排在全局配置根之前（项目配置优先级高于全局，与 opencode 合并语义一致）；启动报错指引同步补项目级配置路径。IT：`tests/e2e/cpx-project-provider.e2e.test.ts`（cwd 设为项目目录，验证 `.opencode/opencode.json` 的 provider 被注入 baseURL 重定向、upstream 从项目配置本体解析）+ `tests/ut/opencode-providers.test.ts` 项目级发现/遍历/优先级单测
- 【`cpx` npm bin 启动器 cwd 错位】`bin/cpx.mjs` 原以 `cwd: PKG_DIR` 起 cpx-cli——`cpx <agent>` 实际在包安装目录（而非用户项目目录）启动 agent，`process.cwd()` 失真，项目级配置发现/agent 工作目录双双错位。修复：去掉 `cwd` 覆盖（继承用户 cwd），tsx loader 改 `file:` URL 绝对路径、入口脚本改 `PKG_DIR` 绝对路径（两者都不再依赖 cwd 解析）；tsx loader 定位用 `createRequire(import.meta.url).resolve('tsx')` 从 bin 自身做标准模块解析（与 postinstall 解析 esbuild 同款）——`npm i -g` 嵌套、装进用户项目/`npx` 时的 hoist 提升两种布局都能命中，不再硬编码 `PKG_DIR/node_modules/tsx/dist/loader.mjs`（hoist 布局下该路径不存在，启动即 `ERR_MODULE_NOT_FOUND`）。**会话代理启动同步收口（同类硬编码）**：`cpx-cli.ts` 起 `src/server.ts` 原用 `<pkg>/node_modules/.bin/tsx` 硬编码——hoist 布局下同样 miss，回落 `npx tsx` 经实测**不从用户项目解析提升的 tsx 而是从 registry 现场下载**（网络依赖、慢、离线即挂）；改为同一纪律（`resolveTsxLoader` 共用 helper，`node --import <loader> server.ts`），npx 仅作解析失败兜底。IT：`tests/ut/tsx-launcher.test.ts`（嵌套/hoist/缺失三布局解析语义）+ `tests/e2e/cpx-hoist-tsx.e2e.test.ts`（hoist 布局真跑：bin 起 CLI、代理真启动（假 agent 收到 proxy 地址）、PATH 前置假 npx 落盘标记断言回退从未触发、干净退出；还原旧实现该 IT 红）

## [v0.1.4] - 2026-09-16

### Added
- 【双名发布：context 品牌变体（bin 保持 `cpx`）】同一套代码打包期品牌变换——数据目录默认值与显示名随之翻转（与 context-insight 配对），格式契约与环境变量名保留不变（两品牌数据互通）；同 bin 名同机不可共装

## [v0.1.3] - 2026-09-14

### Removed
- 【`cpx normalize` 命令与 norm/ 规范层移除】norm/ 镜像层与 verbatim 逐行相同（冗余副本，insight 直读 verbatim 导入与 serving，零消费方）——彻底清理：删除 `src/normalize/` 模块与 normalizer 测试，Tab 补全同步摘除；盘上存量 norm/ 件不受影响

## [v0.1.2] - 2026-09-12

### Added
- 【补全热路径分层：静态上下文 ~3ms（原 ~570ms）】静态候选（首词子命令/agent 命令/保留参数、--agent profile、config on/off）在补全脚本**生成时**从 TS 常量内嵌为 bash 纯内建路由——零进程零 node 冷启。node 侧不再走 tsx 运行时转换整个 CLI 导入图——postinstall 用 tsx 自带的 esbuild 预编译微型 bundle（`dist/cpx-complete.mjs`），bundle 缺失回退 `cpx __complete` 慢路径（功能不丢）。补全引擎独立入口 `runCompleteMain`（cpx 分发与 bundle 共用）；每次安装/升级 postinstall 重建 bundle 并重写补全脚本（绝对路径保鲜；静态表单一来源不漂移）
- 【Tab 补全自动装配——安装即用，无需手动启用】npm 包新增 postinstall 钩子（`scripts/postinstall.mjs`，复用 `bin/cpx.mjs` 实际安装逻辑，脚本文本单一来源）：bash 写用户级 bash-completion 自动加载目录（`~/.local/share/bash-completion/completions/cpx`）；zsh 仅在实际是 zsh 用户时装配 `~/.zfunc/_cpx` 并幂等追加 .zshrc fpath/compinit。独立安装 `install.sh` 末尾同一钩子。全程 best-effort：补全装不上绝不阻断安装。手动修复仍可用 `cpx completion bash|zsh --install`
- 【`cpx completion [bash|zsh] [--install]` —— Tab 补全】`cpx <TAB>` 补子命令/常见 agent 命令/保留参数；`--agent <TAB>` 补 profile；`cpx config dedup <TAB>` 补 on/off；`cpx status <TAB>` 补 --kill/--all。实现走 kubectl/npm 同款模式：shell 脚本只做转发，候选逻辑全部在 `cpx __complete` 隐藏命令内单一实现（跨 shell 一致）；`--install` 落盘 bash-completion/`~/.zfunc` 自动加载目录。agent 命令之后的参数域不越界补全且 TAB 静默（无文件名兜底噪音；opencode 等有自己的补全）

### Fixed
- 【ssh/终端挂断（SIGHUP）裸死不收尾——ses 9fd46cc3 根因修复】cpx-cli 此前只有 SIGINT/SIGTERM handler，SIGHUP 无 handler → Node 默认直接裸死，零清理：捕获留明文、.sids/占位文件残留、**永不压缩**（实测 ssh 掉线杀 cpx、孤儿 claude 后续退出无人收尾；用户 Ctrl+C 的是孤儿 claude，其 cpx 早已死亡）。修复两层：
  - `process.on('SIGHUP')` handler，**只"不死"不做其他动作**——main() 本就在 await agent 退出，挂断后两种形态都收敛到完整收尾（压缩→导入）：agent 随挂断而死 → child.on('exit') 立即触发；agent 扛过挂断（claude bg-pty-host，断线可重连）→ cpx 同步存活陪跑、会话继续捕获，agent 最终退出时（哪怕数小时后）仍走完整收尾——不主动杀 agent，保住断线重连工作流。注意：SIGHUP 是内核向整个前台进程组投递的信号（raw mode 的 ISIG 屏蔽不了它，与按键 Ctrl+C 不同）；tsx wrapper 链的监管进程无 handler 仍会死（生产同款、无碍——脚本本体与 agent 互为直系父子，收尾链路不受影响）
  - **stdout/stderr EIO 硬化**（真实 PTY 挂断复测发现的第二层 bug）：挂断后 tty slave 已死，任何日志写入收到 EIO——与 EPIPE 不同，Node 对 stdout 的 EIO 默认不忽略，会以 uncaught error 崩掉孤儿态收尾（仅加 SIGHUP handler 时 handler 自己的 log() 就足以触发自杀）。装 noop error 监听吞掉，保证压缩→导入全程不被日志写崩
  - 验证（真实 PTY 挂断三组对照复测：setsid + 控制终端 + 关 master，与 sshd 断开同机制，未入仓）：修复前=裸死+明文/.sids 残留（完整复现 ses 9fd46cc3 现场）→ 仅 handler=死于 EIO → handler+EIO 硬化=挂断后存活陪跑、agent 最终退出后完整收尾（压缩 .jsonl.gz、明文/.sids 清理、自然退出）。cpx 全量 133/133 通过

## [v0.1.1] - 2026-09-09

### Added
- 【npm registry 一键安装】发布到公共 npmjs（包名 `cannbot-proxy`，bin 命令 `cpx`——`cpx` 裸名已被社区占用），用户 `npm install -g cannbot-proxy` / `npx cannbot-proxy` 一条命令安装；仓内 `install.sh` 源码安装方式不变
  - 新增 `bin/cpx.mjs` npm bin 启动器：`node --import tsx` 起 `src/cli/cpx-cli.ts`（tsx 是本包 dependency，安装即落包内 node_modules；PATH 前置包内 `.bin`）。原 bin 指向 `.ts` 源文件在 npm 全局装后不可执行，本文件补齐该缺口
  - `package.json`：去 `private:true`（放行 publish）、补 `license` 与 `LICENSE` 文件（与 insight 同源 CANN OSL 2.0）、`files` 白名单（src/bin/docs/CHANGELOG），package-lock.json 不随包
  - 【版本单轨化】`package.json` version 与单一版本源 `src/version.ts` 对齐同值（0.1.1 起；后续升版本两处同步改）
  - IT：`tests/cpx-npm-pack.test.ts`——`npm pack --dry-run` 产物清单断言（bin 启动器/src 在包内，tests 排除）+ package.json 发布就绪（无 private、版本与单一源一致、bin→cpx）+ `bin/cpx.mjs` 经 node --import tsx 实跑 `--version` 冒烟

## [v0.1.0] - 2026-09-04

cpx 自 cannbot-insight/proxy 独立成包（`packages/cpx`，git mv 保留历史）后的首个独立版本。独立前的变更见 `../insight/CHANGELOG.md`（proxy 相关条目：v1.81 捕获自动刷新、v1.83 捕获格式契约、v2.06 subagent 声明恢复等）。

### Added
- 【版本号体系】三段式 `0.1.0`，单一版本源 `src/version.ts`（与 cannbot-insight 的 `src/lib/version.ts` 同构；`package.json` version 不作展示版本；升版本策略：新增特性或修复严重 bug +0.0.1，小修小补不升）
  - `cpx --version | -v`：输出 `cpx v<版本> (<包路径>)` —— 多仓共存 / symlink 单指针切换时一条命令确认当前生效副本（替代 `readlink -f $(which cpx)`）
  - 启动横幅首行 `[cpx-cli] cpx v<版本> (<包路径>)`；`--help` 标题动态带版本号，与 `--version` 同源不漂移
  - README 命令参考补 `--version` 行
  - IT：`tests/cpx-version.test.ts` 3 用例（双 flag 输出、版本与单一源一致、help 标题同版本）
- 注：`cc-session-meta.ccVersion` 是 agent 侧（Claude Code）版本，与 cpx 包版本分属两个概念；捕获格式本身本次未动（受格式契约文档约束）
