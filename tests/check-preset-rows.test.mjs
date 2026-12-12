// portable/check-preset-rows.mjs 与 ci/smoke-presets.mjs 的回归测试。
// 背景：dsh-dev-latest（上游 741a7ae）在 Andrew 的 Windows 便携版上新建会话报
//   agent-preset/invalid: tool-registry-ptc (@deepseek-ai/dsh-tool-registry-ptc): never started
// 这两个检查要保证：预设引用的包缺了 / 入口被 files 漏了 / 依赖闭包缺包，CI 必须红。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkPresetRows,
  dirAccessor,
  entryFile,
  parsePresetRows,
  splitSpecifier,
} from '../portable/check-preset-rows.mjs'
import { cookieHeader, neverStartedRows, parseWebUrl } from '../ci/smoke-presets.mjs'

// 形状照抄上游 packages/bundle/web-app/presets/ptc.patch.yml（741a7ae）：嵌套 group、!!js disabled、字面量 disabled。
const PTC_PATCH = `# Agent preset ptc
- insert:
    - id: preset-ptc
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ptc
        order: 3
        plugins:
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: delegation
            name: cordis:group
            group: true
            config:
              - id: workflow-ptc
                name: '@deepseek-ai/dsh-workflow-ptc'
                disabled: true
                config:
                  provider: spawn
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
          - id: tool-registry-ptc
            name: '@deepseek-ai/dsh-tool-registry-ptc'
          - id: tool-document
            name: "@deepseek-ai/dsh-tool-document"
          - id: tool-plugin-manager
            name: '@deepseek-ai/dsh-plugin-manager/tools'
            disabled: !!js "!ctx.get('profileContext')"
- insert:
    - id: not-a-preset
      name: '@deepseek-ai/dsh-something'
      config:
        plugins:
          - id: ignored
            name: '@deepseek-ai/dsh-ignored'
`

test('parsePresetRows：只取预设块里的行，含嵌套 group；字面量 disabled: true 记为禁用', () => {
  const rows = parsePresetRows(PTC_PATCH)
  assert.deepEqual(rows.map(r => [r.preset, r.id, r.name, r.disabled]), [
    ['ptc', 'tool-bash', '@deepseek-ai/dsh-tool-bash', false],
    ['ptc', 'delegation', 'cordis:group', false],
    ['ptc', 'workflow-ptc', '@deepseek-ai/dsh-workflow-ptc', true],
    ['ptc', 'tool-subagent', '@deepseek-ai/dsh-tool-subagent', false],
    ['ptc', 'tool-registry-ptc', '@deepseek-ai/dsh-tool-registry-ptc', false],
    ['ptc', 'tool-document', '@deepseek-ai/dsh-tool-document', false],
    ['ptc', 'tool-plugin-manager', '@deepseek-ai/dsh-plugin-manager/tools', false],
  ])
})

test('splitSpecifier / entryFile：子路径导出、通配导出、main 兜底', () => {
  assert.deepEqual(splitSpecifier('@deepseek-ai/dsh-plugin-manager/tools'), { pkg: '@deepseek-ai/dsh-plugin-manager', subpath: './tools' })
  assert.deepEqual(splitSpecifier('@deepseek-ai/dsh-tools'), { pkg: '@deepseek-ai/dsh-tools', subpath: '.' })
  const m = { exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' }, './tools': { import: './lib/tools.js' }, './src/*': './src/*' } }
  assert.equal(entryFile(m, '.'), 'lib/index.js')
  assert.equal(entryFile(m, './tools'), 'lib/tools.js')
  assert.equal(entryFile(m, './src/a.ts'), 'src/a.ts')
  assert.equal(entryFile(m, './missing'), undefined)
  assert.equal(entryFile({ main: 'lib/index.js' }, '.'), 'lib/index.js')
  assert.equal(entryFile({ exports: './lib/x.js' }, '.'), 'lib/x.js')
})

function pkg(root, name, manifest, files = {}) {
  const dir = join(root, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', ...manifest }))
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
}

/** 造一个最小运行时树：web-app bundle + 预设引用的包。 */
function makeRuntime({ dropPackage, dropEntry, dropDep } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'preset-rows-test-'))
  const lib = { exports: { '.': { default: './lib/index.js' } } }
  const js = { 'lib/index.js': 'export const name = "x"\n' }
  pkg(root, '@deepseek-ai/dsh-web-app', { dsh: { bundle: { patch: ['./cordis.patch.yml', './presets/ptc.patch.yml'] } } }, {
    'cordis.patch.yml': '- insert: []\n',
    'presets/ptc.patch.yml': PTC_PATCH,
  })
  // 没有 patch 文件的 bundle（便携版里 patch-peers 补进来的 IM 类包就是这样）：只该是警告
  pkg(root, '@deepseek-ai/dsh-dingtalk', { dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const names = ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-registry-ptc', '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-ptc-runtime', '@deepseek-ai/dsh-office-kit']
  for (const name of names) {
    if (name === dropPackage) continue
    const manifest = { ...lib }
    if (name === '@deepseek-ai/dsh-tool-registry-ptc') manifest.peerDependencies = { '@deepseek-ai/dsh-ptc-runtime': 'workspace:*', '@deepseek-ai/dsh-optional': '*' }
    if (name === '@deepseek-ai/dsh-tool-registry-ptc') manifest.peerDependenciesMeta = { '@deepseek-ai/dsh-optional': { optional: true } }
    if (name === '@deepseek-ai/dsh-tool-document') manifest.dependencies = { '@deepseek-ai/dsh-office-kit': 'workspace:*', 'left-pad': '1' }
    if (name === dropDep) continue
    pkg(root, name, manifest, name === dropEntry ? {} : js)
  }
  pkg(root, '@deepseek-ai/dsh-plugin-manager', { exports: { './tools': './lib/tools.js' } }, { 'lib/tools.js': '' })
  return root
}

test('checkPresetRows：完整运行时树通过；缺 patch 文件的 bundle 只记警告', () => {
  const root = makeRuntime()
  try {
    const r = checkPresetRows(dirAccessor(root))
    assert.deepEqual(r.problems, [])
    assert.deepEqual(r.presets, ['@deepseek-ai/dsh-web-app#ptc'])
    assert.equal(r.checked, 5) // cordis:group 与字面量禁用的 workflow-ptc 不查
    assert.equal(r.warnings.length, 1)
    assert.match(r.warnings[0], /dsh-dingtalk/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('checkPresetRows：预设引用的包不在产物里 → 报 tool-registry-ptc', () => {
  const root = makeRuntime({ dropPackage: '@deepseek-ai/dsh-tool-registry-ptc' })
  try {
    const r = checkPresetRows(dirAccessor(root))
    assert.equal(r.problems.length, 1)
    assert.match(r.problems[0], /预设 ptc 行 tool-registry-ptc \(@deepseek-ai\/dsh-tool-registry-ptc\): 包不在产物里/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('checkPresetRows：入口文件被 files 漏掉 → 报入口', () => {
  const root = makeRuntime({ dropEntry: '@deepseek-ai/dsh-tool-document' })
  try {
    const r = checkPresetRows(dirAccessor(root))
    assert.equal(r.problems.length, 1)
    assert.match(r.problems[0], /tool-document .*入口 lib\/index\.js 不在产物里/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('checkPresetRows：依赖闭包缺包 / 依赖入口缺失都要报（可选 peer 与非 @deepseek-ai 依赖不追）', () => {
  let root = makeRuntime({ dropDep: '@deepseek-ai/dsh-ptc-runtime' })
  try {
    const r = checkPresetRows(dirAccessor(root))
    assert.equal(r.problems.length, 1)
    assert.match(r.problems[0], /依赖闭包缺包：@deepseek-ai\/dsh-tool-registry-ptc → @deepseek-ai\/dsh-ptc-runtime/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
  root = makeRuntime({ dropEntry: '@deepseek-ai/dsh-office-kit' })
  try {
    const r = checkPresetRows(dirAccessor(root))
    assert.equal(r.problems.length, 1)
    assert.match(r.problems[0], /tool-document .*@deepseek-ai\/dsh-office-kit 的入口 lib\/index\.js/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('smoke-presets 辅助：入口 URL、never started 行、cookie 折叠', () => {
  const url = parseWebUrl('dsh: skipping profile bundle "x"\ndsh web: http://127.0.0.1:51234/?token=abc-DEF_1\n')
  assert.equal(url?.href, 'http://127.0.0.1:51234/?token=abc-DEF_1')
  assert.equal(parseWebUrl('nothing yet'), undefined)
  // 原样取自用户报错（auditRows 每行一条）
  const reason = 'tool-registry-ptc (@deepseek-ai/dsh-tool-registry-ptc): never started\ntool-document (@deepseek-ai/dsh-tool-document): never started\nx (@deepseek-ai/y): waiting for z'
  assert.deepEqual(neverStartedRows(reason), [
    { id: 'tool-registry-ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' },
    { id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' },
  ])
  assert.equal(cookieHeader(['dsh-auth-x=v1.abc; Path=/; HttpOnly', 'b=2; Path=/']), 'dsh-auth-x=v1.abc; b=2')
})
