// portable/lib/cua-layout.mjs 的单元测试（node:test，零依赖）。
// 运行: node --test tests/cua-layout.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CUA_GROUPS, cuaChain, resolveCuaGroup } from '../portable/lib/cua-layout.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'portable', 'lib', 'cua-layout.mjs')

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

test('cuaChain：旧布局带 bundle 载体，新布局 bundle 已退役、由 dsh-web-app 挂载内置运行时组', (t) => {
  const legacy = cuaChain(tree(t, 'packages/experimental'))
  assert.equal(legacy.bundle, '@deepseek-ai/dsh-cua-bundle')
  assert.deepEqual(legacy.carrier, { name: '@deepseek-ai/dsh-cua-bundle', patch: 'cordis.patch.yml' })
  assert.ok(legacy.runtime.includes('@deepseek-ai/dsh-cua-bundle'))
  const builtin = cuaChain(tree(t, 'packages/computer-use'))
  assert.equal(builtin.bundle, null)
  assert.deepEqual(builtin.carrier, { name: '@deepseek-ai/dsh-web-app', patch: 'cua.patch.yml' })
  assert.ok(!builtin.runtime.includes('@deepseek-ai/dsh-cua-bundle'), '新布局不能再引用已退役的 bundle')
  for (const name of ['@deepseek-ai/dsh-computer-use', '@deepseek-ai/dsh-cua', '@deepseek-ai/dsh-cua-windows', '@deepseek-ai/dsh-cua-animations']) {
    assert.ok(builtin.runtime.includes(name), name)
  }
  builtin.runtime.push('x')
  assert.ok(!cuaChain(tree(t, 'packages/computer-use')).runtime.includes('x'), '返回副本，调用方改不到共享表')
})

test('CLI：runtime 每行一个包名；认不出布局时非零退出', (t) => {
  const out = execFileSync(process.execPath, [CLI, 'runtime', tree(t, 'packages/computer-use')], { encoding: 'utf8' })
  assert.deepEqual(out.trim().split(/\r?\n/u), cuaChain(tree(t, 'packages/computer-use')).runtime)
  assert.throws(() => execFileSync(process.execPath, [CLI, 'runtime', tree(t)], { stdio: 'pipe' }), (error) => error.status === 1)
  assert.throws(() => execFileSync(process.execPath, [CLI], { stdio: 'pipe' }), (error) => error.status === 2)
})
