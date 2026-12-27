// patch-desktop-runtime-patch 回归测试：三代锚点都要认、缺失或歧义要大声失败、幂等、旧 pin 没有 local-pack 时跳过。
// 运行: npm test（node --test "tests/*.test.mjs"）
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  LOCAL_PACK_EDIT,
  REBUILD_EDIT,
  RECORD_DRIVER,
  SKIP_ENV,
  patchDesktopRuntimePatch,
} from '../portable/patch-desktop-runtime-patch.mjs'

// 0.2.1 之前的形态：无条件重建。
const LEGACY_PACKAGE_TARGET = [
  'async function buildAndPack(invocation, buildEnv, buildPaths, packArguments) {',
  "  await execute(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)",
  '  // pack',
  '}',
  '',
].join('\n')

// 0.2.1 起的形态：unsigned 走本地 profile。
const CURRENT_PACKAGE_TARGET = [
  'async function buildAndPack(invocation, buildEnv, buildPaths, packArguments) {',
  "  await execute(invocation.unsigned ? ['run', 'build', '--profile', 'local'] : ['run', 'build:official'], buildEnv, REPOSITORY_ROOT)",
  '  // pack',
  '}',
  '',
].join('\n')

// 最新形态：两行调用把宿主辅助程序的跳过开关并入重建 env。
const HELPER_AWARE_PACKAGE_TARGET = [
  'async function buildAndPack(invocation, buildEnv, buildPaths, packArguments) {',
  "  // Desktop consumes target-specific helpers, not the build host's source helper.",
  "  await execute(invocation.unsigned ? ['run', 'build', '--profile', 'local'] : ['run', 'build:official'],",
  "    { ...buildEnv, DSH_SKIP_CUA_HELPER_BUILD: '1' }, REPOSITORY_ROOT)",
  '  // pack',
  '}',
  '',
].join('\n')

const PACKAGE_TARGET_SHAPES = [
  ['legacy', LEGACY_PACKAGE_TARGET],
  ['unsigned-aware', CURRENT_PACKAGE_TARGET],
  ['helper-aware', HELPER_AWARE_PACKAGE_TARGET],
]

const PACK_LOCAL_PACKAGES = [
  "  const environment = resolveClientBuildEnvironment(repositoryClientBuildEnvironment(root), 'local')",
  'readClientBuildRecord(root, environment)',
  '',
].join('\n')

function tree(packageTarget, options = {}) {
  const localPack = options.localPack !== false
  const root = mkdtempSync(join(tmpdir(), 'dsh-runtime-patch-'))
  const target = join(root, 'apps/desktop/scripts/package-target.ts')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, packageTarget)
  if (localPack) {
    const local = join(root, LOCAL_PACK_EDIT.file)
    mkdirSync(dirname(local), { recursive: true })
    writeFileSync(local, PACK_LOCAL_PACKAGES)
  }
  return {
    root,
    writeTarget: (text) => writeFileSync(target, text),
    target: () => readFileSync(target, 'utf8'),
    local: () => readFileSync(join(root, LOCAL_PACK_EDIT.file), 'utf8'),
    driver: () => readFileSync(join(root, RECORD_DRIVER), 'utf8'),
  }
}

test('rewrites the legacy unconditional rebuild into an opt-out that stays official', () => {
  const t = tree(LEGACY_PACKAGE_TARGET)
  try {
    const r = patchDesktopRuntimePatch(t.root)
    assert.equal(r.applied.length, 2)
    assert.equal(r.localPackSkipped, false)
    const out = t.target()
    // 顶层（两空格缩进）那行必须消失；四空格缩进的是被 if 包起来的那份，允许留下
    assert.doesNotMatch(out, /^ {2}await execute\(/m)
    const expected = ['  if (process.env.' + SKIP_ENV + " !== '1') {", "    await execute(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)", '  }', ''].join('\n')
    assert.ok(out.includes(expected), out)
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('rewrites the 0.2.1 unsigned-aware rebuild and pins the target back to official', () => {
  const t = tree(CURRENT_PACKAGE_TARGET)
  try {
    assert.equal(patchDesktopRuntimePatch(t.root).applied.length, 2)
    const out = t.target()
    assert.ok(!out.includes("['run', 'build', '--profile', 'local']"))
    assert.ok(out.includes("await execute(['run', 'build:official'], buildEnv, REPOSITORY_ROOT)"))
    assert.ok(out.includes('process.env.' + SKIP_ENV))
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('local packaging reads the profile from the environment instead of hardcoding local', () => {
  const t = tree(CURRENT_PACKAGE_TARGET)
  try {
    patchDesktopRuntimePatch(t.root)
    const out = t.local()
    assert.ok(!out.includes("), 'local')"))
    assert.ok(out.includes("process.env.DSH_BUILD_CLIENT_PROFILE ?? 'local'"))
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

function gateSnippet(patched) {
  const start = patched.indexOf('  if (process.env.' + SKIP_ENV)
  const end = patched.indexOf('\n  }\n', start) + '\n  }\n'.length
  assert.ok(start >= 0 && end > start, patched)
  return patched.slice(start, end)
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

async function runGate(snippet, env) {
  const calls = []
  const execute = (...args) => calls.push(args)
  await new AsyncFunction('process', 'execute', 'buildEnv', 'REPOSITORY_ROOT', snippet)(
    { env }, execute, { KEEP: '1' }, 'REPOSITORY_ROOT')
  return calls
}

test('rewrites the helper-aware two-line rebuild and keeps the helper skip switch when rebuilding', async () => {
  const t = tree(HELPER_AWARE_PACKAGE_TARGET)
  try {
    assert.equal(patchDesktopRuntimePatch(t.root).applied.length, 2)
    const out = t.target()
    assert.ok(!out.includes("['run', 'build', '--profile', 'local']"), out)
    assert.ok(!out.includes('invocation.unsigned'), out)
    assert.ok(out.includes("// Desktop consumes target-specific helpers, not the build host's source helper."), out)
    const snippet = gateSnippet(out)
    // 跳过内部重建：整段调用都不执行，与旧形态一致
    assert.deepEqual(await runGate(snippet, { [SKIP_ENV]: '1' }), [])
    // 需要重建：仍用 official，并原样保留上游的辅助程序跳过开关
    assert.deepEqual(await runGate(snippet, {}), [[
      ['run', 'build:official'],
      { KEEP: '1', DSH_SKIP_CUA_HELPER_BUILD: '1' },
      'REPOSITORY_ROOT',
    ]])
    // 非 '1' 的值不能关掉门禁
    assert.equal((await runGate(snippet, { [SKIP_ENV]: '0' })).length, 1)
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('skips the local packaging edit on an old pin that has no pack-local-packages.ts', () => {
  const t = tree(LEGACY_PACKAGE_TARGET, { localPack: false })
  try {
    const r = patchDesktopRuntimePatch(t.root)
    assert.equal(r.localPackSkipped, true)
    assert.equal(r.applied.length, 1)
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('writes the client build record driver and does not rewrite it', () => {
  const t = tree(CURRENT_PACKAGE_TARGET)
  try {
    assert.equal(patchDesktopRuntimePatch(t.root).driverWritten, true)
    assert.ok(t.driver().includes('writeClientBuildRecord'))
    assert.equal(patchDesktopRuntimePatch(t.root).driverWritten, false)
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('is idempotent for every known shape', () => {
  for (const [name, source] of PACKAGE_TARGET_SHAPES) {
    const t = tree(source)
    try {
      assert.equal(patchDesktopRuntimePatch(t.root).applied.length, 2, name)
      const once = t.target()
      assert.equal(patchDesktopRuntimePatch(t.root).applied.length, 0, name)
      assert.equal(t.target(), once, name)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  }
})

test('rejects duplicate anchors of any shape', () => {
  for (const [name, source] of PACKAGE_TARGET_SHAPES) {
    const t = tree(source + source)
    try {
      assert.throws(() => patchDesktopRuntimePatch(t.root), /expected exactly 1 occurrence of one known shape/, name)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  }
})

test('rejects mixed raw shapes', () => {
  for (let i = 0; i < PACKAGE_TARGET_SHAPES.length; i++) {
    for (let j = i + 1; j < PACKAGE_TARGET_SHAPES.length; j++) {
      const [leftName, left] = PACKAGE_TARGET_SHAPES[i]
      const [rightName, right] = PACKAGE_TARGET_SHAPES[j]
      const t = tree(left + right)
      try {
        assert.throws(() => patchDesktopRuntimePatch(t.root), /expected exactly 1 occurrence of one known shape/, leftName + ' + ' + rightName)
      } finally { rmSync(t.root, { recursive: true, force: true }) }
    }
  }
})

test('rejects an already patched tree that still carries a raw anchor', () => {
  for (const [name, source] of PACKAGE_TARGET_SHAPES) {
    const t = tree(source)
    try {
      patchDesktopRuntimePatch(t.root)
      const patched = t.target()
      for (const [rawName, raw] of PACKAGE_TARGET_SHAPES) {
        t.writeTarget(patched + '\n' + raw)
        assert.throws(() => patchDesktopRuntimePatch(t.root), /already contains the applied rebuild gate and raw rebuild anchor/, name + ' + ' + rawName)
      }
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  }
})

test('rejects duplicated or mixed applied gates', () => {
  const first = tree(CURRENT_PACKAGE_TARGET)
  const second = tree(HELPER_AWARE_PACKAGE_TARGET)
  try {
    patchDesktopRuntimePatch(first.root)
    patchDesktopRuntimePatch(second.root)
    const oldPatched = first.target()
    const newPatched = second.target()
    const t = tree(CURRENT_PACKAGE_TARGET)
    try {
      // 同一道门禁出现两次
      t.writeTarget(oldPatched + '\n' + oldPatched)
      assert.throws(() => patchDesktopRuntimePatch(t.root), /expected one applied rebuild gate or one raw anchor/)
      // 旧门禁与新版门禁并存
      t.writeTarget(oldPatched + '\n' + newPatched)
      assert.throws(() => patchDesktopRuntimePatch(t.root), /expected one applied rebuild gate or one raw anchor/)
    } finally { rmSync(t.root, { recursive: true, force: true }) }
  } finally {
    rmSync(first.root, { recursive: true, force: true })
    rmSync(second.root, { recursive: true, force: true })
  }
})

test('an unknown rebuild anchor fails loudly', () => {
  const broken = CURRENT_PACKAGE_TARGET.replace(
    "  await execute(invocation.unsigned ? ['run', 'build', '--profile', 'local'] : ['run', 'build:official'], buildEnv, REPOSITORY_ROOT)",
    "  await execute(['run', 'build'], buildEnv, REPOSITORY_ROOT)",
  )
  const t = tree(broken)
  try { assert.throws(() => patchDesktopRuntimePatch(t.root), /expected exactly 1 occurrence/) }
  finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('the anchor stays pointed at the internal rebuild step', () => {
  assert.equal(REBUILD_EDIT.file, 'apps/desktop/scripts/package-target.ts')
  assert.match(REBUILD_EDIT.name, /rebuild/)
  assert.ok(Array.isArray(REBUILD_EDIT.from))
  assert.equal(REBUILD_EDIT.from.length, 3)
  assert.equal(REBUILD_EDIT.to.length, REBUILD_EDIT.from.length)
  assert.ok(REBUILD_EDIT.to.every((to) => to.includes('process.env.' + SKIP_ENV)))
  assert.ok(REBUILD_EDIT.to[2].includes("DSH_SKIP_CUA_HELPER_BUILD: '1'"))
  assert.ok(REBUILD_EDIT.to[2].includes("['run', 'build:official']"))
})
