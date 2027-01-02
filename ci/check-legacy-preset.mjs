// Usage: node ci/check-legacy-preset.mjs <migrator directory> <runtime directory>
// Desktop runs this under the packaged Electron with ELECTRON_RUN_AS_NODE=1 for ASAR access.
// A resolvable preset may still be missing from the picker. Exercise the shipped migration,
// Cordis parser, registry schema and picker with an in-memory profile, without starting Agents.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'

const registryPackage = '@deepseek-ai/dsh-agent-preset-registry'
const pickerPackage = '@deepseek-ai/dsh-client-ui-agent-preset'
const webPackage = '@deepseek-ai/dsh-web-app'
const modes = ['standard', 'chat', 'ptc', 'minimal']
const oldProfile = '- id: agent-preset-registry\n  config:\n    default: standard\n'
const chatOff = '- id: ui-agent-preset\n  config:\n    chatEnabled: false\n'

// The rest of the store depends on browser services. Run only the shipped picker
// functions and give them the same config-form snapshot used by the browser.
export function loadPicker(source, isBuiltInPreset) {
  const functions = ['chatSettings', 'visibleModes', 'presetOptions'].map(name => {
    const pattern = new RegExp(`^export (function ${name}\\([\\s\\S]*?^\\})\\r?$`, 'gm')
    const matches = [...source.matchAll(pattern)]
    assert.equal(matches.length, 1, `expected one shipped settings-store.ts function: ${name}`)
    return matches[0][1]
  })
  const code = stripTypeScriptTypes(functions.join('\n'))
  const { visibleModes, presetOptions } = compileFunction(
    code + '\nreturn { visibleModes, presetOptions }', ['isBuiltInPreset'], { filename: 'settings-store.ts' },
  )(isBuiltInPreset)
  return (presets, chatConfig) => {
    const ctx = { configForms: { get(namespace) {
      assert.equal(namespace, 'ui-agent-preset')
      return { getSnapshot: () => ({ status: 'ready', writable: true, value: chatConfig }) }
    } } }
    return presetOptions(visibleModes(ctx, presets).rows)
  }
}

function* entries(rows) {
  for (const row of rows) {
    yield row
    if (row.group && Array.isArray(row.config)) yield* entries(row.config)
  }
}

async function checkUpgrade({ parse, applyEntryPatches, bundlePatches, migrate, Registry, picker }) {
  async function check(label, profile, { visible, selected, deployed = 'standard', legacy, chat, saved, custom = false, disabled = false }) {
    const patches = [...bundlePatches, ...parse(profile)]
    const { data } = applyEntryPatches([], patches, (...warning) => assert.fail(warning.join(' ')))
    const rows = [...entries(data)]
    const config = id => {
      const targets = rows.filter(row => row.id === id && row.disabled !== true)
      assert.equal(targets.length, 1, `${label}: expected one active entry ${id}`)
      return targets[0].config ?? {}
    }
    const registryConfig = config('agent-preset-registry')
    const chatConfig = config('ui-agent-preset')
    assert.equal(registryConfig.default, deployed, `${label}: deployed default`)
    assert.equal(registryConfig.selectedDefault, saved, `${label}: saved default`)
    assert.equal(registryConfig.legacyEnabled, legacy, `${label}: saved Legacy switch`)
    assert.equal(chatConfig.chatEnabled, chat, `${label}: saved Chat switch`)

    // Use the shipped roster and default resolution. Mounts are covered by
    // the desktop session smoke, so these declaration records are ready.
    const registry = Object.create(Registry.prototype)
    registry.config = Registry.Config(registryConfig)
    registry.definitions = new Map(rows.filter(row => row.name === '@deepseek-ai/dsh-agent-preset' && row.disabled !== true)
      .map(row => [row.config.id, { config: row.config, ready: Promise.resolve() }]))
    const expected = disabled ? modes.filter(id => id !== 'minimal') : modes
    assert.deepEqual([...registry.definitions.keys()].sort(), [...expected, ...(custom ? ['personal'] : [])].sort(), `${label}: shipped declarations`)
    const { presets, unavailable } = await registry.remoteExportList()
    assert.equal(presets.some(row => row.id === 'minimal'), visible.includes('minimal'), `${label}: Minimal visibility`)
    assert.equal(unavailable?.cordis?.id, 'standard', `${label}: old Creator alias`)
    assert.deepEqual(presets.filter(row => row.isDefault).map(row => row.id), [selected], `${label}: effective default`)
    assert.deepEqual(picker(presets, chatConfig).map(row => row.id).sort(), [...visible].sort(), `${label}: picker options`)
  }

  const custom = ['- insert:', '    - id: preset-personal', "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:', '        id: personal', '        name: Personal', '        plugins: []', ''].join('\n')
  for (const saved of [undefined, ...modes, 'personal']) {
    const isCustom = saved === 'personal'
    const original = oldProfile + (saved === undefined ? '' : `    selectedDefault: ${saved}\n`) + (isCustom ? custom : '')
    const upgraded = migrate(original)
    assert.equal(migrate(upgraded), upgraded, 'preset migration must be idempotent')
    await check(`upgrade ${saved ?? 'without saved default'}`, upgraded, {
      visible: isCustom ? [...modes, saved] : modes, selected: saved ?? 'standard', saved, legacy: true, chat: true, custom: isCustom,
    })
  }
  assert.equal(migrate('[]\n'), '[]\n', 'fresh profile must remain intact')
  await check('fresh install', '[]\n', { visible: ['ptc', 'minimal'], selected: 'ptc', deployed: 'ptc' })
  await check('Legacy manually off', migrate(oldProfile + '    legacyEnabled: false\n'), {
    visible: ['chat', 'ptc', 'minimal'], selected: 'ptc', legacy: false, chat: true,
  })
  await check('Chat manually off', migrate(oldProfile + chatOff), {
    visible: ['standard', 'ptc', 'minimal'], selected: 'standard', legacy: true, chat: false,
  })
  const hidden = ['- id: preset-minimal', '  config:', '    id: minimal', '    availability: hidden', '    plugins: []', ''].join('\n')
  for (const [label, override] of [['hidden', hidden], ['disabled', '- id: preset-minimal\n  disabled: true\n']]) {
    const upgraded = migrate(oldProfile + override)
    assert.ok(upgraded.endsWith(override), `personal Minimal override changed: ${label}`)
    await check(`Minimal ${label}`, upgraded, {
      visible: ['ptc', 'chat', 'standard'], selected: 'standard', legacy: true, chat: true, disabled: label === 'disabled',
    })
  }
  await check('Chat row before registry', migrate('- id: ui-agent-preset\n' + oldProfile), {
    visible: modes, selected: 'standard', legacy: true, chat: true,
  })
}

async function main(migrator, root) {
  const { createRuntime, migratePatchText } = await import(pathToFileURL(resolve(migrator, 'lib/profile-compat.mjs')))
  const runtime = createRuntime(root)
  const require = createRequire(resolve(root, 'package.json'))
  const { parseEntryYaml: parse, applyEntryPatches } = require('@deepseek-ai/cordis-plugin-include')
  const read = specifier => readFileSync(require.resolve(specifier), 'utf8')
  const [standard] = parse(read(`${webPackage}/presets/standard.patch.yml`)).flatMap(row => row.insert ?? [])
  assert.equal(standard.config.id, 'standard')
  const migrate = text => migratePatchText(text, runtime).text
  const Registry = require(registryPackage).default
  if (standard.config.availability !== 'legacy' && Registry.Config({ default: 'ptc' }).legacyEnabled === undefined) {
    assert.equal(migrate(oldProfile), oldProfile, 'a runtime without Legacy mode must keep the profile intact')
    console.log('Preset migration OK for a runtime without Legacy mode')
    return
  }
  assert.equal(standard.config.availability, 'legacy', 'the shipped standard preset must honor the Legacy switch')

  const bundlePatches = ['@deepseek-ai/dsh-base', webPackage].flatMap(name => {
    const { dsh } = require(`${name}/package.json`)
    return [dsh.bundle.patch].flat().flatMap(file => parse(read(`${name}/${file.replace(/^\.\//, '')}`)))
  })
  const { isBuiltInPreset } = require(`${registryPackage}/display`)
  const picker = loadPicker(read(`${pickerPackage}/src/client/settings-store.ts`), isBuiltInPreset)
  await checkUpgrade({ parse, applyEntryPatches, bundlePatches, migrate, Registry, picker })
  console.log('Preset migration OK: four built-ins, saved defaults, and client picker')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(...process.argv.slice(2))
}
