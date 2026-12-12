// ci/smoke-desktop-presets.mjs 与 ci/diag-desktop-rows.mjs 的单元测试（真实 Desktop Host 冒烟在 desktop job 里跑）。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP_BUNDLES, ensureDesktopProfile } from '../ci/smoke-desktop-presets.mjs'
import { exportInterception } from '../ci/diag-desktop-rows.mjs'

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

test('exportInterception 只给 dsh-app-boot/lib/index.js 补导出', () => {
  const src = 'function installRuntimeInterception() {}\nexport { boot };\n'
  const patched = exportInterception('file:///D:/x/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js', src)
  assert.match(patched, /export \{ installRuntimeInterception as __diagInstallRuntimeInterception \};\n$/u)
  assert.equal(exportInterception('file:///x/node_modules/@deepseek-ai/dsh-app-boot/lib/worker/index.js', src), src)
  assert.equal(exportInterception('file:///x/node_modules/@deepseek-ai/dsh/lib/index.js', src), src)
})
