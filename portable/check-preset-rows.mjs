#!/usr/bin/env node
// check-preset-rows.mjs —— 静态核对：内置预设（@deepseek-ai/dsh-agent-preset 行）引用的每个插件行，
// 在产物里都找得到包、找得到入口文件，且它的 @deepseek-ai 依赖 / 必需 peer 闭包也都在。
//
// 为什么：预设在启动时急切挂载，某行插件 import 不了只留一句 warn；用户点「新建会话」才看到
//   agent-preset/invalid: tool-registry-ptc (@deepseek-ai/dsh-tool-registry-ptc): never started
// （上游 packages/preset/agent-preset-registry/src/mount.ts auditRows：entry.fiber === undefined）。
// 便携版另有 ci/smoke-presets.mjs 真实 boot + 建会话；npm 与桌面版不在 CI 里跑运行时，就靠这里兜住
// 「预设引用的包没进产物 / 入口文件被 files 漏掉」这一类问题。
//
// 预设从哪来：产物里每个 bundle 包（package.json 的 dsh.bundle.patch，字符串或数组）的 patch 文件。
// 只认字面量 `disabled: true` 为「不加载」；`!!js` 条件一律当会加载来查（宁严勿松）。
// `cordis:` 内建（cordis:group 等）不是包，跳过。
//
// 用法（三选一）：
//   node portable/check-preset-rows.mjs --dir <运行时根>       便携版 app/（node_modules 在它下面）
//   node portable/check-preset-rows.mjs --tarballs <dir>       npm 发布的 *.tgz 目录（解包成扁平 node_modules 再查）
//   node portable/check-preset-rows.mjs --asar <app.asar> [--prefix dsh]   桌面版（运行时在 asar 的 dsh/ 下）
// 退出码：0 = 全部可解析；1 = 有缺失；2 = 参数错 / 一个预设都没找到（目录布局变了，不能当通过）。
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseAsarHeader } from './asar-format.mjs'

const PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset'

function unquote(value) {
  const v = value.trim()
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) return v.slice(1, -1)
  return v
}

const indentOf = line => line.length - line.trimStart().length

/**
 * 从一份 cordis patch 文本里抽出预设的插件行（按缩进解析，不依赖 YAML 库）。
 * @param {string} text
 * @returns {{ preset: string, id: string, name: string, disabled: boolean }[]}
 */
export function parsePresetRows(text) {
  const lines = text.split(/\r?\n/u)
  const rows = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)name:\s*(.+?)\s*$/u.exec(lines[i])
    if (m === null || unquote(m[2]) !== PRESET_PLUGIN) continue
    const propIndent = m[1].length
    // 预设这一行本身的「- id:」在 propIndent - 2；块在缩进回落到 ≤ 它时结束。
    const rowIndent = propIndent - 2
    let preset = '?'
    let j = i + 1
    for (; j < lines.length; j++) {
      const line = lines[j]
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue
      if (indentOf(line) <= rowIndent) break
      const idm = /^\s*id:\s*(.+?)\s*$/u.exec(line)
      if (idm !== null && preset === '?' && indentOf(line) === propIndent + 2) preset = unquote(idm[1])
      const rm = /^(\s*)- id:\s*(.+?)\s*$/u.exec(line)
      if (rm === null) continue
      const childIndent = rm[1].length + 2
      const row = { preset, id: unquote(rm[2]), name: '', disabled: false }
      for (let k = j + 1; k < lines.length; k++) {
        const l = lines[k]
        if (l.trim() === '' || l.trimStart().startsWith('#')) continue
        if (indentOf(l) < childIndent) break
        if (indentOf(l) !== childIndent) continue
        const pm = /^\s*(name|disabled):\s*(.*?)\s*$/u.exec(l)
        if (pm === null) continue
        if (pm[1] === 'name') row.name = unquote(pm[2])
        else row.disabled = pm[2] === 'true'
      }
      rows.push(row)
    }
    i = j - 1
  }
  return rows
}

/** '@scope/pkg/sub/path' → { pkg: '@scope/pkg', subpath: './sub/path' }；无子路径为 '.'。 */
export function splitSpecifier(spec) {
  const parts = spec.split('/')
  const n = spec.startsWith('@') ? 2 : 1
  const pkg = parts.slice(0, n).join('/')
  const rest = parts.slice(n).join('/')
  return { pkg, subpath: rest === '' ? '.' : `./${rest}` }
}

/** exports 条件对象里挑 Node ESM 会走的目标（import > node > default；types 不算）。 */
function pickTarget(target) {
  if (typeof target === 'string') return target
  if (Array.isArray(target)) {
    for (const t of target) { const r = pickTarget(t); if (r !== undefined) return r }
    return undefined
  }
  if (target !== null && typeof target === 'object') {
    for (const key of ['import', 'node', 'default']) {
      if (key in target) { const r = pickTarget(target[key]); if (r !== undefined) return r }
    }
  }
  return undefined
}

/**
 * 按 package.json 算出子路径对应的入口文件（相对包根，不带 ./）。
 * @returns {string | undefined} undefined = exports 没有导出这个子路径。
 */
export function entryFile(manifest, subpath) {
  const exp = manifest.exports
  if (exp !== undefined) {
    const map = typeof exp === 'string' || Array.isArray(exp) || !Object.keys(exp).some(k => k.startsWith('.'))
      ? { '.': exp }
      : exp
    let target
    if (subpath in map) target = pickTarget(map[subpath])
    else {
      for (const [key, value] of Object.entries(map)) {
        const star = key.indexOf('*')
        if (star < 0) continue
        const head = key.slice(0, star)
        const tail = key.slice(star + 1)
        if (subpath.startsWith(head) && subpath.endsWith(tail) && subpath.length >= head.length + tail.length) {
          const t = pickTarget(value)
          if (t !== undefined) target = t.replace('*', subpath.slice(head.length, subpath.length - tail.length))
          break
        }
      }
    }
    return target === undefined ? undefined : posix.normalize(target).replace(/^\.\//u, '')
  }
  if (subpath !== '.') return posix.normalize(subpath).replace(/^\.\//u, '')
  return posix.normalize(manifest.main ?? 'index.js').replace(/^\.\//u, '')
}

/** 目录型访问器：root 下的相对 posix 路径。 */
export function dirAccessor(root) {
  return {
    label: root,
    exists: rel => existsSync(join(root, ...rel.split('/'))),
    read: rel => readFileSync(join(root, ...rel.split('/')), 'utf8'),
    list: rel => { try { return readdirSync(join(root, ...rel.split('/'))) } catch { return [] } },
  }
}

/** 只读 asar 头部的访问器：文件内容按偏移读，unpacked 条目落到 <asar>.unpacked。 */
export function asarAccessor(asarPath, prefix = 'dsh') {
  const fd = openSync(asarPath, 'r')
  const sizePickle = Buffer.alloc(8)
  readSync(fd, sizePickle, 0, 8, 0)
  const headerPickle = Buffer.alloc(sizePickle.readUInt32LE(4))
  readSync(fd, headerPickle, 0, headerPickle.length, 8)
  const { header, dataOffset } = parseAsarHeader(sizePickle, headerPickle)
  const unpacked = `${asarPath}.unpacked`
  const node = rel => {
    let n = header
    for (const part of [prefix, ...rel.split('/')].filter(Boolean)) {
      n = n?.files?.[part]
      if (n === undefined) return undefined
    }
    return n
  }
  return {
    label: `${asarPath}!/${prefix}`,
    exists: rel => node(rel) !== undefined,
    read: rel => {
      const n = node(rel)
      if (n === undefined || n.files !== undefined) throw new Error(`asar: ${rel} 不是文件`)
      if (n.unpacked) return readFileSync(join(unpacked, prefix, ...rel.split('/')), 'utf8')
      const buf = Buffer.alloc(Number(n.size))
      readSync(fd, buf, 0, buf.length, dataOffset + Number(n.offset))
      return buf.toString('utf8')
    },
    list: rel => Object.keys(node(rel)?.files ?? {}),
    close: () => closeSync(fd),
  }
}

/** 把 npm tarball 目录解成扁平 node_modules（按 package.json 的 name 落位），返回其父目录。 */
export function extractTarballs(dir) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-preset-rows-'))
  const nm = join(root, 'node_modules')
  mkdirSync(nm, { recursive: true })
  const tgz = readdirSync(dir).filter(f => f.endsWith('.tgz'))
  if (tgz.length === 0) throw new Error(`${dir} 下没有 .tgz`)
  for (const [i, file] of tgz.entries()) {
    const tmp = join(root, `x${i}`)
    mkdirSync(tmp)
    const r = spawnSync('tar', ['-xzf', join(dir, file), '-C', tmp], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`解包 ${file} 失败：${r.stderr}`)
    const pkgDir = join(tmp, 'package')
    const name = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).name
    const dest = join(nm, ...name.split('/'))
    mkdirSync(join(dest, '..'), { recursive: true })
    renameSync(pkgDir, dest)
    rmSync(tmp, { recursive: true, force: true })
  }
  return root
}

/**
 * Node 式向上查找：从 fromDir（包目录）开始逐级找 node_modules/<pkg>。
 * @returns {string | undefined} 包目录（相对访问器根）。
 */
function locatePackage(fs, fromDir, pkg) {
  const parts = fromDir.split('/').filter(Boolean)
  for (let i = parts.length; i >= 0; i--) {
    if (parts[i - 1] === 'node_modules') continue
    const base = parts.slice(0, i).join('/')
    const candidate = (base ? `${base}/` : '') + `node_modules/${pkg}`
    if (fs.exists(`${candidate}/package.json`)) return candidate
  }
  return undefined
}

/** 列出访问器根下 node_modules/@deepseek-ai 里所有 bundle 包及其 patch 文件。 */
export function findBundlePatches(fs) {
  const out = []
  for (const name of fs.list('node_modules/@deepseek-ai')) {
    const dir = `node_modules/@deepseek-ai/${name}`
    if (!fs.exists(`${dir}/package.json`)) continue
    let manifest
    try { manifest = JSON.parse(fs.read(`${dir}/package.json`)) } catch { continue }
    const patch = manifest?.dsh?.bundle?.patch
    if (patch === undefined) continue
    for (const p of Array.isArray(patch) ? patch : [patch]) out.push({ bundle: manifest.name, dir, patch: posix.normalize(`${dir}/${p}`) })
  }
  return out
}

/**
 * 核对一个访问器下的全部内置预设行。
 * @param fs - 访问器（dirAccessor / asarAccessor）。
 * @param options.closurePrefix - 依赖闭包只追这个前缀的包。npm 模式用 '@deepseek-ai/dsh'：
 *   cordis / schemastery / cordis-plugin-* 走上游 vendor 的单独发布，不在 dsh 家族 tarball 里。
 * @returns {{ presets: string[], checked: number, problems: string[], warnings: string[] }}
 */
export function checkPresetRows(fs, { closurePrefix = '@deepseek-ai/' } = {}) {
  const problems = []
  const warnings = []
  const presets = new Set()
  let checked = 0
  const closureCache = new Map()

  /** 包及其 @deepseek-ai dependencies / 非可选 peer 的闭包里缺了谁。 */
  const missingClosure = (startDir) => {
    const missing = []
    const seen = new Set()
    const stack = [startDir]
    while (stack.length > 0) {
      const dir = stack.pop()
      if (seen.has(dir)) continue
      seen.add(dir)
      if (closureCache.has(dir)) { missing.push(...closureCache.get(dir)); continue }
      let manifest
      try { manifest = JSON.parse(fs.read(`${dir}/package.json`)) } catch { missing.push(`${dir}/package.json 读不了`); continue }
      const optionalPeers = new Set(Object.entries(manifest.peerDependenciesMeta ?? {}).filter(([, m]) => m?.optional).map(([n]) => n))
      const deps = [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}).filter(n => !optionalPeers.has(n)),
      ].filter(n => n.startsWith(closurePrefix))
      for (const dep of deps) {
        const found = locatePackage(fs, dir, dep)
        if (found === undefined) { missing.push(`${manifest.name} → ${dep}`); continue }
        // 包在但主入口被 files 漏掉，import 一样会失败（类型包 / 纯 CSS 包没有 '.' 导出，不要求）。
        let depManifest
        try { depManifest = JSON.parse(fs.read(`${found}/package.json`)) } catch { missing.push(`${dep}/package.json 读不了`); continue }
        const main = depManifest.exports !== undefined || depManifest.main !== undefined ? entryFile(depManifest, '.') : undefined
        if (main !== undefined && !/\.d\.ts$/u.test(main) && !fs.exists(`${found}/${main}`)) missing.push(`${dep} 的入口 ${main}`)
        stack.push(found)
      }
    }
    return [...new Set(missing)]
  }

  for (const { bundle, dir, patch } of findBundlePatches(fs)) {
    // 不是预设问题本身（便携版里 patch-peers 补进来的包只带 lib + package.json，IM 类 bundle 会这样），
    // 只记警告：这里只对「内置预设引用的行」负责。
    if (!fs.exists(patch)) { warnings.push(`${bundle}: dsh.bundle.patch 指向的 ${patch} 不在产物里`); continue }
    for (const row of parsePresetRows(fs.read(patch))) {
      presets.add(`${bundle}#${row.preset}`)
      if (row.disabled || row.name === '' || row.name.startsWith('cordis:')) continue
      checked++
      const where = `${bundle} 预设 ${row.preset} 行 ${row.id} (${row.name})`
      const { pkg, subpath } = splitSpecifier(row.name)
      const pkgDir = locatePackage(fs, dir, pkg)
      if (pkgDir === undefined) { problems.push(`${where}: 包不在产物里`); continue }
      let manifest
      try { manifest = JSON.parse(fs.read(`${pkgDir}/package.json`)) } catch (error) { problems.push(`${where}: package.json 读不了：${error.message}`); continue }
      const entry = entryFile(manifest, subpath)
      if (entry === undefined) { problems.push(`${where}: exports 没有导出 ${subpath}`); continue }
      if (!fs.exists(`${pkgDir}/${entry}`)) { problems.push(`${where}: 入口 ${entry} 不在产物里`); continue }
      const missing = missingClosure(pkgDir)
      closureCache.set(pkgDir, missing)
      if (missing.length > 0) problems.push(`${where}: 依赖闭包缺包：${missing.join(', ')}`)
    }
  }
  return { presets: [...presets], checked, problems, warnings }
}

function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      tarballs: { type: 'string' },
      asar: { type: 'string' },
      prefix: { type: 'string', default: 'dsh' },
    },
  })
  const modes = ['dir', 'tarballs', 'asar'].filter(k => values[k] !== undefined)
  if (modes.length !== 1) {
    console.error('用法: check-preset-rows.mjs (--dir <运行时根> | --tarballs <tgz 目录> | --asar <app.asar> [--prefix dsh])')
    return 2
  }
  let fs
  let cleanup = () => {}
  if (values.dir) fs = dirAccessor(resolve(values.dir))
  else if (values.asar) { fs = asarAccessor(resolve(values.asar), values.prefix); cleanup = fs.close }
  else {
    const root = extractTarballs(resolve(values.tarballs))
    fs = dirAccessor(root)
    cleanup = () => rmSync(root, { recursive: true, force: true })
  }
  try {
    const { presets, checked, problems, warnings } = checkPresetRows(fs, values.tarballs ? { closurePrefix: '@deepseek-ai/dsh' } : {})
    for (const w of warnings) console.log(`warn ${w}`)
    if (presets.length === 0 || checked === 0) {
      console.error(`${fs.label}: 一个内置预设行都没找到（bundle 布局变了？），不能当通过`)
      return 2
    }
    console.log(`${fs.label}: ${presets.length} 个内置预设、${checked} 个插件行`)
    if (problems.length > 0) {
      for (const p of problems) console.error(`FAIL ${p}`)
      return 1
    }
    console.log('全部预设行可解析（包、入口、@deepseek-ai 依赖闭包齐全）')
    return 0
  } finally {
    cleanup()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}
