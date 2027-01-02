# Windows 桌面端（绿色便携）

同一 Release 里的 `dsh-desktop-win64-*.zip`：**Electron 外壳 + 内置 dsh 运行时**。整棵目录解压即用，功能与 Web 便携版一致，但跑在独立窗口里（默认端口 19387，与 Web 的 3080 不冲突）。

1. 下载 `dsh-desktop-win64-*.zip`，解压到**短路径**目录（如 `D:\dsh-desktop`）。包内 Python 运行时的 `site-packages` 路径较长，放在很深的目录里可能撞上 Windows 的 MAX_PATH 限制
2. 双击 `DeepSeek Harness.exe`
3. 想直接接管现有数据：把便携版 `data/` 的内容复制进包内 `data/`（桌面端用自己的 profile：`data/profiles/desktop`，首启由 app 生成官方默认 profile；本包不预置任何个人配置与 preset）

**绿色承诺**：可执行文件旁有 `portable.flag` 时，`DSH_HOME` = 包内 `data/`，Electron 的 `userData`/`sessionData`/`cache`/`logs`/`crashDumps` 也全部重定向到 `data/electron/`；未设置的 `XDG_{CONFIG,DATA,STATE,CACHE}_HOME` 指到 `data/xdg/`（首次切换时把用户目录里已有的 `billion-context` 文件夹复制过来，原件保留），`BILLION_CONTEXT_NODE` 指到随包 node —— 不写注册表、不写 C 盘用户目录；删除整个目录即彻底卸载。

启动时还会从 `HKCU\Environment` 重新读一遍用户环境（`setx` 之后再启动就能看到新值）。**`PATH` 及其兄弟 `PSMODULEPATH`/`PATHEXT`/`LIB`/`INCLUDE` 是 system 与 user 各占一半**，注册表里只有 user 那一半，所以这几项按项合并、只补缺的：整段覆盖会让 `system32` 从进程 `PATH` 里消失，`bash`/`cmd` 一类随后全解析不到。

## 启动与性能

在桌面主窗口打开 **设置 → 启动与性能**。它与「通用设置」同级。设置页和只读浏览提示跟随 DSH 界面语言。未手动选择语言时，DSH 按系统首选语言自动匹配。通过浏览器访问 Web 界面时不显示这页。

- **官方原版**是首次启动和恢复默认的预设。关闭全部 20 项优化和诊断，包括大会话只读浏览（显式设置 `DSH_LAZY_HISTORY=0`）。保留绿色目录、会话写入保护以及其他构建补丁。
- **优化**启用启动、历史、资源和发送四组共 17 项优化，包括大会话只读浏览（显式设置 `DSH_LAZY_HISTORY=1`）。3 项诊断保持关闭。工具和历史优化各自的运行条件继续生效。
- **自定义**以官方原版或优化为基础。每项可跟随预设、强制开启或强制关闭，大会话只读浏览也可单独调整。修改任意单项会自动切换到自定义。未满足依赖时保留选择并显示原因。例如，关闭历史页批处理也会停用历史页局部复用。切换到纯预设会清除单项选择。

「本次运行」显示当前进程的启动开关，「下次启动」显示已保存的偏好。点击「恢复默认」后仍需保存。保存并重启沿用桌面端的退出确认与会话收尾流程。取消重启不会撤销保存，保存失败不会发起重启。

桌面端只在主动保存或确认重置时写入 `data/electron/userData/desktop/dsh-performance.json`。既有偏好中的内部标识 `fast` 继续有效。读取失败或版本不支持时提示并回退到官方原版，启动时不覆盖坏文件。桌面主进程刷新用户环境后，按偏好应用本页管理的 20 个进程开关，登录环境加载后也会核对宿主变量。独立运行的 Web 和便携版即使共享 `data/`，也不读取桌面性能偏好。大会话只读浏览仍默认开启，启动前设 `DSH_LAZY_HISTORY=0` 可关闭。

完全退出后可使用以下入口。程序仍在运行时，第二次启动只会唤回原窗口。

| 入口 | 作用 |
|---|---|
| `DeepSeek Harness.exe` | 使用已保存的偏好 |
| `DSH-Normal.cmd` 或 `--dsh-normal` | 本次强制官方原版，优先于其他模式参数 |
| `DSH-Fast.cmd` 或 `--dsh-fast` | 本次使用优化预设，不改已保存的偏好 |
| `--dsh-reset-performance` | 确认后重置本页偏好，取消则保留原值 |

快捷脚本校验包版本和随包指纹后只转发对应参数。加 `--check` 只检查文件。崩溃恢复重启使用一次性官方原版，后续正常启动仍读取已保存的偏好。

## 目录结构

```
dsh-desktop/
├── DeepSeek Harness.exe   # Electron 外壳（已编入便携引导）
├── DSH-Normal.cmd         # 本次按官方原版启动
├── DSH-Fast.cmd           # 本次按优化预设启动
├── resources/app.asar     # 外壳与客户端产物（含便携引导：DSH_HOME 重定向 + 会话迁移钩子）
├── resources/app.asar.unpacked/dsh/    # 内置运行时的原生二进制
├── resources/runtime/      # Electron 运行时（pnpm / office-skills / primary-runtime：Python 等）
├── resources/dsh-build/migrate-sessions-v4.mjs   # 会话代际迁移器（构建期生成）
├── update.exe              # 更新器（清单驱动，见下）
├── update.json             # 包身份清单
├── VERSION                 # 当前构建的上游 commit sha
├── portable.flag           # 便携开关
└── data/                   # 用户数据（更新时整棵不动）
    ├── electron/           # Chromium userData 重定向目标
    ├── profiles/desktop/   # 桌面端 profile（首启由 app 生成官方默认）
    └── .migrations/        # 会话迁移标记（每个 VERSION 一份）
```

## 更新（`update.exe`，清单驱动）

桌面包内自带 `update.exe`，与便携版是**同一份源码**（`portable/dsh-updater.cs`）；它的身份由包内 `update.json` 决定：

```json
{
  "kind": "desktop",
  "channelTags": { "main": "dsh-master-latest", "dev": "dsh-dev-latest" },
  "assetPrefix": "dsh-desktop-win64",
  "versionFile": "VERSION",
  "mirror": ".",
  "preserve": ["data"],
  "processNames": ["DeepSeek Harness"],
  "expectEntry": "DeepSeek Harness.exe",
  "zipName": "dsh-desktop.zip"
}
```

- 只认 **`dsh-desktop-win64-*`** 资产（不会误拉便携版）；通道 tag 与便携版相同，按 `2` 切 dev
- 覆盖方式：**逐顶层条目镜像**（跳过清单 `preserve` 声明的目录）—— 只换程序，`data/` 整棵不动；覆盖前自动备份到 `data/backups/`
  - 不用整目录 `/MIR` + `/XD`：实测 robocopy 的 `/XD` **只按相对名匹配**，传绝对路径不生效，会把 `data/` 一起镜像掉

  - 生成的覆盖脚本里系统工具一律走绝对路径（`%SystemRoot%\System32\robocopy.exe` / `timeout.exe`）：调用方的 PATH 可能被裁剪，裸命令会 `not recognized` 让整个脚本静默失败
- 桌面端在运行时拒绝更新（进程名来自清单的 `processNames`）；更新包缺 `expectEntry` 时中止，不做半截覆盖
- 没有 `update.json` 的包（便携版）→ 行为与原来逐字节一致：app/node 镜像 + `dsh-portable-win64` + `releases/latest`

## 关闭了上游自带更新

上游 Electron 端自带两条更新通路：electron-updater feed 与 Platform 强制更新策略。自建版在**构建期**把两者关掉：

- unsigned 构建的 electron-builder `publish` 本来就是 `null` → 产物里没有 `app-update.yml`，electron-updater 没有可更新的来源
- `patch-desktop-update.mjs` 把产物 manifest 的 `dshMandatoryUpdatePolicy` 置为 `undefined` → 运行时读不到策略，不请求 Platform、不弹“必须更新”遮罩

`portable/verify-desktop.mjs` 会把这两点当作硬验收项。

## 构建期补丁（`portable/patch-desktop-*.mjs`）

| 补丁 | 作用 |
|---|---|
| `patch-desktop-update.mjs` | 产物 manifest 不嵌 Platform 策略（1 处） |
| `patch-desktop-portable.mjs` | 在 `apps/desktop/src/main.ts` 首行注入便携引导（`desktop-files/dsh-portable-bootstrap.ts`）：DSH_HOME 与 Electron 目录重定向 + 注册表环境刷新（`desktop-files/dsh-user-environment.ts`）+ 按 VERSION 跑一次会话迁移 |
| `patch-desktop-performance.mjs` | 向桌面主进程、预加载接口和设置页注入统一启动策略。构建时生成快捷入口，打包后检查三个组件和转发脚本。 |
| `patch-desktop-toolchain.mjs` | 目录构建跳过安装器预检和 NSIS 准备。原生 helper 仍需对应的 .NET SDK 或 MSVC。打包后冒烟有独立开关。 |
| `patch-desktop-runtime-patch.mjs` | 禁止打包流程内部重跑 `build:official`（否则会覆盖已经打好的 P1） |
| `patch-desktop-guest-devtools.mjs` | 内嵌浏览器页（webview guest）在打包版也允许 DevTools，guest 聚焦时 F12 / Ctrl+Shift+I 打开其独立 DevTools 窗口（2 处） |

复用便携版已有的 `portable/patch-native-code.mjs`（P1：native-code 守卫 + v2→v3 白名单），**必须**打在“已构建的 lib”上、且在运行时段打成 tarball 之前。

P1 识别打包器添加的数字后缀，遇到未知的原生构造函数比较时终止构建。P2 只在向 Gemini 分派请求时转换枚举，代理别名由 `DSH_GEMINI_SCHEMA_MODELS` 指定。P4 仅处理 Windows 会话写锁。旧版在生成信号量名称时解析路径，新版在申请共享文件锁前解析路径，其他文件锁和 POSIX 路径保持原样。父目录缺失时解析最近的现存上级并发出 `DSH_LOCK_PARENT_MISSING`，其他路径错误直接上报。

新装默认显示智能体和极简。构建只去掉官方极简声明中的隐藏标记，保留工具、权限和用户覆盖。旧桌面或 Web 配置仍含 `default: standard` 时，首次启动按需补齐传统和聊天开关。仅个人选择为 `standard` 时只补传统。可在「设置 → 会话模式 → 高级设置」调整。显式开关、禁用、共享覆盖及自定义声明优先，原有会话和默认选择保持不变。

两个启动器共用上游版本和构建指纹记录。只为需要修改的文件保留原文，备份位于 `data/.migrations/profile-backups/<配置名>/`。出现写入冲突或迁移失败，下一次启动会重试。恢复时先退出桌面和便携程序，另存当前文件，再从对应目录把备份按原文件名复制回 `data/profiles/<配置名>/`。

桌面端会话和配置迁移默认限时 15 分钟和 5 分钟，分别由 `DSH_SESSION_MIGRATION_TIMEOUT_MS` 和 `DSH_PROFILE_MIGRATION_TIMEOUT_MS` 调整。配置按文件写入同目录的临时文件后再重命名。超时或出错不会写入本次成功标记。

P5 在运行时打包前通过 `patch-ptc-history.mjs` 接入会话写入、日志校验、持久化读写、消息重放、查询和启动恢复。扫描器逐条打包大字段，配对校验只复用最近一个展开值。同步遍历历史时，每份历史最多复用两个已展开的对象，在下一次微任务执行时释放。保留原始事件格式和损坏尾帧的恢复规则。

`DSH_HISTORY_COOPERATIVE=1` 将 Zstandard 解码循环的让出预算从 500 毫秒调到 4 毫秒。检查发生在完整帧之间。大帧、系统调度和垃圾回收仍可能延长等待时间。

`DSH_HISTORY_MANAGED=1` 让同一宿主串行执行完整日志读取，按 4 毫秒预算分时校验和重放消息。按原生写入游标压缩已落盘的旧事件，新增事件至少保留末尾 64 条原样。同步读取只解压内存页。索引只在完整校验且文件版本一致时发布，失效后沿用原读取路径。共享额度按 V8 堆限额的八分之一取整到 MiB，限制在 64–256 MiB。`DSH_HISTORY_BUDGET_MIB` 支持 64–512 的整数。额度覆盖可淘汰缓存、目录和在途工作预留。已交付的快照、活动事件压缩页和运行时开销另计。

P6 为普通会话的 Web 订阅增加可选的只读浏览。首屏和向前翻页每次取至多 12 条可追加消息。工具记录与插件事件保留原序，分页由原生算法复核。窗口从独立压缩帧向前读取，只在内存保留最多 128 个与文件版本绑定的翻页位置。每次请求最多读取 32 MiB 压缩正文、解压 96 MiB，单帧输出上限 24 MiB。启用共享额度后，翻页预留为额度的四分之一，最多 128 MiB。其中四分之一用于压缩正文，其余用于解压。超过 1.5 秒预算时在检查点回退。

首屏只验证日志头和所读窗口。未读部分的事件关联和插件状态要在完整打开时确认。只读窗口不会写入完整会话缓存，只读预览跳过技能目录预热，命令目录预热和预设查询也不会为此激活 Agent。预览中输入 `/` 即可查询指令和技能。指令请求成功后会在后台刷新完整历史。点击**完整打开**或发送消息仍按原生流程恢复。插件主动请求 Agent 仍会触发原生恢复。正在运行、存在本地写入、分叉、读取服务变更、日志格式或窗口边界不确定时走原生流程。桌面端通过「启动与性能」控制大会话只读浏览。独立运行的 Web 和便携版默认开启，启动前设 `DSH_LAZY_HISTORY=0` 可关闭。

P8 的两个桌面端启动选项在官方原版预设下均关闭。

- `DSH_DESKTOP_ASYNC_MCP=1` 在注册连接和清理回调后，让桌面根作用域的可选 stdio 和流式 HTTP MCP 服务在后台完成初始化。工具在握手完成后才可用。需要首轮就用到这些工具时保留默认启动。显式启动时限、OAuth、严格失败和独立作用域仍然等待，原有工具同步和重连策略不变。
- `DSH_DESKTOP_STARTUP_TRACE=1` 在 `DSH_HOME` 下新建 `desktop-startup-*.json`，记录宿主进程启动以来的毫秒数、延后等待的连接数和最多十二个最慢的插件初始化区间。仅记录序号和类型，不记录会话、配置、地址或插件名称。并行区间会重叠，不能把耗时相加。诊断文件写入失败不影响启动。
- 诊断沿用同一个文件，按状态变化原子更新。`inactive` 是启动审计未激活项数，`transitions` 按状态码累计插件状态变化，`connections` 按登记顺序记录连接状态和首次就绪耗时。`writers` 统计创建、恢复、服务缺席、切换和失败，成功表示已取得写入句柄，不保证后续每次磁盘写入都成功。
- 延后连接的服务通过原有系统提示区段报告连接中或暂不可用，重连完成后恢复服务指令。工具以每一步声明为准。启用后台连接 MCP 后，宿主每秒检查堆余量，余量不超过四分之一时回收可重建的缓存，恢复到三分之一以上才重新允许触发。`memory.released` 表示移除的缓存预算字节数，实际堆占用由垃圾回收器决定。

开启启动诊断后，宿主每秒采样内存和事件循环延迟，正常时约每 10 秒合并写入。`samples` 保留最近 60 次，`mcpCalls.recent` 和 `prompts` 各保留最近 32 次。工具只标注 `foxmcp` 或 `other`，记录耗时、结果、调用前后内存及有界文本大小估算。`outputPartial` 表示估算不完整。进程总内存差值包含并发活动，不能归因于单个工具。

### 预览和发送确认（P10）

使用 `DSH_HISTORY_MANAGED=1` 时，符合 P6 条件的日志从压缩后 2 MiB 开始尝试预览，默认仍为 8 MiB。只读窗口和完整恢复共用额度。等待期间取消不会启动完整读取。文件变化、写入中或数据不满足校验时仍走原生恢复。

预览下的发送先交给宿主。宿主仍需要可写会话，客户端在成功回执后恢复完整视图。开启 `DSH_DESKTOP_DURABLE_PROMPTS=1` 时，内置 JSONL 写入器刷出事件并确认游标后才返回成功。发送记录的 `resolveMs`、`indexMs`、`admitMs`、`flushMs` 分别衡量会话准备、去重索引、入队和写入确认。它们不覆盖点击到宿主收件的网络等待。

写入确认最长等待 15 秒。`unconfirmed` 表示结果未知，操作可能已经发生。先检查会话，再决定是否重试。未改动的同模式纯文本可在同一视图内复用请求编号。带附件、关闭会话或重启后需另行核对。非内置存储仍使用自身的确认机制。
- 桌面端的内置会话持久化服务默认要求可用的存储后端。创建或恢复时检查服务身份和写入句柄，失败时阻止发布可写会话。仅有意使用无存储的内存配置时才设置 `DSH_DESKTOP_REQUIRE_PERSISTENCE=0`，此时退出可能丢失记录。独立的自定义会话数据实现保持原行为。

### 桌面分片与诊断（P11）

以下桌面开关可通过高级设置单独控制。保存并完全重启后生效。不会修改日志格式，也不需要外部插件。

- `DSH_HISTORY_SLICE` 每片最多 256 KiB，约每 4 毫秒检查是否让出线程。在 `DSH_HISTORY_MANAGED` 下，完整、无字典、有四字节内容长度且明文超过 1 MiB、不超过 32 MiB 的帧可申请直接输出。预算不足沿用原解压器。单条大记录的解析仍可能超时。
- `DSH_HISTORY_PAGE_BATCH` 在托管预算中为解压页留出空间。最近两页在同一轮微任务间可复用，额度紧张时可被淘汰。后台搜索预热遇到等待中的读取或额度不足时推迟，前台仍可读。
- `DSH_HISTORY_RECEIPTS` 随托管恢复收集回执。仅在内置 JSONL 完成可写恢复、继承边界一致、句柄仍有效时供 P10 接收。过期、身份变化、预算不足或自定义存储均沿用原索引流程。
- `DSH_JOBS_RELEASE` 只释放首次消费的终态作业结果引用。未领取结果继续保留，按偏移读取的输出缓冲区独立管理。
- `DSH_MCP_SHARE_TEXT` 仅在一个文本块的内容和安全数据对象的 `structuredContent.result` 字符串完全相等时共享。再次序列化仍会写出两个字段。
- `DSH_DESKTOP_DIAGNOSTICS` 启用 P8 追踪，采样增加 `rss`、`arrayBuffers`、`counts`。`admissionWaitMs`、`attachmentsMs`、`enqueueMs` 分别记录进入接纳流程前的排队、附件处理及消息入队与绑定提交。它们属于 `admitMs`，不可重复相加。
- `counts.mcpWireBytes` 为 stdio 服务标准输出累计接收字节，含控制消息、分隔符及未完整解码的数据。`mcpFrames` 为成功解码的帧数，`mcpWirePartial` 标记 HTTP 或无法计量的情况。不统计标准错误流和出站。
- 父进程在 `DSH_HOME` 下记录 `desktop-heartbeat-*.json`。连续 5 秒未收心跳时记为 `late`，恢复后保留最近 32 段间隔。休眠或父进程延迟也会造成间隔。该记录不触发重启。

### 桌面历史恢复试验（P12）

`patch-desktop-trial.mjs` 在 P11 后检查十个模块。全部锚点匹配后才写入。验收先逐字还原 P12，再核对原有补丁。以下开关仅在值为 `1` 时开启。选择「强制关闭」并保存重启可单项关闭。

- `DSH_STATE_SLICES` 在托管恢复中按注册对象和函数身份识别内置状态，合并为一次分片遍历。取消、快照变化或有其他读取者先完成时，放弃暂存结果。外部插件仍按原注册顺序读取。
- `DSH_HISTORY_LOCALITY` 依赖 `DSH_HISTORY_MANAGED` 和 `DSH_HISTORY_PAGE_BATCH`。按页解压后仅反序列化访问的条目。顺序读取保留两页，同一片内被淘汰后再次访问的页可另存最多 32 页，合计受预留额度和共享预算约束。单条页只计一份常驻值，多条页预留原始缓冲区和解码值。额度不足时仍能读取。顺序扫描也可能增加耗时。搜索索引在提取事件字段时就计算该事件的前缀摘要，避免同一批事件在提取后重新读页。继承段仍按原有范围计入摘要。
- `DSH_TOKEN_PREFIX` 记录助手答复前的可见消息数。计价、卸载图片或替换前缀中的消息前，才复制受影响的基线。
- `DSH_PTC_REUSE` 让每个宿主模块保留同一读取器最近解压的最多 8 个工具调用字符串，序列化长度合计不超过 1 MiB。对象和超限字符串不缓存。切换读取器或回放状态、结束回合、关闭以及到达微任务检查点时清空。
- `DSH_PROMPT_HANDOFF` 配合托管恢复及 `DSH_DESKTOP_DURABLE_PROMPTS`。完整读取时记下内置写入器的冻结事件前缀，重放时逐条核对。补齐中断轮次后仅扫描新增部分。待领取索引最多 16 份，每份估算上限 2 MiB，十分钟后失效。无法复用时分批检查原生索引，每 64 条检查取消信号和写入器，约每 4 毫秒检查是否让出。写入器切换或持久化失败仍返回未确认。
- `DSH_HISTORY_IO` 以几何增长的缓冲区读取压缩头，保留原读取范围。`DSH_DESKTOP_DIAGNOSTICS` 另行记录逻辑读取字节和已同步的写入字节，包含重复读。`io*InflateInputBytes` 统计解压尝试的输入，`io*InflateOutputBytes`、`frameBytes`、`pageBytes` 和 `ptcBytes` 分别描述不同环节的输出。不要把这些值相加估算进程内存或磁盘吞吐。
- `DSH_STALL_REPORT` 在 `desktop-startup-*.json` 的 `stalls` 中保留最近 32 次至少 5 秒的采样间隔。`before` 和 `after` 为两端采样，`delta` 是数值变化，区间内的峰值未知。单独启用时仅输出更新时间和停顿记录。

启用诊断和首发交接时，`prompts` 从远程处理器入口计时，`remoteValidateMs`、`remoteSourceMs`、`receiptMs`、`indexMs` 分别对应校验、来源准备、回执接收及索引扫描。`indexYields` 是让出次数。`fileReceiptsMs`、`imageModelMs` 是接纳流程的子项。客户端排队、传输和模型首字延迟不在该计时内。`pageFirst`、`pageRepeat` 统计首次及重复解码，`pageSlots` 统计实际还原条目。分类每 128 次解码抽样一次，记录类别，不保存栈、路径或请求内容。


P7 在构建产物的 `internalModules` 中复用宿主已开放的内置模块。`DSH_DESKTOP_FAST_BOOT=1` 仅在宿主已有 `--expose-internals` 且原生插件许可时生效。取不到模块时调用原生入口。打包后检查五个调用点，冒烟分别验证官方原版、优化预设和额外的诊断组合。`--timings` 输出自创建子进程起到启动通知、宿主就绪、收到预设列表和建成第一个会话的累计毫秒数。

异步读取普通 JSONL、完整或截断的 Zstandard 日志时，V4 关系校验在事件之间检查耗时。每累计约 16 毫秒就让宿主处理其他请求，并在继续前检查取消信号。单个事件的校验不会被拆开，16 毫秒不是响应延迟上限。跨段共用同一份校验状态，三遍检查全部通过后才能复用结果。同步迁移仍在返回前完成相同检查。

同一后端、会话和版本的请求共享读取。只读数据保留完整读取的原始快照，后台激活可在缓存命中且版本复核通过时复用。临时补齐的结束事件不写回原始快照。所有等待者都取消后才中断底层工作。超过 64 MiB 的当前格式文件在分配缓冲区前排队。大型 Zstandard 日志按 4 MiB 分块，跨块保留未完成的帧，到文件末尾才判断尾帧是否损坏。读取期间版本变化时重读一次。查询和 JSONL 缓存各设 64 MiB 闲置预算，使用中的快照不淘汰。查询层按文件大小计量，JSONL 层对当前格式还计入解压后的字节数。预算不限制进程总内存。启动时默认询问并逐个恢复，显式配置优先。定时任务仍可主动唤醒会话。

查询在打开历史后复查后端身份、版本与文件大小。若读取期间发生变化，则重新选择数据源，最多重试一次；仍不稳定时返回 `SESSION_QUERY_SOURCE_CONFLICT`。旧请求不能覆盖等待期间已发布的新版本。

`patch-recovery-card.mjs` 在构建前修改恢复卡。“全部不继续”只针对本次中断。历史报告可单独关闭。决定已送达而状态未更新时，只刷新一次只读订阅，不自动重发。若仍无法确认，界面会提示先核对会话状态再手动重试，未确认关闭的报告会重新显示。

`patch-desktop-welcome-retry.mjs` 仅在打开初始窗口、读取欢迎页状态的响应正文时处理 `terminated` 且原因为 `ECONNRESET` 的异常。原宿主仍就绪时重试一次，持续失败仍走原有错误报告流程。登录、保存凭据等写操作不会重试。

## 关于“打包后冒烟”

上游在 electron-builder 之后还会跑 `smoke-packaged-runtime.ts`（用打包好的目录再验一遍运行时）。**CI 里不开它**：

- 本机深层构建目录下它会因 `site-packages` 超 MAX_PATH 失败（`ERROR_FILENAME_EXCED_RANGE`）
- CI 上它会因 packaged 布局里的 LibreOffice 原生转换返回空引用而失败；同一运行时的准备阶段冒烟（`prepare:dsh`）在 CI 上是通过的

需要时用 `DSH_DESKTOP_RUN_PACKAGED_SMOKE=1` 打开。产物本身另有 `verify-desktop.mjs`（静态验收）。

## 流水线与验收

`portable/build-desktop.mjs`（CI 里由 `desktop` job 调用）：

1. 应用桌面源码补丁，包括启动与性能设置。重复应用不改动已匹配的源码，锚点变动会中止构建。
2. `pnpm run build:official`
3. 依次处理 P1 原生函数与迁移白名单、P2 Gemini 请求、P4 会话锁、P5 工具历史内存、P6 历史浏览、P7 桌面插件启动，再刷新客户端构建记录。
4. 生成会话迁移器 `migrate-sessions-v4.mjs`
5. 打包：`pnpm --filter @deepseek-ai/dsh-desktop run package:win:x64:unsigned -- --dir`（免签名、只出解包目录；带 `DSH_DESKTOP_SKIP_INTERNAL_BUILD=1`）
6. 组装绿色包：复制 `win-unpacked` + 写 `portable.flag`/`VERSION`/`update.json` + 放迁移器与 `update.exe` + 不打包任何 `data/`（`DSH_HOME` 由 app 首启创建）
7. 压缩为 `dsh-desktop-win64-<sha>.zip`，并跑 `portable/verify-desktop.mjs` 做静态验收（静态验收：无 feed、manifest 无策略、便携引导已编入、三项运行时补丁都在产物里、不打包 `data/` 且不含个人数据）

本机调试（可选环境变量）：`DSH_DESKTOP_SOURCE` 指上游检出、`DSH_DESKTOP_TAG` 指 sha、`DSH_DESKTOP_OUT` 产出目录、`DSH_DESKTOP_EXTRA_PATH`/`DSH_DESKTOP_TEMP_DIR` 补本机 PATH 与临时目录。

## profile 接线与端口（2026-09-26 实测）

### 第三方 bundle 要“双份接线”

profile 的插件树 = `package.json` 的 `dsh.profile.bundles` + `cordis.patch.yml`：

- 只装依赖（`pnpm install`）**不会**让 bundle 加载：必须把包名加进 `dsh.profile.bundles`；要改配置时再在 `cordis.patch.yml` 写同 id 的行。
- `cordis.yml` 是**空列表桩**（“Edit cordis.patch.yml, not this file”），不要用它判断当前配置。
- 新增行 / 新增 bundle **不热重载**，需要重启 app；就地改已有行的 `config` 会随下次加载生效。

### patch 行会整块替换 `config`（会直接导致启动失败）

实测：给 `webserver` 行只写 `port` → 丢掉必需且带 `!!js` 表达式的 `host` →
`ValidationError: $.host missing required value` → `webserver` 是必需插件 → **整个 dsh 启动中止**
（`dsh 已退出，退出码 1`），连带 10 个等 `webServer` / `connection` 的插件一起挂。
启动诊断写在 `$DSH_HOME/logs/startup-<ISO>-<uuid>.log`。

### 本机端口分配

| 用途 | 便携版 | 桌面端 |
|---|---|---|
| Web UI | 3080（`dsh.exe` 默认；要改就在 profile 的 `webserver` 行钉 `port`）| 19387（`apps/desktop-host/src/index.ts` 硬编码）|
| DeepInfra 代理 | 8790 | 8791 |
| remote-access 代理 | 13337（插件默认）| 行级 `disabled: true` 关闭 |

### 两个 app 共用一份 data（可选）

`<桌面端目录>\data` 做成指向便携版 `data` 的**目录符号链接**（`mklink /D`）即可共用会话/记忆/知识库/凭据；
两边端口已错开，可同时开，但**不要用同一个会话两边同时下指令**。桌面端的 `update.exe` 覆盖时排除 `data`，链接不会被更新破坏。
