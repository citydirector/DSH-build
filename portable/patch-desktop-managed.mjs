// Usage: node portable/patch-desktop-managed.mjs <upstream root>
// The desktop shell and compiled Host share a diagnostic channel. Patch after the
// history and admission stages, then verify the recovered input with their original
// validators. Runtime features require explicit opt-in. No profile plugin is needed.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyManagedEdits } from './lib/managed-edits.mjs'
import * as decode from './lib/managed-decode.mjs'
import * as pages from './lib/managed-pages.mjs'
import * as receipts from './lib/managed-receipts.mjs'
import * as jobs from './lib/managed-jobs.mjs'
import * as mcp from './lib/managed-mcp.mjs'
import * as diagnostics from './lib/managed-diagnostics.mjs'

const features = [decode, pages, receipts, jobs, mcp, diagnostics]
const packages = {
  'app-boot': 'boot/app-boot', 'api-session-controller': 'api/session-controller',
  'mcp-client': 'mcp/mcp-client', 'jobs-local': 'jobs/jobs-local',
  'session-persistence-jsonl': 'session/session-persistence-jsonl', 'session-store': 'core/session-store',
  'session-query': 'session-query/session-query', 'session-search-sqlite': 'session-search/session-search-sqlite',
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
  return applyManagedEdits(raw, useSingle ? single : double, `desktop ${name}`, reverse)
}

export function transform(path, raw) {
  return transformText(path, raw, false)
}

// Check every new edit before handing the exact prior bytes to the older verifiers.
export function verifyManaged(read) {
  const base = new Map()
  for (const path of targets) {
    const final = read(path)
    const original = transformText(path, final, true)
    if (transform(path, original) !== final) throw Error(`non-reversible patch in ${path}`)
    base.set(path, original)
  }
  return path => base.get(path) ?? read(path)
}

export function patchManaged(root) {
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
  console.log(`desktop managed: patched ${patchManaged(process.argv[2])} of ${targets.length} modules`)
}
