// portable/lib/cua-layout.mjs 的单元测试（node:test，零依赖）。
// 运行: node --test tests/cua-layout.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { CUA_GROUPS, resolveCuaGroup } from '../portable/lib/cua-layout.mjs'

function tree(t, ...groups) {
  const root = mkdtempSync(join(tmpdir(), 'cua-layout-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const group of groups) mkdirSync(join(root, ...group.split('/'), 'cua-windows'), { recursive: true })
  return root
}

test('新布局 packages/computer-use 与旧布局 packages/experimental 都认得出', (t) => {
  assert.equal(resolveCuaGroup(tree(t, 'packages/computer-use')), 'packages/computer-use')
  assert.equal(resolveCuaGroup(tree(t, 'packages/experimental')), 'packages/experimental')
  assert.deepEqual(CUA_GROUPS, ['packages/computer-use', 'packages/experimental'])
})

test('两处都没有 → 大声失败', (t) => {
  const root = tree(t)
  mkdirSync(join(root, 'packages', 'computer-use', 'cua'), { recursive: true })
  assert.throws(() => resolveCuaGroup(root), /找不到 CUA 包/u)
})

test('两处都有 → 大声失败，不挑一份', (t) => {
  assert.throws(() => resolveCuaGroup(tree(t, 'packages/computer-use', 'packages/experimental')), /同时有/u)
})

test('同名的普通文件不算目录', (t) => {
  const root = tree(t, 'packages/experimental')
  mkdirSync(join(root, 'packages', 'computer-use'), { recursive: true })
  writeFileSync(join(root, 'packages', 'computer-use', 'cua-windows'), '')
  assert.equal(resolveCuaGroup(root), 'packages/experimental')
})
