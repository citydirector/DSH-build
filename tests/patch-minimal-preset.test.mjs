import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { patchMinimalPreset, patchMinimalPresetText, runMinimalPresetCli } from '../portable/patch-minimal-preset.mjs'

const availability = '        availability: hidden'
const declared = [
  '# 官方极简声明',
  '- insert:',
  '    - id: preset-minimal',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: minimal',
  '        order: 4',
  availability,
  '        plugins:',
  '          - id: persona',
  "            name: '@deepseek-ai/dsh-persona'",
  '            config:',
  '              prefix:  保留空格   ',
  '          - id: tool-fs',
  "            name: '@deepseek-ai/dsh-tool-fs'",
  '            config:',
  '              readImage: true',
].join('\n')
const visible = declared.replace(`${availability}\n`, '')

test('removes only the availability line for both LF and CRLF', () => {
  assert.equal(patchMinimalPresetText(declared + '\n'), visible + '\n')
  const crlf = value => '\uFEFF' + value.replaceAll('\n', '\r\n')
  assert.equal(patchMinimalPresetText(crlf(declared)), crlf(visible))
})

test('preserves public presets at either historical order', () => {
  assert.equal(patchMinimalPresetText(visible), visible)
  const old = visible.replace('order: 4', 'order: 3')
  assert.equal(patchMinimalPresetText(old), old)
  assert.equal(patchMinimalPresetText(patchMinimalPresetText(declared)), visible)
})

const malformed = {
  'unknown order': declared.replace('order: 4', 'order: 5'),
  'unexpected hidden order': declared.replace('order: 4', 'order: 3'),
  'unknown availability': declared.replace('hidden', 'legacy'),
  'missing row ID': declared.replace('    - id: preset-minimal\n', ''),
  'wrong declaration': declared.replace('id: minimal', 'id: chat'),
  'wrong provider': declared.replace('dsh-agent-preset', 'dsh-agent-preset-custom'),
  'missing plugins': declared.slice(0, declared.indexOf('        plugins:')),
  'partial public plugins': visible.slice(0, visible.indexOf('            name:')),
  'duplicated hidden rows': `${declared}\n${declared}`,
  'duplicated public rows': `${visible}\n${visible}`,
  'mixed public and hidden rows': `${visible}\n${declared}`,
  'duplicated availability': declared.replace(availability, `${availability}\n${availability}`),
  'misplaced availability': `${visible}\n${availability}`,
  'nested misplaced availability': `${visible}\n              availability: hidden`,
  'duplicated order': declared.replace('order: 4', 'order: 4\n        order: 4'),
}
for (const [label, text] of Object.entries(malformed)) {
  test(`rejects ${label}`, () => {
    assert.throws(() => patchMinimalPresetText(text), /unknown or incomplete/u)
  })
}

test('both package layouts require unique manifest entries and preserve linked source bytes', () => {
  for (const layout of ['desktop-source', 'runtime']) {
    const root = mkdtempSync(join(tmpdir(), 'minimal-preset-'))
    const name = '@deepseek-ai/dsh-web-app'
    const dir = join(root, layout === 'runtime' ? `node_modules/${name}` : 'packages/bundle/web-app')
    const file = 'presets/minimal.patch.yml'
    const path = join(dir, file)
    mkdirSync(join(dir, 'presets'), { recursive: true })
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, 'lib/index.js'), '')
    writeFileSync(join(dir, 'cordis.patch.yml'), '[]')
    const source = join(root, 'original.yml')
    writeFileSync(source, declared)
    linkSync(source, path)
    const manifest = (files, patch) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, files, dsh: { bundle: { patch } } }))
    for (const count of [0, 2]) {
      manifest(Array(count).fill(file), [`./${file}`])
      assert.throws(() => patchMinimalPreset(root, { layout }), /does not declare/u)
      manifest([file], Array(count).fill(`./${file}`))
      assert.throws(() => patchMinimalPreset(root, { layout }), /does not declare/u)
    }
    manifest([file], [`./${file}`])
    assert.equal(patchMinimalPreset(root, { layout, check: true }).changed, true)
    assert.equal(readFileSync(path, 'utf8'), declared)
    assert.equal(patchMinimalPreset(root, { layout }).changed, true)
    assert.equal(readFileSync(path, 'utf8'), visible)
    assert.equal(readFileSync(source, 'utf8'), declared)
    const stamp = statSync(path, { bigint: true }).mtimeNs
    assert.equal(patchMinimalPreset(root, { layout }).changed, false)
    assert.equal(statSync(path, { bigint: true }).mtimeNs, stamp)
  }
})

test('rejects ambiguous CLI invocations and runtime paths that lack the shipped package', () => {
  assert.throws(() => runMinimalPresetCli(['--check']), /Usage/u)
  assert.throws(() => runMinimalPresetCli(['--runtime', '--check']), /Usage/u)
  assert.throws(() => runMinimalPresetCli(['--runtime', '.', '--write']), /Usage/u)
  assert.throws(() => runMinimalPresetCli(['--runtime', import.meta.dirname, '--check']), { code: 'ENOENT' })
})
