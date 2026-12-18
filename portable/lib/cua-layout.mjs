// cua-layout.mjs —— 上游 CUA 包所在的分组目录。
//
// 用法: import { resolveCuaGroup } from './lib/cua-layout.mjs'
//
// Why：上游 51a46e154（feat(cua): move cua from experimental to builtin list，#10309）把 cua、cua-windows
// 等包从 packages/experimental/ 移到了 packages/computer-use/。dev 通道跟随上游 master（新布局），而
// upstream.pin（main 的 4b399c3、dev 的 bb6cdc3）早于这次搬迁（旧布局），所以两种布局都要认。
// 以 `<分组>/cua-windows` 目录为准：恰好一处存在才算认出；一处都没有（上游又搬了，或根本不是上游
// checkout）或两处都有（树被拼坏了）都大声失败，不猜。
import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'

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
