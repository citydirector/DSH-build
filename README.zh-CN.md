# DSH-build

[English](README.md) · **简体中文**

[![Build DSH](https://github.com/citydirector/DSH-build/actions/workflows/build-harness.yml/badge.svg)](https://github.com/citydirector/DSH-build/actions/workflows/build-harness.yml) [![Release](https://img.shields.io/github/v/release/citydirector/DSH-build?include_prereleases&label=release)](https://github.com/citydirector/DSH-build/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![DSH build](https://img.shields.io/badge/DSH%20build-Windows%20portable%20·%20desktop-blue)](https://github.com/topics/dsh-plugin)

[deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 的 Windows 绿色构建：每天跟随上游自动拉取、打补丁、构建、冒烟、发布。
下载见 [Releases](https://github.com/citydirector/DSH-build/releases)。

| 产物 | 适合谁 |
|---|---|
| `dsh-desktop-win64-*.zip` | **桌面端（推荐）**：Electron 窗口 + 内置运行时，解压即用 |
| `dsh-portable-win64-*.zip` | 便携版：不带 Electron，用系统浏览器，体积约一半 |
| `dsh-npm-tarballs-*.zip` | `@deepseek-ai/dsh` 全家桶 tarball，离线 / 自托管 registry |

---

## 相比上游，我们改了什么

上游只发安装器、默认写用户目录，也有几处在 Windows 绿色包里才会暴露的问题。下面是本仓库在上游之上做的**全部**改动，每一项都是独立脚本，有回归测试，锚点漂移就让构建失败，不会悄悄发出半成品。

> 图例：🟢 便携版　🔵 桌面端　·　**源码** = 构建前改上游 TS　**产物** = 构建后改已编译的 lib

### 1. 绿色便携化

| 改动 | 效果 | 包 | 脚本 |
|---|---|---|---|
| 数据全部放进程序目录 | `DSH_HOME`、Electron 的 userData / cache / logs 全部落在 `data/`；未设置的 `XDG_*` 指到 `data/xdg/`，遵循 XDG 的插件（如 billion-context）也留在包内，插件自起的 node 进程钉到随包运行时（`BILLION_CONTEXT_NODE`）；不写注册表、不写 C 盘用户目录，删目录即卸载 | 🟢🔵 | `dsh-launcher.cs` · `patch-desktop-portable.mjs`（源码） |
| 去掉官方强制更新 | 自建桌面端不轮询 Platform，不弹「必须更新」遮罩；产物里没有 electron-updater 来源 | 🔵 | `patch-desktop-update.mjs`（源码） |
| 目录构建 | 跳过安装器工具链预检和 NSIS 准备。CI 仍需安装用于编译 Windows 原生 helper 的工具链 | 🔵 | `patch-desktop-toolchain.mjs`（源码） |

### 2. 更新与插件

| 改动 | 效果 | 包 | 脚本 |
|---|---|---|---|
| 原地更新器 | `update.exe` 查 Release、备份、原地覆盖，`data/` 不动；可切 main / dev 通道 | 🟢🔵 | `dsh-updater.cs` |
| 胶水更新也能送达 | 包里除上游提交号 `VERSION` 外还有本仓库指纹 `GLUE`，只改了补丁 / 启动器 / 更新器的版本也会被识别为新版 | 🟢🔵 | `dsh-updater.cs` · `ci/` |
| **插件跟着版本走** | 覆盖前用新运行时检查 profile 插件，给不兼容的插件找到兼容版本；覆盖后用官方 `dsh plugin add` 逐个升级，失败的由上游自动回滚 | 🟢🔵 | `plugin-refresh.mjs` · `dsh-updater.cs` |
| 手动更新插件 | `update.exe --plugins`：把所有插件升到兼容当前版本的最新版 | 🟢🔵 | 同上 |
| 桌面插件启动 | 复用宿主已开放的五个加载器模块，保留原生许可检查、Cordis 注册顺序和原有回退。用 `DSH_DESKTOP_FAST_BOOT=1` 开启。 | 🔵 | `patch-desktop-plugin-boot.mjs`（产物） |
| 便携版 `dsh plugin` 可用 | 上游 CLI 要求 PATH 上有 pnpm，便携版只带 node，所以 `dsh plugin` 一直报 "pnpm was not found"。现在随包带 pnpm（与上游同版本） | 🟢 | `dsh-plugin-cli.mjs` · `assemble-runtime.ps1` |
| 不再提示 pnpm 可升级 | 随包 pnpm 自带的 update-notifier 会在 `install` / `add` 后联网比对并提示升级，但随包版本跟上游钉死、不该被单方面顶掉（`12.x` 在工作区里跑 `pnpm run` 会失败）。两条 pnpm 入口——便携版 `dsh plugin` 与桌面端插件面板——都用 `PNPM_CONFIG_UPDATE_NOTIFIER=false` 关掉 | 🟢🔵 | `dsh-plugin-cli.mjs` · `patch-desktop-pnpm-notifier.mjs`（源码） |
| 会话格式自动迁移 v2/v3 → v4 | 把上游迁移脚本打成单文件随包分发，每个版本首次启动跑一次；已全部是 v4 时毫秒级跳过 | 🟢🔵 | `build-migrator.mjs` · `dsh-launcher.cs` |
| 保留内置会话模式 | 构建时公开极简模式。升级时为可识别的旧配置补齐缺失的传统和聊天开关，保留个人默认。 | 🟢🔵 | `patch-minimal-preset.mjs` · `migrate-profiles.mjs` · `lib/profile-compat.mjs` |
| 桌面版独立 Node 跟随构建 | 上游把 `primary-runtime` 里的独立 Node（`load_workspace_dependencies` 交给 agent 的那份，以及插件子进程经 `BILLION_CONTEXT_NODE` 用的那份）钉在 24.22.3。现在它跟随构建所用的 Node——CI 里就是 `engines.node` 选出的主线，现为 26——哈希取自该版本官方 `SHASUMS256.txt`，只升不降。桌面宿主和插件本身仍跑在 Electron 自带的 Node 上（Electron 44 为 24.22.3），那一层跟着上游的 Electron 走 | 🔵 | `patch-desktop-node-runtime.mjs`（源码） |

### 3. 官方功能补全（随包发行）

| 改动 | 效果 | 包 | 脚本 |
|---|---|---|---|
| computer-use | Computer Use 对新 profile **默认完整开启**：上游 51a46e154 之后它是内置功能（`dsh-web-app` 的 `cua.patch.yml`，`ui-cua` 的 `enabled` 默认 true），构建会核对这个默认值与各运行时行，变了就失败；更早的上游则把 `dsh-cua-bundle` 链（注册表 + `dsh-cua` + 平台提供方）加进默认模板；helper 在 CI 里按上游自己的打包步骤构建、以完整 `native/bin/win-x64` 目录随包，用户机器不需要 SDK、也不会联网编译；应用授权仍在运行时逐次询问，绝不预授 | 🟢🔵 | `patch-cua-defaults.mjs`（源码） · `patch-desktop-computer-use.mjs`（源码） · `cua-helper.mjs` · `patch-dep.mjs` |
| browser-use | 注册表 + 运行时 + chrome-devtools-mcp 提供方随包 | 🟢🔵 | `patch-desktop-browser-use.mjs`（源码） · `patch-dep.mjs` |
| 内嵌浏览器页的 DevTools | 打包版的 webview guest 也能用 F12 / Ctrl+Shift+I 打开自己的 DevTools（`DSH_DESKTOP_GUEST_DEVTOOLS=0` 可关） | 🔵 | `patch-desktop-guest-devtools.mjs`（源码） |

> 为什么要随包，而不是装进 profile：上游插件的 peer 是**精确版本**，装在 profile 里的副本每次 harness 升版都会被兼容门禁判为不兼容。`check-peer-pins.mjs` 一直盯着这条约束。

**Computer Use 细节。** 当前版本通过 `dsh-web-app` 内置这条链，旧版用 `@deepseek-ai/dsh-cua-bundle` 注册提供方注册表，并在 Windows 上挂 `dsh-cua-windows` 原生提供方（`native/bin/win-x64/dsh-cua-windows.exe`，按上游步骤发布的 .NET Framework 4.8 helper）。旧的 `computer-use-cua-driver-*` 包仍留在磁盘上，好让已有的自定义 profile 不至于缺包，但默认 profile 不再挂它们——一个 profile 只带一条链。Windows 上原生提供方对 UIA 动作最强；系统级输入（往真实应用里点/打字）需要目标窗口在前台，所以插件按应用逐个申请授权，而不是声称能完全后台控制。已有 profile 只在行形状**有据可查**时才迁移：旧 native 行（`- id: computer-use-cua-native` 加旧 native 包名——正是发行版 desktop profile 写在 `- insert:` 下的形状）与旧的 `computer-use-cua-driver-mcp` 行（id 与包名精确出现在上游自己的会话快照里）。嵌在 `- insert:` 下的插件行不论缩进都能识别；同一段里配对的 `- id: computer-use` 注册表行会随之删除（bundle 自带 `cua-provider-registry`，两份实例会冲突）。显式 `disabled: true`、自定义 `config:` 块、带多余键的行、以及块内夹着用户注释的行，都原样保留并给出告警；已经挂上新链的 profile 一律不动。迁移器把 `@deepseek-ai/dsh-cua-bundle` 追加进 profile `package.json` 的 `dsh.profile.bundles`（bundle 载体只认这个入口，写成插件行会让整份配置装载失败；已经写坏的那种行会在下次启动时被删掉）。回滚：把 `@deepseek-ai/dsh-cua-bundle` 从 profile 的 `dsh.profile.bundles` 里去掉（或把旧行加回来）即可，helper payload 始终只在 `native/bin/win-x64` 里。上游 51a46e154 之后 bundle 已退役：Computer Use 是内置运行时组（注册表、`dsh-cua-windows`、窗口预览转发、app-cast、操作动画），由 `ui-cua` 的 `enabled` 开关控制；profile 的 `dsh.profile.bundles` 里若有 `dsh-cua-bundle`，上游自己的 `migrateCuaBundle` 会在加载时把它换成 `ui-cua` 并写上 `enabled: true`，所以经本仓迁移过的 profile 仍保持开启。一次构建随包哪条链由 `portable/lib/cua-layout.mjs` 判定；要对某个 profile 关闭，用内置插件设置里的 `ui-cua` 开关。

### 4. Bug 修复

| 问题 | 修复 | 包 | 脚本 |
|---|---|---|---|
| 浏览器里消息渲染不出来 | 比较原生构造函数时先归一化空白，识别打包器重命名的符号。遇到无法识别的守卫比较时停止构建 | 🟢🔵 | `patch-native-code.mjs`（产物） |
| v2 会话迁移被拒 | v2→v3 白名单补上历史 kind `instruction-hint`，批量迁移才能做到 0 拒绝 | 🟢🔵 | `patch-native-code.mjs`（产物） |
| Gemini 拒绝工具声明 | 仅在发给 Gemini 的请求副本中移除非字符串枚举。其他模型、已存工具声明和示例保留原始约束 | 🟢🔵 | `patch-tool-schema.mjs`（产物） |
| 会话写锁失效 | Windows 先解析会话目录的真实路径，再生成信号量名称或调用共享文件锁。经目录联接和直接路径打开同一会话时仍然互斥 | 🟢🔵 | `patch-session-lock.mjs`（产物） |
| 长会话恢复 | 逐条解码并压缩嵌套工具字段，校验时只复用最近一份展开的参数，分段让宿主处理其他请求，保留完整配对检查。之后同步读取时，每份历史最多缓存两个已展开的对象。只读期间保留原始快照，后台激活复核版本后可复用。同一版本合并读取，大文件排队，磁盘历史保持完整。 | 🟢🔵 | `patch-ptc-history.mjs`（产物） |
| 分时解压 | `DSH_HISTORY_COOPERATIVE=1` 在恢复 Zstandard 日志时，将帧边界的让出检查预算调至 4 毫秒。默认仍为 500 毫秒。 | 🟢🔵 | `patch-ptc-history.mjs`（产物） |
| 会话历史内存管理 | 共享缓存和读取额度，压缩旧事件，在完整校验后建立翻页索引。 | 🟢🔵 | `patch-ptc-history.mjs`、`patch-lazy-history.mjs` |
| 大会话按需浏览 | 对压缩后至少 8 MiB（托管模式为 2 MiB）、未激活且没有分叉的 V4 Zstandard 日志，首次请求最近至多 12 条消息，只读预览跳过技能目录预热。输入 `/` 后，指令和技能列表无需等完整历史重载就能显示。点**加载更早**按页查看。点**完整打开**、发送消息或请求斜杠命令时恢复会话和插件状态。插件主动请求 Agent 也能触发原生恢复。自定义读取、文件变化、窗口无法确认时使用原生恢复。桌面端由性能预设控制。独立运行的 Web 和便携版默认开启，启动前设 `DSH_LAZY_HISTORY=0` 可关闭。 | 🟢🔵 | `patch-lazy-client.mjs` · `patch-lazy-history.mjs` |
| 启动与性能 | 桌面独立设置页，默认官方原版。支持预设、单项覆盖、确认重置和一次性回退。 | 🔵 | `patch-desktop-performance.mjs`（源码） |
| 桌面启动选项 | `DSH_DESKTOP_ASYNC_MCP=1` 允许符合条件的可选 MCP 服务在启动后继续连接，工具可能稍后出现。`DSH_DESKTOP_STARTUP_TRACE=1` 在 `DSH_HOME` 下保留本次启动的分段耗时。两项默认关闭。 | 🔵 | `patch-desktop-startup.mjs` |
| 桌面会话保存保护 | 内置持久化服务在交付新建或恢复的可写会话前检查存储服务与写入句柄。存储缺席会明确报错。 | 🔵 | `patch-desktop-persistence.mjs` |
| 桌面发送确认 | 预览中可直接提交，收到成功回执后清稿。启用 `DSH_DESKTOP_DURABLE_PROMPTS=1` 时，内置 JSONL 写入器必须先确认已写到对应事件。 | 🔵 | `patch-desktop-prompt.mjs`、`patch-lazy-client.mjs` |
| 桌面恢复与诊断 | 分片读取大帧、按页复用、复用回执索引、释放已领取结果、共享等值 MCP 文本和独立心跳。均需显式开启。 | 🔵 | `patch-desktop-managed.mjs` |
| 桌面恢复试验 | 可合并恢复内置状态，按需还原事件，复用首发回执，记录停顿前后的变化。各项可单独关闭。 | 🔵 | `patch-desktop-trial.mjs` |
| 重启恢复卡 | 历史记录和本次选择分开显示，单独关闭旧报告不影响正在提交的决定。 | 🟢🔵 | `patch-recovery-card.mjs`（源码） |
| 启动时读取欢迎页状态遭遇连接重置 | 首次读取响应正文时遇到 `ECONNRESET`，若原宿主仍然就绪，自动重试一次。 | 🔵 | `patch-desktop-welcome-retry.mjs`（源码） |
| 桌面端沙箱命令一律 `0xC0000142` | Electron 是 GUI 子系统，ACL 沙箱 runner 没有控制台，受限子进程在 DLL 初始化时就退出；现在 runner 会先 `AllocConsole` | 🔵 | `patch-windows-acl-runner-console.mjs`（源码） |

### 5. 构建适配（用户看不到，但缺了就装不上）

| 改动 | 原因 | 脚本 |
|---|---|---|
| 补齐并验收部署依赖 | 补齐缺包，声明插件依赖，打包前检查必需包的清单和运行入口 | `patch-peers.mjs` · `patch-dep.mjs` |
| Windows CUA helper 是构建产物 | 安装态只 `access()` 已有 `native/bin/win-<arch>/dsh-cua-windows.exe` 且**从不编译**。`windows-latest` job 从上游 checkout 里读出上游自己的 `cua-helper-package-windows.yml` 的 run 步骤，按不签名的走法原样执行（locked restore + Protocol.Tests → publish → `cua-helper.json`（schema 1，逐文件 SHA256 + buildKey）→ zip）：签名专用步骤（`if: inputs.sign`）跳过，step output 与 `GITHUB_ENV` 照 GitHub 的语义在步骤间传递；步骤改名、或出现求不了值的 `if` / `env` 表达式，即构建失败。CUA 包在 `packages/computer-use/`（上游 51a46e154 起）或旧的 `packages/experimental/` 下找；两处都没有或都有，构建失败。npm 与便携版按上游 `release-publish.yml` 的方式暂存（放进原本不存在的 `native/bin/win-x64`），并在 tarball 与安装态里按 `cua-helper.json` 逐文件复核；桌面端用上游打包时自编的 helper，补写同格式的 `cua-helper.json`。每次构建前跑只读审计（`audit-cua-source.mjs --check`），证明 CUA 源码没有本地注入 | `cua-helper.mjs` · `audit-cua-source.mjs` |
| 禁止桌面打包内部重建 | 上游打包会再跑一次 `build:official`，把产物补丁冲掉；关掉内部重建，并重算客户端构建记录 | `patch-desktop-runtime-patch.mjs`（源码） |
| 现场修复工具 | 已经装好的旧版桌面端，不重装就修掉 `0xC0000142` | `tools/repair-windows-acl-runner-console.mjs` |

### 补丁打在哪一步

```mermaid
flowchart LR
  U[上游源码] --> S[源码补丁<br/>portable / update / toolchain<br/>runtime-patch / computer-use<br/>browser-use / guest-devtools<br/>pnpm-notifier / acl<br/>node-runtime]
  S --> B[build:official]
  B --> L[产物补丁<br/>native-code / tool-schema<br/>session-lock / ptc-history]
  L --> M[迁移器 + plugin-refresh]
  M --> P[打包<br/>禁止内部重建]
  P --> G[组装绿色包<br/>update.exe / update.json]
  G --> V[冒烟 + 静态验收]
  V --> R[(Release)]
```

便携版走 `pnpm deploy` 路线：deploy → 补依赖 → 产物补丁 → 编译 `dsh.exe` / `update.exe` → 真 boot 冒烟 + 插件管理冒烟。

---

## 使用

**升级后的会话模式**

全新安装的桌面版和 Web 版默认显示智能体模式（`ptc`）和极简模式（`minimal`）。极简沿用随包的工具和权限。可在「设置 → 会话模式 → 高级设置」打开聊天模式（`chat`）和传统模式（`standard`）。

更新运行时或构建补丁后，首次启动会检查旧配置。仍保留 `default: standard` 的配置，在运行时支持时分别补上缺失的 `legacyEnabled` 和 `chatEnabled`，让四种模式重新可选。若仅有 `selectedDefault: standard`，只恢复传统模式。单有版本标记不会打开任何模式。迁移保留个人默认和历史会话，尊重显式开关、禁用项、共享覆盖和自定义声明。遇到无法确认的声明会提示并保留原文。

只在替换文件前把原文备份到 `data/.migrations/profile-backups/<配置名>/`。文件没变就不备份。写入冲突、读写失败或超时后，下次启动会重试。恢复时请先关闭两端，另存当前文件，再把对应备份按原文件名复制回 `data/profiles/<配置名>/`。便携版也可运行 `dsh.exe --migrate-profiles` 手动复查。

桌面端使用内置持久化服务时，新建和恢复可写会话需要可用的存储。若出现存储不可用提示，请检查存储插件并重启后重试。仅在有意使用纯内存会话时设置 `DSH_DESKTOP_REQUIRE_PERSISTENCE=0` 恢复旧行为。未保存的会话可能在退出时消失。若分叉时存储服务切换，新会话可能已经写入。请先核对会话列表再重试。

启用 `DSH_DESKTOP_ASYNC_MCP=1` 时，模型能看到延后连接的服务状态，宿主会在内存紧张时释放可重建的历史缓存。`DSH_DESKTOP_STARTUP_TRACE=1` 还会记录匿名连接状态、会话写入能力检查和内存压力。官方原版关闭这两项。优化预设开启后台连接，诊断追踪保持关闭。

启用诊断时，报告保留最近 60 个内存和事件循环延迟样本、32 次 MCP 调用与 32 次发送的分段耗时。调用只区分 FoxMCP 与其他服务，输出大小是有上限的估计值。报告不包含正文。

桌面端收到成功的发送回执后才清稿并移交附件。便携端保留上游通过收件箱确认接收的行为。启用 `DSH_DESKTOP_DURABLE_PROMPTS=1` 后，发送可能仍需等待宿主恢复可写会话。内置 JSONL 写入未确认时保留草稿。先核对历史，再在同一会话内重试未改动的纯文本和发送模式，可以复用请求编号。附件、关窗与重新启动不保证复用。官方原版关闭此项，优化预设开启。

手动运行构建时，仅试用分支可通过 `trial_upstream_tag` 选择上游发行标签（如 `dsh-v0.4.0-rc.1`）。为空时试用分支跟随上游 master。试用构建只上传附件。

### 可选性能实验

桌面应用通过「启动与性能」管理以下开关。变量名用于识别对应功能，启用值为 `1`。桌面预设和已保存的单项设置优先于继承的同名环境变量。

- `DSH_DESKTOP_FAST_BOOT=1` 允许桌面宿主复用已有的 Node 加载器模块。插件仍按原先顺序激活。
- `DSH_HISTORY_COOPERATIVE=1` 使历史恢复更频繁地让出线程。单个大帧仍可能阻塞，总恢复时间可能增加。
- `DSH_HISTORY_MANAGED=1` 让同一宿主内的空闲缓存、索引和读取任务共享额度。恢复时分批校验事件并重建消息列表。旧事件保留压缩副本供同步读取。自动额度为 64–256 MiB，可用 `DSH_HISTORY_BUDGET_MIB` 指定 64–512 的整数。活动事件的压缩副本和应用自身内存另计。
- `DSH_LAZY_HISTORY` 控制符合条件的大会话只读浏览。桌面端的官方原版显式设为 `0`，优化预设显式设为 `1`，自定义可覆盖基础预设。

官方原版也会关闭其余桌面选项。恢复默认、保存并完全重启即可回退。详见[桌面说明](portable/README-desktop.md)。

- `DSH_HISTORY_SLICE=1` 在大帧内分片扫描。配合 `DSH_HISTORY_MANAGED=1` 可在预算充足时一次分配输出区。
- `DSH_HISTORY_PAGE_BATCH=1` 配合托管历史额度，在同一轮事件循环内复用已计费的解压页，压力下推迟后台搜索预热。
- `DSH_HISTORY_RECEIPTS=1` 配合托管恢复和 `DSH_DESKTOP_DURABLE_PROMPTS=1`，在完整恢复后复用内置 JSONL 的去重索引。写入确认仍生效。
- `DSH_JOBS_RELEASE=1` 在首次领取结果的响应组装完成后释放作业表中的引用。`DSH_MCP_SHARE_TEXT=1` 让单文本块与完全相等的结构化结果共享字符串。
- `DSH_DESKTOP_DIAGNOSTICS=1` 同时开启启动诊断与父进程心跳，记录内存、解压、发送阶段和 MCP 标准输出接收量。HTTP 等未计量范围单列标记。
- `DSH_STATE_SLICES=1` 在托管恢复时合并遍历内置状态。启用 `DSH_HISTORY_MANAGED=1` 和 `DSH_HISTORY_PAGE_BATCH=1` 后，`DSH_HISTORY_LOCALITY=1` 只还原实际读取的条目，并在提取搜索索引字段时同步计算事件前缀摘要。
- `DSH_TOKEN_PREFIX=1` 按需复制助手回答前的计量基线。`DSH_PTC_REUSE=1` 让每个模块复用同一读取器解压的最多 8 个字符串，序列化长度合计不超过 1 MiB。切换读取器或到达微任务检查点时清空。
- `DSH_PROMPT_HANDOFF=1` 让启用写入确认的发送流程复用已核实的历史前缀。复用检查不通过时回到原生去重索引，仍须确认写入。
- `DSH_HISTORY_IO=1` 减少读取大压缩头时的内存复制。`DSH_STALL_REPORT=1` 记录最近 32 次至少 5 秒的采样间隔。读写与解压量分开计数，不能据此推算物理磁盘速度。

### 桌面端

1. 解压到**短路径**（如 `D:\dsh-desktop`）
2. 双击 `DeepSeek Harness.exe`（Web UI 端口 19387，与便携版的 3080 不冲突）
3. 首次使用时填 DeepSeek API key

桌面应用的 **设置 → 启动与性能** 与「通用设置」平级。设置页和只读浏览提示跟随 DSH 界面语言。未手动选择语言时，DSH 按系统首选语言自动匹配。首次启动、偏好缺失或损坏、恢复默认均选择 **官方原版**，关闭全部 20 项优化和诊断，保留绿色版数据目录与会话写入保护。**优化**开启 17 项优化，3 项诊断保持关闭。**自定义**可选择基础预设，逐项调整。保存后下次完整启动生效，取消重启会保留已保存的更改。

请先完全退出桌面应用。运行 `DSH-Normal.cmd`（`--dsh-normal`）可按官方原版启动一次，运行 `DSH-Fast.cmd`（`--dsh-fast`）可按优化预设启动一次。既有偏好中的内部标识 `fast` 继续有效。运行 `DeepSeek Harness.exe --dsh-reset-performance` 并确认，仅重置这页的偏好。独立运行的 Web 和便携版即使共享 `data/`，也不读取桌面性能偏好。

更多细节（清单驱动的更新、静态验收项）见 [portable/README-desktop.md](portable/README-desktop.md)。

### 便携版

1. 解压到任意目录（不建议放在 C 盘程序目录）
2. 双击 `dsh.exe`，它会启动 Web UI（`http://127.0.0.1:3080`）并打开浏览器
3. 首次使用时填 DeepSeek API key

```
dsh-portable/
├── dsh.exe        # 启动器：DSH_HOME=data，首启迁移会话；`dsh plugin …` 走随包 pnpm
├── update.exe     # 更新器：原地更新 + 插件刷新
├── node/          # Node.js 运行时（跟随上游 engines.node 的最高主线，现为 26）
├── app/           # dsh 本体与依赖；vendor/pnpm、plugin-refresh.mjs
├── data/          # 用户数据（更新时保留）
├── VERSION        # 上游 commit sha
└── GLUE           # 本仓库内容指纹
```

### 会话恢复

启动时默认先询问要继续哪些中断的会话，每次恢复一个。`session-auto-resume` 中显式设置的策略和并发数优先。定时任务照常运行。

“全部不继续”只处理本次中断的会话。“历史恢复记录”显示以前的启动时间与结果，等待确认时仍可单独关闭。确认延迟时，应用会刷新状态，不会自动重发决定。若提示无法确认，请先核对会话状态再重试。未确认关闭的报告会重新显示。

查询和 JSONL 两层缓存各为闲置历史设置 64 MiB 预算。查询按文件大小计费，当前格式的 JSONL 缓存还考虑解压后的大小。读取前后版本或大小变化时，查询最多重读一次；持续变化时返回冲突，不缓存不匹配的结果。使用中的快照会保留。同一版本的并发请求共享一次读取，最后一个请求取消时才会停止。对于超过 64 MiB 的当前格式会话文件，每个 JSONL 后端一次只读一个。大型 Zstandard 日志每次读取 4 MiB，跨块的帧会保留到完整为止。单帧可能占用更多内存，重新打开大会话可能多用一些 CPU。

### 更新

先关闭 dsh，再双击 `update.exe`：

1. 查 Release，只有上游提交号**和** `GLUE` 都一致才算已是最新版本
2. 下载、解压后，用新运行时检查插件：如果有插件找不到兼容版本，按 N 取消，按其它键或等 10 秒继续
3. 备份到 `data/backups/`，然后原地覆盖（`update.exe` 也会一起更新）
4. 覆盖完成后自动升级需要升级的插件；有失败时会停住让你看到结果

| 命令 | 作用 |
|---|---|
| `update.exe --force` | 已是最新版本也重新下载并覆盖 |
| `update.exe --plugins` | 只更新插件，不动 dsh 本体 |
| `dsh.exe plugin --profile <p> add <包>@<版本>` | 便携版手动装 / 升级插件 |
| `dsh.exe --migrate-sessions` | 重跑会话迁移（`DSH_SKIP_SESSION_MIGRATION=1` 可跳过） |

> ⚠️ 会话迁移到 v4 之后，旧版构建读不了这些会话。第一次升到带插件刷新的版本时，用的还是旧的 `update.exe`，所以插件刷新从下一次更新开始生效；在那之前可以先手动跑一次 `--plugins`。

### 可选设置

- 若网关给 Gemini 使用了其他名字，可用 `DSH_GEMINI_SCHEMA_MODELS` 指定精确的模型别名，多项用逗号分隔。`gemini-` 开头或末段为 `/gemini-…` 的模型会自动识别。
- 桌面启动时，会话迁移默认限时 15 分钟，配置迁移默认限时 5 分钟。可分别通过 `DSH_SESSION_MIGRATION_TIMEOUT_MS` 和 `DSH_PROFILE_MIGRATION_TIMEOUT_MS` 设置正整数毫秒值。迁移中断时会在下次启动重试。

### 故障排查

- **启动慢，几乎总是 MCP，不是会话**：启动不读会话；每个 MCP 插件激活前都要等自己的服务器连上，连不上就退避重试（单台最坏约 150 秒）。不常用的服务器加 `disabled: true`，要用时在插件面板里开（`patchReload: live` 即时生效）。别用 `failOnStartupError: true` 来「加速」，它一样要等完重试。`npx -y` 起的服务器换成本地路径会更快。
- **某个 bundle 加载失败**：`node portable/check-bundles.mjs <安装目录>\app\node_modules [--profile <profile>]`，列出 profile 选中但包里没带的 bundle（退出码 0 干净 / 1 有悬空 / 2 名单解析失败）。
- **插件被停用**：运行 `update.exe --plugins`。如果仍然显示「不兼容」，说明作者还没发兼容版本。

---

## 构建与发布

| | `dev`（默认分支） | `main` |
|---|---|---|
| 定位 | 跟随上游的预发布通道 | 验证过的稳定通道 |
| 触发 | 每日 06:00 UTC + 手动 | main 被推进 + 手动 |
| 上游 | `master` 头 | `portable/upstream.pin`（可复现） |
| 发布到 | `dsh-dev-latest`（pre-release） | `dsh-master-latest` |

- 两个通道只差上游提交的来源，胶水逐字节相同。自动触发时，上游提交和胶水指纹都没变才跳过；手动触发一律构建。
- 晋升：把 `dev` 合进 `main`。同一通道的构建会排队串行，不会互相删 release。
- 流水线 `.github/workflows/build-harness.yml`：`check` → `npm` / `portable` / `desktop` → `release` → `notify-failure`。workflow 只做编排，逻辑在 `ci/` 下，可以本地单独跑。
- pnpm 版本不手写：`ci/align-package-manager.mjs` 读上游根 `package.json` 的 `devDependencies.pnpm`（桌面版 `primary-runtime` 里的 pnpm 正是从这份拷进去的，所以构建用的 pnpm 恒等于随包那份），校验禁区后经 `$GITHUB_OUTPUT` 交给 `pnpm/action-setup`。禁区：`<11.7.1` 有 hoisted 缺陷（[pnpm#12880](https://github.com/pnpm/pnpm/issues/12880)），`12.x` 在工作区跑 `pnpm run` 会失败。只有紧急钉版时才设 `PNPM_VERSION` 覆盖（脚本会警告：那会让构建用的 pnpm 与随包的不同版本）。
- Node 版本同样不手写：`ci/align-node.mjs` 从上游根 `package.json` 的 `engines.node` 里选主版本最高的那一支（上游 0.2.3-alpha.2 起是 `^24.22.3 || >=26.13.1`，所以选 26），`actions/setup-node` 用 `check-latest` 装该主线的最新补丁版，装完再用同一判据 `--assert` 复核；便携冒烟还会用随包的 `node.exe` 再复核一次。便携版随包的 `node.exe` 就是 CI 装的这一份，`patch-desktop-node-runtime.mjs` 也把桌面版 `primary-runtime` 的 Node 换成同一版本。紧急时可设 `NODE_VERSION`（主版本号或完整版本号），但它仍必须落在上游 `engines.node` 之内。
- 手动触发：Actions → **Build DSH** → `Run workflow`，`channel` 选 `auto` / `main` / `dev`。
- ⚠️ 别把 pin 退回 0.1.7 之前：那些版本没有 v3/v4 会话编解码。

### 本地

```powershell
npm test                            # 全部补丁与工具的单测
node portable/build-desktop.mjs     # 桌面端（--skip-build / --skip-package / --no-verify）
node portable/verify-desktop.mjs --dir <staged package>
node portable/check-peer-pins.mjs <上游根>   # 上游精确钉版哨兵
node portable/check-preset-rows.mjs --dir <便携 app> | --tarballs <dist/npm> | --asar <app.asar>   # 内置预设的每个插件行都解析得到
node ci/smoke-presets.mjs --app <便携 app>          # 真实 boot 后对每个内置预设各建一次会话
```

### 写新补丁

- 源码补丁用 `portable/lib/apply-edits.mjs`：只声明 `EDITS`，每个锚点必须恰好命中一次，幂等。
- 每个补丁在 `tests/` 下配一份回归测试。
- 注释里引用上游代码时写符号名，不写行号。

## 相关项目

[@citydirector](https://github.com/citydirector) 的其它 DeepSeek Harness（DSH）项目：

| 项目 | 类型 | 用途 |
|---|---|---|
| [dsh-remote-access-proxy](https://github.com/citydirector/dsh-remote-access-proxy) | 插件 | 在手机、平板或其它电脑上用浏览器访问 DSH Web GUI |
| [deepinfra-fusion-proxy](https://github.com/citydirector/deepinfra-fusion-proxy) | 插件 | DeepInfra Standard / Flex 按会话切换与自动回退 |
| [dsh-loop-rescue](https://github.com/citydirector/dsh-loop-rescue) | 插件 | 模型复读时从流内切断、剪掉循环并自动续跑 |
| [dsh-pwsh-plugin](https://github.com/citydirector/dsh-pwsh-plugin) | 插件 | 常驻 pwsh 会话工具（`pwsh_run`），附带给 `bash` 补写边界的 WSL 垫片 |
| [ui-locate-mcp](https://github.com/citydirector/ui-locate-mcp) | MCP 插件 | 按界面文字和图标给出精确像素坐标，用于桌面操作 |
| [dsh-sessionctl](https://github.com/citydirector/dsh-sessionctl) | 离线工具 | 离线升级、归档、回收站、清洗循环、修复烂尾 / 隐藏会话 |

## 许可证

[MIT](LICENSE)。上游 deepseek-harness 同为 MIT。
