// diag-desktop-rows.mjs —— 桌面版的「预设行 import 探针」：按 Desktop Host 同一套解析规则，
// 以预设行真正的 importer（profile 目录 URL）import 指定包，打印解析表里的落点和真实错误。
//
// 为什么需要它：预设行 import 失败时 loader 的 _reportImport 只进 cordis logger，桌面版 Host 的
// stdout/stderr 里看不到，用户只看到 "never started"。便携版有 diag-preset-rows.mjs，但它要往
// app 里写临时文件导出 installRuntimeInterception —— 桌面版运行时在 app.asar 里，写不进去。
// 这里改用 module.registerHooks 在加载 dsh-app-boot 时给它补一行导出，asar 原样不动。
//
// 只读：不写 profile、不建会话、不改 asar；唯一副作用是 Node 自身的模块缓存。
//
// 用法（桌面版安装目录下，先关掉 DeepSeek Harness）：
//   set ELECTRON_RUN_AS_NODE=1
//   set DSH_HOME=D:\dsh-desktop\data
//   "DeepSeek Harness.exe" --expose-internals diag-desktop-rows.mjs --runtime resources\app.asar\dsh
//       [--profile-dir <data\profiles\desktop>] [--names a,b,c]
// 也可以直接用 node 跑解包后的运行时目录（本仓库在 Linux 上复现时就是这么跑的）。
import { registerHooks, createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const DEFAULT_NAMES = [
  '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-tool-registry-ptc',
  '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-present',
]

/** 给 dsh-app-boot/lib/index.js 追加一行导出（只认这一个文件）。 */
export function exportInterception(url, source) {
  if (!/\/dsh-app-boot\/lib\/index\.js$/u.test(url)) return source
  return `${source}\nexport { installRuntimeInterception as __diagInstallRuntimeInterception };\n`
}

function realOrSelf(path) {
  try { return realpathSync(path) } catch (error) { return `${path}（realpath 失败：${error.code ?? error}）` }
}

function short(error, lines = 16) {
  return String(error?.stack ?? error).split('\n').slice(0, lines).join('\n    ')
}

export async function diagnose({ runtime, profileDir, home, names, log = console.log }) {
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (!/\/dsh-app-boot\/lib\/index\.js$/u.test(url)) return result
      const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8')
      return { ...result, source: exportInterception(url, source), shortCircuit: true }
    },
  })
  const appBoot = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
  const boot = await import(pathToFileURL(appBoot).href)
  if (typeof boot.__diagInstallRuntimeInterception !== 'function') throw new Error('没能从 dsh-app-boot 取到 installRuntimeInterception（上游改了导出形状？）')
  const installAnchor = join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  log('node', process.version, process.platform, process.arch, '| electron', process.versions.electron ?? '-')
  log('runtime', runtime, '| realpath', realOrSelf(runtime))
  log('DSH_HOME', home, '| realpath', realOrSelf(home))
  log('profile', profileDir, '| realpath', realOrSelf(profileDir))
  log('NODE_OPTIONS', process.env.NODE_OPTIONS ?? '-', '| NODE_PATH', process.env.NODE_PATH ?? '-')
  const profile = boot.loadProfileDirectory('dsh', profileDir, installAnchor)
  log('layers', profile.layers.map(l => `${l.packageName} @ ${l.packageDir}`))
  log('skipped', (profile.skippedBundles ?? []).map(s => s.packageName))
  const resolution = await boot.createRuntimeResolution({ installAnchor, profile, home })
  log('localPackageNames', resolution.localPackageNames)
  log('linkedRoots', resolution.linkedRoots)
  for (const name of names) {
    const entries = resolution.entries.filter(e => e.name === name)
    if (entries.length === 0) log('entry', name, '—— 解析表里没有（安装闭包与 profile 都没收录）')
    for (const e of entries) log('entry', e.scope, name, e.version, '\n    dir', e.packageDir, '\n    declarer', e.declarer)
    const bound = resolution.bundlePlugins.find(p => p.name === name)
    log('bundlePlugin', name, bound === undefined ? '-（未绑定，走 profile 层路由）' : bound.bundleDir)
  }
  boot.__diagInstallRuntimeInterception(resolution)
  // 预设行的 importer：Loader 的 baseUrl = profile 目录（packages/boot/app-boot/src/index.ts mountRootInclude 前），
  // 走 loader.internal.import(name, baseUrl, {})，即 Node 内部 ESM loader 的 import。
  const parentURL = pathToFileURL(profileDir).href + '/'
  const require = createRequire(appBoot)
  const addon = require('node-addon-require-builtin')
  const esm = addon.requireBuiltin('internal/modules/esm/loader').getOrInitializeCascadedLoader()
  let failed = 0
  for (const name of names) {
    let where
    try {
      // resolveSync 在 Node 24/26 的签名不一；解析失败不算定论，import 本身才是
      // Node ≥24.12 的 ModuleLoader v2：resolveSync(parentURL, { specifier, attributes })；旧版：resolveSync(specifier, parentURL, attributes)
      const resolved = 'getOrCreateModuleJob' in esm
        ? esm.resolveSync(parentURL, { specifier: name, attributes: {} })
        : esm.resolveSync(name, parentURL, {})
      where = (await resolved)?.url
    } catch (error) {
      where = `（解析失败：${String(error?.message ?? error).split('\n')[0]}）`
    }
    try {
      await esm.import(name, parentURL, {})
      log('OK', name, '->', where)
    } catch (error) {
      failed++
      log('IMPORT-FAIL', name, '->', where, '\n    ' + short(error, 24))
    }
  }
  return failed
}

async function main() {
  const { values } = parseArgs({ options: {
    runtime: { type: 'string' }, 'profile-dir': { type: 'string' }, home: { type: 'string' },
    names: { type: 'string', default: DEFAULT_NAMES.join(',') },
  } })
  if (!values.runtime) { console.error('用法: diag-desktop-rows.mjs --runtime <...\\resources\\app.asar\\dsh> [--profile-dir <dir>] [--names a,b]'); return 2 }
  const home = resolve(values.home ?? process.env.DSH_HOME ?? '')
  if (!values.home && !process.env.DSH_HOME) { console.error('先设置 DSH_HOME（桌面版安装目录下的 data）或传 --home'); return 2 }
  process.env.DSH_HOME = home
  const runtime = resolve(values.runtime)
  const profileDir = resolve(values['profile-dir'] ?? join(home, 'profiles', 'desktop'))
  const failed = await diagnose({ runtime, profileDir, home, names: values.names.split(',').filter(Boolean) })
  return failed === 0 ? 0 : 1
}

if (process.argv[1] && /diag-desktop-rows\.mjs$/u.test(process.argv[1])) {
  // 插件 import 可能留下句柄；诊断完就走
  process.exit(await main())
}
