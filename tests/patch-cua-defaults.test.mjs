// portable/patch-cua-defaults.mjs 的单元测试（node:test，零依赖，独立 fixture）。
// 运行: node tests/patch-cua-defaults.test.mjs
//
// 测的是「默认启用落在真正的 profile 创建入口上」：web 模板（desktop 复用）、无模板名的
// DEFAULT_PROFILE_BUNDLES、以及上游自己那份断言。缺一处就会留下「desktop 启用、CLI 不启用」
// 的裂缝，所以三条一起测；锚点缺失必须抛错而不是静默跳过。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { DEFAULT_EDITS, cuaDefaultsApplied, main, patchCuaDefaults } from '../portable/patch-cua-defaults.mjs'
import { CUA_CHAINS, carrierPackages } from '../portable/lib/cua-layout.mjs'

const BUNDLES = 'packages/util/official-bundles/src/bundles.ts'
const SPEC = 'packages/util/official-bundles/tests/official-bundles.spec.ts'
const CUA_BUNDLE = '@deepseek-ai/dsh-cua-bundle'

const BUNDLES_SOURCE = `export const PROFILE_TEMPLATES: Record<string, ProfileTemplate> = {
  acp: {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'],
  },
  web: {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
  },
}

export const DEFAULT_PROFILE_BUNDLES: readonly string[] = ['@deepseek-ai/dsh-base']
`

const SPEC_SOURCE = `  expect(PROFILE_TEMPLATES).toEqual({
      acp: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] },
      web: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] },
  })
`

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'cua-defaults-'))
  mkdirSync(join(root, 'packages/experimental/cua-windows'), { recursive: true })
  mkdirSync(join(root, dirname(BUNDLES)), { recursive: true })
  mkdirSync(join(root, dirname(SPEC)), { recursive: true })
  writeFileSync(join(root, BUNDLES), BUNDLES_SOURCE)
  writeFileSync(join(root, SPEC), SPEC_SOURCE)
  return root
}

test('三条锚点一起命中：web 模板、DEFAULT_PROFILE_BUNDLES、上游断言', () => {
  const root = workspace()
  try {
    const { applied } = patchCuaDefaults(root)
    assert.deepEqual(applied.sort(), DEFAULT_EDITS.map((edit) => edit.name).sort())

    const bundles = readFileSync(join(root, BUNDLES), 'utf8')
    assert.match(bundles, new RegExp(`web: \\{\\s+bundles: \\['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '${CUA_BUNDLE}'\\],`, 'u'))
    assert.match(bundles, new RegExp(`DEFAULT_PROFILE_BUNDLES[^=]*= \\['@deepseek-ai/dsh-base', '${CUA_BUNDLE}'\\]`, 'u'))
    // acp 模板不该被动：默认启用只针对 web/desktop 这条线
    assert.match(bundles, /acp: \{\n {4}bundles: \['@deepseek-ai\/dsh-base', '@deepseek-ai\/dsh-acp-app'\],/u)

    const spec = readFileSync(join(root, SPEC), 'utf8')
    assert.match(spec, new RegExp(`web: \\{ bundles: \\['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '${CUA_BUNDLE}'\\] \\}`, 'u'))
    assert.equal(cuaDefaultsApplied(root), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('幂等：第二次跑不再改动，文本完全一致', () => {
  const root = workspace()
  try {
    patchCuaDefaults(root)
    const first = readFileSync(join(root, BUNDLES), 'utf8')
    const second = patchCuaDefaults(root)
    assert.deepEqual(second.applied, [])
    assert.equal(readFileSync(join(root, BUNDLES), 'utf8'), first)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('缺锚点：web 模板被上游改写成别的形状 → 抛错，不静默跳过', () => {
  const root = workspace()
  try {
    writeFileSync(join(root, BUNDLES), BUNDLES_SOURCE.replace("  web: {\n    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],\n  },", "  web: { bundles: ['@deepseek-ai/dsh-base'] },"))
    assert.throws(() => patchCuaDefaults(root), /expected exactly 1 occurrence/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('缺锚点：上游断言里的 web 期望被改写 → 抛错（源码与断言必须同步）', () => {
  const root = workspace()
  try {
    writeFileSync(join(root, SPEC), SPEC_SOURCE.replace(
      "      web: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] },",
      "      web: { bundles: ['@deepseek-ai/dsh-base'] },",
    ))
    assert.throws(() => patchCuaDefaults(root), /expected exactly 1 occurrence/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('锚点出现多次 → 抛错（上游复制了模板定义）', () => {
  const root = workspace()
  try {
    writeFileSync(join(root, BUNDLES), BUNDLES_SOURCE + BUNDLES_SOURCE)
    assert.throws(() => patchCuaDefaults(root), /expected exactly 1 occurrence/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cuaDefaultsApplied：未打补丁时报 false（构建前哨不能自己骗自己）', () => {
  const root = workspace()
  try {
    assert.equal(cuaDefaultsApplied(root), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 新布局（上游 51a46e154 起）：bundle 退役，Computer Use 内置，默认值由上游给出 ----

/** 照上游 9e7a095 的 packages/bundle/web-app/cua.patch.yml。 */
const CUA_PATCH = [
  '- insert:',
  '    - id: ui-cua',
  "      name: '@deepseek-ai/dsh-cua'",
  "      disabled: !!js \"process.platform !== 'darwin' && process.platform !== 'win32'\"",
  '    - id: cua-runtime',
  "      name: '@deepseek-ai/dsh-cua/runtime-group'",
  '      group: true',
  '      config:',
  '        - id: cua-provider-registry',
  "          name: '@deepseek-ai/dsh-computer-use'",
  '          inject: [cuaEnabled]',
  '        - id: cua-macos',
  "          name: '@deepseek-ai/dsh-cua-macos'",
  '          inject: [cuaEnabled]',
  "          disabled: !!js process.platform !== 'darwin'",
  '        - id: cua-windows',
  "          name: '@deepseek-ai/dsh-cua-windows'",
  '          inject: [cuaEnabled]',
  "          disabled: !!js process.platform !== 'win32'",
  '        - id: frame-forwarding',
  "          name: '@deepseek-ai/dsh-frame-forwarding'",
  '          inject: [cuaEnabled]',
  '        - id: app-cast',
  "          name: '@deepseek-ai/dsh-app-cast'",
  '          inject: [cuaEnabled]',
  '        - id: cua-animations',
  "          name: '@deepseek-ai/dsh-cua-animations'",
  '          inject: [cuaEnabled]',
  '',
].join('\n')
const SETTINGS = 'packages/computer-use/cua/src/index.ts'
const SETTINGS_SOURCE = 'export const Config = Schema.object({\n  enabled: Schema.boolean().default(true).volatile(),\n})\n'
const WEB_APP = 'packages/bundle/web-app'

function builtinWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'cua-builtin-'))
  mkdirSync(join(root, 'packages/computer-use/cua-windows'), { recursive: true })
  for (const rel of [BUNDLES, SETTINGS, `${WEB_APP}/package.json`]) mkdirSync(join(root, dirname(rel)), { recursive: true })
  writeFileSync(join(root, BUNDLES), BUNDLES_SOURCE)
  writeFileSync(join(root, SETTINGS), SETTINGS_SOURCE)
  writeFileSync(join(root, WEB_APP, 'cua.patch.yml'), CUA_PATCH)
  writeFileSync(join(root, WEB_APP, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app', dsh: { bundle: { patch: ['./cordis.patch.yml', './cua.patch.yml'] } } }))
  return root
}

test('新布局：上游默认完整开启 → 不改任何源码，返回已核对的内置包', () => {
  const root = builtinWorkspace()
  try {
    const result = patchCuaDefaults(root)
    assert.deepEqual(result.applied, [])
    assert.deepEqual(result.builtin, [...CUA_CHAINS['packages/computer-use'].runtime].sort())
    assert.equal(readFileSync(join(root, BUNDLES), 'utf8'), BUNDLES_SOURCE, '不能再往模板里写已退役的 bundle')
    assert.equal(cuaDefaultsApplied(root), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('新布局：ui-cua 改成默认关闭 → 抛错', () => {
  const root = builtinWorkspace()
  try {
    writeFileSync(join(root, SETTINGS), SETTINGS_SOURCE.replace('default(true)', 'default(false)'))
    assert.throws(() => patchCuaDefaults(root), /不再默认开启/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('新布局：cua.patch.yml 少挂一行（功能不完整）→ 抛错并列出差异', () => {
  const root = builtinWorkspace()
  try {
    writeFileSync(join(root, WEB_APP, 'cua.patch.yml'), CUA_PATCH.replace("        - id: app-cast\n          name: '@deepseek-ai/dsh-app-cast'\n          inject: [cuaEnabled]\n", ''))
    assert.throws(() => patchCuaDefaults(root), /挂载的包变了/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('新布局：web-app 不再挂 cua.patch.yml、或 web 模板不带 web-app → 抛错', () => {
  const root = builtinWorkspace()
  try {
    writeFileSync(join(root, WEB_APP, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app', dsh: { bundle: { patch: ['./cordis.patch.yml'] } } }))
    assert.throws(() => patchCuaDefaults(root), /dsh\.bundle\.patch/u)
    writeFileSync(join(root, WEB_APP, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app', dsh: { bundle: { patch: ['./cua.patch.yml'] } } }))
    writeFileSync(join(root, BUNDLES), BUNDLES_SOURCE.replace(", '@deepseek-ai/dsh-web-app'],", '],'))
    assert.throws(() => patchCuaDefaults(root), /web 模板/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('关闭开关：旧布局跳过源码编辑；内置布局仍然核对', () => {
  const legacy = workspace()
  const builtin = builtinWorkspace()
  try {
    const env = { DSH_SKIP_CUA_DEFAULTS: '1' }
    assert.equal(main([legacy], env), 0)
    assert.equal(readFileSync(join(legacy, BUNDLES), 'utf8'), BUNDLES_SOURCE)
    writeFileSync(join(builtin, SETTINGS), SETTINGS_SOURCE.replace('default(true)', 'default(false)'))
    assert.throws(() => main([builtin], env), /不再默认开启/u)
  } finally {
    rmSync(legacy, { recursive: true, force: true })
    rmSync(builtin, { recursive: true, force: true })
  }
})

test('carrierPackages：去掉子路径、跳过 macOS 专属行、保留 Windows 行', () => {
  const names = carrierPackages(CUA_PATCH)
  assert.ok(names.includes('@deepseek-ai/dsh-cua'))
  assert.ok(names.includes('@deepseek-ai/dsh-cua-windows'))
  assert.ok(!names.includes('@deepseek-ai/dsh-cua-macos'))
  assert.equal(names.filter((name) => name === '@deepseek-ai/dsh-cua').length, 1)
})
