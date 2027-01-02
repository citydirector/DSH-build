// dsh 桌面端（Electron）绿色便携流水线 —— 与 portable/ 便携版同源、同一 release。
//
// 产物 dsh-desktop-win64-<short>.zip：整棵 Electron 目录 + 便携引导 + 更新清单（便携版则出
// app/ + node/ + dsh.exe + update.exe）。
// 步骤顺序别调换：源码补丁 → 构建 → P1/P2 打在**已构建的 lib** → 迁移器 → 打包（禁止内部重建）
// → 组装绿色包 → 压缩 + 自验收。上游打包流程内部会重跑 build:official 覆盖 P1，故必须带
// DSH_DESKTOP_SKIP_INTERNAL_BUILD=1。
//
// 环境变量：DSH_DESKTOP_SOURCE / TAG / OUT / ZIP / UPDATE_EXE，
//           DSH_DESKTOP_RUN_PACKAGED_SMOKE=1 跑上游「打包后冒烟」（深目录会因 MAX_PATH 失败），
//           DSH_DESKTOP_EXTRA_PATH / DSH_DESKTOP_TEMP_DIR 本机调试用。
// 开关：--skip-build / --skip-package / --no-verify
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { patchUbjsFile } from './patch-desktop-computer-use.mjs'
import { performanceLaunchers } from './patch-desktop-performance.mjs'
import { verifyDesktopHelper } from './cua-helper.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const SOURCE = resolve(process.env.DSH_DESKTOP_SOURCE ?? join(REPO, 'upstream', 'deepseek-harness'))
const OUT_ROOT = resolve(process.env.DSH_DESKTOP_OUT ?? join(REPO, 'desktop-build'))
const STAGE = join(OUT_ROOT, 'dsh-desktop')
const PRODUCT_EXE = 'DeepSeek Harness.exe'
const TAG = (process.env.DSH_DESKTOP_TAG ?? '').trim()
const SHORT = TAG.slice(0, 7)
const ZIP = resolve(process.env.DSH_DESKTOP_ZIP ?? join(REPO, 'dsh-desktop-win64-' + (SHORT === '' ? 'unknown' : SHORT) + '.zip'))

/** tar 的解析：本机需绝对路径（PATH 里没有 System32），CI 里 PATH 就有。 */
function resolveTar() {
  if (process.env.DSH_DESKTOP_TAR !== undefined) return process.env.DSH_DESKTOP_TAR
  const systemTar = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe')
  return existsSync(systemTar) ? systemTar : 'tar'
}

/** 子进程环境：CI 不需要任何额外设置，本机可用两个环境变量补 PATH/临时目录。 */
function childEnvironment() {
  const env = { ...process.env, CI: process.env.CI ?? 'true' }
  if (process.env.DSH_DESKTOP_EXTRA_PATH !== undefined) {
    env.PATH = process.env.DSH_DESKTOP_EXTRA_PATH + ';' + (process.env.PATH ?? '')
  }
  if (process.env.DSH_DESKTOP_TEMP_DIR !== undefined) {
    env.TMP = process.env.DSH_DESKTOP_TEMP_DIR
    env.TEMP = process.env.DSH_DESKTOP_TEMP_DIR
    env.TMPDIR = process.env.DSH_DESKTOP_TEMP_DIR
  }
  return env
}

function log(step, message) { console.log('[' + step + '] ' + message) }

/**
 * 只读审计：上游 CUA 源码是否仍是原样（没有本地注入残留）。helper 由上游打包步骤在这棵树上编，
 * 审计不过就不打包。
 */
function auditCuaSource(root) {
  const result = spawnSync(process.execPath, [join(HERE, 'audit-cua-source.mjs'), '--check', '--root', root], { encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error('patch: CUA 源码审计失败（退出码 ' + String(result.status) + '）：' + String(result.stderr).trim())
  return String(result.stdout ?? '').trim().split(/\r?\n/u).pop()
}

/**
 * 用打包产物自己的 Electron（ELECTRON_RUN_AS_NODE）对空 DSH_HOME 跑一次 plugin-refresh check：
 * 验证 asar 内 dsh 运行时的路径与 semver 解析。只告警不失败 —— 插件刷新是增强，不能卡住整包发布。
 */
function smokePluginRefresh() {
  const home = join(OUT_ROOT, 'plugin-refresh-smoke')
  rmSync(home, { recursive: true, force: true })
  mkdirSync(join(home, 'profiles'), { recursive: true })
  const result = spawnSync(join(STAGE, PRODUCT_EXE), [
    join(STAGE, 'resources', 'dsh-build', 'plugin-refresh.mjs'), 'check',
    '--home', home, '--runtime', join(STAGE, 'resources', 'app.asar', 'dsh'), '--out', join(home, 'plan.json'),
  ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000 })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  const profileMigrator = join(STAGE, 'resources', 'dsh-build', 'migrate-profiles.mjs')
  if (!existsSync(profileMigrator)) log('assemble', 'WARN resources/dsh-build/migrate-profiles.mjs 没随包，启动期配置迁移会静默失效')
  const compatTarget = join(STAGE, 'resources', 'dsh-build', 'lib', 'profile-compat.mjs')
  if (!existsSync(compatTarget)) log('assemble', 'WARN resources/dsh-build/lib/profile-compat.mjs 没随包，更新期配置迁移会失效')
  if (result.status === 0) log('assemble', 'plugin-refresh 冒烟通过（asar 运行时可解析）')
  else log('assemble', `WARN plugin-refresh 冒烟失败（退出码 ${String(result.status)}）：${output || String(result.error)}`)
}

/** pnpm 的调用方式：CI 上没有 pnpm.exe/.cmd 的扩展名解析，必须经 shell（或直接用 JS 入口）。 */
function pnpmInvocation(args) {
  args = ['--pm-on-fail=ignore', ...args]
  const entry = process.env.DSH_DESKTOP_PNPM ?? process.env.npm_execpath
  if (entry !== undefined && entry !== '' && /\.[cm]?js$/iu.test(entry)) {
    return { command: process.execPath, args: [entry, ...args], shell: false }
  }
  // Windows 上 pnpm 通常只是 pnpm.cmd/.ps1 包装脚本，spawn 不做扩展名解析 → 交给 shell。
  return { command: 'pnpm', args, shell: true }
}

function run(step, command, args, options) {
  const settings = options ?? {}
  log(step, '$ ' + command + ' ' + args.join(' '))
  const result = spawnSync(command, args, {
    cwd: settings.cwd ?? SOURCE,
    stdio: 'inherit',
    shell: settings.shell ?? false,
    env: { ...childEnvironment(), ...(settings.env ?? {}) },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(step + ': ' + command + ' exited with ' + String(result.status ?? result.signal))
}

/** 上游要求发布设置只来自 apps/desktop/.env.windows；我们只需要 app id + 策略校验占位值。 */
function writePackageEnvironment() {
  const path = join(SOURCE, 'apps', 'desktop', '.env.windows')
  if (existsSync(path)) return
  writeFileSync(path, [
    '# DSH-build 自建桌面端（unsigned + 绿色便携）。发布设置只从本文件读取。',
    '# 策略变量仅用于构建期校验；产物 manifest 的策略字段被 patch-desktop-update.mjs 置为 undefined，',
    '# 运行时读不到策略、也不会请求 Platform；unsigned 构建的 electron-updater publish 亦为 null（无 feed）。',
    'DSH_DESKTOP_APP_ID=com.dshbuild.desktop',
    'DSH_DESKTOP_AUTO_UPDATE_ENV=test',
    'DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN=https://download.deepseek.com',
    'DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN=https://download.deepseek.com',
    'DSH_DESKTOP_MANDATORY_UPDATE_CONFIG={"allowedAuthOrigins":["https://download.deepseek.com"]}',
    'DSH_DESKTOP_WINDOWS_SIGNATURE_CACHE_CONCURRENCY=4',
    '',
  ].join('\n'))
}

/** 找出 electron-builder 产出的 win-unpacked 目录（必须唯一）。 */
function findUnpacked() {
  const base = join(SOURCE, 'apps', 'desktop', '.desktop-build', 'targets', 'win-x64')
  const found = []
  const walk = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const path = join(dir, entry.name)
      if (entry.name === 'win-unpacked') { found.push(path); continue }
      walk(path, depth + 1)
    }
  }
  walk(base, 0)
  if (found.length === 0) throw new Error('assemble: win-unpacked not found under apps/desktop/.desktop-build/targets/win-x64')
  if (found.length > 1) throw new Error('assemble: multiple win-unpacked directories: ' + found.join(', '))
  return found[0]
}

function main() {
  const argv = process.argv.slice(2)
  const has = (flag) => argv.includes(flag)
  if (TAG === '') {
    console.error('缺少 DSH_DESKTOP_TAG（= 上游 sha，写进产物 VERSION 供更新器比对）')
    process.exit(2)
  }

  writePackageEnvironment()

  log('1/7', 'applying source patches (update disable / portable bootstrap / welcome retry / toolchain / runtime order / cua chain / computer-use / browser-use / guest devtools / pnpm notifier / acl console / cua defaults)')
  run('patch', process.execPath, [join(HERE, 'patch-desktop-update.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-desktop-portable.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-desktop-welcome-retry.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-recovery-card.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-lazy-client.mjs'), SOURCE, '--desktop'])
  run('patch', process.execPath, [join(HERE, 'patch-desktop-performance.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-desktop-toolchain.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-desktop-runtime-patch.mjs'), SOURCE])
  run('patch', process.execPath, [join(HERE, 'patch-desktop-computer-use.mjs'), SOURCE])
  // browser-use 是纯 JS 族（无原生模块）：声明注册表 + 运行时 + 选定提供方（chrome-devtools-mcp）
  // 与提供方自己的 registry 依赖。少了这一步，profile 的插件行会被加载器判为未安装、整套静默消失。
  run('patch', process.execPath, [join(HERE, 'patch-desktop-browser-use.mjs'), SOURCE])
  // 打包版内嵌浏览器页（webview guest）默认禁用 DevTools；放开并绑定 F12 / Ctrl+Shift+I。
  run('patch', process.execPath, [join(HERE, 'patch-desktop-guest-devtools.mjs'), SOURCE])
  // 随包 pnpm 的 update-notifier 会拿 npm 的 latest（12.x）比版本，用户每次 dsh plugin add 都看到
  // 「可升级」；我们钉 11.x 且不能升，索性关掉提示（两处 packageManager.env 都要加）。
  run('patch', process.execPath, [join(HERE, 'patch-desktop-pnpm-notifier.mjs'), SOURCE])
  // primary-runtime 里给 agent 工作区依赖与插件子进程用的独立 Node 跟随构建用 Node（CI 里 = engines
  // 最高主线，现 26）。宿主与插件本身仍跑在 Electron 自带的 Node 上，那一层跟上游的 Electron 走。
  run('patch', process.execPath, [join(HERE, 'patch-desktop-node-runtime.mjs'), SOURCE])
  // AclSandbox 用 creationFlags 0 起受限子进程，于是子进程挂在**跑 runner 的那个进程**的控制台上；
  // Electron 是 GUI 子系统、永远不持有控制台 → 桌面端每条受限命令都在 DLL 初始化阶段以 0xC0000142
  // 静默死亡。修在源码阶段，由 build:official 编译进产物。
  run('patch', process.execPath, [join(HERE, 'patch-windows-acl-runner-console.mjs'), SOURCE])
  // 新 Computer Use 链默认启用：改 official-bundles 的 web 模板（desktop 复用）与通用默认。
  // 必须早于 build:official —— 它编译的是 src/bundles.ts。
  run('patch', process.execPath, [join(HERE, 'patch-cua-defaults.mjs'), SOURCE])
  // 不修改上游 CUA 源码（dispatch / 系统输入队列 / deliveryMode / Windows 后台投递全部撤回）。
  // helper 不再由本仓预先摆进来：上游 package-target.ts 的 windows:cua-helper 步骤会清空 native/bin/win-x64
  // 并在这棵树上自己编（853e0ed004 起）。这里只做只读审计；审计工具缺失说明 build 仓不完整，直接失败。
  const audit = join(HERE, 'audit-cua-source.mjs')
  if (!existsSync(audit)) {
    throw new Error('patch: 缺少 portable/audit-cua-source.mjs —— CUA 源码审计工具未随仓，构建必须失败')
  }
  log('audit', auditCuaSource(SOURCE))

  // 上面刚声明的新依赖得真的落到 node_modules 里才进得了 asar：workflow 那次 install 在源码补丁
  // **之前**、而且是 --frozen-lockfile，新加的项它不认识。跑一次非 frozen 的全量 install —— 这里
  // 是 CI 的临时 checkout，改 package.json/lockfile 都不会回传。
  log('1b/7', 'installing the runtime dependency declared above (computer-use)')
  const deps = pnpmInvocation(['install', '--no-frozen-lockfile', '--config.allowUnusedPatches=true'])
  run('deps', deps.command, deps.args, { shell: deps.shell })

  if (!has('--skip-build')) {
    log('2/7', 'building upstream repository (official profile)')
    const build = pnpmInvocation(['run', 'build:official'])
    run('build', build.command, build.args, { shell: build.shell })
  } else log('2/7', 'build skipped')


  // P1 必须写在运行时段打包成 tarball 之前，且必须在构建之后。
  log('3/7', 'P1: patching built lib files (native-code guard + v2->v3 whitelist)')
  run('P1', process.execPath, [join(HERE, 'patch-native-code.mjs'), SOURCE, '--require-both'])
  // Only project the selected Gemini request. Persist the original declarations.
  log('3a/7', 'P2: adapting tool enums at Gemini dispatch')
  run('P2', process.execPath, [join(HERE, 'patch-tool-schema.mjs'), SOURCE])
  // P4 改的是 session-persistence 的锁名派生，必须与 P1 一样落在打包前的已构建 lib 上。
  log('3c/7', 'P4: hashing the canonical path into the Windows session lock name')
  run('P4', process.execPath, [join(HERE, 'patch-session-lock.mjs'), SOURCE])
  // P5 targets Host JS only, after compilation and before runtime packaging.
  run('P5', process.execPath, [join(HERE, 'patch-ptc-history.mjs'), SOURCE])
  run('P6', process.execPath, [join(HERE, 'patch-lazy-history.mjs'), SOURCE])
  run('P7', process.execPath, [join(HERE, 'patch-desktop-plugin-boot.mjs'), SOURCE])
  run('P8', process.execPath, [join(HERE, 'patch-desktop-startup.mjs'), SOURCE])
  run('P9', process.execPath, [join(HERE, 'patch-desktop-persistence.mjs'), SOURCE])
  run('P10', process.execPath, [join(HERE, 'patch-desktop-prompt.mjs'), SOURCE])
  run('P11', process.execPath, [join(HERE, 'patch-desktop-managed.mjs'), SOURCE])
  run('P12', process.execPath, [join(HERE, 'patch-desktop-trial.mjs'), SOURCE])
  // P1 会改动个别客户端产物（如 packages/api/session-controller/lib/client.js），
  // 而客户端构建记录是 build:official 结束时算的；在其后重算，release:pack 的摘要校验才看得到真实产物。
  log('3b/7', 'refreshing the client build record after P1')
  run('record', process.execPath, ['--import', 'tsx/esm', 'scripts/dsh-build-refresh-client-record.ts'], { env: { DSH_BUILD_CLIENT_PROFILE: 'official' } })

  if (!has('--skip-package')) {
    log('4/7 + 5/7', 'building session migrator and packaging win-x64 (unsigned, dir)')
    mkdirSync(OUT_ROOT, { recursive: true })
    run('migrator', process.execPath, [join(HERE, 'build-migrator.mjs'), SOURCE, join(OUT_ROOT, 'migrate-sessions-v4.mjs')])
    // Desktop packs web-app from this checkout. The npm distribution builds in a separate checkout.
    run('preset', process.execPath, [join(HERE, 'patch-minimal-preset.mjs'), '--desktop-source', SOURCE])
    const packageEnv = {
      // 目录构建跳过安装器预检和 NSIS 准备，Windows 原生 helper 仍须单独构建。
      DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN: '1',
      // P1 已打在当前 lib 上，禁止打包流程内部重建把它们覆盖掉。
      DSH_DESKTOP_SKIP_INTERNAL_BUILD: '1',
      // 上游 0.2.1 起 unsigned 打包会自己跑 build --profile local（本地品牌），随后
      // pack-local-packages.ts 又拿 'local' 去校验构建记录。我们的绿色包仍是 DeepSeek Harness，
      // 构建记录是 official 的 —— 让那一步读我们真实用的 profile，否则必然对不上。
      DSH_BUILD_CLIENT_PROFILE: 'official',
      // 上游 0.3.0-alpha.1 起，Windows 打包会用 MSVC 现编 app-cast helper（cl /std:c++17，含 C++/WinRT 头）。
      // C++17 下 WinRT 头走 <experimental/coroutine>，windows-latest 的 MSVC 14.52（VS 18）把它从警告升成
      // static_assert（STL1011）。上游自己的打包机不报这个错；我们不改上游源码，只经 cl 认的 CL 环境变量
      // 加上 MSVC 指定的确认宏（vcvarsall 会原样带过去）。老版本 MSVC 上这个宏是空操作。
      CL: [process.env.CL, '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS'].filter(Boolean).join(' '),
    }
    if (process.env.DSH_DESKTOP_RUN_PACKAGED_SMOKE !== '1') packageEnv.DSH_DESKTOP_SKIP_PACKAGED_SMOKE = '1'
    const pack = pnpmInvocation(['--filter', '@deepseek-ai/dsh-desktop', 'run', 'package:win:x64:unsigned', '--', '--dir'])
    run('package', pack.command, pack.args, { shell: pack.shell, env: packageEnv })
  } else log('4/7 + 5/7', 'packaging skipped')

  log('6/7', 'assembling the green package')
  const unpacked = findUnpacked()
  rmSync(STAGE, { recursive: true, force: true })
  mkdirSync(STAGE, { recursive: true })
  cpSync(unpacked, STAGE, { recursive: true })
  if (!existsSync(join(STAGE, PRODUCT_EXE))) throw new Error('assemble: ' + PRODUCT_EXE + ' missing from ' + unpacked)
  writeFileSync(join(STAGE, 'portable.flag'), 'DSH-build portable desktop package\n')
  writeFileSync(join(STAGE, 'VERSION'), TAG + '\n')
  // 胶水指纹：上游提交号没动、只有本仓内容变了时，update.exe 与启动期配置迁移都靠它认出新东西。
  // 值由发布流水线经 DSH_GLUE 传入，与 Release body 的 `glue:` 行同源；本地手工构建可以没有。
  const buildGlue = (process.env.DSH_GLUE ?? '').trim()
  if (buildGlue === '') {
    // 本地构建允许缺；CI 里缺了就是一版永远收不到"只改胶水"更新的产物，直接失败。
    if (process.env.GITHUB_ACTIONS === 'true') throw new Error('assemble: DSH_GLUE is required in CI — the package must ship GLUE or updates can only follow the upstream commit')
    log('assemble', 'WARN DSH_GLUE is unset; the package ships without GLUE')
  } else {
    writeFileSync(join(STAGE, 'GLUE'), buildGlue + '\n')
  }
  for (const [name, script] of performanceLaunchers(TAG, buildGlue)) writeFileSync(join(STAGE, name), script)
  writeFileSync(join(STAGE, 'update.json'), JSON.stringify({
    kind: 'desktop',
    repo: 'citydirector/DSH-build',
    channelTags: { main: 'dsh-master-latest', dev: 'dsh-dev-latest' },
    assetPrefix: 'dsh-desktop-win64',
    versionFile: 'VERSION',
    mirror: '.',
    preserve: ['data'],
    processNames: [PRODUCT_EXE.replace(/\.exe$/u, '')],
    expectEntry: PRODUCT_EXE,
    zipName: 'dsh-desktop.zip',
  }, undefined, 2) + '\n')
  const migratorTarget = join(STAGE, 'resources', 'dsh-build')
  mkdirSync(migratorTarget, { recursive: true })
  const builtMigrator = join(OUT_ROOT, 'migrate-sessions-v4.mjs')
  if (existsSync(builtMigrator)) cpSync(builtMigrator, join(migratorTarget, 'migrate-sessions-v4.mjs'))
  else log('assemble', 'WARN migrator missing; the portable bootstrap will skip session migration')
  // 插件随版本刷新：update.exe 覆盖前后以 Electron 作 node 调用它（见 plugin-refresh.mjs 头注释）。
  cpSync(join(HERE, 'plugin-refresh.mjs'), join(migratorTarget, 'plugin-refresh.mjs'))
  // 启动期的 profile 配置迁移：dsh-portable-bootstrap.ts 在首次以新版本启动时用
  // ELECTRON_RUN_AS_NODE 调它。它和 plugin-refresh 共用 lib/profile-compat.mjs。
  cpSync(join(HERE, 'migrate-profiles.mjs'), join(migratorTarget, 'migrate-profiles.mjs'))
  // plugin-refresh.mjs 里 `import './lib/profile-compat.mjs'` 是相对路径 —— lib 目录不随包，更新会在
  // 迁移那一步抛 ERR_MODULE_NOT_FOUND（被 try/catch 降级成 warning，但迁移就永远不生效了）。
  mkdirSync(join(migratorTarget, 'lib'), { recursive: true })
  cpSync(join(HERE, 'lib', 'profile-compat.mjs'), join(migratorTarget, 'lib', 'profile-compat.mjs'))
  run('verify', join(STAGE, PRODUCT_EXE), [
    join(REPO, 'ci', 'check-legacy-preset.mjs'), migratorTarget, join(STAGE, 'resources', 'app.asar', 'dsh'),
  ], { env: { ELECTRON_RUN_AS_NODE: '1' } })
  smokePluginRefresh()
  const updateExe = resolve(process.env.DSH_DESKTOP_UPDATE_EXE ?? join(HERE, 'update.exe'))
  if (existsSync(updateExe)) cpSync(updateExe, join(STAGE, 'update.exe'))
  else log('assemble', 'WARN update.exe missing; the package ships without the manifest-aware updater')
  // @ubjs 的 asar→unpacked 映射：dsh 树是**打包阶段**才从 tarball + pnpm 装出来的，构建期打不到它
  // （实测那一步谎报"已在位"，打包产物里却是干净的）。asar 外那份是真实文件，Electron 读 asar
  // 路径时会重定向到它 —— 所以在这里补最后一次。
  const stageLib = join(STAGE, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@ubjs',
    'node', 'typescript', 'dist', 'resolve-lib.js')
  if (existsSync(stageLib)) {
    log('assemble', patchUbjsFile(stageLib) ? '@ubjs asar 映射：已补打到打包产物' : '@ubjs asar 映射：打包产物已带')
  } else {
    log('assemble', 'WARN 打包产物里没有 ' + stageLib + '（原生库映射未打上，验收会拦下）')
  }
  // helper 必须真的进了 asar.unpacked 的 dsh 树，且是这次上游提交编出来的。上游打包自编的 helper
  // 不带 cua-helper.json（那一步只在上游的 cua-helper-package-windows.yml 里），这里按上游同一算法
  // 补写，再做整树校验 —— 三份产物里的 cua-helper.json 因此同形。
  const { manifest: installedHelper, adopted } = verifyDesktopHelper(
    join(STAGE, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-cua-windows'),
    { root: SOURCE, commit: TAG, architecture: 'x64' },
  )
  log('assemble', `helper 已随包：native/bin/win-x64（${Object.keys(installedHelper.files).length} 个文件${adopted ? '，上游打包时自编，已按上游格式补写清单' : ''}）`)
  log('data', 'ships no data/ (DSH_HOME is created by the app on first run)')

  log('7/7', 'archiving')
  rmSync(ZIP, { force: true })
  run('zip', resolveTar(), ['-a', '-c', '-f', ZIP, '-C', STAGE, '.'], { cwd: STAGE })
  const bytes = statSync(ZIP).size
  console.log('done: ' + ZIP + ' (' + (bytes / 1048576).toFixed(1) + ' MB)')
  console.log('      package: ' + STAGE)

  if (!has('--no-verify')) {
    log('verify', 'running static acceptance checks')
    run('verify', process.execPath, [join(HERE, 'verify-desktop.mjs'), '--dir', STAGE, '--root', SOURCE])
  }
}

main()
