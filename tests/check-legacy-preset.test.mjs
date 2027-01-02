import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadPicker } from '../ci/check-legacy-preset.mjs'

// Distinctive behavior verifies that CI executes the supplied TypeScript.
const source = [
  "import { browserOnly } from './unavailable-in-node.ts'",
  'export function chatSettings(ctx: { configForms: any }) {',
  "  return ctx.configForms.get('ui-agent-preset')",
  '}',
  'export function visibleModes(ctx: any, presets: { id: string }[]): { rows: typeof presets } {',
  '  const { value } = chatSettings(ctx).getSnapshot()',
  '  return { rows: value.chatEnabled === true ? presets.filter(isBuiltInPreset) : presets.slice(-1) }',
  '}',
  'export function presetOptions(presets: { id: string }[]) {',
  '  return presets.map(row => ({ id: row.id.toUpperCase() }))',
  '}',
].join('\r\n')

test('preset check runs the shipped picker functions with the profile snapshot', () => {
  const picker = loadPicker(source, row => row.id === 'ptc')
  const presets = [{ id: 'ptc' }, { id: 'minimal' }]
  assert.deepEqual(picker(presets, { chatEnabled: true }), [{ id: 'PTC' }])
  assert.deepEqual(picker(presets, { chatEnabled: false }), [{ id: 'MINIMAL' }])
})

test('preset check rejects a missing or ambiguous shipped function', () => {
  assert.throws(() => loadPicker(source.replace('function visibleModes', 'function renamed')), /visibleModes/)
  assert.throws(() => loadPicker(`${source}\n${source}`), /chatSettings/)
})
