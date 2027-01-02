// ci/smoke-desktop-presets.mjs 与 ci/diag-desktop-rows.mjs 的单元测试（真实 Desktop Host 冒烟在 desktop job 里跑）。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP_BUNDLES, desktopSmokePresets, desktopVersion, ensureDesktopProfile, verifyTrace } from '../ci/smoke-desktop-presets.mjs'
import { exportInterception } from '../ci/diag-desktop-rows.mjs'

test('desktop smoke requests hidden modes and the original creator ID without changing picker rows', () => {
  const expected = ['standard', 'chat', 'ptc', 'minimal', 'cordis']
  const presets = [{ id: 'ptc', isDefault: true }, { id: 'chat' }, { id: 'minimal' }]
  const standard = { id: 'standard' }
  const unavailable = { standard, cordis: standard }
  const rows = desktopSmokePresets({ presets, unavailable }, expected)
  assert.deepEqual(rows, [...presets, standard, { id: 'cordis' }])
  assert.equal(presets.length, 3)
  assert.equal(unavailable.cordis.id, 'standard')
  const legacy = expected.map(id => ({ id }))
  assert.deepEqual(desktopSmokePresets({ presets: legacy }, expected), legacy)
  assert.deepEqual(desktopSmokePresets({ presets: legacy, unavailable }, expected), legacy)
})

test('desktop smoke rejects missing presets, wrong aliases and hidden public modes', () => {
  const presets = [{ id: 'ptc' }, { id: 'chat' }, { id: 'minimal' }]
  for (const [id, row] of [['standard', undefined],
    ['cordis', { id: 'minimal' }], ['skadi', { id: 'skadi' }], ['ptc', { id: 'ptc' }], ['chat', { id: 'chat' }]]) {
    const roster = { presets: presets.filter(p => p.id !== id), unavailable: { [id]: row } }
    assert.throws(() => desktopSmokePresets(roster, [id]), new RegExp(id))
  }
  assert.throws(() => desktopSmokePresets({ presets: [] }, []), /agentPresets/)
})

test('desktop smoke always requires minimal in the selectable roster', () => {
  const minimal = { id: 'minimal' }
  const presets = [{ id: 'ptc' }]
  const hidden = { presets, unavailable: { minimal } }
  assert.throws(() => desktopSmokePresets(hidden), /minimal/)
  for (const expected of [[], ['ptc'], ['ptc', 'minimal']]) {
    assert.throws(() => desktopSmokePresets(hidden, expected), /minimal/)
    assert.deepEqual(desktopSmokePresets({ presets: [...presets, minimal] }, expected), [...presets, minimal])
  }
})

test('ensureDesktopProfile 按桌面版 initProfile 的形状建 profiles/desktop，已有的不动', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-profile-'))
  try {
    const dir = ensureDesktopProfile(home)
    assert.equal(dir, join(home, 'profiles', 'desktop'))
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(manifest.name, 'dsh-profile-desktop')
    // 主进程 createPluginProfile：web 模板 + desktop-host，desktop-host 在最后一个 web 模板包之后
    assert.deepEqual(manifest.dsh.profile.bundles, DESKTOP_BUNDLES)
    assert.equal(DESKTOP_BUNDLES.at(-1), '@deepseek-ai/dsh-desktop-host')
    writeFileSync(join(dir, 'package.json'), '{"name":"mine"}\n')
    ensureDesktopProfile(home)
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), '{"name":"mine"}\n')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('desktop smoke checks the source version and fresh host diagnostics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-report-'))
  try {
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, '{}')
    assert.throws(() => desktopVersion(dir), /version/)
    writeFileSync(manifest, JSON.stringify({ version: '1.0.0-test' }))
    assert.equal(desktopVersion(dir).DSH_CLIENT_VERSION, '1.0.0-test')
    assert.deepEqual(desktopVersion(undefined), {})
    assert.throws(() => verifyTrace(dir), /exactly one/)
    const report = join(dir, 'desktop-startup-200-300.json')
    const trace = { writers: { created: 1 }, samples: [], mcpCalls: { recent: [] }, prompts: [] }
    writeFileSync(report, JSON.stringify({ ...trace, prompts: undefined }))
    assert.throws(() => verifyTrace(dir), /diagnostic/)
    writeFileSync(report, JSON.stringify(trace))
    verifyTrace(dir)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('exportInterception 只给 dsh-app-boot/lib/index.js 补导出', () => {
  const src = 'function installRuntimeInterception() {}\nexport { boot };\n'
  const patched = exportInterception('file:///D:/x/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js', src)
  assert.match(patched, /export \{ installRuntimeInterception as __diagInstallRuntimeInterception \};\n$/u)
  assert.equal(exportInterception('file:///x/node_modules/@deepseek-ai/dsh-app-boot/lib/worker/index.js', src), src)
  assert.equal(exportInterception('file:///x/node_modules/@deepseek-ai/dsh/lib/index.js', src), src)
})
