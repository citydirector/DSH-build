// Usage: node portable/patch-ptc-history.mjs <upstream-root | @deepseek-ai directory>
// Why: createAppendEvent and freezeStoredEvents retain all nested tool payloads.
// The v4 reader compares both argument copies. Truncating either one breaks replay,
// and the spill hook covers only content. Keep the wire and disk representations intact.
// Patch the two built Host modules so browser bundles never import a Node codec.
// Retire when upstream bounds both newly appended and restored PTC history.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

// Injected verbatim. Each Session or individual cold read owns its pending pairs.
export function dshBuildPtcHistory(freeze) {
  if (!globalThis.process?.versions?.node) return event => event
  const builtin = globalThis.process.getBuiltinModule
  const { serialize, deserialize } = builtin('v8')
  const { zstdCompressSync, zstdDecompressSync, constants } = builtin('zlib')
  const options = { params: { [constants.ZSTD_c_compressionLevel]: 1 } }
  const pending = new Map()

  // Keep the getter outside the encoding scope so it cannot retain the input graph.
  function reader(bytes, compressed) {
    let cached
    return function readPtcField() {
      const previous = cached?.deref()
      if (previous !== undefined) return previous
      const value = deserialize(compressed ? zstdDecompressSync(bytes) : bytes)
      if (value !== null && typeof value === 'object') {
        freeze(value)
        cached = new WeakRef(value)
      }
      return value
    }
  }

  // V8 can serialize a graph that overflows the decoder's stack. Leave unusually
  // deep values in the original frozen form, with headroom for nested callers.
  function tooDeep(value, depth = 0) {
    if (value === null || typeof value !== 'object') return false
    if (depth >= 128) return true
    for (const key in value) {
      if (Object.hasOwn(value, key) && tooDeep(value[key], depth + 1)) return true
    }
    return false
  }

  function encode(value) {
    if (value == null) return
    let raw
    try {
      raw = serialize(value)
    } catch (error) {
      // The upstream JSON walker accepts deeper trees than V8's recursive serializer.
      if (error instanceof RangeError) return
      throw error
    }
    if (raw.length < 4096 || tooDeep(value)) return
    const packed = zstdCompressSync(raw, options)
    const compressed = packed.length < raw.length
    // A short zstd result can be a slice of a much larger native output slab.
    const bytes = compressed ? Buffer.allocUnsafeSlow(packed.length) : raw
    if (compressed) packed.copy(bytes)
    return { bytes, compressed, get: reader(bytes, compressed) }
  }

  return function packPtcEvent(event) {
    if (event.type === 'turn/end') pending.clear()
    const start = event.type === 'tool/ptc-dispatch-start'
    if (!start && event.type !== 'tool/ptc-dispatch') return event
    const { data } = event
    const id = data.subCallId
    const prior = pending.get(id)
    pending.delete(id)
    let copy
    for (const field of ['arguments', 'content', 'meta']) {
      if (!Object.hasOwn(data, field)) continue
      let encoded = encode(data[field])
      if (!encoded) continue
      if (field === 'arguments') {
        if (start) pending.set(id, encoded)
        else if (prior && prior.compressed === encoded.compressed && prior.bytes.equals(encoded.bytes)) encoded = prior
      }
      copy ??= { ...data }
      Object.defineProperty(copy, field, { enumerable: true, get: encoded.get })
    }
    return copy ? Object.freeze({ ...event, data: Object.freeze(copy) }) : event
  }
}

const label = 'patch-ptc-history'
const helper = dshBuildPtcHistory.toString().replaceAll('\r\n', '\n')
const live = [
  { name: 'session owner', from: 'var Session = class Session {',
    to: `${helper}\nvar Session = class Session {\n\t#packPtc = dshBuildPtcHistory(deepFreeze);` },
  { name: 'single append', from: 'const event = createAppendEvent(snapshot, SessionSeq(this.log.length));',
    to: 'const event = this.#packPtc(createAppendEvent(snapshot, SessionSeq(this.log.length)));' },
  { name: 'batch append', from: '=> createAppendEvent(snapshot, SessionSeq(startSeq + index)))',
    to: '=> this.#packPtc(createAppendEvent(snapshot, SessionSeq(startSeq + index))))' },
]
const cold = [
  { name: 'restore', from: 'function freezeStoredEvents(events) {\n\tfor (const event of events) freezeStoredEvent(event);',
    to: `${helper}\nfunction freezeStoredEvents(events) {\n\tconst packPtc = dshBuildPtcHistory(freezeStoredEvent);\n\tevents = events.map(event => { freezeStoredEvent(event); return packPtc(event); });` },
]

export function patchText(source, kind) {
  if (kind !== 'live' && kind !== 'cold') throw new Error(`${label}: unknown target ${kind}`)
  const edits = kind === 'live' ? live : cold
  const normalized = source.replaceAll('\r\n', '\n')
  const freezeAnchor = kind === 'live' ? 'const event = deepFreeze({' : 'function freezeStoredEvent(event) {'
  if (countOccurrences(normalized, freezeAnchor) !== 1) throw new Error(`${label}: ${kind} freeze function changed`)
  const marked = normalized.includes('function dshBuildPtcHistory(')
  if (marked) {
    const original = edits.reduce((s, edit) => s.replace(edit.to, () => edit.from), normalized)
    if (edits.some(e => countOccurrences(normalized, e.to) !== 1 || countOccurrences(original, e.from) !== 1)
      || original.includes('function dshBuildPtcHistory(')) throw new Error(`${label}: partial or duplicate ${kind} patch`)
    return source
  }
  const { text, applied } = applyEditsToText(normalized, edits, label, kind)
  if (applied.length !== edits.length) throw new Error(`${label}: mixed ${kind} patch`)
  return source.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text
}

export function verifyHistory(fs) {
  const store = 'dsh-session-store/lib/index.js'
  const paths = [[fs.exists(store) ? store : 'dsh-session/lib/index.js', 'live'],
    ['dsh-session-persistence-jsonl/lib/index.js', 'cold']]
  for (const [path, kind] of paths) {
    const source = fs.read(path)
    if (patchText(source, kind) !== source) throw new Error(`${label}: missing ${kind} patch in ${path}`)
  }
}

export function patchHistory(root) {
  const build = existsSync(join(root, 'packages', 'core', 'session'))
  const file = (group, name) => join(root, ...(build ? ['packages', group, name] : ['dsh-' + name]), 'lib', 'index.js')
  // Older stable builds keep Session in dsh-session itself.
  const store = file('core', 'session-store')
  const targets = [[existsSync(store) ? store : file('core', 'session'), 'live'],
    [file('session', 'session-persistence-jsonl'), 'cold']]
  // Validate both before the first write. Fail the build on any unknown shape.
  const changes = []
  for (const [path, kind] of targets) {
    const before = readFileSync(path, 'utf8')
    const after = patchText(before, kind)
    if (after !== before) changes.push({ path, after })
  }
  for (const { path, after } of changes) writeFileSync(path, after)
  return changes.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.')
  if (process.argv[3] === '--check') {
    verifyHistory({
      exists: path => existsSync(join(root, path)),
      read: path => readFileSync(join(root, path), 'utf8'),
    })
    console.log(`${label}: verified both modules`)
  } else console.log(`${label}: ${patchHistory(root)} modules changed`)
}
