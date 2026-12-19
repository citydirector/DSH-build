// cua-layout.mjs —— 上游 CUA 包所在的分组目录。
//
// 用法: import { resolveCuaGroup } from './lib/cua-layout.mjs'
//
// Why：上游 51a46e154（feat(cua): move cua from experimental to builtin list，#10309）把 cua、cua-windows
// 等包从 packages/experimental/ 移到了 packages/computer-use/。dev 通道跟随上游 master（新布局），而
// upstream.pin（main 的 4b399c3、dev 的 bb6cdc3）早于这次搬迁（旧布局），所以两种布局都要认。
// 以 `<分组>/cua-windows` 目录为准：恰好一处存在才算认出；一处都没有（上游又搬了，或根本不是上游
// checkout）或两处都有（树被拼坏了）都大声失败，不猜。
//
// 同一次搬迁里上游还退役了 `@deepseek-ai/dsh-cua-bundle`：Computer Use 改为内置，运行时各行写在
// `@deepseek-ai/dsh-web-app` 的 cua.patch.yml 里，由 ui-cua 的 `enabled`（默认 true）开关。两种布局的
// 「这条链由哪些包组成、由谁注册」不同，见 CUA_CHAINS；各构建脚本都从这里取，不各自写死包名。
//
// 到期：main 的 upstream.pin 越过 51a46e154 后，旧布局（packages/experimental）及 patch-cua-defaults 的
// bundle 编辑可以删除。
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 已知的 CUA 分组目录（相对上游根），新布局在前。 */
export const CUA_GROUPS = ['packages/computer-use', 'packages/experimental']

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    // 不存在或无权读取：都按「不是这种布局」处理，成败由「恰好一处」的检查决定
    return false
  }
}

/**
 * 找出上游树里 CUA 包所在的分组目录。
 * @param {string} root - 上游仓根目录。
 * @returns {string} 相对上游根、斜杠分隔的分组目录，如 `packages/computer-use`。
 */
export function resolveCuaGroup(root) {
  const found = CUA_GROUPS.filter((group) => isDirectory(join(resolve(root), ...group.split('/'), 'cua-windows')))
  if (found.length === 1) return found[0]
  if (found.length === 0) {
    const candidates = CUA_GROUPS.map((group) => `${group}/cua-windows`)
    throw new Error(`cua-layout: ${root} 下找不到 CUA 包（${candidates.join('、')} 都不存在；上游又搬了目录，或这不是上游 checkout）`)
  }
  throw new Error(`cua-layout: ${root} 下同时有 ${found.map((group) => `${group}/cua-windows`).join(' 和 ')}，不知道该用哪一份`)
}

/**
 * 两种布局下的 Computer Use 链。
 * - bundle：旧布局的 bundle 载体包名；新布局没有（null）。
 * - carrier：把运行时各行挂进 profile 的包，及其注册文件（相对包根）。
 * - runtime：必须进运行时树、并声明进安装清单的包（Windows 构建；macOS 专属的 cua-macos 不在内）。
 */
export const CUA_CHAINS = {
  'packages/computer-use': {
    bundle: null,
    carrier: { name: '@deepseek-ai/dsh-web-app', patch: 'cua.patch.yml' },
    runtime: [
      '@deepseek-ai/dsh-computer-use',
      '@deepseek-ai/dsh-cua',
      '@deepseek-ai/dsh-cua-windows',
      '@deepseek-ai/dsh-frame-forwarding',
      '@deepseek-ai/dsh-app-cast',
      '@deepseek-ai/dsh-cua-animations',
    ],
  },
  'packages/experimental': {
    bundle: '@deepseek-ai/dsh-cua-bundle',
    carrier: { name: '@deepseek-ai/dsh-cua-bundle', patch: 'cordis.patch.yml' },
    runtime: [
      '@deepseek-ai/dsh-computer-use',
      '@deepseek-ai/dsh-cua-bundle',
      '@deepseek-ai/dsh-cua',
      '@deepseek-ai/dsh-cua-windows',
    ],
  },
}

/**
 * 上游树对应的 Computer Use 链。
 * @param {string} root - 上游仓根目录。
 * @returns {{ group: string, bundle: string | null, carrier: { name: string, patch: string }, runtime: string[] }}
 */
export function cuaChain(root) {
  const group = resolveCuaGroup(root)
  const chain = CUA_CHAINS[group]
  return { group, bundle: chain.bundle, carrier: { ...chain.carrier }, runtime: [...chain.runtime] }
}

/** 新布局下内置默认值所在的上游文件（相对上游根）。 */
export const BUILTIN_DEFAULT_SOURCES = {
  carrierPatch: 'packages/bundle/web-app/cua.patch.yml',
  carrierManifest: 'packages/bundle/web-app/package.json',
  settings: 'packages/computer-use/cua/src/index.ts',
  templates: 'packages/util/official-bundles/src/bundles.ts',
}
/** ui-cua 的开关默认开启的源码形状。 */
export const ENABLED_BY_DEFAULT = 'enabled: Schema.boolean().default(true)'
/** web 模板带上 web-app（desktop 与 web 都用这条模板建 profile）。 */
export const WEB_TEMPLATE = "  web: {\n    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],\n  },"

/** 从 cua.patch.yml 里取出各行的包名（去掉 `/runtime-group` 这类子路径），跳过只在 macOS 启用的行。 */
export function carrierPackages(patchText) {
  const names = new Set()
  const rows = patchText.split(/\r?\n/u)
  for (let index = 0; index < rows.length; index += 1) {
    const match = /^\s*(?:-\s+)?name:\s*['"]?(@[^/'"\s]+\/[^/'"\s]+)/u.exec(rows[index])
    if (match === null) continue
    // 同一行块里紧随其后的 disabled 只在非 darwin 时为真 → macOS 专属，Windows 包不需要它
    const block = rows.slice(index + 1, index + 3).join('\n')
    if (/disabled:\s*!!js\s+process\.platform\s*!==\s*'darwin'/u.test(block)) continue
    names.add(match[1])
  }
  return [...names]
}

/**
 * 新布局：核对上游内置的 Computer Use 默认完整开启。任何一条不成立都抛错 ——
 * 本发行把电脑操作当基础功能，上游哪天把它改成默认关闭或拆掉某一行，构建必须停下来让人决定。
 * @param {string} root - 上游仓根目录（新布局）。
 * @returns {string[]} 内置链挂载的包名（已与 CUA_CHAINS 核对一致）。
 */
export function assertBuiltinCuaDefaults(root) {
  const read = (rel) => {
    try { return readFileSync(join(root, ...rel.split('/')), 'utf8') } catch (error) {
      throw new Error(`cua-layout: 读不到 ${rel}（上游改了内置 Computer Use 的结构？）`, { cause: error })
    }
  }
  const templates = read(BUILTIN_DEFAULT_SOURCES.templates)
  if (!templates.includes(WEB_TEMPLATE)) throw new Error(`cua-layout: ${BUILTIN_DEFAULT_SOURCES.templates} 的 web 模板不再是 dsh-base + dsh-web-app，新 profile 不一定带内置 Computer Use`)
  const settings = read(BUILTIN_DEFAULT_SOURCES.settings)
  if (!settings.includes(ENABLED_BY_DEFAULT)) throw new Error(`cua-layout: ${BUILTIN_DEFAULT_SOURCES.settings} 里找不到 \`${ENABLED_BY_DEFAULT}\`，ui-cua 不再默认开启`)
  const manifest = JSON.parse(read(BUILTIN_DEFAULT_SOURCES.carrierManifest))
  const patches = manifest?.dsh?.bundle?.patch ?? []
  if (!patches.includes('./cua.patch.yml')) throw new Error(`cua-layout: dsh-web-app 的 dsh.bundle.patch 不再挂 ./cua.patch.yml（实际 ${JSON.stringify(patches)}）`)
  const declared = carrierPackages(read(BUILTIN_DEFAULT_SOURCES.carrierPatch)).sort()
  const expected = [...CUA_CHAINS['packages/computer-use'].runtime].sort()
  if (JSON.stringify(declared) !== JSON.stringify(expected)) {
    throw new Error(`cua-layout: cua.patch.yml 挂载的包变了：上游 ${declared.join(', ')}；本仓 ${expected.join(', ')}。按上游更新 CUA_CHAINS 并复核随包与验收`)
  }
  return declared
}

// 命令行：node cua-layout.mjs runtime <upstream-root> —— 每行一个包名，供 pwsh 流水线取用
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const [command, root] = process.argv.slice(2)
  if (command !== 'runtime' || root === undefined) {
    console.error('用法: node cua-layout.mjs runtime <upstream-root>')
    process.exitCode = 2
  } else {
    try {
      console.log(cuaChain(root).runtime.join('\n'))
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  }
}
