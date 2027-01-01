// Usage: node portable/patch-desktop-plugin-boot.mjs <upstream-root>
// internalModules pays for five native lookups before Cordis can start.
// The desktop host already exposes these builtins. Keep the addon's policy,
// the upstream interface checks and the registration order. Never enable extra flags.
// DSH_DESKTOP_FAST_BOOT=1 opts in. Unset it for the original path.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

const label = 'desktop plugin boot'
const marker = 'function dshDesktopBuiltin('
const modules = [
  ['esmModule', 'internal/modules/esm/loader'],
  ['cjsModule', 'internal/modules/cjs/loader'],
  ['cjsHelpers', 'internal/modules/helpers'],
  ['esmUtils', 'internal/modules/esm/utils'],
  ['esmResolve', 'internal/modules/esm/resolve'],
]

// Embedded in the built host's internalModules scope.
function dshDesktopBuiltin(id) {
  if (process.env.DSH_DESKTOP_FAST_BOOT === '1' && process.execArgv.includes('--expose-internals') &&
      typeof process.getBuiltinModule === 'function' && addon.isAllowedInternalId?.(id) === true) {
    const builtin = process.getBuiltinModule(id)
    if (builtin !== undefined) return builtin
  }
  return addon.requireBuiltin(id)
}

const variants = ["'", '"'].map(q => {
  const start = `function internalModules() {\n\tconst addon = createRequire(import.meta.url)(${q}node-addon-require-builtin${q});`
  const calls = modules.map(([name, id]) => `\tconst ${name} = addon.requireBuiltin(${q}${id}${q});`).join('\n')
  const end = '\tconst esm = esmModule.getOrInitializeCascadedLoader();'
  const helper = dshDesktopBuiltin.toString().split(/\r?\n/).map(line => `\t${line}`).join('\n')
  return { name: label, from: [start, calls, end].join('\n'),
    to: [start, helper, calls.replaceAll('addon.requireBuiltin(', 'dshDesktopBuiltin('), end].join('\n') }
})

export function patchPluginBoot(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  const hits = variants.filter(v => normalized.includes(v.from) || normalized.includes(v.to))
  if (hits.length !== 1 || countOccurrences(normalized, 'function internalModules() {') !== 1) {
    throw new Error(`${label}: expected one internalModules block`)
  }
  const [edit] = hits
  const { text } = applyEditsToText(normalized, [edit], label)
  if (countOccurrences(text, marker) !== 1 || countOccurrences(text, edit.to) !== 1) {
    throw new Error(`${label}: mixed or partial patch`)
  }
  if (text === normalized) return source
  return source.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text
}

export function verifyPluginBoot(source) {
  if (patchPluginBoot(source) !== source) throw new Error(`${label}: missing patch`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error(`${label}: expected upstream root`)
  const file = resolve(process.argv[2], 'packages/boot/app-boot/lib/index.js')
  const raw = readFileSync(file, 'utf8')
  const out = patchPluginBoot(raw)
  verifyPluginBoot(out)
  if (out !== raw) writeFileSync(file, out)
}
