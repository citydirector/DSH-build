// 便携版 CUA 动画器（portable/cua-animator.mjs）。node:test，零依赖。
// 设置 UI_LOCATE_UPSTREAM 指向上游 checkout 时，另外确认上游 build-cua-animator.ts 仍能被 Node 直接 import、仍导出 buildCuaAnimator。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ANIMATIONS_NAME, BUNDLE_NAME, UPSTREAM_BUILDER, UPSTREAM_EXPORT,
  animationsPackage, animatorExecutable, buildAnimator, checkAnimatorBinary, parseTarget, peArchitecture, verifyApp,
} from '../portable/cua-animator.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 最小 PE：MZ + e_lfanew → 'PE\0\0' + 机器类型。 */
function fakePe(machine = 0x8664) {
  const bytes = Buffer.alloc(128)
  bytes.writeUInt16LE(0x5a4d, 0)
  bytes.writeUInt32LE(64, 0x3c)
  bytes.writeUInt32LE(0x4550, 64)
  bytes.writeUInt16LE(machine, 68)
  return bytes
}

/** 写一份「上游 build.mjs 产出」：exe + { platform, sha256 } 记录。 */
function writeBuilt(packageRoot, { bytes = fakePe(), record } = {}) {
  const directory = join(packageRoot, 'native', 'bin', 'win32-x64')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'dsh-cua-animator.exe'), bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (record !== null) writeFileSync(join(directory, 'dsh-cua-animator.json'), JSON.stringify(record ?? { platform: 'win32-x64', sha256 }) + '\n')
}

/** 临时 app 目录：可选装上动画插件包、可选让 bundle 依赖它。 */
function makeApp({ animations = true, bundleDepends = true, carrier = BUNDLE_NAME } = {}) {
  const app = mkdtempSync(join(tmpdir(), 'dsh-cua-animator-'))
  if (animations) {
    mkdirSync(animationsPackage(app), { recursive: true })
    writeFileSync(join(animationsPackage(app), 'package.json'), JSON.stringify({ name: ANIMATIONS_NAME }))
  }
  const bundle = join(app, 'node_modules', ...carrier.split('/'))
  mkdirSync(bundle, { recursive: true })
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name: carrier, dependencies: bundleDepends ? { [ANIMATIONS_NAME]: '0.3.0' } : {} }))
  return app
}

test('目标解析与插件运行时路径（与上游 animatorExecutable 同形）', () => {
  assert.deepEqual(parseTarget('win32-x64'), { platform: 'win32', arch: 'x64' })
  assert.deepEqual(parseTarget('darwin-arm64'), { platform: 'darwin', arch: 'arm64' })
  assert.throws(() => parseTarget('linux-x64'), /不支持/u)
  assert.equal(animatorExecutable(join('p'), 'win32-x64'), join('p', 'native', 'bin', 'win32-x64', 'dsh-cua-animator.exe'))
  assert.equal(animatorExecutable(join('p'), 'darwin-arm64'), join('p', 'native', 'bin', 'darwin-arm64', 'dsh-cua-animator'))
})

test('PE 架构识别', () => {
  assert.equal(peArchitecture(fakePe(0x8664)), 'x64')
  assert.equal(peArchitecture(fakePe(0xaa64)), 'arm64')
  assert.equal(peArchitecture(Buffer.from('MZ not a pe')), null)
  assert.equal(peArchitecture(Buffer.alloc(128)), null)
})

test('checkAnimatorBinary：合格 / 缺 exe / 缺记录 / 记录不符 / 架构不符', () => {
  const app = makeApp()
  const root = animationsPackage(app)
  try {
    assert.match(checkAnimatorBinary(root).detail, /缺 .*dsh-cua-animator\.exe/u)
    writeBuilt(root)
    const ok = checkAnimatorBinary(root)
    assert.equal(ok.ok, true)
    assert.equal(ok.sha256, createHash('sha256').update(fakePe()).digest('hex'))
    writeBuilt(root, { record: null })
    rmSync(join(root, 'native/bin/win32-x64/dsh-cua-animator.json'))
    assert.match(checkAnimatorBinary(root).detail, /dsh-cua-animator\.json/u)
    writeBuilt(root, { record: { platform: 'win32-x64', sha256: '0'.repeat(64) } })
    assert.match(checkAnimatorBinary(root).detail, /不符/u)
    writeBuilt(root, { record: { platform: 'win32-arm64', sha256: createHash('sha256').update(fakePe()).digest('hex') } })
    assert.equal(checkAnimatorBinary(root).ok, false)
    writeBuilt(root, { bytes: fakePe(0xaa64) })
    assert.match(checkAnimatorBinary(root).detail, /PE 架构是 arm64/u)
  } finally { rmSync(app, { recursive: true, force: true }) }
})

test('verifyApp：插件在就必须有动画器；bundle 依赖插件而插件缺席也失败；都没有则不要求', () => {
  const none = makeApp({ animations: false, bundleDepends: false })
  const orphan = makeApp({ animations: false, bundleDepends: true })
  const present = makeApp()
  try {
    assert.deepEqual(verifyApp(none), { required: false })
    assert.equal(verifyApp(orphan).result.ok, false)
    assert.equal(verifyApp(present).result.ok, false)
    writeBuilt(animationsPackage(present))
    assert.equal(verifyApp(present).result.ok, true)
  } finally { for (const app of [none, orphan, present]) rmSync(app, { recursive: true, force: true }) }
})

test('verifyApp：新布局由 dsh-web-app 挂载动画插件，插件缺席同样失败并点名 web-app', () => {
  const none = makeApp({ animations: false, bundleDepends: false, carrier: '@deepseek-ai/dsh-web-app' })
  const orphan = makeApp({ animations: false, bundleDepends: true, carrier: '@deepseek-ai/dsh-web-app' })
  try {
    assert.deepEqual(verifyApp(none), { required: false })
    const result = verifyApp(orphan)
    assert.equal(result.result.ok, false)
    assert.match(result.result.detail, /dsh-web-app 依赖/u)
  } finally { for (const app of [none, orphan]) rmSync(app, { recursive: true, force: true }) }
})

/** 上游 checkout 的替身：只需要 build-cua-animator.ts 文件在（真正的模块由 load 注入）。 */
function makeUpstream() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cua-animator-up-'))
  mkdirSync(join(root, dirname(UPSTREAM_BUILDER)), { recursive: true })
  writeFileSync(join(root, UPSTREAM_BUILDER), '// stub\n')
  return root
}

test('buildAnimator：以 app 为运行时根调用上游 buildCuaAnimator，并独立复核', async () => {
  const app = makeApp()
  const root = makeUpstream()
  try {
    const calls = []
    const load = async path => {
      assert.equal(path, resolve(root, UPSTREAM_BUILDER))
      return { [UPSTREAM_EXPORT]: (runtimeRoot, target) => { calls.push([runtimeRoot, target]); writeBuilt(join(runtimeRoot, 'node_modules', ...ANIMATIONS_NAME.split('/'))) } }
    }
    const result = await buildAnimator({ root, app, load })
    assert.equal(result.built, true)
    assert.deepEqual(calls, [[resolve(app), { platform: 'win32', arch: 'x64' }]])
    assert.ok(existsSync(result.exe))
  } finally { for (const dir of [app, root]) rmSync(dir, { recursive: true, force: true }) }
})

test('buildAnimator：上游文件 / 导出没了、上游静默没产出、产出架构不对 → 大声失败', async () => {
  const app = makeApp()
  const root = makeUpstream()
  const bare = mkdtempSync(join(tmpdir(), 'dsh-cua-animator-bare-'))
  try {
    await assert.rejects(buildAnimator({ root: bare, app, load: async () => ({}) }), /上游没有/u)
    await assert.rejects(buildAnimator({ root, app, load: async () => ({}) }), /不再导出/u)
    await assert.rejects(buildAnimator({ root, app, load: async () => ({ [UPSTREAM_EXPORT]: () => {} }) }), /复核失败/u)
    const arm = async () => ({ [UPSTREAM_EXPORT]: runtimeRoot => writeBuilt(join(runtimeRoot, 'node_modules', ...ANIMATIONS_NAME.split('/')), { bytes: fakePe(0xaa64) }) })
    await assert.rejects(buildAnimator({ root, app, load: arm }), /PE 架构/u)
  } finally { for (const dir of [app, root, bare]) rmSync(dir, { recursive: true, force: true }) }
})

test('buildAnimator：插件不在运行时树里 → 跳过；但 bundle 依赖它时失败', async () => {
  const none = makeApp({ animations: false, bundleDepends: false })
  const orphan = makeApp({ animations: false, bundleDepends: true })
  try {
    const skipped = await buildAnimator({ root: none, app: none, load: async () => assert.fail('不该 import') })
    assert.equal(skipped.built, false)
    await assert.rejects(buildAnimator({ root: orphan, app: orphan, load: async () => assert.fail('不该 import') }), /不存在/u)
  } finally { for (const app of [none, orphan]) rmSync(app, { recursive: true, force: true }) }
})

test('便携版 CI 接线：装 .NET 10、assemble 里构建、assert/finalize 里复核、zip 里确认', () => {
  const workflow = readFileSync(join(REPO, '.github/workflows/build-harness.yml'), 'utf8')
  const portable = workflow.slice(workflow.indexOf('\n  portable:'), workflow.indexOf('\n  desktop:'))
  assert.match(portable, /setup-dotnet@v\d+[\s\S]*?dotnet-version: "10\.0\.x"/u)
  assert.ok(portable.indexOf('setup-dotnet') < portable.indexOf('Assemble portable runtime'))
  const assemble = readFileSync(join(REPO, 'ci/portable/assemble-runtime.ps1'), 'utf8')
  assert.match(assemble, /cua-animator\.mjs'?,? *'build'/u)
  assert.match(readFileSync(join(REPO, 'ci/portable/assert-shipped.ps1'), 'utf8'), /cua-animator\.mjs'?,? *'verify'/u)
  const finalize = readFileSync(join(REPO, 'ci/portable/finalize.ps1'), 'utf8')
  assert.match(finalize, /cua-animator\.mjs'?,? *'verify'/u)
  assert.match(finalize, /dsh-cua-animator\.exe/u)
})

const upstream = process.env.UI_LOCATE_UPSTREAM
test('上游 build-cua-animator.ts 仍可被 Node 直接 import 并导出 buildCuaAnimator', { skip: !upstream || !existsSync(join(upstream ?? '', UPSTREAM_BUILDER)) }, async () => {
  const module = await import(pathToFileURL(join(upstream, UPSTREAM_BUILDER)).href)
  assert.equal(typeof module[UPSTREAM_EXPORT], 'function')
})
