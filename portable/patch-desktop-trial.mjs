// Usage: node portable/patch-desktop-trial.mjs <upstream root> after managed edits.
// Keep cold replay, admission, IO and diagnostics independently reversible.
// Opt in through the individual environment switches listed in README-desktop.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyManagedEdits } from './lib/managed-edits.mjs'
import * as locality from './lib/trial-locality.mjs'
import * as states from './lib/trial-states.mjs'
import * as stalls from './lib/trial-stalls.mjs'
import * as prompt from './lib/trial-prompt.mjs'
import * as io from './lib/trial-io.mjs'
import * as ptc from './lib/trial-ptc.mjs'
import * as token from './lib/trial-token.mjs'

const counters = { targets: ['app-boot'], edits() {
  const count = "'mcpFrames', 'mcpWirePartial',"
  const fields = "'attachmentsMs', 'enqueueMs']"
  return [
    { name: 'allow bounded trial counters', from: count, to: [count,
      "    'pageFirst', 'pageRepeat', 'pageHits', 'pageSlots', 'pageUncached',",
      "    'pageReplay', 'pageAdmission', 'pageValidation', 'pageQuery', 'pageProjection', 'pageCompact', 'pageExport', 'pageOther',",
      "    'statePasses', 'stateReaders', 'stateEvents', 'ptcDecodes', 'ptcBytes',",
      "    'promptReceiptEvictions', 'promptReceiptRejected', 'promptReceiptOversize', 'promptReceiptMisses', 'promptReceiptBusy', 'promptReceiptExpired',",
      "    'ioStableReadBytes', 'ioZstdReadBytes', 'ioIndexedReadBytes', 'ioPlainHeaderReadBytes', 'ioZstdHeaderReadBytes', 'ioTailReadBytes', 'ioPreviewHeaderReadBytes',",
      "    'ioMaterializeSyncBytes', 'ioAppendSyncBytes', 'ioIndexedInflateInputBytes', 'ioIndexedInflateOutputBytes', 'ioTailInflateInputBytes', 'ioTailInflateOutputBytes',",
    ].join('\n') },
    { name: 'include remote admission timing', from: fields,
      to: "'attachmentsMs', 'enqueueMs', 'remoteValidateMs', 'remoteSourceMs', 'receiptMs', 'indexYields', 'fileReceiptsMs', 'imageModelMs']" },
  ]
} }

const features = [locality, states, stalls, prompt, io, ptc, token, counters]
const packages = {
  'session-data': 'core/session-data', agent: 'core/agent', 'agent-loop': 'core/agent-loop',
  'token-meter': 'llm/token-meter', 'app-boot': 'boot/app-boot', 'api-session-controller': 'api/session-controller',
  'session-persistence-jsonl': 'session/session-persistence-jsonl', 'session-store': 'core/session-store',
  'session-search-sqlite': 'session-search/session-search-sqlite',
}
const prefix = 'dsh/node_modules/@deepseek-ai/dsh-'
const archive = name => name === 'desktop-main' ? 'lib/main.js' : `${prefix}${name}/lib/index.js`
const names = new Map(features.flatMap(feature => feature.targets.map(name => [archive(name), name])))
export const targets = [...names.keys()]

function transformText(path, raw, reverse) {
  const name = names.get(path)
  if (!name) throw Error(`unknown desktop target ${path}`)
  const parts = features.filter(feature => feature.targets.includes(name))
  const changes = q => parts.flatMap(part => part.edits(name, q))
  const double = changes('"')
  const single = changes("'")
  const text = raw.replaceAll('\r\n', '\n')
  // Some inserted helpers use their own quote style. Match the actual edit
  // anchors, never a quote elsewhere in the module.
  const matches = (list, other) => list.some((e, i) =>
    (e.from !== other[i].from && text.includes(e.from)) || (e.to !== other[i].to && text.includes(e.to)))
  const useSingle = matches(single, double)
  if (useSingle && matches(double, single)) throw Error(`mixed anchor shapes in ${name}`)
  return applyManagedEdits(raw, useSingle ? single : double, `desktop trial ${name}`, reverse)
}

export function transform(path, raw) {
  return transformText(path, raw, false)
}

// Check every new edit before handing the exact prior bytes to the older verifiers.
export function verifyTrial(read) {
  const base = new Map()
  for (const path of targets) {
    const final = read(path)
    const original = transformText(path, final, true)
    if (transform(path, original) !== final) throw Error(`non-reversible patch in ${path}`)
    base.set(path, original)
  }
  return path => base.get(path) ?? read(path)
}

export function patchTrial(root) {
  const updates = []
  for (const [path, name] of names) {
    const file = name === 'desktop-main' ? resolve(root, 'apps/desktop/lib/main.js')
      : resolve(root, 'packages', packages[name], 'lib/index.js')
    const before = readFileSync(file, 'utf8')
    const after = transform(path, before)
    if (transform(path, after) !== after) throw Error(`unstable patch in ${path}`)
    if (before !== after) updates.push({ file, after })
  }
  for (const { file, after } of updates) writeFileSync(file, after)
  return updates.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw Error('missing upstream root')
  console.log(`desktop trial: patched ${patchTrial(process.argv[2])} of ${targets.length} modules`)
}
