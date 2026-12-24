/**
 * `portable/audit-cua-source.mjs` 的测试。
*
 * 这个脚本**不改上游源码**，只审计上游 CUA 源码里没有本地注入的文件和标识（`--check`）。
 * 脚本不提供 `--digest`（native 整树摘要），传它必须明确报错。
*
 * 覆盖：
 *   - 最小替身树（不依赖上游，总是运行）：两种布局的干净 / 污染 / 缺文件 / 认不出布局。
 *   - 真实固定上游上必须干净。`UI_LOCATE_UPSTREAM` 指向的 checkout 不存在时跳过并在输出里说明原因
 *     （不假绿）；CI 用 `UI_LOCATE_UPSTREAM=${{ github.workspace }}`。
 *   - 四类污染都要被指出来：多余文件、注入标识、文件缺失。
 *   - CLI 退出码：干净 0、污染 1；`--digest` 明确报错。
 *   - 布局：上游 51a46e154 起 CUA 在 packages/computer-use/，更早在 packages/experimental/；两种都要认，
 *     显式给了 UI_LOCATE_UPSTREAM 却认不出布局时必须失败，不能退化成「缺树=跳过」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveCuaGroup } from '../portable/lib/cua-layout.mjs'
import { checkUpstream } from '../portable/audit-cua-source.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const CLI = join(REPO, 'portable', 'audit-cua-source.mjs')
const UPSTREAM = process.env.UI_LOCATE_UPSTREAM ?? process.env.DSH_DESKTOP_SOURCE ?? join(REPO, 'upstream', 'deepseek-harness')

const GROUP = (() => {
  try {
    return resolveCuaGroup(UPSTREAM)
  } catch {
    // 认不出布局：下面的用例按「缺树」跳过；显式给了 UI_LOCATE_UPSTREAM 时由专门的用例失败
    return undefined
  }
})()
const CUA = `${GROUP}/cua`
const WINDOWS = `${GROUP}/cua-windows`
const haveUpstream = GROUP !== undefined && existsSync(join(UPSTREAM, CUA, 'src', 'index.ts')) && existsSync(join(UPSTREAM, WINDOWS, 'native', 'entry', 'Input.cs'))
const missingUpstream = `上游 checkout 不在：${UPSTREAM}（设 UI_LOCATE_UPSTREAM 指向固定上游再跑；缺树=跳过，不假绿）`

/**
 * 只把脚本会读的两棵子树 + 根 package.json 拷进临时镜像。
 * 全树没必要（上游几万文件），而脚本也只读这些。
 */
function mirror(t, group = GROUP) {
  const root = mkdtempSync(join(tmpdir(), 'cua-audit-'))
  mkdirSync(join(root, ...group.split('/')), { recursive: true })
  cpSync(join(UPSTREAM, CUA), join(root, group, 'cua'), { recursive: true })
  cpSync(join(UPSTREAM, WINDOWS, 'native'), join(root, group, 'cua-windows', 'native'), { recursive: true })
  cpSync(join(UPSTREAM, WINDOWS, 'src'), join(root, group, 'cua-windows', 'src'), { recursive: true })
  cpSync(join(UPSTREAM, 'package.json'), join(root, 'package.json'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function cli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
}

/** 本机受限沙箱会以 EPERM 拒绝 spawn 子进程；那不是脚本的问题，但也绝不能算通过。 */
const spawnBlocked = (() => {
  const probe = cli('--help')
  return probe.error?.code === 'EPERM'
})()

// ---- 最小替身树：只含审计会读的文件，不需要上游 checkout ----

const AUDITED = [
  'cua/src/index.ts', 'cua/src/protocol.ts', 'cua/src/types.ts', 'cua/src/guidance.ts',
  'cua-windows/src/index.ts', 'cua-windows/src/guidance.ts',
  'cua-windows/native/entry/Input.cs', 'cua-windows/native/entry/DesktopExecutor.cs',
]

function stub(t, group) {
  const root = mkdtempSync(join(tmpdir(), 'cua-audit-stub-'))
  for (const rel of AUDITED) {
    const path = join(root, group, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '// pristine\n')
  }
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

for (const group of ['packages/computer-use', 'packages/experimental']) {
  test(`替身树（${group}）：干净通过；注入标识、多余文件、缺文件逐个指出；只读`, (t) => {
    const root = stub(t, group)
    const clean = checkUpstream(root)
    assert.equal(clean.group, group)
    assert.deepEqual(clean.problems, [])
    assert.equal(clean.report.length, AUDITED.length)
    assert.deepEqual(checkUpstream(root), clean)

    writeFileSync(join(root, group, 'cua/src/protocol.ts'), '// deliveryMode\n')
    writeFileSync(join(root, group, 'cua/src/system-input-queue.ts'), '')
    rmSync(join(root, group, 'cua-windows/native/entry/Input.cs'))
    const { problems } = checkUpstream(root)
    assert.equal(problems.length, 3, problems.join('\n'))
    assert.match(problems.join('\n'), /system-input-queue\.ts: 文件存在/u)
    assert.match(problems.join('\n'), /protocol\.ts: 含本地注入标识 deliveryMode/u)
    assert.match(problems.join('\n'), /Input\.cs: 文件缺失/u)
    assert.equal(readFileSync(join(root, group, 'cua/src/protocol.ts'), 'utf8'), '// deliveryMode\n')
  })
}

test('替身树：认不出布局算污染，不算干净', (t) => {
  const root = stub(t, 'packages/elsewhere')
  const result = checkUpstream(root)
  assert.equal(result.group, undefined)
  assert.equal(result.problems.length, 1)
})

test('真实固定上游：--check 干净，8 个文件全 pristine', { skip: haveUpstream ? false : missingUpstream }, () => {
  const { group, report, problems } = checkUpstream(UPSTREAM)
  assert.equal(group, GROUP)
  assert.deepEqual(problems, [], 'pin 的上游不该有任何本地注入残留')
  assert.equal(report.length, 8)
  assert.ok(report.every((line) => line.endsWith(': pristine')), report.join('\n'))
})

test('显式给了 UI_LOCATE_UPSTREAM 的上游树必须认得出 CUA 布局（不许退化成跳过）', { skip: process.env.UI_LOCATE_UPSTREAM === undefined ? '未设 UI_LOCATE_UPSTREAM' : false }, () => {
  assert.ok(existsSync(join(UPSTREAM, 'package.json')), `UI_LOCATE_UPSTREAM 不是上游 checkout：${UPSTREAM}`)
  assert.doesNotThrow(() => resolveCuaGroup(UPSTREAM))
})

test('新旧两种布局各自审计干净；两种同时存在算污染', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  const other = GROUP === 'packages/computer-use' ? 'packages/experimental' : 'packages/computer-use'
  const moved = mirror(t, other)
  const result = checkUpstream(moved)
  assert.equal(result.group, other)
  assert.deepEqual(result.problems, [])
  assert.ok(result.report.every((line) => line.startsWith(`${other}/`)), result.report.join('\n'))
  mkdirSync(join(moved, ...GROUP.split('/'), 'cua-windows'), { recursive: true })
  const both = checkUpstream(moved)
  assert.equal(both.group, undefined)
  assert.equal(both.problems.length, 1)
  assert.match(both.problems[0], /同时有/u)
})

test('多余文件（本地注入的整份源码）会被指出', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  const root = mirror(t)
  writeFileSync(join(root, CUA, 'src', 'cua-dispatch.ts'), 'export const x = 1\n')
  const { problems } = checkUpstream(root)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /cua-dispatch\.ts: 文件存在/u)
})

test('注入标识会被指出（逐文件）', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  const root = mirror(t)
  const file = join(root, CUA, 'src', 'protocol.ts')
  writeFileSync(file, readFileSync(file, 'utf8') + "\n// deliveryMode\n")
  const { problems } = checkUpstream(root)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /protocol\.ts: 含本地注入标识 deliveryMode/u)
})

test('缺文件会被指出，而不是当成干净', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  const root = mirror(t)
  rmSync(join(root, WINDOWS, 'native', 'entry', 'Input.cs'))
  const { problems } = checkUpstream(root)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /Input\.cs: 文件缺失/u)
})

test('上游自带的 ChildWindowFromPointEx（5f11c2a 后台鼠标输入）不算本地注入', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  const root = mirror(t)
  const file = join(root, WINDOWS, 'native', 'entry', 'Win32.cs')
  writeFileSync(file, readFileSync(file, 'utf8') + '\n// [DllImport("user32.dll")] internal static extern nint ChildWindowFromPointEx(nint parent, Point point, uint flags);\n')
  assert.deepEqual(checkUpstream(root).problems, [])
})

test('审计是只读的：跑两次结果一致、不改任何字节', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  const root = mirror(t)
  const before = readFileSync(join(root, CUA, 'src', 'index.ts'), 'utf8')
  const first = checkUpstream(root)
  const second = checkUpstream(root)
  assert.deepEqual(second, first)
  assert.equal(readFileSync(join(root, CUA, 'src', 'index.ts'), 'utf8'), before)
})

test('CLI：干净树 --check exit 0，污染树 exit 1', { skip: haveUpstream ? false : missingUpstream }, (t) => {
  if (spawnBlocked) return t.skip('本机沙箱禁止 spawn 子进程（EPERM），CLI 退出码只能在 CI 上验证')

  const clean = cli(UPSTREAM, '--check')
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /干净 — 0 pending/u)

  const root = mirror(t)
  writeFileSync(join(root, CUA, 'src', 'system-input-queue.ts'), 'export const y = 2\n')
  const dirty = cli(root, '--check')
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /污染 — /u)
})

test('CLI：--digest 已移除，必须明确报错（旧调用方不能静默拿不到值）', (t) => {
  if (spawnBlocked) return t.skip('本机沙箱禁止 spawn 子进程（EPERM），CLI 退出码只能在 CI 上验证')
  const result = cli('--digest', '--root', REPO)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /--digest 已移除/u)
  assert.doesNotMatch(result.stdout, /cua-helper-native-source/u)
})
