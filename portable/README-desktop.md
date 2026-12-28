# Windows 桌面端（绿色便携）

同一 Release 里的 `dsh-desktop-win64-*.zip`：**Electron 外壳 + 内置 dsh 运行时**。整棵目录解压即用，功能与 Web 便携版一致，但跑在独立窗口里（默认端口 19387，与 Web 的 3080 不冲突）。

1. 下载 `dsh-desktop-win64-*.zip`，解压到**短路径**目录（如 `D:\dsh-desktop`）。包内 Python 运行时的 `site-packages` 路径较长，放在很深的目录里可能撞上 Windows 的 MAX_PATH 限制
2. 双击 `DeepSeek Harness.exe`
3. 想直接接管现有数据：把便携版 `data/` 的内容复制进包内 `data/`（桌面端用自己的 profile：`data/profiles/desktop`，首启由 app 生成官方默认 profile；本包不预置任何个人配置与 preset）

**绿色承诺**：可执行文件旁有 `portable.flag` 时，`DSH_HOME` = 包内 `data/`，Electron 的 `userData`/`sessionData`/`cache`/`logs`/`crashDumps` 也全部重定向到 `data/electron/`；未设置的 `XDG_{CONFIG,DATA,STATE,CACHE}_HOME` 指到 `data/xdg/`（首次切换时把用户目录里已有的 `billion-context` 文件夹复制过来，原件保留），`BILLION_CONTEXT_NODE` 指到随包 node —— 不写注册表、不写 C 盘用户目录；删除整个目录即彻底卸载。

启动时还会从 `HKCU\Environment` 重新读一遍用户环境（`setx` 之后再启动就能看到新值）。**`PATH` 及其兄弟 `PSMODULEPATH`/`PATHEXT`/`LIB`/`INCLUDE` 是 system 与 user 各占一半**，注册表里只有 user 那一半，所以这几项按项合并、只补缺的：整段覆盖会让 `system32` 从进程 `PATH` 里消失，`bash`/`cmd` 一类随后全解析不到。

## 目录结构

```
dsh-desktop/
├── DeepSeek Harness.exe   # Electron 外壳（已编入便携引导）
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
| `patch-desktop-toolchain.mjs` | 目录构建跳过安装器预检和 NSIS 准备。原生 helper 仍需对应的 .NET SDK 或 MSVC。打包后冒烟有独立开关。 |
| `patch-desktop-runtime-patch.mjs` | 禁止打包流程内部重跑 `build:official`（否则会覆盖已经打好的 P1） |
| `patch-desktop-guest-devtools.mjs` | 内嵌浏览器页（webview guest）在打包版也允许 DevTools，guest 聚焦时 F12 / Ctrl+Shift+I 打开其独立 DevTools 窗口（2 处） |

复用便携版已有的 `portable/patch-native-code.mjs`（P1：native-code 守卫 + v2→v3 白名单），**必须**打在“已构建的 lib”上、且在运行时段打成 tarball 之前。

P1 识别打包器添加的数字后缀，遇到未知的原生构造函数比较时终止构建。P2 只在向 Gemini 分派请求时转换枚举，代理别名由 `DSH_GEMINI_SCHEMA_MODELS` 指定。P4 在父目录缺失时解析最近的现存上级并发出 `DSH_LOCK_PARENT_MISSING`，其他路径错误直接上报。

桌面端会话和配置迁移默认限时 15 分钟和 5 分钟，分别由 `DSH_SESSION_MIGRATION_TIMEOUT_MS` 和 `DSH_PROFILE_MIGRATION_TIMEOUT_MS` 调整。配置按文件写入同目录的临时文件后再重命名。超时或出错不会写入本次成功标记。

P5 在运行时打包前通过 `patch-ptc-history.mjs` 修改会话写入、JSONL 恢复、只读数据、V4 关系校验、查询和启动恢复六个宿主模块。扫描器逐条打包大字段，配对校验只复用最近一个展开值。同步遍历历史时，每份历史最多复用两个已展开的对象，在下一次微任务执行时释放。保留原始事件格式和损坏尾帧的恢复规则。

P6 为普通会话的 Web 订阅增加可选的只读浏览。首屏和向前翻页每次取至多 12 条可追加消息。工具记录与插件事件保留原序，分页由原生算法复核。窗口从独立压缩帧向前读取，只在内存保留最多 128 个与文件版本绑定的翻页位置。每次请求最多读取 32 MiB 压缩正文、解压 96 MiB，单帧输出上限 24 MiB。超过 1.5 秒预算时在检查点回退。

首屏只验证日志头和所读窗口。未读部分的事件关联和插件状态要在完整打开时确认。只读窗口不会写入完整会话缓存，命令目录预热和预设查询也不会为此激活 Agent。点击**完整打开**、发送消息或请求斜杠命令时按原生流程恢复。插件主动请求 Agent 仍会触发原生恢复。正在运行、存在本地写入、分叉、读取服务变更、日志格式或窗口边界不确定时走原生流程。启动前设 `DSH_LAZY_HISTORY=0` 可停用浏览。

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

1. 打四组源码补丁（幂等；锚点变了就报错，绝不静默跳过）
2. `pnpm run build:official`
3. 依次处理 P1 原生函数与迁移白名单、P2 Gemini 请求、P4 会话锁、P5 工具历史内存，再刷新客户端构建记录。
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
