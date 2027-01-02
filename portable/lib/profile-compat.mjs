// portable/lib/profile-compat.mjs —— 升级期把用户 profile 的 cordis.patch.yml 迁移到新运行时。
//
// 为什么需要：portable/ 里的补丁全在构建期干活，改的是上游源码树；而 cordis.patch.yml 住在
// data/profiles/<profile>/ 里，运行时才读（profile package.json 的 patchReload: live），
// 构建期根本不存在于源码树。上游一旦删掉一个子路径导出、改掉一个 config 键名，用户那份手写
// 配置就会 import 失败 → 预设整组挂不上 → 建会话失败。这一层补的就是它。
//
// 三条原则：
//   1. 只按「新运行时自己的实际能力」判断（resolve 得到 / 包源码里确实有这个字段），
//      不维护任何版本对照表 —— 上游下一版再改，这里不用动。
//   2. 文本锚点编辑，解析结果仅用于校验。这份文件里有用户手写的注释，YAML round-trip 会把它们全冲掉。
//   3. 幂等 + 保守：已经是目标状态就一个字节都不写；判据说不清（包解析不到、源码读不出）
//      就原样保留并回报，绝不猜着改。改坏了用户起不来，比不改更糟。
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

/** 一份 profile 配置里，我们认识并负责迁移的包。 */
const PRESET_REGISTRY = '@deepseek-ai/dsh-agent-preset-registry'
const WEB_APP = '@deepseek-ai/dsh-web-app'
const PRESET = '@deepseek-ai/dsh-agent-preset'
const CHAT_UI = '@deepseek-ai/dsh-client-ui-agent-preset'
const SUBAGENT = '@deepseek-ai/dsh-tool-subagent'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'
const PRESENTATION = '@deepseek-ai/dsh-agent-tool-presentation'
const EXECUTOR_PTC = '@deepseek-ai/dsh-tool-executor-ptc'
const LIST_AGENTS = '@deepseek-ai/dsh-tool-subagent-control/list-agents'

/** DSH-build 历史上当运行时依赖发过、因而可能出现在用户 profile 插件行里的旧 Computer Use provider。 */
const LEGACY_COMPUTER_USE_PROVIDERS = new Set([
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp',
])
const LEGACY_NATIVE_NAME = '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'
const LEGACY_MCP_NAME = '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp'
/**
 * 允许**自动迁移**的旧行 (id, name)，以及迁移后必须保持的发行形状。
 *
 * native 的证据是**真实发行的 desktop profile**：`data/profiles/desktop/cordis.patch.yml` 里
 * `- insert:` 段下（缩进 4）写着
 *   `- id: computer-use-cua-native` + `name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'`。
 * 注意 id **不是**包名尾段：发行用的是 `computer-use-cua-native`，照包名猜会永远匹配不上真实配置。
 * 这份证据不在本仓 git 历史里是对的 —— 本仓只发构建脚本，profile 的插件行由安装器/用户生成，
 * `git log -S` 查不到不等于没发过。
 *
 * mcp 的证据是上游 39163dd 的 `snapshots/session/computer-use-cua-driver-mcp/cordis.yml:32-33`。
 */
const AUTO_MIGRATABLE_LEGACY_ROWS = new Map([
  [LEGACY_NATIVE_NAME, 'computer-use-cua-native'],
  [LEGACY_MCP_NAME, 'computer-use-cua-driver-mcp'],
])
/**
 * 旧注册表行。新 bundle 的 cordis.patch.yml 自带 `cua-provider-registry`（同一个
 * `@deepseek-ai/dsh-computer-use`），所以同一父节点里那行必须跟着旧 provider 一起消失 ——
 * 否则一个 profile 里会出现两份注册表实例。
 */
const LEGACY_REGISTRY_NAME = '@deepseek-ai/dsh-computer-use'
const LEGACY_REGISTRY_IDS = new Set(['computer-use'])
/**
 * 新链的入口包。**它是 bundle 载体，不是插件**：`lib/index.js` 全文只有一个 `export {}`，
 * 真正的插件行写在它自己的 `cordis.patch.yml` 里。引入方式只有 profile package.json 的
 * `dsh.profile.bundles` —— 写成插件行会让整份配置装载失败，见 `stripMisusedBundleRows()`。
 */
const CUA_BUNDLE = '@deepseek-ai/dsh-cua-bundle'
const CUA_PROVIDER_PACKAGES = new Set([CUA_BUNDLE, '@deepseek-ai/dsh-cua-windows', '@deepseek-ai/dsh-cua-macos'])

/** 去掉行尾 CR，返回 [纯文本, 是否原本有 CR]。 */
function splitLines(text) {
  const crlf = text.includes('\r\n')
  return { lines: text.split(/\r?\n/u), crlf }
}

function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** 从一行里解出 `- id: <name>` 的 id；不是 id 行返回 undefined。 */
function rowId(line) {
  const match = /^([ \t]*)-[ \t]+id:[ \t]*(.+?)[ \t]*$/u.exec(line)
  if (match === null) return undefined
  return { indent: match[1], id: unquote(match[2]) }
}

/** 从一行里解出 `name: <spec>` 的 spec；不是 name 行返回 undefined。 */
function rowName(line) {
  const match = /^([ \t]*)name:[ \t]*(.+?)[ \t]*$/u.exec(line)
  if (match === null) return undefined
  return { indent: match[1], name: unquote(match[2]) }
}

/** 从一行里解出 `key: value`。 */
function rowKey(line, key) {
  const pattern = new RegExp('^([ \\t]*(?:-[ ][ \\t]*)?)' + key + ':[ \\t]*(.*?)[ \\t]*$', 'u')
  const match = pattern.exec(line)
  if (match === null) return undefined
  return { indent: match[1], value: match[2] }
}

/** 一行的缩进宽度（制表符按两格算；真实 profile 全是空格）。 */
function indentWidth(line) {
  return /^[ \t]*/u.exec(line)[0].replace(/\t/gu, '  ').length
}

/** 是否是 YAML 列表项起点（`- foo`，或只有 `-` 的续行）。 */
function isListItem(line) {
  return /^[ \t]*-[ \t]*\S/u.test(line) || /^[ \t]*-[ \t]*$/u.test(line)
}

// Only create a private backup when there is a write to publish. Keep the old bytes
// independent of the target inode so a later in-place edit cannot alter the backup.
function replaceConfig(file, original, text, backupDirectory, check = () => {}) {
  const target = realpathSync(file)
  const stage = `${target}.${randomUUID()}.tmp`
  const { mode } = statSync(target)
  function verify() {
    check()
    if (realpathSync(file) !== target || !readFileSync(target).equals(Buffer.from(original))) {
      throw new Error('配置已被其他进程修改，取消本次写入')
    }
  }
  verify()
  // A data root can itself be shared. Never follow a redirected backup subdirectory.
  // A Windows junction can look like a directory to lstat even when the OS redirects it.
  let directory = realpathSync.native(backupDirectory.root)
  for (const segment of backupDirectory.parts) {
    directory = join(directory, segment)
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync.native(directory)) !== '') {
      throw new Error('配置备份目录不是独立目录')
    }
  }
  const backup = join(directory, `${basename(file)}.${Date.now()}-${randomUUID()}.bak`)
  writeFileSync(backup, original, { flag: 'wx', mode: 0o600, flush: true })
  try {
    writeFileSync(stage, text, { flag: 'wx', mode: mode & 0o777, flush: true })
    verify()
    renameSync(stage, target)
  } catch (error) {
    if (error.code !== 'EEXIST') rmSync(stage, { force: true })
    throw error
  }
}

/**
 * 一行所属的父级：向上找第一条缩进更浅的非空行；它必须是列表项（`- insert:` 之类）才算父。
 * 返回行号，找不到返回 -1。同父判定靠它 —— 真实发行 profile 的插件行全在 `- insert:` 下面。
 */
function parentIndexOf(lines, index) {
  const width = indentWidth(lines[index])
  for (let at = index - 1; at >= 0; at--) {
    if (lines[at].trim() === '') continue
    if (indentWidth(lines[at]) < width) return isListItem(lines[at]) ? at : -1
  }
  return -1
}

/**
 * 所有 `- id:` 插件块 —— **不限缩进**。
 *
 * 曾经的实现只认顶层（`indent === ''`），而真实发行 profile 把插件行写在 `- insert:` 下面（缩进 4），
 * 于是升级时整段被漏掉：一个字节不改、连告警都没有，用户看到的是「新默认不生效、旧 provider 还在占槽」。
 * 现在按缩进深度与兄弟关系划块：遇到同层（或更浅）的列表项、或更浅的非列表行就结束。
 * `end` 是内容末尾（尾随空行不算块内容，写回时原样保留，免得吃掉段间分隔）；
 * `stop` 是下一个兄弟/父级的起点。
 */
function pluginBlocks(lines) {
  const blocks = []
  for (let index = 0; index < lines.length; index++) {
    const row = rowId(lines[index])
    if (row === undefined) continue
    const width = indentWidth(lines[index])
    let stop = index + 1
    while (stop < lines.length) {
      const line = lines[stop]
      if (line.trim() === '') {
        stop++
        continue
      }
      const nextWidth = indentWidth(line)
      if (nextWidth < width) break
      if (nextWidth === width && isListItem(line)) break
      stop++
    }
    let end = stop
    while (end > index + 1 && lines[end - 1].trim() === '') end--
    let name
    for (let at = index + 1; at < end; at++) {
      const found = rowName(lines[at])
      if (found !== undefined && indentWidth(lines[at]) > width) {
        name = found.name
        break
      }
    }
    blocks.push({
      start: index,
      end,
      stop,
      id: row.id,
      indent: row.indent,
      width,
      name,
      parent: parentIndexOf(lines, index),
    })
  }
  return blocks
}

/** 某个 `- id: <id>` 插件项的完整区间（不限缩进）；`end` 是下一兄弟/父级的起点。 */
function sectionRange(lines, id) {
  const block = pluginBlocks(lines).find((item) => item.id === id)
  return block === undefined ? undefined : { start: block.start, end: block.stop }
}

/**
 * 造一个「问运行时」的对象：能解析哪些 specifier、包的入口源码长什么样。
 * @param {string} runtimeDirectory 便携版 app/，或桌面版 resources/app.asar/dsh
 */
export function createRuntime(runtimeDirectory) {
  // 必须先 resolve：update.exe 传进来的 --runtime 可能是相对的（CI 冒烟用的是 portable\app），
  // createRequire 只吃绝对路径或 file URL，相对路径会直接抛
  // "The argument 'filename' must be ... an absolute path string"。
  const require = createRequire(join(resolve(runtimeDirectory), 'package.json'))
  const sources = new Map()

  /** 这个 specifier 在当前运行时里能解析吗。 */
  function resolvable(specifier) {
    try {
      require.resolve(specifier)
      return true
    } catch {
      return false
    }
  }

  /**
   * 包入口源码（已构建的 lib/index.js 之类），用来确认某个 config 字段上游还认不认。
   * 缺包或无法识别时返回 undefined。读取错误交给启动器重试，不缓存为缺包。
   */
  function sourceOf(name) {
    if (sources.has(name)) return sources.get(name)
    let manifestPath
    try {
      manifestPath = require.resolve(name + '/package.json')
    } catch (error) {
      if (error.syscall && error.code !== 'ENOENT') throw error
      return undefined
    }
    const source = optionalText(manifestPath)
    if (source === undefined) return undefined
    let manifest
    try { manifest = JSON.parse(source) } catch { return undefined }
    const directory = dirname(manifestPath)
    const candidates = [manifest.main, 'lib/index.js', 'dist/index.js'].filter((entry) => typeof entry === 'string')
    let text
    for (const candidate of candidates) {
      text = optionalText(join(directory, candidate))
      if (text !== undefined) break
    }
    if (text !== undefined) sources.set(name, text)
    return text
  }

  // 旧版也提供 standard。只有内置声明把它设为 legacy 时，旧配置才需要开关。
  function standardPreset() {
    try {
      return readFileSync(require.resolve('@deepseek-ai/dsh-web-app/presets/standard.patch.yml'), 'utf8')
    } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return undefined
      throw error
    }
  }

  // Use the shipped loader only for parsing. Loading a profile also migrates its manifest.
  const include = '@deepseek-ai/cordis-plugin-include'
  const parse = resolvable(include) ? require(include).parseEntryYaml : undefined
  const lock = '@deepseek-ai/dsh-atomic-write'
  const withFileLock = resolvable(lock) ? require(lock).withFileLock : undefined

  function chatAvailable() {
    const source = sourceOf(CHAT_UI)
    if (!parse || !source?.includes('chatEnabled')) return false
    if (!/chatEnabled:\s*z[.]boolean\(\)[.]volatile\(\)/u.test(source) || !source.includes('config.chatEnabled.get()')) return false
    const web = JSON.parse(readFileSync(require.resolve(WEB_APP + '/package.json'), 'utf8'))
    const files = web.dsh?.bundle?.patch
    if (!Array.isArray(files) || !files.includes('./cordis.patch.yml') || !files.includes('./presets/chat.patch.yml')) return false
    const rows = files.flatMap(file => parse(readFileSync(require.resolve(WEB_APP + file.slice(1)), 'utf8')))
    const entries = rows.flatMap(row => row.insert ?? [row])
    const ui = entries.filter(row => row.id === 'ui-agent-preset')
    const chat = entries.filter(row => row.id === 'preset-chat')
    // A profile override replaces config wholesale. Never shadow an inherited setting.
    return ui.length === 1 && ui[0].name === CHAT_UI && !ui[0].disabled && ui[0].config === undefined &&
      chat.length === 1 && chat[0].name === PRESET && !chat[0].disabled && chat[0].config?.id === 'chat' &&
      chat[0].config.availability === undefined && Array.isArray(chat[0].config.plugins)
  }

  // Inspect declarations without activating user plugins or invoking startup migrations.
  function bundleOverrides(directory, bundles) {
    if (!parse) return []
    if (!resolvable('@deepseek-ai/dsh-app-boot')) throw new Error('缺少组合包解析器')
    const { resolveBundleDir, bundlePatchPaths } = require('@deepseek-ai/dsh-app-boot')
    const anchor = require.resolve('@deepseek-ai/dsh/package.json')
    const extra = []
    for (const name of bundles) {
      if (name === WEB_APP || name === '@deepseek-ai/dsh-base' || name === CUA_BUNDLE) continue
      let dir
      try {
        dir = resolveBundleDir('dsh', name, anchor, directory)
      } catch (error) {
        if (error.syscall && error.code !== 'ENOENT') throw error
        continue // Uninstalled bundles are not mounted.
      }
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (!manifest.dsh?.bundle) continue
      for (const file of bundlePatchPaths(dir, manifest.dsh.bundle)) {
        // The portable CLI can ship the desktop host without its desktop-only overlay.
        // App boot skips this unmountable bundle when loading a shared data root.
        const desktopOverlay = name === '@deepseek-ai/dsh-desktop-host' && file === join(dir, 'cordis.patch.yml')
        const body = desktopOverlay ? optionalText(file) : readFileSync(file, 'utf8')
        if (body !== undefined) extra.push(...(parse(body) ?? []))
      }
    }
    return extra
  }

  return { resolvable, sourceOf, standardPreset, chatAvailable, parse, withFileLock, bundleOverrides }
}
/**
 * 把 modelSelectionSettings 换成上游 dev 版认的三个键。
 * 为什么三个一起写：schemastery 对未知键宽松合并，两版 schema 都能读到各自要的那个，
 * 于是同一份配置在 stable 与 dev 下都生效，以后不用再改。
 */
function migrateModelSelection(lines, changes) {
  const has = (from, key, indent) => {
    for (let index = from; index < lines.length; index++) {
      const line = lines[index]
      if (line.trim() === '' || rowId(line) !== undefined) return false
      const row = rowKey(line, key)
      if (row !== undefined && row.indent === indent) return true
    }
    return false
  }
  const out = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const row = rowKey(line, 'modelSelectionSettings')
    if (row === undefined) {
      out.push(line)
      continue
    }
    const value = row.value === '' ? 'true' : row.value
    out.push(row.indent + 'modelSelectionSettings: ' + value)
    // 幂等：上一轮已经补过的键不再追加（这一行本身是保留的，所以每次都会再扫到）。
    const missing = ['modelSelection', 'modelDiscovery'].filter(key => !has(index + 1, key, row.indent))
    for (const key of missing) out.push(row.indent + key + ': ' + value)
    if (missing.length === 0) continue
    changes.push({ kind: 'model-selection', detail: 'modelSelectionSettings: ' + value + ' → 补 ' + missing.join(' / ') })
  }
  return out
}

/**
 * 删掉当前运行时的包已经不认的 config 键（逐行）。
 *
 * 序列项有两种写法：`- key: value`（标记与首键同行）和 `-` 独占一行。前者被删掉首键时，
 * 标记会跟着一起去见上帝，剩下的兄弟键就掉进上一层的映射里 —— 上游 schema 于是报
 * `expected array but got [object Object]`，整个插件起不来。所以删掉带标记的首行时，
 * 必须把 `- ` 转交给下一个兄弟键。
 */
/**
 * 修好「整块一个序列标记都没有」的 models 块。
 *
 * 旧版 dropDeadKeys 删掉 "- imagePixelBudget: 640000" 整行时把 "- " 一起带走了，
 * models 于是从数组塌成映射，上游报 "expected array but got [object Object]"。
 * 只动「整块没有任何 "- "」的块 —— 那正是我们自己的迁移造出来的形态；
 * 手工写成映射的配置本来就不合法，交给上游自己去报错。
 */
function repairLostSequenceMarks(lines, range, changes) {
  const out = lines.slice()
  for (let index = range.start; index < out.length && index < range.end; index++) {
    const head = /^([ \t]*)models:[ \t]*$/u.exec(out[index])
    if (head === null) continue
    const childIndent = head[1] + '  '
    let end = index + 1
    let marked = false
    let first
    while (end < out.length && end < range.end) {
      const line = out[end]
      if (line.trim() === '' || !line.startsWith(childIndent)) break
      // 只看 models 的直接子键：input: 下面的 "- text" 也是列表项，但它缩进更深，
      // 不能拿来证明 models 自己是数组（这正是第一版漏判的原因）。
      const indentLength = line.length - line.trimStart().length
      if (indentLength === childIndent.length) {
        if (/^[ \t]*-[ \t]/u.test(line)) marked = true
        if (first === undefined) first = end
      }
      end++
    }
    // 没坏（本来就有标记），或者块是空的（没有内容行要修）
    if (marked || first === undefined) continue
    out[first] = head[1] + '- ' + out[first].slice(childIndent.length)
    changes.push({ kind: 'model-list', detail: '补回 models 的序列标记（旧版迁移删首键时把 "- " 一起带走了）' })
    index = end - 1
  }
  return out
}
function dropDeadKeys(lines, keys, changes) {
  const out = []
  /** 被删的 `- key: value` 留下的列表标记缩进，等着转交给下一个兄弟键。 */
  let orphan
  for (const line of lines) {
    const hit = keys.find((key) => rowKey(line, key) !== undefined)
    if (hit !== undefined) {
      changes.push({ kind: 'dead-key', detail: '删除 ' + hit + '（当前运行时的包不认这个字段）' })
      const dash = /^([ \t]*)-[ \t]/u.exec(line)
      if (dash !== null) orphan = dash[1]
      continue
    }
    if (orphan !== undefined) {
      const rest = line.slice(orphan.length)
      // 兄弟键：缩进比标记更深（`  ` + 首键列），自己又不带标记 —— 正好接住这枚标记。
      if (rest.trim() !== '' && rest.startsWith('  ') && !/^[ \t]*-[ \t]/u.test(rest)) {
        out.push(orphan + '- ' + rest.trimStart())
        orphan = undefined
        continue
      }
      // 元素到这里就结束了（空行或退回上一层），标记无处安放，只能丢掉
      orphan = undefined
    }
    out.push(line)
  }
  return out
}

/**
 * 5a. 擦掉「把 dsh-cua-bundle 当插件写」的行 —— 这一行**必定**让整份配置装载失败。
 *
 * 证据（DSH 0.2.2-rc.3 实测）：该包的 `lib/index.js` 全文只有一个 `export {}`，真正的
 * 插件行在它自己的 `cordis.patch.yml` 里，靠 package.json 的 `dsh.bundle.patch` 挂进配置树。
 * 把它写成插件行时，cordis-plugin-loader 的 `_init()` 先 `unwrapExports(namespace)`：空命名
 * 空间没有 default 也没有 __esModule，原样返回一个对象；`registry.plugin(对象)` 的 `resolve()`
 * 既不是函数也没有 apply，于是抛
 *   invalid plugin, expect function or object with an "apply" method, received object
 * 而 `_init()` 只 catch import 失败，这条抛错冒泡到 `Entry.update()`，整次 include apply 失败。
 * 用户看到的是「装 / 更新任何插件都报 apply 失败」，pnpm 那一步却是成功的 —— 因为每次安装
 * 都会整树重 apply，而毒行每次都在。
 *
 * 块内的注释原样留下：那是用户的心智记录，不该跟着错误行一起丢。
 * @returns {{lines: string[], removed: number, wantsBundle: boolean}}
 */
function stripMisusedBundleRows(lines, changes) {
  const blocks = pluginBlocks(lines).filter((block) => block.name === CUA_BUNDLE)
  if (blocks.length === 0) return { lines, removed: 0, wantsBundle: false }
  let result = lines.slice()
  let removed = 0
  let wantsBundle = false
  // 行号从后往前改，前面的行号才不会漂移
  for (const block of blocks.slice().sort((left, right) => right.start - left.start)) {
    const body = lines.slice(block.start, block.end)
    const disabled = body.some((line) => {
      const key = rowKey(line, 'disabled')
      return key !== undefined && key.value === 'true'
    })
    const comments = body.filter((line) => /^[ \t]*#/u.test(line))
    result.splice(block.start, block.end - block.start, ...comments)
    removed++
    if (!disabled) wantsBundle = true
    changes.push({
      kind: 'computer-use',
      detail: '删除把 ' + CUA_BUNDLE + ' 当插件写的行' + (disabled ? '（该行已停用）' : '') + '：它是 bundle 载体，写成插件会让整份配置装载失败；引入方式改回 profile 的 dsh.profile.bundles',
    })
  }
  return { lines: result, removed, wantsBundle }
}

/**
 * 5b. 旧 Computer Use provider → 运行时自带的 dsh-cua-bundle。
 *
 * 迁移只做删除（旧 provider 行 + 旧注册表行），**不再往配置里写插件行**：bundle 载体不能
 * 当插件用（见 stripMisusedBundleRows 的说明），入口是 dsh.profile.bundles。真删掉了旧链
 * 才把 state.bundleNeeded 置为 true，由 migrateProfile() 落盘。
 *
 * 只认精确包名，且只在「没有任何新链行」时替换。旧配置可能是用户自己写的，猜错就等于
 * 擅自替他换了工具面 —— 所以带自定义 config、显式停用、或已与新链并存的一律不碰，
 * 只留一条 warning。迁移的目标是「让默认链干净」，不是「把用户的选择改掉」。
 */
function migrateComputerUse(lines, changes, warnings, state) {
  const blocks = pluginBlocks(lines)
  const candidates = blocks.filter((block) => block.name !== undefined && LEGACY_COMPUTER_USE_PROVIDERS.has(block.name))
  if (candidates.length === 0) return lines
  // 只有 (id, name) 都有据可查的旧行才进候选；id 猜错就永远匹配不上真实配置，只诊断不改写。
  const legacy = []
  const foreignId = []
  for (const block of candidates) {
    if (AUTO_MIGRATABLE_LEGACY_ROWS.get(block.name) === block.id) legacy.push(block)
    else foreignId.push(block)
  }
  if (legacy.length === 0) {
    warnings.push({
      kind: 'computer-use',
      detail: `旧 Computer Use provider 的 id 不是发行 id（${foreignId.map((block) => `${block.id} → ${block.name}`).join('、')}）；不自动迁移，保留未动，请人工确认`,
    })
    return lines
  }
  const modern = blocks.find((block) => block.name !== undefined && CUA_PROVIDER_PACKAGES.has(block.name))
  if (modern !== undefined) {
    warnings.push({
      kind: 'computer-use',
      detail: `配置里同时存在旧 Computer Use provider（${legacy.map((block) => block.id).join(', ')}）与新链 ${modern.name}；一个 profile 只能挂一条链，已跳过迁移，请人工确认`,
    })
    return lines
  }
  // 不再写插件行，所以「目标 id 被占用」「旧行分散在多个父节点」这两类冲突面一起消失了：
  // 只是删除旧行 + 让 bundle 走 profile 的 bundles 清单，删几段都不会造出重复 id。
  const movable = []
  const preserved = foreignId.map((block) => ({ block, foreignId: true }))
  for (const block of legacy) {
    const body = lines.slice(block.start, block.end)
    const disabled = body.some((line) => {
      const key = rowKey(line, 'disabled')
      return key !== undefined && key.value === 'true'
    })
    const customized = body.some((line) => rowKey(line, 'config') !== undefined)
    // 只认「历史发行形状」：块里除 id / name 之外还有任何键（priority、enabled、未知参数……）
    // 就不是我们发出去的那一行，不能假设它可以等价搬到新 bundle。
    const unknown = body.some((line) => {
      const match = /^\s*(?:-\s*)?([A-Za-z_][\w-]*)\s*:/u.exec(line)
      return match !== null && match[1] !== 'id' && match[1] !== 'name'
    })
    // 块里夹了注释，说明用户在那行上写过东西（为什么停用、改过什么）。整块替换会把这些注释一起抹掉，
    // 我们宁可不动它 —— 注释是用户的心智记录，不是可以丢弃的格式噪声。
    const commented = body.some((line) => /^\s*#/u.test(line))
    if (disabled || customized || unknown || commented) preserved.push({ block, disabled, customized, unknown, commented })
    else movable.push(block)
  }
  // 同一父节点里的旧注册表行：新 bundle 的 cordis.patch.yml 自带 cua-provider-registry，
  // 留着就是两份注册表实例。别的段里的、或带自定义字段的，都不猜，交人工确认。
  const registries = []
  for (const block of blocks) {
    if (block.name !== LEGACY_REGISTRY_NAME) continue
    const paired = legacy.some((item) => item.parent === block.parent)
    const body = lines.slice(block.start, block.end)
    const bare = !body.some((line) => {
      if (rowKey(line, 'disabled') !== undefined) return true
      if (rowKey(line, 'config') !== undefined) return true
      const match = /^\s*(?:-\s*)?([A-Za-z_][\w-]*)\s*:/u.exec(line)
      return match !== null && match[1] !== 'id' && match[1] !== 'name'
    })
    if (paired && bare && LEGACY_REGISTRY_IDS.has(block.id)) registries.push(block)
    else preserved.push({ block, registry: true })
  }
  // 用户显式停用过 CUA：默认启用不能借迁移把他的关闭动作翻回来，整份保持原样。
  if (preserved.some((item) => item.disabled)) {
    warnings.push({
      kind: 'computer-use',
      detail: `旧 Computer Use provider（${preserved.filter((item) => item.disabled).map((item) => item.block.id).join(', ')}）已被显式停用，按用户选择保留且不启用新链`,
    })
    return lines
  }
  if (preserved.some((item) => item.registry === true)) {
    warnings.push({
      kind: 'computer-use',
      detail: `旧注册表行 ${preserved.filter((item) => item.registry === true).map((item) => item.block.id).join(', ')} 不在同一段或不是发行裸形状，无法判断是否该随旧 provider 一起删除；已跳过迁移，请人工确认`,
    })
    return lines
  }
  if (preserved.length > 0) {
    const describe = (item) => {
      if (item.foreignId === true) return `${item.block.id}（id 不是发行 id）`
      if (item.commented === true) return `${item.block.id}（块内带用户注释）`
      if (item.customized === true) return `${item.block.id}（自定义 config）`
      return `${item.block.id}（含非发行键）`
    }
    warnings.push({
      kind: 'computer-use',
      detail: `旧 Computer Use provider ${preserved.map(describe).join('、')} 不是已知发行形状；为避免两条链同时激活或静默改行为，已跳过迁移，请人工确认`,
    })
    return lines
  }
  if (movable.length === 0) return lines
  // 按行号从后往前改，前面的行号才不会漂移。
  const operations = [
    ...movable.map((block) => ({ block })),
    ...registries.map((block) => ({ block, registry: true })),
  ].sort((left, right) => right.block.start - left.block.start)
  let result = lines.slice()
  for (const operation of operations) {
    const block = operation.block
    result.splice(block.start, block.end - block.start)
    if (operation.registry === true) {
      changes.push({ kind: 'computer-use', detail: '删除旧注册表行 ' + block.id + '（' + LEGACY_REGISTRY_NAME + '；新链自带 cua-provider-registry）' })
    } else {
      changes.push({ kind: 'computer-use', detail: '删除旧 provider ' + block.id + '（Computer Use 链由 ' + CUA_BUNDLE + ' 经 dsh.profile.bundles 引入）' })
    }
  }
  state.bundleNeeded = true
  return result
}

// Restrict edits to the scalar rows emitted by the settings editor. An identifier in a
// comment, block scalar, inserted group or flow mapping is not a safe insertion point.
function modeRow(lines, id, name, keys) {
  const clean = line => line.replace(/[ \t]+#.*$/u, '').trimEnd()
  const all = lines.map(clean)
  const hits = all.filter(line => line.includes(id) && !line.trimStart().startsWith('#') && !/^ +name: /u.test(line))
  if (!hits.length) return undefined
  const rows = pluginBlocks(all).filter(row => row.width === 0 && row.id === id)
  if (hits.length !== 1 || rows.length !== 1) return null
  const { start, end } = rows[0]
  const fields = new Map()
  let config, indent, nested = false
  for (let at = start + 1; at < end; at++) {
    const line = all[at]
    if (!line || line.trimStart().startsWith('#')) continue
    const field = /^( +)([A-Za-z]+):(?: +(.+))?$/u.exec(line)
    if (!field || fields.has(field[2])) return null
    const [, spaces, key, value = ''] = field
    fields.set(key, value)
    if (spaces.length === 2) {
      nested = key === 'config' && !value
      if (nested) config = at
      else if (key === 'disabled' && value === 'true') return { disabled: true }
      else if (!(key === 'disabled' && value === 'false' || key === 'name' && unquote(value) === name)) return null
    } else {
      if (!nested || !keys.includes(key) || (indent && indent !== spaces)) return null
      if (key.endsWith('Enabled') ? !/^(true|false)$/u.test(value) : !/^[\p{L}\p{N}_.-]+$/u.test(unquote(value))) return null
      indent = spaces
    }
  }
  return { fields, config, indent, end }
}

function standardAvailable(runtime, warn) {
  const source = runtime.sourceOf(PRESET_REGISTRY)
  if (source === undefined) return warn('读不到预设注册表，保留原模式设置')
  if (!source.includes('legacyEnabled')) return
  const preset = runtime.standardPreset?.()
  if (preset === undefined) return warn('无法核实内置 standard 的可见性，保留原模式设置')
  if (!/^([ ]+)id: standard\r?\n(?:\1order: \d+\r?\n)?\1availability: legacy$/mu.test(preset)) return
  if (!/legacyEnabled:\s*z\.boolean\(\)\.default\(false\)/u.test(source) || !source.includes('this.config.legacyEnabled.get()')) {
    return warn('无法确认传统模式开关的默认行为，保留原模式设置')
  }
  return true
}

// Include patches apply from bundles to profile to home. A custom declaration can
// use another row id while claiming the same mode id inside config.
function modeOwners(rows) {
  const ids = new Set()
  const seen = new Set()
  function visit(row) {
    if (!row || typeof row !== 'object' || seen.has(row)) return
    seen.add(row)
    // Dependency-only patches do not replace the built-in declaration or its visibility.
    if (row.id && Object.keys(row).some(key => key !== 'id' && key !== 'inject')) ids.add(row.id)
    if (row.id === 'standard' || row.id === 'chat') ids.add('preset-' + row.id)
    if (row.config?.id && (!row.name || row.name === PRESET)) ids.add('preset-' + row.config.id)
    if (Array.isArray(row.insert)) row.insert.forEach(visit)
    if (Array.isArray(row.config)) row.config.forEach(visit)
  }
  rows.forEach(visit)
  return ids
}

function restoreModes(lines, runtime, changes, warnings, options) {
  if (options.skipModes || !lines.some(line => line.includes('agent-preset-registry'))) return
  const warn = detail => { warnings.push({ kind: 'legacy-preset', detail }) }
  const registry = modeRow(lines, 'agent-preset-registry', PRESET_REGISTRY, ['default', 'selectedDefault', 'legacyEnabled'])
  if (registry === null) return warn('预设注册表有重复、非标准或复杂覆盖，保留原设置')
  if (!registry?.indent) return
  // A global VERSION + GLUE stamp may belong to another profile. The old Web and
  // Desktop editor persisted the deployed standard default alongside any personal choice.
  const deployed = unquote(registry.fields.get('default') ?? '')
  const selected = unquote(registry.fields.get('selectedDefault') ?? '')
  if (deployed !== 'standard' && selected !== 'standard') return
  const chat = modeRow(lines, 'ui-agent-preset', CHAT_UI, ['chatEnabled'])
  const shared = options.shared ?? ''
  let inherited, local, before
  try {
    before = runtime.parse?.(lines.join('\n'))
    const layers = options.bundleRows?.() ?? []
    inherited = modeOwners([...layers, ...(runtime.parse?.(shared) ?? [])])
    local = modeOwners(before ?? [])
  } catch (error) {
    if (error.syscall) throw error
    return warn('无法核实组合包或配置结构，保留原模式设置')
  }
  const mentions = (id, text) => text.split(/\r?\n/u).some(line => !line.trimStart().startsWith('#') && line.includes(id))
  const owned = id => inherited.has(id) || mentions(id, shared)
  const custom = id => owned('preset-' + id) || local.has('preset-' + id) ||
    !runtime.parse && lines.some(line => !line.trimStart().startsWith('#') && (line.includes('preset-' + id) || unquote(rowKey(line, 'id')?.value ?? '') === id))
  const legacy = !options.sharedRegistry && !owned('agent-preset-registry') && !registry.fields.has('legacyEnabled') &&
    !custom('standard') && standardAvailable(runtime, warn)
  if (chat === null) warn('聊天偏好有重复、非标准或复杂覆盖，保留原聊天设置')
  const reveal = deployed === 'standard' && chat !== null && !chat?.disabled && !chat?.fields.has('chatEnabled') &&
    !owned('ui-agent-preset') && !custom('chat') && runtime.chatAvailable?.()
  if (!legacy && !reveal) return
  const edits = []
  if (legacy) edits.push([registry.config + 1, registry.indent + 'legacyEnabled: true'])
  if (reveal) {
    if (!chat) edits.push([registry.end, '- id: ui-agent-preset', '  config:', '    chatEnabled: true'])
    else if (chat.config === undefined) edits.push([chat.end, '  config:', '    chatEnabled: true'])
    else edits.push([chat.config + 1, '    chatEnabled: true'])
  }
  const candidate = lines.slice()
  for (const [at, ...insert] of edits.sort(([a], [b]) => b - a)) candidate.splice(at, 0, ...insert)
  if (runtime.parse) {
    // Check the semantic difference as well as the textual anchors. This catches aliases,
    // escaped keys and duplicate mappings even when they look unrelated in the source.
    const after = runtime.parse(candidate.join('\n'))
    const catalog = rows => rows.filter(row => row?.id === 'agent-preset-registry')
    const ui = rows => rows.filter(row => row?.id === 'ui-agent-preset')
    if (!Array.isArray(before) || !Array.isArray(after) || catalog(before).length !== 1 ||
        (reveal && (ui(before).length !== (chat ? 1 : 0) || ui(after).length !== 1))) return warn('配置与文本锚点不一致，保留原模式设置')
    if (legacy) {
      const entry = catalog(after)[0]
      if (entry?.config?.legacyEnabled !== true) return warn('传统模式开关校验失败，保留原设置')
      entry.config = { ...entry.config }
      delete entry.config.legacyEnabled
    }
    if (reveal) {
      const entry = ui(after)[0]
      if (entry.config?.chatEnabled !== true) return warn('聊天模式开关校验失败，保留原设置')
      if (!chat) after.splice(after.indexOf(entry), 1)
      else if (chat.config === undefined) delete entry.config
      else entry.config = null
    }
    if (!isDeepStrictEqual(before, after)) return warn('配置含关联或间接覆盖，保留原模式设置')
  }
  if (legacy) changes.push({ kind: 'legacy-preset', detail: '恢复原标准模式在新任务中的可见性，保留默认选择' })
  if (reveal) changes.push({ kind: 'chat-preset', detail: '恢复聊天模式在新任务中的可见性，保留默认选择' })
  return edits
}

/**
 * 迁移一份 cordis.patch.yml 的文本。
 * @param {string} text 原文
 * @param {ReturnType<typeof createRuntime>} runtime
 * @param {object} options 共享配置与组合包层的只读快照。
 * @returns {{text: string, changes: object[], warnings: object[]}}
 */
export function migratePatchText(text, runtime, options = {}) {
  const { lines, crlf } = splitLines(text)
  const changes = []
  const warnings = []

  // ── 1. list-agents 子路径：新运行时没有这条导出，整行块必须消失 ──────────────────
  //    判据直接问运行时：解析不到就删。上游把它并进主入口后，主入口的 apply() 自己会注册，
  //    所以删掉不会丢功能。
  let current = lines
  if (runtime.resolvable(LIST_AGENTS)) {
    const present = current.some((line) => {
      const row = rowId(line)
      return row !== undefined && row.id === 'tool-subagent-list-agents'
    })
    // 反向：从 dev 回退到 stable 时这行必须回来 —— stable 的主入口不注册 list_agents，
    // 子路径是它唯一的提供者，缺了它 list_agents 工具就直接消失。
    // 插在主入口行之后，保持和上游分组的样子一致。
    if (!present) {
      const anchor = current.findIndex((line) => {
        const row = rowId(line)
        return row !== undefined && row.id === 'tool-subagent-control'
      })
      if (anchor === -1) {
        warnings.push({ kind: 'list-agents', detail: '当前运行时有 /list-agents 子路径，但配置里既没有该行、也没有 tool-subagent-control 主入口行，无法判断插入位置' })
      } else {
        let at = anchor + 1
        if (at < current.length && rowName(current[at]) !== undefined) at++
        // 跳过主入口块与下一行之间的分隔空行，让新块落在空行之后 —— 否则它会紧贴在
        // 上一块的 name 行下面，读起来像同一行的一部分。
        if (at < current.length && current[at].trim() === '') at++
        const indent = rowId(current[anchor])?.indent ?? ''
        const block = [`${indent}- id: tool-subagent-list-agents`, `${indent}  name: '${LIST_AGENTS}'`, '']
        current = current.slice(0, at).concat(block, current.slice(at))
        changes.push({ kind: 'list-agents', detail: '补回 tool-subagent-list-agents 行（当前版本的 list_agents 只由该子路径提供）' })
      }
    }
  } else {
    const kept = []
    for (let index = 0; index < current.length; index++) {
      const row = rowId(current[index])
      if (row === undefined || row.id !== 'tool-subagent-list-agents') {
        kept.push(current[index])
        continue
      }
      // 连带吃掉紧随其后的 name 行与分隔空行
      let end = index + 1
      if (end < current.length && rowName(current[end]) !== undefined) end++
      if (end < current.length && current[end].trim() === '') end++
      changes.push({ kind: 'list-agents', detail: '删除 tool-subagent-list-agents 行（已并入主入口）' })
      index = end - 1
    }
    current = kept
  }

  // ── 2. modelSelectionSettings → 三键共存 ─────────────────────────────────────
  current = migrateModelSelection(current, changes)

  // ── 3. 死键：只删「包的源码里确实没有这个词」的那些 ───────────────────────────
  //    源码读不出来 = 判断不了，保留并回报，不改。
  const subagentSource = runtime.sourceOf(SUBAGENT)
  if (subagentSource === undefined) {
    const suspects = current.some((line) => rowKey(line, 'backgroundMode') !== undefined || rowKey(line, 'enableRunInBackground') !== undefined)
    if (suspects) {
      warnings.push({ kind: 'subagent', detail: '读不到 dsh-tool-subagent 源码，跳过 backgroundMode / enableRunInBackground 的清理' })
    }
  } else {
    const dead = ['backgroundMode', 'enableRunInBackground'].filter((key) => !subagentSource.includes(key))
    if (dead.length > 0) current = dropDeadKeys(current, dead, changes)
  }

  const piAiSource = runtime.sourceOf(PI_AI)
  const piAiRange = sectionRange(current, 'llm-pi-ai')
  if (piAiRange === undefined) {
    // 没有这一节，不用管
  } else if (piAiSource === undefined) {
    warnings.push({ kind: 'pi-ai', detail: '读不到 dsh-llm-pi-ai 源码，跳过图片预算键的清理' })
  } else {
    const dead = ['imagePixelBudget', 'imageMaxBytes'].filter((key) => !piAiSource.includes(key))
    if (dead.length > 0) {
      const head = current.slice(0, piAiRange.start)
      const body = dropDeadKeys(current.slice(piAiRange.start, piAiRange.end), dead, changes)
      current = head.concat(body, current.slice(piAiRange.end))
    }
    // 旧版迁移可能已经把配置写坏了（models 塌成映射），这里顺手修回来
    const afterCleanup = sectionRange(current, 'llm-pi-ai')
    if (afterCleanup !== undefined) current = repairLostSequenceMarks(current, afterCleanup, changes)
  }

  // ── 4. tool-presentation → tool-executor-ptc ──────────────────────────────────
  //    presentation 包在 dev 已标 @deprecated 并改成转发；只有「新运行时能解析 executor-ptc」
  //    且「presentation 已经是弃用转发壳」时才换。stable 没有 executor-ptc，一律不动。
  const presentationSource = runtime.sourceOf(PRESENTATION)
  const canForward = presentationSource !== undefined && presentationSource.includes('@deprecated') && runtime.resolvable(EXECUTOR_PTC)
  // 反向：从 dev 回退到 stable 时 executor-ptc 根本不存在，留着它 = MODULE_NOT_FOUND、预设整组挂不上。
  // 判据同样是「问运行时」：presentation 能解析、executor-ptc 不能，就必须换回去。
  const mustRewind = !runtime.resolvable(EXECUTOR_PTC) && runtime.resolvable(PRESENTATION)
  if (mustRewind) {
    const rewound = []
    for (let index = 0; index < current.length; index++) {
      const row = rowId(current[index])
      const next = index + 1 < current.length ? rowName(current[index + 1]) : undefined
      const hit = row !== undefined && row.id === 'tool-executor-ptc' && next !== undefined && next.name === EXECUTOR_PTC
      if (hit) {
        // 配置里可能本来就留着 presentation 那一行（手写的，或者正向迁移没跑过）。
        // 那种情况下只删 executor 块 —— 再补一份就是同一 scope 里挂两次，
        // 上游会报 "Only one tool executor may be registered in each scope"。
        const already = current.some((line, at) => {
          const row2 = rowId(line)
          return at !== index && row2 !== undefined && row2.id === 'tool-presentation'
        })
        if (already) {
          changes.push({ kind: 'presentation', detail: '删除 tool-executor-ptc 行（配置里已有 tool-presentation；当前运行时没有 executor-ptc）' })
        } else {
          rewound.push(row.indent + '- id: tool-presentation')
          rewound.push(next.indent + "name: '" + PRESENTATION + "'")
          rewound.push(next.indent + 'config:')
          rewound.push(next.indent + '  mode: ptc')
          changes.push({ kind: 'presentation', detail: 'tool-executor-ptc → tool-presentation(mode: ptc)（当前运行时没有 executor-ptc）' })
        }
        index++
        // 吃掉块尾的空行，删干净
        if (index + 1 < current.length && current[index + 1].trim() === '') index++
        continue
      }
      rewound.push(current[index])
    }
    current = rewound
  } else if (canForward) {
    const replaced = []
    for (let index = 0; index < current.length; index++) {
      const row = rowId(current[index])
      const next = index + 1 < current.length ? rowName(current[index + 1]) : undefined
      // config: 与 mode: 之间允许隔着别的键？不允许 —— 只跨过 config: 这一行。
      let modeAt = index + 2
      if (modeAt < current.length && rowKey(current[modeAt], 'config') !== undefined) modeAt++
      const mode = modeAt < current.length ? rowKey(current[modeAt], 'mode') : undefined
      const hit = row !== undefined && row.id === 'tool-presentation' && next !== undefined
        && next.name === PRESENTATION && mode !== undefined && mode.value === 'ptc'
      if (hit) {
        replaced.push(row.indent + '- id: tool-executor-ptc')
        replaced.push(next.indent + "name: '" + EXECUTOR_PTC + "'")
        let end = index + 2
        // 吃掉 config: 与 mode: ptc 两行
        while (end < current.length && /^[ \t]*(?:config:|mode:[ \t]*ptc)[ \t]*$/u.test(current[end])) end++
        changes.push({ kind: 'presentation', detail: 'tool-presentation(mode: ptc) → tool-executor-ptc' })
        index = end - 1
        continue
      }
      replaced.push(current[index])
    }
    current = replaced
  }

  // ── 5. Computer Use：擦掉毒行，旧 provider 只删不写，bundle 走 profile 的 bundles ──
  const carriers = stripMisusedBundleRows(current, changes)
  current = carriers.lines
  const cua = { bundleNeeded: carriers.wantsBundle }
  current = migrateComputerUse(current, changes, warnings, cua)

  // ── 6. 仅迁移来源明确的内置模式，保留个人默认与更高优先级的覆盖 ──
  const newline = crlf ? '\r\n' : '\n'
  let patched = changes.length ? current.join(newline) : text
  const edits = restoreModes(current, runtime, changes, warnings, options)
  if (edits) {
    // Insert in reverse order. Keep every existing line ending, including mixed LF/CRLF.
    const parts = patched.split(/(?<=\n)/u)
    for (const [at, ...insert] of edits) {
      const eol = parts[at - 1].match(/\r?\n$/u)?.[0]
      parts.splice(at, 0, eol ? insert.join(eol) + eol : newline + insert.join(newline))
    }
    patched = parts.join('')
  }
  return { text: patched, changes, warnings, needsBundle: cua.bundleNeeded }
}

/**
 * 把 bundle 写进 profile package.json 的 dsh.profile.bundles —— 这是它**唯一**的正确入口。
 *
 * 这里可以放心 parse/dump：package.json 是机器写的 JSON，没有需要保留的注释（cordis.patch.yml
 * 那套「文本锚点」的理由在这里不成立）。读不出、结构不认识就只告警，绝不猜着改。
 * @returns {boolean} 是否真的改了文件
 */
function ensureProfileBundle(profileDirectory, bundle, changes, warnings, backup) {
  const file = join(profileDirectory, 'package.json')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    warnings.push({ kind: 'computer-use', detail: '读不到 ' + file + '，无法把 ' + bundle + ' 写进 dsh.profile.bundles；Computer Use 需要它才会被载入' })
    return false
  }
  let manifest
  try {
    manifest = JSON.parse(text)
  } catch {
    warnings.push({ kind: 'computer-use', detail: file + ' 不是合法 JSON，跳过 dsh.profile.bundles 更新' })
    return false
  }
  const profile = manifest !== null && typeof manifest === 'object' ? manifest.dsh?.profile : undefined
  if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
    warnings.push({ kind: 'computer-use', detail: file + ' 里没有 dsh.profile 段，无法把 ' + bundle + ' 写进 bundles，请手工添加' })
    return false
  }
  const bundles = Array.isArray(profile.bundles) ? profile.bundles : (profile.bundles = [])
  if (bundles.includes(bundle)) return false
  bundles.push(bundle)
  replaceConfig(file, text, JSON.stringify(manifest, null, 2) + '\n', backup)
  changes.push({ kind: 'computer-use', detail: bundle + ' 加入 profile 的 dsh.profile.bundles（bundle 只认这个入口）' })
  return true
}

function optionalText(file) {
  try { return readFileSync(file, 'utf8') } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

// Older packages may lack dsh-atomic-write. Use the same exclusive PID file,
// failing on contention instead of removing a lock of uncertain ownership.
function exclusive(file, commit) {
  const lock = file + '.lock'
  writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  try { return commit() } finally { rmSync(lock) }
}

/** Plan before locking so an unchanged profile has no filesystem writes, even on a forced run. */
export async function migrateProfile(profileDirectory, runtime, options = {}) {
  const file = join(profileDirectory, 'cordis.patch.yml')
  const text = optionalText(file)
  if (text === undefined) return { file, changed: false, changes: [], warnings: [] }
  const manifest = join(profileDirectory, 'package.json')
  const sharedFile = options.home && join(options.home, 'cordis.patch.yml')
  const shared = sharedFile && optionalText(sharedFile)
  const name = basename(profileDirectory)
  let manifestSnapshot
  const bundleRows = () => {
    manifestSnapshot = optionalText(manifest)
    if (!runtime.bundleOverrides) return []
    if (manifestSnapshot === undefined) {
      if (runtime.parse) throw new Error('缺少配置清单，无法核实内置模式')
      return []
    }
    const bundles = JSON.parse(manifestSnapshot).dsh?.profile?.bundles
    if (!Array.isArray(bundles) || !bundles.includes(WEB_APP)) throw new Error('缺少 Web 内置模式组合包')
    return runtime.bundleOverrides(profileDirectory, bundles)
  }
  const result = migratePatchText(text, runtime, { ...options, shared, bundleRows,
    skipModes: options.home && name !== 'web' && name !== 'desktop' })
  const report = changed => ({ file, changed, changes: result.changes, warnings: result.warnings })
  if (result.text === text && !result.needsBundle) return report(false)
  const backup = options.home
    ? { root: options.home, parts: ['.migrations', 'profile-backups', name] }
    : { root: profileDirectory, parts: ['.profile-backups'] }
  const checkShared = () => {
    if (sharedFile && optionalText(sharedFile) !== shared) throw new Error('共享配置已变化，取消本次写入')
  }
  const commit = () => {
    checkShared()
    const current = optionalText(file)
    if (!result.needsBundle && current === result.text) return { ...report(false), changes: [] }
    if (current !== text || (manifestSnapshot !== undefined && optionalText(manifest) !== manifestSnapshot)) {
      throw new Error('配置已被其他进程修改，取消本次写入')
    }
    const bundled = result.needsBundle && ensureProfileBundle(profileDirectory, CUA_BUNDLE, result.changes, result.warnings, backup)
    if (result.text !== text) replaceConfig(file, text, result.text, backup, checkShared)
    return report(Boolean(bundled || result.text !== text))
  }
  // Match ConfigEditor’s lock order. Always recheck our optimistic snapshot under both locks.
  const lock = runtime.withFileLock ?? exclusive
  return lock(manifest, () => sharedFile ? lock(sharedFile, commit) : commit())
}
