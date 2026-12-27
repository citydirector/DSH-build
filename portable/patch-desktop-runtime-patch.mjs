// patch-desktop-runtime-patch.mjs <upstream-repo-root>
//
// 上游打包流程在内部会**再跑一次**构建。我们的 DSH-build 补丁 1/2（patch-native-code）
// 必须打在"已构建的 lib 上、且在运行时段打包成 tarball 之前"；内部重建会把补丁覆盖掉。
//
// 三处改动：
//   1. 给内部重建加显式开关 DSH_DESKTOP_SKIP_INTERNAL_BUILD=1（调用方自己构建 + 打补丁 + 打包）。
//      顺手把重建目标钉回 build:official：上游 0.2.1 起 unsigned 打包会改跑 `build --profile local`
//      （本地品牌），而我们的绿色包对外仍是 DeepSeek Harness，客户端 profile 必须是 official，
//      否则 build 记的构建记录与稍后打包校验的 profile 对不上。
//   2. 同一次改动把上游 unsigned 打包用的 apps/desktop/scripts/pack-local-packages.ts 里硬编码的
//      'local' 改成可配置 —— 该文件的 readClientBuildRecord 会拿 'local' 去比对构建记录，
//      与我们 official 的构建记录必然冲突。旧 pin（0.2.1-rc.2 之前）没有这个文件，跳过即可。
//   3. 把 desktop-files/refresh-client-build-record.ts 放进上游 scripts/：P1 会改动个别**客户端产物**
//      （如 packages/api/session-controller/lib/client.js），客户端构建记录需在其后重算，
//      否则上游 release:pack 的产物摘要校验会失败
//
// 第三种形态（上游把源码 helper 构建从宿主重建里拆出去之后）：打包脚本用两行调用传入
// { ...buildEnv, DSH_SKIP_CUA_HELPER_BUILD: '1' }。我们只替换 profile 并保留这个开关，
// 重建仍指向 official；跳过重建时整段调用都不执行。
//
// 用法: node portable/patch-desktop-runtime-patch.mjs <repo-root>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { applyEditsToFiles, countOccurrences } from './lib/apply-edits.mjs'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LABEL = 'patch-desktop-runtime-patch'
/** 环境变量：跳过打包流程内部的重建。 */
export const SKIP_ENV = 'DSH_DESKTOP_SKIP_INTERNAL_BUILD'
/** 客户端构建记录驱动的落点（上游 scripts/ 内，供 `node --import tsx/esm` 直接跑）。 */
export const RECORD_DRIVER = 'scripts/dsh-build-refresh-client-record.ts'

const REBUILD_GATE_HEADER = '  // DSH-build: the caller builds, patches the built lib files, then packages; a rebuild here would\n'
  + '  // overwrite those patches before the runtime tarballs are assembled. The rebuild always targets the\n'
  + '  // official client profile: our unsigned packages are still shipped as DeepSeek Harness.\n'
const OFFICIAL_REBUILD_CALL = "    await execute(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)\n"

function gateRebuild(call) {
  return REBUILD_GATE_HEADER + `  if (process.env.${SKIP_ENV} !== '1') {\n` + call + '  }\n'
}

/** 一处编辑：内部重建加开关，并把重建目标钉在 official profile。
 *  上游先后出现三种形态，from 与 to 按下标一一对应：
 *  - 旧形态（<= 0.2.1-rc.2）：无条件重建；
 *  - 0.2.1 起：unsigned 走本地 profile；
 *  - 新版：两行调用，额外给重建传入 DSH_SKIP_CUA_HELPER_BUILD 跳过宿主辅助程序构建。
 *  新版保留辅助程序跳过开关，只把 profile 钉回 official。
 *  这里不把 to 交给 apply-edits：三种形态各自落到不同的替换文本，由 selectRebuildEdit 先选出唯一一对。 */
export const REBUILD_EDIT = {
  name: 'packaging: allow skipping the internal rebuild so P1 survives into the runtime tarballs',
  file: 'apps/desktop/scripts/package-target.ts',
  from: [
    // 旧形态（<= 0.2.1-rc.2）
    "  await execute(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)\n",
    // 0.2.1 起：unsigned 走本地 profile
    "  await execute(invocation.unsigned ? ['run', 'build', '--profile', 'local'] : ['run', 'build:official'], buildEnv, REPOSITORY_ROOT)\n",
    // 新版：两行调用把辅助程序跳过开关并入 env
    "  await execute(invocation.unsigned ? ['run', 'build', '--profile', 'local'] : ['run', 'build:official'],\n"
      + "    { ...buildEnv, DSH_SKIP_CUA_HELPER_BUILD: '1' }, REPOSITORY_ROOT)\n",
  ],
  to: [
    gateRebuild(OFFICIAL_REBUILD_CALL),
    gateRebuild(OFFICIAL_REBUILD_CALL),
    gateRebuild("    await execute(['run', 'build:official'],\n"
      + "      { ...buildEnv, DSH_SKIP_CUA_HELPER_BUILD: '1' }, REPOSITORY_ROOT)\n"),
  ],
}

function anchorCounts(text) {
  return REBUILD_EDIT.from.map((from) => countOccurrences(text, from))
}

function anchorError(counts) {
  return new Error(`${LABEL}: ${REBUILD_EDIT.name}: expected exactly 1 occurrence of one known shape in ${REBUILD_EDIT.file}, found [${counts.join(', ')}]`)
}

/** 选出本次要应用的 from/to；已经干净地打过补丁时返回 undefined。
 *  原始锚点重复、多种形态并存、或门禁与残留锚点同时出现都拒绝，避免只打半补丁。 */
function selectRebuildEdit(text) {
  // 旧两种形态共用同一段替换文本，按去重后的文本计数，避免把同一道门禁数两次。
  const appliedTexts = [...new Set(REBUILD_EDIT.to)]
  const applied = appliedTexts.map((to) => countOccurrences(text, to))
  const appliedTotal = applied.reduce((sum, count) => sum + count, 0)
  if (appliedTotal > 0) {
    const kinds = applied.filter((count) => count > 0).length
    if (kinds !== 1 || appliedTotal !== 1) {
      throw new Error(`${LABEL}: ${REBUILD_EDIT.name}: expected one applied rebuild gate or one raw anchor in ${REBUILD_EDIT.file}, found applied [${applied.join(', ')}]`)
    }
    // 旧形态的门禁输出里仍含两空格缩进的原始调用文本，先移除已应用门禁再检查残留锚点。
    const rest = text.split(appliedTexts[applied.indexOf(1)]).join('')
    const counts = anchorCounts(rest)
    if (counts.reduce((sum, count) => sum + count, 0) === 0) return undefined
    throw new Error(`${LABEL}: ${REBUILD_EDIT.name}: already contains the applied rebuild gate and raw rebuild anchor(s) in ${REBUILD_EDIT.file}, found [${counts.join(', ')}]`)
  }
  const counts = anchorCounts(text)
  const hits = counts.map((count, index) => (count === 1 ? index : -1)).filter((index) => index >= 0)
  if (hits.length !== 1 || counts.some((count) => count > 1)) throw anchorError(counts)
  const index = hits[0]
  return { name: REBUILD_EDIT.name, file: REBUILD_EDIT.file, from: REBUILD_EDIT.from[index], to: REBUILD_EDIT.to[index] }
}

/** 一处编辑：unsigned 打包校验的 profile 改由环境变量决定（0.2.1 起才有这个文件）。 */
export const LOCAL_PACK_EDIT = {
  name: 'local packaging: read the client build profile from the environment instead of hardcoding local',
  file: 'apps/desktop/scripts/pack-local-packages.ts',
  from: "  const environment = resolveClientBuildEnvironment(repositoryClientBuildEnvironment(root), 'local')\n",
  to: '  // DSH-build: our unsigned packages keep the official client profile, so this step must verify the\n'
    + '  // profile the build actually recorded rather than a hardcoded local build.\n'
    + `  const environment = resolveClientBuildEnvironment(repositoryClientBuildEnvironment(root), process.env.DSH_BUILD_CLIENT_PROFILE ?? 'local')\n`,
}

/**
 * 应用编辑并放置客户端记录驱动（幂等）。
 * @param {string} root - upstream 仓库根目录。
 * @returns {{ applied: string[], driverWritten: boolean, localPackSkipped: boolean }}
 */
export function patchDesktopRuntimePatch(root) {
  const rebuildEdit = selectRebuildEdit(readFileSync(join(root, REBUILD_EDIT.file), 'utf8'))
  const applied = rebuildEdit === undefined ? [] : [...applyEditsToFiles(root, [rebuildEdit], LABEL).applied]
  // 旧 pin 没有 pack-local-packages.ts：那代上游的 unsigned 打包直接走 release:pack，不需要这一步。
  const hasLocalPack = existsSync(join(root, LOCAL_PACK_EDIT.file))
  if (hasLocalPack) applied.push(...applyEditsToFiles(root, [LOCAL_PACK_EDIT], LABEL).applied)
  const source = join(HERE, 'desktop-files', 'refresh-client-build-record.ts')
  const target = join(root, RECORD_DRIVER)
  const body = readFileSync(source, 'utf8')
  const driverWritten = !existsSync(target) || readFileSync(target, 'utf8') !== body
  if (driverWritten) {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
  return { applied, driverWritten, localPackSkipped: !hasLocalPack }
}

if (import.meta.main) {
  const root = process.argv[2]
  if (root === undefined) { console.error('用法: node portable/patch-desktop-runtime-patch.mjs <repo-root>'); process.exit(2) }
  try {
    const { applied, driverWritten, localPackSkipped } = patchDesktopRuntimePatch(root)
    console.log('patch-desktop-runtime-patch: rebuild-gate=' + (applied.length > 0 ? 'applied(' + applied.length + ')' : 'already')
      + ' record-driver=' + (driverWritten ? 'written' : 'unchanged')
      + (localPackSkipped ? ' local-pack=absent(旧 pin，跳过)' : ''))
  } catch (error) { console.error(String(error instanceof Error ? error.message : error)); process.exit(1) }
}
