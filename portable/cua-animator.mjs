// cua-animator.mjs —— Computer Use 动画器（边框 / 入场动画 / 虚拟指针，上游 630c5a4812 cua-animations）。
//
// Why：插件 @deepseek-ai/dsh-cua-animations 在 apply() 里先看
//   <包根>/native/bin/<platform>-<arch>/dsh-cua-animator(.exe)
// 在不在（src/animator.ts animatorExecutable + src/index.ts existsSync），**不在就什么都不注册**、也不报错。
// 而上游包的 files 只发 native/windows 等源码与 native/build.mjs，不含 native/bin；release-publish 不编它；
// 便携版的 pnpm deploy 按 files 复制 → 便携版一直「有插件、没动画」。
//
// 上游桌面打包怎么做（apps/desktop/scripts/prepare-dsh.ts 的 runtime:cua-animator 步骤）：
//   buildCuaAnimator(<物化后的运行时根>, { platform, arch })  ——  apps/desktop/scripts/build-cua-animator.ts
//   = 在**安装态**插件目录里跑 `node native/build.mjs --arch <arch>`（env 为 nativeBuildEnvironment(arch)），
//     Windows 上即 `dotnet publish native/windows/animator/CuaAnimator.csproj`（net48 + C# 14 → .NET 10 SDK），
//     产物与 dsh-cua-animator.json（{ platform, sha256 }）落在 native/bin/<platform>-<arch>/，
//     再按记录核对 sha256 与 PE 架构。
//
// 本文件不复刻那套逻辑：`build` 直接 import 上游 checkout 里的 build-cua-animator.ts（Node 24 原生剥类型），
// 以便携版的 app 目录为「运行时根」调用它 —— 上游改命令 / 改环境 / 改校验，我们自动跟上；文件或导出
// 名对不上就大声失败。随后再用本文件独立复核一遍（上游在包不存在时静默返回，我们不接受静默）。
//
//   node cua-animator.mjs build  --root <upstream checkout> --app <portable\app> [--target win32-x64]
//   node cua-animator.mjs verify --app <portable\app> [--target win32-x64]
//
// 零依赖（Node ≥24）。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const ANIMATIONS_NAME = '@deepseek-ai/dsh-cua-animations'
export const BUNDLE_NAME = '@deepseek-ai/dsh-cua-bundle'
/** 挂载动画插件的包：旧布局是 bundle 载体，新布局（bundle 退役后）是内置 Computer Use 所在的 dsh-web-app。 */
export const CARRIER_NAMES = [BUNDLE_NAME, '@deepseek-ai/dsh-web-app']
export const EXECUTABLE_BASENAME = 'dsh-cua-animator'
export const DEFAULT_TARGET = 'win32-x64'
/** 上游桌面打包的 runtime:cua-animator 步骤所用的构建函数（相对上游根）及其导出名。 */
export const UPSTREAM_BUILDER = 'apps/desktop/scripts/build-cua-animator.ts'
export const UPSTREAM_EXPORT = 'buildCuaAnimator'

/** 'win32-x64' → { platform: 'win32', arch: 'x64' }；只认上游 build.mjs 支持的组合。 */
export function parseTarget(target) {
  const match = /^(win32|darwin)-(x64|arm64)$/u.exec(String(target))
  if (match === null) throw new Error(`cua-animator: 不支持的目标 ${String(target)}（应为 win32|darwin - x64|arm64）`)
  return { platform: match[1], arch: match[2] }
}

/** 安装态插件目录（相对运行时根 / 便携版 app 目录）。 */
export function animationsPackage(appRoot) {
  return join(appRoot, 'node_modules', ...ANIMATIONS_NAME.split('/'))
}

/** 插件在运行时找 exe 的位置（与上游 animatorExecutable 同形，便携版没有 asar 改写）。 */
export function animatorExecutable(packageRoot, target = DEFAULT_TARGET) {
  const { platform } = parseTarget(target)
  return join(packageRoot, 'native', 'bin', target, platform === 'win32' ? `${EXECUTABLE_BASENAME}.exe` : EXECUTABLE_BASENAME)
}

/** PE 头里的机器类型 → 'x64' | 'arm64' | 'x86' | 其他十六进制；不是 PE 返回 null。 */
export function peArchitecture(bytes) {
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return null
  const offset = bytes.readUInt32LE(0x3c)
  if (offset > bytes.length - 6 || bytes.readUInt32LE(offset) !== 0x4550) return null
  const machine = bytes.readUInt16LE(offset + 4)
  return { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'x86' }[machine] ?? `0x${machine.toString(16)}`
}

/**
 * 复核一份已构建的动画器：exe 在、dsh-cua-animator.json 在且是 JSON、记录的 platform / sha256 与 exe 一致，
 * Windows 目标还要求 PE 机器类型与 arch 一致（与上游 matchingArchitecture 同一判据）。
 * @param {string} packageRoot - dsh-cua-animations 的包目录。
 * @param {string} [target] - 平台目录名。
 * @returns {{ ok: true, exe: string, sha256: string, size: number } | { ok: false, detail: string }}
 */
export function checkAnimatorBinary(packageRoot, target = DEFAULT_TARGET) {
  const { platform, arch } = parseTarget(target)
  const exe = animatorExecutable(packageRoot, target)
  const recordPath = join(packageRoot, 'native', 'bin', target, `${EXECUTABLE_BASENAME}.json`)
  if (!existsSync(exe)) return { ok: false, detail: `缺 ${exe}（插件会静默不画动画）` }
  if (!existsSync(recordPath)) return { ok: false, detail: `缺 ${recordPath}` }
  let record
  try { record = JSON.parse(readFileSync(recordPath, 'utf8')) } catch { return { ok: false, detail: `${recordPath} 不是 JSON` } }
  const bytes = readFileSync(exe)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (record?.platform !== target || record?.sha256 !== sha256) {
    return { ok: false, detail: `构建记录 ${String(record?.platform)}/${String(record?.sha256).slice(0, 12)} 与 exe ${target}/${sha256.slice(0, 12)} 不符` }
  }
  if (platform === 'win32') {
    const machine = peArchitecture(bytes)
    if (machine !== arch) return { ok: false, detail: `exe 的 PE 架构是 ${String(machine)}，目标是 ${arch}` }
  }
  return { ok: true, exe, sha256, size: bytes.length }
}

/** 运行时树里把动画插件列为依赖的挂载包（有 → 动画器必须在）；都没有返回 undefined。 */
export function animationsCarrier(appRoot) {
  for (const name of CARRIER_NAMES) {
    const manifest = join(appRoot, 'node_modules', ...name.split('/'), 'package.json')
    if (!existsSync(manifest)) continue
    const json = JSON.parse(readFileSync(manifest, 'utf8'))
    if ([json.dependencies, json.optionalDependencies, json.peerDependencies].some(map => map != null && ANIMATIONS_NAME in map)) return name
  }
  return undefined
}

/** 运行时树里是否有挂载包把动画插件列为依赖。 */
export function bundleRequiresAnimations(appRoot) {
  return animationsCarrier(appRoot) !== undefined
}

/**
 * 动画器是否该在、在不在：插件包在 → 必须有合格的 exe；插件包不在但 bundle 依赖它 → 失败；都不在 → 不要求。
 * @returns {{ required: false } | { required: true, packageRoot: string, result: ReturnType<typeof checkAnimatorBinary> }}
 */
export function verifyApp(appRoot, target = DEFAULT_TARGET) {
  const packageRoot = animationsPackage(appRoot)
  if (!existsSync(join(packageRoot, 'package.json'))) {
    const carrier = animationsCarrier(appRoot)
    if (carrier !== undefined) {
      return { required: true, packageRoot, result: { ok: false, detail: `${carrier} 依赖 ${ANIMATIONS_NAME}，但运行时树里没有这个包` } }
    }
    return { required: false }
  }
  return { required: true, packageRoot, result: checkAnimatorBinary(packageRoot, target) }
}

/**
 * 用上游自己的 buildCuaAnimator 在便携版 app 里编动画器，然后独立复核。
 * @param {{ root: string, app: string, target?: string, load?: (path: string) => Promise<any> }} options
 *   root 是上游 checkout；app 是运行时根（含 node_modules/@deepseek-ai/dsh-cua-animations）；load 供测试替换 import。
 */
export async function buildAnimator({ root, app, target = DEFAULT_TARGET, load = path => import(pathToFileURL(path).href) }) {
  const appRoot = resolve(app)
  const packageRoot = animationsPackage(appRoot)
  if (!existsSync(join(packageRoot, 'package.json'))) {
    const carrier = animationsCarrier(appRoot)
    if (carrier !== undefined) throw new Error(`cua-animator: ${carrier} 依赖 ${ANIMATIONS_NAME}，但 ${packageRoot} 不存在`)
    return { built: false, reason: `${ANIMATIONS_NAME} 不在运行时树里，跳过` }
  }
  const builder = resolve(root, UPSTREAM_BUILDER)
  if (!existsSync(builder)) throw new Error(`cua-animator: 上游没有 ${UPSTREAM_BUILDER} 了（runtime:cua-animator 步骤改了？）`)
  const module = await load(builder)
  const build = module?.[UPSTREAM_EXPORT]
  if (typeof build !== 'function') throw new Error(`cua-animator: ${UPSTREAM_BUILDER} 不再导出 ${UPSTREAM_EXPORT}`)
  await build(appRoot, parseTarget(target))
  const result = checkAnimatorBinary(packageRoot, target)
  if (!result.ok) throw new Error(`cua-animator: 上游构建结束后复核失败 —— ${result.detail}`)
  return { built: true, ...result }
}

/** 解析命令行：模式 + 具名参数。认不出的参数直接失败。 */
export function parseArgs(argv) {
  const [mode, ...rest] = argv
  const options = { mode }
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]
    if (!token.startsWith('--')) throw new Error(`cua-animator: 认不出的参数 ${token}`)
    const value = rest[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`cua-animator: ${token} 缺少取值`)
    index++
    options[token.slice(2)] = value
  }
  return options
}

function requireOption(options, name) {
  const value = options[name]
  if (typeof value !== 'string' || value === '') throw new Error(`cua-animator: 缺少 --${name}`)
  return value
}

/** CLI 主入口。 */
export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const target = options.target ?? DEFAULT_TARGET
  switch (options.mode) {
    case 'build': {
      const result = await buildAnimator({ root: requireOption(options, 'root'), app: requireOption(options, 'app'), target })
      if (!result.built) console.log(`cua-animator: ${result.reason}`)
      else console.log(`cua-animator: 按上游 ${UPSTREAM_BUILDER} 构建 ${target} → ${result.exe}（${result.size} 字节，sha256 ${result.sha256}）`)
      return 0
    }
    case 'verify': {
      const verdict = verifyApp(requireOption(options, 'app'), target)
      if (!verdict.required) { console.log(`cua-animator: ${ANIMATIONS_NAME} 不在运行时树里，不要求动画器`); return 0 }
      if (!verdict.result.ok) throw new Error(`cua-animator: ${verdict.result.detail}`)
      console.log(`cua-animator: verified ${target} → ${verdict.result.exe}（sha256 ${verdict.result.sha256}）`)
      return 0
    }
    default:
      throw new Error('用法: node cua-animator.mjs <build|verify> [选项]')
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
