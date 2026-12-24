// audit-cua-source.mjs —— 构建前只读审计上游 CUA 源码。
//
// 用法: node portable/audit-cua-source.mjs --check --root <upstream-repo-root>
//
// **只读审计，不改上游任何源码。** 本仓不向上游 CUA 源码注入代码（dispatch 分发面、系统输入队列、
// `deliveryMode` schema/能力位/guidance、Windows 后台投递都不做）。
// 本脚本断言上游 CUA 源码没有这些注入的文件和标识，逐文件报告 pristine / injected：
// 干净返回 0；发现残留文件或标识符返回 1 并逐个列出——**不修、不回滚、不猜**，交给构建失败。
//
// Why：helper 在 CI 里由上游自己的步骤在这棵树上编（cua-helper.mjs build / 桌面打包），
// 二进制必须来自未被本地注入的上游源码。cua-helper / npm / portable / desktop 在构建前各跑一次。
//
// 不提供 `--digest`（native 整树摘要）：helper 使用上游 cua-helper.json（schemaVersion 1，
// buildKey = sha256(commit, sdk, rid)），其中没有摘要字段，源码身份由「同一提交 + 构建前审计」保证。
// 传 `--digest` 会明确报错，避免旧调用方静默拿不到值。
// 兼容：仍接受位置参数（旧调用方），推荐 `--check --root <dir>`。
//
// 布局：上游 51a46e154 起 CUA 包在 packages/computer-use/，更早在 packages/experimental/；
// 由 lib/cua-layout.mjs 按上游树的实际目录选一种，认不出就算污染（exit 1）。
import { existsSync, readFileSync, readdirSync } from 'node:fs'

import { join } from 'node:path'

import { resolveCuaGroup } from './lib/cua-layout.mjs'

const LABEL = 'audit-cua-source'

/**
 * 某个 CUA 分组目录下要审计的文件。
 * @param {string} group - 相对上游根的分组目录，如 `packages/computer-use`。
 */
function auditTargets(group) {
  const CUA = `${group}/cua/src`
  const WINDOWS = `${group}/cua-windows`
  const NATIVE = `${group}/cua-windows/native`
  return {
    /** 本地注入留下的整份文件：上游树里不该出现。 */
    forbiddenFiles: [
      `${CUA}/cua-dispatch.ts`,
      `${CUA}/cua-dispatch-guard.ts`,
      `${CUA}/system-input-queue.ts`,
    ],
    /**
     * 本地注入留下的标识符。每条都经过实测：在干净的 39163dd 上游树上命中数为 0，并在 da0d984（0.2.3-alpha.4）上复核
     * （`_skadi_temp/upstream-pristine`），所以任何一次命中都意味着这棵树被改过。
     */
    forbiddenMarkers: [
      {
        file: `${CUA}/index.ts`,
        markers: ['installCuaDispatch', 'systemInputQueue', 'deliveryModes'],
      },
      { file: `${CUA}/protocol.ts`, markers: ['deliveryMode'] },
      { file: `${CUA}/types.ts`, markers: ['deliveryModes'] },
      { file: `${CUA}/guidance.ts`, markers: ['deliveryMode'] },
      { file: `${WINDOWS}/src/index.ts`, markers: ['deliveryModes', 'BACKGROUND_UNAVAILABLE'] },
      { file: `${WINDOWS}/src/guidance.ts`, markers: ['deliveryMode'] },
      { file: `${NATIVE}/entry/Input.cs`, markers: ['ClickBackground', 'BACKGROUND_UNAVAILABLE'] },
      // Win32.cs 的 ChildWindowFromPointEx 不再是本地注入标识：上游 5f11c2a（0.2.3-alpha.4，
      // feat(cua-windows): add background mouse input）自己声明了同名 P/Invoke，继续拦截会误判干净树。
      { file: `${NATIVE}/entry/DesktopExecutor.cs`, markers: ['deliveryMode'] },
    ],
  }
}

/**
 * 只读审计：上游树是否仍是 pin 的原始形状。
 *
 * 不抛错，把结论交回调用方——CLI 需要决定退出码（干净 0 / 残留 1）。
 *
 * @param {string} root - 上游仓根目录。
 * @returns {{ group: string | undefined, report: string[], problems: string[] }} problems 为空才算干净；
 *   group 是认出的 CUA 分组目录，认不出时为 undefined，原因在 problems 里。
 */
export function checkUpstream(root) {
  const problems = []
  const report = []
  let group
  try {
    group = resolveCuaGroup(root)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { group: undefined, report: [`layout: ${message}`], problems: [message] }
  }
  const { forbiddenFiles, forbiddenMarkers } = auditTargets(group)
  for (const file of forbiddenFiles) {
    if (existsSync(join(root, file))) {
      problems.push(`${file}: 文件存在（本地注入残留，本应随回滚删除）`)
      report.push(`${file}: injected`)
    }
  }
  for (const item of forbiddenMarkers) {
    const path = join(root, item.file)
    if (!existsSync(path)) {
      problems.push(`${item.file}: 文件缺失（上游树不完整，可能是错的 checkout）`)
      report.push(`${item.file}: missing`)
      continue
    }
    const text = readFileSync(path, 'utf8')
    const hits = item.markers.filter((marker) => text.includes(marker))
    if (hits.length === 0) {
      report.push(`${item.file}: pristine`)
      continue
    }
    problems.push(`${item.file}: 含本地注入标识 ${hits.join(', ')}`)
    report.push(`${item.file}: injected (${hits.join(', ')})`)
  }
  return { group, report, problems }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const check = args.includes('--check')
  if (args.includes('--digest')) {
    throw new Error(`${LABEL}: --digest 已移除（helper 改用上游 cua-helper.json，见文件头）；请用 --check`)
  }
  // 位置参数与 `--root <dir>` 都接受：CI 里用 `--check --root .`，读起来比 `. --check` 清楚，
  // 也不会让「有没有裸调用」的 grep 把只读摘要误判成改源码。
  const rootFlag = args.indexOf('--root')
  const root = rootFlag >= 0
    ? args[rootFlag + 1]
    : args.find((value, index) => !value.startsWith('--') && args[index - 1] !== '--root')
  if (root === undefined || root.startsWith('--')) {
    throw new Error(`用法: node ${LABEL}.mjs --check --root <dir>`)
  }

  const { report, problems } = checkUpstream(root)
  for (const line of report) console.log(`${LABEL}: ${line}`)

  if (check) {
    if (problems.length > 0) {
      for (const problem of problems) console.error(`${LABEL}: 污染 — ${problem}`)
      console.error(`${LABEL}: 上游树不是 pin 的原始形状（${problems.length} 处残留）；--check 只读，不会替你修`)
      process.exit(1)
    }
    console.log(`${LABEL}: 干净 — 0 pending（上游 CUA 源码未被本地注入）`)
    process.exit(0)
  }

  // 裸调用：只报告，不写盘，也不改退出码（旧调用方若还在，至少能看到结论）。
  if (problems.length > 0) {
    console.error(`${LABEL}: ${problems.length} 处残留（用 --check 获取非零退出码）`)
  }
}
