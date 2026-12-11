// cua-helper.mjs —— Windows Computer Use helper：按**上游自己的步骤**构建，按上游契约暂存与校验。
//
// Why：上游 cua-windows 在安装态只 access() native/bin/win-<arch>/dsh-cua-windows.exe，从不编译，
// 所以 helper 必须在构建期产好、随包发行（用户机器没有 .NET SDK）。
//
// 上游怎么做（853e0ed004 / 8ccc2e6b92 起，0.3.0-alpha.1 仍如此）：
//   - 构建：.github/workflows/cua-helper-package-windows.yml —— locked restore + Protocol.Tests →
//     `dotnet publish` win-x64 → 写 cua-helper.json（schemaVersion 1，files 逐文件 SHA256，
//     buildKey = sha256("<commit>\n<sdk>\nwin-x64")）→ 压 zip 并检查根条目。
//   - 暂存：release-publish.yml 的「Stage Windows CUA helper」—— 解到一个**原本不存在**的
//     packages/experimental/cua-windows/native/bin/win-x64，再确认 exe 在。
//   - scripts/cua-helper/{stage,verify-tarball,payload,select-artifact,build-inputs,package}.ts
//     只处理 macOS（schemaVersion 2、darwin-arm64/x64 两份公证 .app、teamId），喂 Windows payload
//     会直接被拒，所以 Windows 这条线上游**没有** TS 版 stage/verify。
//
// 本文件因此不再自己维护一套 publish 逻辑：`build` 从上游 checkout 里读出那份 workflow 的 run 块，
// 原样交给 pwsh 执行（上游改步骤我们自动跟上；步骤名对不上就大声失败）。`stage` 复刻上游 release
// 的暂存语义；剩下的 verify / install / verify-install / verify-tarball 只是按上游 cua-helper.json
// 核对整树（上游对 Windows 只查 exe 在不在，npm tarball 与便携版的安装态没有任何校验）。
//
//   node cua-helper.mjs build --root <upstream> --commit <sha> [--out <dir>]
//   node cua-helper.mjs stage --from <payload-dir> --root <upstream> --commit <sha>
//   node cua-helper.mjs install --from <payload-dir> --package <安装态包目录> --commit <sha>
//   node cua-helper.mjs verify --root <upstream> --commit <sha>
//   node cua-helper.mjs verify-install --package <dsh-cua-windows 包目录> --commit <sha>
//   node cua-helper.mjs verify-tarball --tarball <tgz> --commit <sha>
//
// 零依赖（Node ≥24）。
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

export const MANIFEST_NAME = 'cua-helper.json'
export const SCHEMA_VERSION = 1
export const PLATFORM = 'windows'
export const DEFAULT_ARCHITECTURE = 'x64'
export const SUPPORTED_ARCHITECTURES = ['x64', 'arm64']
export const PROVIDER_PACKAGE = 'packages/experimental/cua-windows'
export const HELPER_EXECUTABLE = 'dsh-cua-windows.exe'
/** 签名状态词表，与上游 workflow 的注释一致（signing is an enum: unsigned or authenticode）。 */
export const SIGNING_KINDS = ['unsigned', 'authenticode']

/** 上游 Windows helper 打包 workflow，及其中我们按顺序执行的 run 步骤（名字必须逐字对上）。 */
export const UPSTREAM_WORKFLOW = '.github/workflows/cua-helper-package-windows.yml'
export const UPSTREAM_STEPS = [
  'Restore locked Windows helper and run protocol checks',
  'Publish Windows CUA helper',
  'Add helper metadata',
  'Archive publish output',
]
/** 上游 workflow 写死的输出目录（相对上游根）。 */
export const UPSTREAM_OUTPUT = 'dist/cua-helper-win-x64'

/** 计算文件 SHA256（小写十六进制）。 */
export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * 从上游 workflow 文本里取出 package job 的 run 步骤（按出现顺序）。
 *
 * 只认这份文件实际用到的两种块标量：`run: |`（保留换行）与 `run: >-`（行折叠成空格）。
 * run 块里出现 `${{ }}` 就失败：表达式只有 GitHub 能求值，原样交给 pwsh 会静默跑错。
 * @param {string} text - workflow 全文。
 * @returns {{ name: string, run: string, env: Record<string, string> }[]}
 */
export function extractRunSteps(text) {
  const lines = text.replace(/\r\n/gu, '\n').split('\n')
  const steps = []
  let current
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const step = /^(\s*)- (?:name|uses): ?(.*)$/u.exec(line)
    if (step !== null) {
      current = { indent: step[1].length, name: line.includes('- name:') ? step[2].trim() : '', run: undefined, env: {} }
      steps.push(current)
      continue
    }
    if (current === undefined) continue
    const keyIndent = current.indent + 2
    const key = new RegExp(`^ {${keyIndent}}(name|run|env|id|uses|with|shell|if): ?(.*)$`, 'u').exec(line)
    if (key === null) continue
    if (key[1] === 'name') current.name = key[2].trim()
    if (key[1] === 'env') {
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const entry = new RegExp(`^ {${keyIndent + 2}}([A-Za-z_][\\w]*): ?(.*)$`, 'u').exec(lines[cursor])
        if (entry === null) break
        current.env[entry[1]] = entry[2].trim()
      }
    }
    if (key[1] === 'run') {
      const style = key[2].trim()
      if (style !== '|' && style !== '>-') { current.run = style; continue }
      const body = []
      let bodyIndent
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const next = lines[cursor]
        if (next.trim() === '') { body.push(''); continue }
        const indent = next.length - next.trimStart().length
        if (indent <= keyIndent) break
        bodyIndent ??= indent
        body.push(next.slice(bodyIndent))
      }
      while (body.length > 0 && body[body.length - 1] === '') body.pop()
      if (style === '>-' && body.includes('')) throw new Error('cua-helper: 上游折叠块里有空行，折叠规则不在本解析器范围内')
      current.run = style === '|' ? body.join('\n') + '\n' : body.join(' ')
    }
  }
  return steps.filter((entry) => entry.run !== undefined).map(({ name, run, env }) => ({ name, run, env }))
}

/**
 * 取出我们要执行的那几步（顺序与名字都必须与 UPSTREAM_STEPS 一致）。
 * @param {string} text - 上游 workflow 全文。
 */
export function upstreamBuildSteps(text) {
  const all = extractRunSteps(text)
  const names = all.map((step) => step.name)
  if (JSON.stringify(names) !== JSON.stringify(UPSTREAM_STEPS)) {
    throw new Error(`cua-helper: 上游 ${UPSTREAM_WORKFLOW} 的 run 步骤变了（上游改了打包流程？）\n  期望 ${UPSTREAM_STEPS.join(' → ')}\n  实际 ${names.join(' → ')}`)
  }
  for (const step of all) {
    if (step.run.includes('${{')) throw new Error(`cua-helper: 上游步骤「${step.name}」的 run 里有 GitHub 表达式，不能脱离 Actions 执行`)
    for (const [name, value] of Object.entries(step.env)) {
      // 只放行我们能如实提供的值：GITHUB_SHA（= 本次上游提交）。
      if (!(name === 'GITHUB_SHA' && value === '${{ github.sha }}')) throw new Error(`cua-helper: 上游步骤「${step.name}」需要环境变量 ${name}=${value}，我们无法照样提供`)
    }
  }
  return all
}

function run(what, command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: false, ...options })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`cua-helper: ${what} 失败（退出码 ${String(result.status ?? result.signal)}）`)
}

/**
 * 在上游 checkout 里按上游 workflow 的步骤构建 helper。产物就是上游的 dist/cua-helper-win-x64/
 * （含它自己写的 cua-helper.json）与 dist/cua-helper-win-x64.zip。
 * @param {{ root: string, commit: string, out?: string }} options - out 给了就把目录复制过去。
 * @returns {object} 校验过的清单。
 */
export function buildHelper({ root, commit, out }) {
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error(`cua-helper: commit 不是 40 位小写十六进制：${commit}`)
  const upstream = resolve(root)
  const steps = upstreamBuildSteps(readFileSync(join(upstream, UPSTREAM_WORKFLOW), 'utf8'))
  const output = join(upstream, UPSTREAM_OUTPUT)
  rmSync(output, { recursive: true, force: true })
  rmSync(output + '.zip', { force: true })
  const scratch = mkdtempSync(join(tmpdir(), 'cua-helper-steps-'))
  try {
    const githubOutput = join(scratch, 'github-output')
    writeFileSync(githubOutput, '')
    steps.forEach((step, index) => {
      console.log(`== cua-helper: 上游步骤 ${index + 1}/${steps.length}「${step.name}」`)
      const script = join(scratch, `step-${index + 1}.ps1`)
      // GitHub 对 pwsh 的 run 也是先写成脚本、以 `& { … }` 外加 $ErrorActionPreference=Stop 执行，并在末尾检查 $LASTEXITCODE。
      writeFileSync(script, "$ErrorActionPreference = 'stop'\n" + step.run + '\nif ((Test-Path -LiteralPath variable:/LASTEXITCODE)) { exit $LASTEXITCODE }\n')
      run(`上游步骤「${step.name}」`, 'pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], {
        cwd: upstream,
        env: { ...process.env, GITHUB_SHA: commit, GITHUB_OUTPUT: githubOutput },
      })
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  if (!existsSync(output + '.zip')) throw new Error(`cua-helper: 上游步骤跑完却没有 ${UPSTREAM_OUTPUT}.zip`)
  const manifest = verifyPayload(output, { commit, architecture: DEFAULT_ARCHITECTURE })
  if (out !== undefined) {
    const target = resolve(out)
    if (target === upstream || upstream.startsWith(target + sep)) throw new Error(`cua-helper: --out 不能是上游根或它的祖先：${target}`)
    rmSync(target, { recursive: true, force: true })
    cpSync(output, target, { recursive: true })
    verifyPayload(target, { commit, architecture: DEFAULT_ARCHITECTURE })
  }
  return manifest
}

/**
 * 递归列出目录下所有文件，返回相对路径（斜杠分隔、排序稳定）。符号链接与特殊文件一律拒绝。
 */
export function walkFiles(root) {
  const files = []
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`cua-helper: ${path} 是符号链接，helper payload 只允许普通文件`)
      if (entry.isDirectory()) { walk(path); continue }
      if (!entry.isFile()) throw new Error(`cua-helper: ${path} 不是普通文件`)
      files.push(relative(root, path).split(sep).join('/'))
    }
  }
  walk(root)
  return files
}

/** 把清单里的相对路径限制在 root 之内（拒绝绝对路径与 .. 穿越）。 */
function safeJoin(root, rel) {
  if (isAbsolute(rel)) throw new Error(`cua-helper: 清单里的路径不能是绝对路径：${rel}`)
  const path = resolve(root, rel)
  if (path !== resolve(root) && !path.startsWith(resolve(root) + sep)) throw new Error(`cua-helper: 清单里的路径越出了 payload 目录：${rel}`)
  return path
}

/**
 * 读取上游 cua-helper.json 并做形状检查（字段与上游 workflow「Add helper metadata」写的一致）。
 * 上游以后多加字段不拦：消费端只依赖下面这些。
 */
export function readManifest(directory) {
  const path = join(directory, MANIFEST_NAME)
  if (!existsSync(path)) throw new Error(`cua-helper: ${directory} 缺少 ${MANIFEST_NAME}`)
  let manifest
  try { manifest = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')) } catch (error) {
    throw new Error(`cua-helper: ${MANIFEST_NAME} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  const problems = []
  const hex = (value, length) => typeof value === 'string' && new RegExp(`^[0-9a-f]{${length}}$`, 'u').test(value)
  if (manifest?.schemaVersion !== SCHEMA_VERSION) problems.push(`schemaVersion 应为 ${SCHEMA_VERSION}，实际 ${String(manifest?.schemaVersion)}`)
  if (manifest?.platform !== PLATFORM) problems.push(`platform 应为 ${PLATFORM}，实际 ${String(manifest?.platform)}`)
  if (!SUPPORTED_ARCHITECTURES.includes(manifest?.architecture)) problems.push(`architecture 不支持：${String(manifest?.architecture)}`)
  if (manifest?.executable !== HELPER_EXECUTABLE) problems.push(`executable 应为 ${HELPER_EXECUTABLE}，实际 ${String(manifest?.executable)}`)
  if (!hex(manifest?.commit, 40)) problems.push(`commit 不是 40 位小写十六进制：${String(manifest?.commit)}`)
  if (typeof manifest?.version !== 'string' || manifest.version === '') problems.push('version 为空')
  if (!hex(manifest?.sha256, 64)) problems.push('sha256 不是 64 位小写十六进制')
  if (!hex(manifest?.buildKey, 64)) problems.push('buildKey 不是 64 位小写十六进制')
  if (!SIGNING_KINDS.includes(manifest?.signing)) problems.push(`signing 取值非法：${String(manifest?.signing)}（只接受 ${SIGNING_KINDS.join(' / ')}）`)
  if (manifest?.files === null || typeof manifest?.files !== 'object' || Array.isArray(manifest.files)) problems.push('files 必须是对象')
  else for (const [rel, digest] of Object.entries(manifest.files)) if (!hex(digest, 64)) problems.push(`files.${rel} 不是 64 位小写十六进制`)
  if (problems.length > 0) throw new Error(`cua-helper: ${MANIFEST_NAME} 形状不合法：\n  - ` + problems.join('\n  - '))
  return manifest
}

/**
 * 校验一个 payload 目录：清单形状、提交、架构、逐文件摘要、整树覆盖（不许有未登记文件）、exe 在册。
 * @param {string} directory
 * @param {{commit?: string, architecture?: string}} [expect]
 */
export function verifyPayload(directory, expect = {}) {
  if (!existsSync(directory)) throw new Error(`cua-helper: payload 目录不存在：${directory}`)
  const manifest = readManifest(directory)
  if (expect.commit !== undefined && manifest.commit !== expect.commit) {
    throw new Error(`cua-helper: payload 来自上游 ${manifest.commit}，本次构建目标是 ${expect.commit}（不允许混入别的提交的 helper）`)
  }
  if (expect.architecture !== undefined && manifest.architecture !== expect.architecture) {
    throw new Error(`cua-helper: payload 架构是 ${manifest.architecture}，本次需要 ${expect.architecture}`)
  }
  for (const [rel, digest] of Object.entries(manifest.files)) {
    const path = safeJoin(directory, rel)
    if (!existsSync(path)) throw new Error(`cua-helper: 清单登记了 ${rel}，但 payload 里没有`)
    const actual = sha256File(path)
    if (actual !== digest) throw new Error(`cua-helper: ${rel} 摘要不符（清单 ${digest}，实际 ${actual}）`)
  }
  const listed = new Set(Object.keys(manifest.files))
  for (const rel of walkFiles(directory)) {
    if (rel !== MANIFEST_NAME && !listed.has(rel)) throw new Error(`cua-helper: payload 里有未登记的文件：${rel}（清单必须覆盖整棵目录）`)
  }
  if (manifest.files[HELPER_EXECUTABLE] === undefined) throw new Error(`cua-helper: 清单没有登记 ${HELPER_EXECUTABLE}`)
  if (manifest.sha256 !== manifest.files[HELPER_EXECUTABLE]) throw new Error('cua-helper: 清单的 sha256 与 files 里 exe 的摘要不一致')
  return manifest
}

/** 安装态目录名：`win-x64` / `win-arm64`（与上游 nativeExecutablePath 一致）。 */
export function helperDirectoryName(architecture) {
  if (!SUPPORTED_ARCHITECTURES.includes(architecture)) throw new Error(`cua-helper: 不支持的架构：${architecture}`)
  return `win-${architecture}`
}

/** 上游树里 helper 应放的位置。 */
export function sourceHelperDirectory(root, architecture = DEFAULT_ARCHITECTURE) {
  return join(resolve(root), PROVIDER_PACKAGE, 'native', 'bin', helperDirectoryName(architecture))
}

/** 读取上游根 package.json 的版本号。 */
export function upstreamVersion(root) {
  const path = join(resolve(root), 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof manifest.version !== 'string' || manifest.version === '') throw new Error(`cua-helper: ${path} 没有 version`)
  return manifest.version
}

/**
 * 按上游 nativeExecutablePath 的语义解析安装态 helper 路径：app.asar → app.asar.unpacked，
 * 再拼 native/bin/win-<arch>/dsh-cua-windows.exe。只做路径解析，不判断存在。
 * 用 join 而不是 resolve：只做字符串层面的拼接，Windows 路径在 Linux 上测试时不会被拼上 cwd。
 */
export function installedExecutablePath(packageRoot, architecture = DEFAULT_ARCHITECTURE) {
  const root = packageRoot.replace(/([\\/])app\.asar(?=[\\/])/u, '$1app.asar.unpacked')
  return join(root, 'native', 'bin', helperDirectoryName(architecture), HELPER_EXECUTABLE)
}

/** 安装态 packageRoot 下的 payload 目录。 */
export function installedHelperDirectory(packageRoot, architecture = DEFAULT_ARCHITECTURE) {
  return dirname(resolve(installedExecutablePath(packageRoot, architecture)))
}

/** 校验安装态：路径按上游语义解析、payload 完整、提交一致。返回清单。 */
export function verifyInstalled(packageRoot, expect = {}) {
  const directory = installedHelperDirectory(packageRoot, expect.architecture ?? DEFAULT_ARCHITECTURE)
  const executable = join(directory, HELPER_EXECUTABLE)
  if (!existsSync(executable)) throw new Error(`cua-helper: 安装态缺 ${executable}（上游 prepareNativeExecutable 会以 ENOENT 拒绝激活）`)
  return verifyPayload(directory, expect)
}

/**
 * 把校验过的 payload 复制到某个包目录的 native/bin/win-<arch>（便携版的 app/node_modules 用）。
 * 目标已是同一份时不写盘；不完整/被改过就覆盖。
 */
export function installPayload(from, packageRoot, expect = {}) {
  const source = resolve(from)
  const manifest = verifyPayload(source, expect)
  const root = resolve(packageRoot)
  const target = join(root, 'native', 'bin', helperDirectoryName(manifest.architecture))
  if (source === target || source.startsWith(target + sep)) throw new Error(`cua-helper: 来源位于目标目录之内（${source} ⊂ ${target}），替换目标会先删掉来源`)
  if (existsSync(target)) {
    try {
      const current = verifyPayload(target, expect)
      if (JSON.stringify(current.files) === JSON.stringify(manifest.files)) return { directory: target, manifest, changed: false }
    } catch { /* 目标不完整/被篡改：覆盖 */ }
    rmSync(target, { recursive: true, force: true })
  }
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target, { recursive: true, dereference: false })
  return { directory: target, manifest: verifyPayload(target, expect), changed: true }
}

/**
 * 上游 release-publish.yml「Stage Windows CUA helper」的语义：目标 native/bin/win-<arch> 必须**原本不存在**
 * （干净 checkout），放进去后 exe 必须在。我们额外按清单核对整树。
 */
export function stagePayload(from, root, expect = {}) {
  const source = resolve(from)
  const manifest = verifyPayload(source, expect)
  const target = sourceHelperDirectory(root, manifest.architecture)
  if (existsSync(target)) throw new Error(`cua-helper: ${target} 已存在 —— 上游的暂存要求干净 checkout（test ! -e "$dest"）`)
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target, { recursive: true, dereference: false })
  return { directory: target, manifest: verifyPayload(target, expect) }
}

/**
 * 上游是否在桌面打包阶段自己编 helper（853e0ed004 起 package-target.ts 有 `windows:cua-helper` 步骤：
 * 清空 native/bin/win-<arch> 再 `build:native:<arch>`，不写 cua-helper.json）。
 */
export function upstreamBuildsDesktopHelper(root) {
  const path = join(resolve(root), 'apps', 'desktop', 'scripts', 'package-target.ts')
  return existsSync(path) && readFileSync(path, 'utf8').includes("'windows:cua-helper'")
}

/**
 * 给上游桌面打包自编的 helper 补一份**与上游 workflow 同形**的 cua-helper.json（上游那一步只在
 * cua-helper-package-windows.yml 里，桌面打包不写）。算法与「Add helper metadata」一致：
 * buildKey = sha256("<commit>\n<sdk>\nwin-<arch>")，files 为目录内全部文件（不含清单）的 SHA256。
 */
export function writeUpstreamManifest(directory, { commit, version, sdk, architecture = DEFAULT_ARCHITECTURE, signing = 'unsigned' }) {
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error(`cua-helper: commit 不是 40 位小写十六进制：${commit}`)
  if (typeof sdk !== 'string' || sdk.trim() === '') throw new Error('cua-helper: 缺少 .NET SDK 版本，无法生成 buildKey')
  const files = {}
  for (const rel of walkFiles(directory)) if (rel !== MANIFEST_NAME) files[rel] = sha256File(safeJoin(directory, rel))
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    platform: PLATFORM,
    buildKey: createHash('sha256').update(`${commit}\n${sdk.trim()}\n${helperDirectoryName(architecture)}`, 'utf8').digest('hex'),
    version,
    commit,
    architecture,
    executable: HELPER_EXECUTABLE,
    sha256: files[HELPER_EXECUTABLE],
    signing,
    files,
  }
  writeFileSync(join(directory, MANIFEST_NAME), JSON.stringify(manifest, undefined, 2) + '\n')
  return manifest
}

/** dotnet SDK 版本；没有 SDK 时给出明确指引。 */
function dotnetVersion() {
  const result = spawnSync('dotnet', ['--version'], { encoding: 'utf8' })
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`cua-helper: 找不到 dotnet，无法给上游自编的 helper 算 buildKey（${result.error?.message ?? String(result.stderr).trim()}）`)
  }
  return result.stdout.trim()
}

/**
 * 桌面端安装态 helper 校验：有清单就全量校验；没有清单、且上游在打包时自己编了 helper，就按上游
 * 同一算法补写清单再校验（产物三份的 cua-helper.json 因此同形）。
 */
export function verifyDesktopHelper(packageRoot, { root, commit, architecture = DEFAULT_ARCHITECTURE, sdk }) {
  const directory = installedHelperDirectory(packageRoot, architecture)
  if (existsSync(join(directory, MANIFEST_NAME)) || !upstreamBuildsDesktopHelper(root)) {
    return { manifest: verifyInstalled(packageRoot, { commit, architecture }), adopted: false }
  }
  if (!existsSync(join(directory, HELPER_EXECUTABLE))) throw new Error(`cua-helper: 上游打包步骤之后安装态仍缺 ${join(directory, HELPER_EXECUTABLE)}`)
  writeUpstreamManifest(directory, { commit, version: upstreamVersion(root), sdk: sdk ?? dotnetVersion(), architecture })
  return { manifest: verifyPayload(directory, { commit, architecture }), adopted: true }
}

/**
 * 解一个 npm pack 生成的 .tgz（node:zlib + 手工 tar 头，不 spawn 系统 tar）。只接受普通文件与目录，
 * 拒绝符号链接/绝对路径/`..` 穿越 —— tarball 是外部输入。
 */
export function extractTarGz(tarball, destination) {
  const buffer = gunzipSync(readFileSync(tarball))
  const root = resolve(destination)
  let offset = 0
  let files = 0
  const resolveEntry = (name) => {
    const parts = name.split('/').filter((part) => part !== '' && part !== '.')
    if (parts.includes('..') || isAbsolute(name) || /^[A-Za-z]:/u.test(name)) throw new Error(`cua-helper: tarball 里有越界路径：${name}`)
    return join(root, ...parts)
  }
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/u, '')
    if (rawName === '') break
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/u, '')
    const name = prefix === '' ? rawName : `${prefix}/${rawName}`
    const sizeField = header.subarray(124, 136).toString('ascii').replace(/\0.*$/u, '').trim()
    const size = sizeField === '' ? 0 : Number.parseInt(sizeField, 8)
    if (!Number.isFinite(size) || size < 0) throw new Error(`cua-helper: tarball 里 ${name} 的大小字段无法解析`)
    const type = String.fromCharCode(header[156] === 0 ? 48 : header[156])
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > buffer.length) throw new Error(`cua-helper: tarball 被截断（${name}）`)
    if (type === '0' || type === '7') {
      const target = resolveEntry(name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, buffer.subarray(dataStart, dataEnd))
      files++
    } else if (type === '5') {
      mkdirSync(resolveEntry(name), { recursive: true })
    } else if (type !== 'x' && type !== 'g') {
      throw new Error(`cua-helper: tarball 里有不支持的条目类型 ${type}（${name}）`)
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  if (files === 0) throw new Error(`cua-helper: ${tarball} 里没有任何文件`)
  return files
}

/** 解析命令行：模式 + 具名参数。认不出的参数直接失败。 */
export function parseArgs(argv) {
  const [mode, ...rest] = argv
  const options = { mode }
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]
    if (!token.startsWith('--')) throw new Error(`cua-helper: 认不出的参数 ${token}`)
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`cua-helper: ${token} 缺少取值`)
    index++
    options[token.slice(2)] = value
  }
  return options
}

function requireOption(options, name) {
  const value = options[name]
  if (typeof value !== 'string' || value === '') throw new Error(`cua-helper: 缺少 --${name}`)
  return value
}

/** CLI 主入口。 */
export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const architecture = options.architecture ?? DEFAULT_ARCHITECTURE
  const expect = { commit: options.commit, architecture }
  switch (options.mode) {
    case 'build': {
      const manifest = buildHelper({ root: requireOption(options, 'root'), commit: requireOption(options, 'commit'), out: options.out })
      console.log(`cua-helper: 按上游步骤构建 ${manifest.architecture} helper（${Object.keys(manifest.files).length} 个文件，buildKey ${manifest.buildKey}）`)
      return 0
    }
    case 'stage': {
      const result = stagePayload(requireOption(options, 'from'), requireOption(options, 'root'), expect)
      console.log(`cua-helper: staged ${result.manifest.architecture} helper → ${result.directory}`)
      return 0
    }
    case 'install': {
      const result = installPayload(requireOption(options, 'from'), requireOption(options, 'package'), expect)
      console.log(`cua-helper: installed ${result.manifest.architecture} helper → ${result.directory}${result.changed ? '' : '（已是最新，未写盘）'}`)
      return 0
    }
    case 'verify': {
      const manifest = verifyPayload(sourceHelperDirectory(requireOption(options, 'root'), architecture), expect)
      console.log(`cua-helper: verified ${manifest.architecture} helper (${Object.keys(manifest.files).length} files)`)
      return 0
    }
    case 'verify-install': {
      const manifest = verifyInstalled(requireOption(options, 'package'), expect)
      console.log(`cua-helper: verified installed ${manifest.architecture} helper (${Object.keys(manifest.files).length} files)`)
      return 0
    }
    case 'verify-tarball': {
      const tarball = resolve(requireOption(options, 'tarball'))
      if (!existsSync(tarball)) throw new Error(`cua-helper: 找不到 tarball：${tarball}`)
      const temporary = mkdtempSync(join(tmpdir(), 'cua-helper-tarball-'))
      try {
        const files = extractTarGz(tarball, temporary)
        const manifest = verifyInstalled(join(temporary, 'package'), expect)
        console.log(`cua-helper: verified tarball helper (${Object.keys(manifest.files).length}/${files} extracted files)`)
      } finally {
        rmSync(temporary, { recursive: true, force: true })
      }
      return 0
    }
    default:
      throw new Error('用法: node cua-helper.mjs <build|stage|install|verify|verify-install|verify-tarball> [选项]')
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
