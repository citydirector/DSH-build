// Usage: node portable/patch-ptc-history.mjs <upstream-root | @deepseek-ai directory>
// Why: createAppendEvent and freezeStoredEvents retain all nested tool payloads.
// The v4 reader compares both argument copies. Truncating either one breaks replay,
// and the spill hook covers only content. Keep the wire and disk representations intact.
// Pack each settled row before the scanner retains the next one. Waiting for
// freezeStoredEvents alone leaves a full uncompressed log live during validation.
// Patch only built Host modules so browser bundles never import a Node codec.
// Retire when upstream bounds both newly appended and restored PTC history.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'
import { dshBuildReads, dshBuildTrim, dshBuildMemo, dshBuildZstd, historyBudget } from './lib/history-reads.mjs'

// Injected verbatim. Each Session or individual cold read owns its pending pairs.
export function dshBuildPtcHistory(freeze, replay) {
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
      if (replay?.checking && replay.last?.bytes === bytes) return replay.last.value
      const previous = cached?.deref()
      if (previous !== undefined) return previous
      const value = deserialize(compressed ? zstdDecompressSync(bytes) : bytes)
      if (value !== null && typeof value === 'object') {
        freeze(value)
        if (replay?.checking) replay.last = { bytes, value }
        else cached = new WeakRef(value)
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

// Only the current JSONL scanner owns this collector. A decoder can emit zero,
// one or several events for a row. Pack settled events after admission, outside
// the recoverable parse-error handler, and include any emitted at finish().
export function dshBuildScanner(collector, freeze, packHistory, scanned) {
  const replay = { checking: true }
  const pack = packHistory(freeze, replay)
  let next = 0
  function drain() {
    const events = collector.values
    for (; next < events.length; next++) {
      freeze(events[next])
      events[next] = pack(events[next])
    }
  }
  function check(events, bytes, validate) {
    if (events !== collector.values) throw new Error('JSONL restore replaced its event collector')
    drain()
    try {
      validate()
      scanned.set(events, bytes)
    } finally {
      // A WeakRef created inside a synchronous pass pins its target for the
      // entire job. Switch to normal lazy access only after the pass ends.
      replay.checking = false
      replay.last = undefined
    }
  }
  return { drain, check }
}

const label = 'patch-ptc-history'
const inject = fn => fn.toString().replaceAll('\r\n', '\n')
const common = [`const dshHistoryBudget = ${historyBudget};`, inject(dshBuildReads), inject(dshBuildTrim)].join('\n')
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
  { name: 'drop unused handoff on close', from: 'this.storage.releaseHandle(this, this.state.materialized);',
    to: 'this.state.dshFirstRead = void 0;\n\t\t\tthis.storage.releaseHandle(this, this.state.materialized);' },
  { name: 'backend read coordinator', from: 'coldLogMemo = /* @__PURE__ */ new Map();',
    to: 'coldLogMemo = dshBuildMemo(COLD_LOG_MEMO_MAX_ENTRIES, dshHistoryBudget);\n\tdshRead = dshBuildReads();' },
  { name: 'unify current reads', from: [
    'const probe = fileRevision(await stat(selected.sourcePath, { bigint: true }));',
    'const memoized = this.coldLogMemo.get(id);',
    'if (memoized?.status === "current" && memoized.revision === probe) {',
    '\tthis.coldLogMemo.delete(id);',
    '\tthis.coldLogMemo.set(id, memoized);',
    '\treturn memoized;',
    '}',
    'const current = await readStableJsonlFile(selected.sourcePath, signal);',
    'return this.decodeStoredLog(selected.sourcePath, id, current.bytes, fileRevision(current.identity), signal);',
  ].join('\n\t\t'), to: 'return this.readStoredLog(selected.sourcePath, id, signal);' },
  { name: 'first read handoff', from: 'else state = {\n\t\t\t\tcursor: 0,\n\t\t\t\tmaterialized: true,\n\t\t\t\tinheritedEventCount: stored.inheritedEventCount',
    to: 'else state = {\n\t\t\t\tdshFirstRead: stored,\n\t\t\t\tcursor: 0,\n\t\t\t\tmaterialized: true,\n\t\t\t\tinheritedEventCount: stored.inheritedEventCount' },
  { name: 'consume once', from: 'const source = await this.storage.readStoredLog(path, this.id, signal);',
    to: 'const first = this.state.dshFirstRead;\n\t\tthis.state.dshFirstRead = void 0;\n\t\tconst source = await this.storage.readStoredLog(path, this.id, signal, first);' },
  { name: 'revision guard', from: 'async readStoredLog(path, expectedId, signal) {\n\t\tsignal?.throwIfAborted();\n\t\tconst probe = fileRevision(await stat(path, { bigint: true }));',
    to: ['async readStoredLog(path, expectedId, signal, first) {',
      'signal?.throwIfAborted();', 'const info = await stat(path, { bigint: true });',
      'signal?.throwIfAborted();', 'const probe = fileRevision(info);',
      'if (first?.revision === probe) return first;',
    ].join('\n\t\t') },
  { name: 'share stable snapshot', from: 'const { bytes, identity } = await readStableJsonlFile(path, signal);\n\t\treturn this.decodeStoredLog(path, expectedId, bytes, fileRevision(identity), signal);',
    to: ['const large = Number(info.size) > dshHistoryBudget;',
      'return this.dshRead(expectedId, path, probe, signal, large, async shared => {',
      "\tconst { bytes, identity, batch } = large && this.compression === 'zstd'",
      '\t\t? await dshBuildZstd(path, shared, { open, stat, revision: fileRevision, scan: scanZstdFrames,',
      '\t\t\tconsume: (view, part) => this.readZstdPrefix(view, shared, part) })',
      '\t\t: await readStableJsonlFile(path, shared);',
      '\tshared.throwIfAborted();',
      '\treturn this.decodeStoredLog(path, expectedId, bytes, fileRevision(identity), shared, batch);',
      '});',
    ].join('\n\t\t') },
  { name: 'validate streamed snapshot', from: 'async decodeStoredLog(path, expectedId, buffer, revision, signal) {',
    to: 'async decodeStoredLog(path, expectedId, buffer, revision, signal, batch) {' },
  { name: 'preserve parse errors', from: 'if (this.compression === "zstd") parsed = await this.readZstdPrefix(buffer, signal);',
    to: ['if (batch) {', "\tif ('error' in batch) throw batch.error;", '\tparsed = batch.parsed;',
      '} else if (this.compression === "zstd") parsed = await this.readZstdPrefix(buffer, signal);'].join('\n\t\t\t') },
  { name: 'scan complete frame groups', from: 'async readZstdPrefix(buffer, signal) {\n\t\tsignal?.throwIfAborted();\n\t\tconst { frames, tornStart } = scanZstdFrames(buffer);\n\t\tsignal?.throwIfAborted();\n\t\tif (frames.length === 0)',
    to: ['async readZstdPrefix(buffer, signal, part) {', 'signal?.throwIfAborted();',
      'const { frames, tornStart } = part ?? scanZstdFrames(buffer);', 'signal?.throwIfAborted();',
      'let scanner = part?.scanner;', 'if (!scanner && frames.length === 0)'].join('\n\t\t') },
  { name: 'consume header once', from: 'const headerFrame = decodedFrames.next();',
    to: 'let remainingFrames = frames.length;\n\t\t\tif (!scanner) {\n\t\t\tconst headerFrame = decodedFrames.next();' },
  { name: 'resume scanner', from: 'const scanner = new SessionLogScanner(headerFrame.value);\n\t\t\tlet remainingFrames = frames.length - 1;',
    to: 'scanner = new SessionLogScanner(headerFrame.value);\n\t\t\tremainingFrames--;\n\t\t\t}' },
  { name: 'repair only at EOF', from: 'const complete = scanner.checkpoint();',
    to: 'if (part && !part.final) return scanner;\n\t\t\tconst complete = scanner.checkpoint();' },
  { name: 'absolute torn offset', from: 'tornTruncateTo: tornStart,',
    to: 'tornTruncateTo: (part?.offset ?? 0) + tornStart,' },
  { name: 'logical and physical bytes', from: 'this.memoizeStoredLog(expectedId, stored);',
    to: 'this.memoizeStoredLog(expectedId, stored, Math.max(buffer?.byteLength ?? dshHistoryBudget + 1, dshScannedLogs.get(events) ?? 0));' },
  { name: 'migration bytes', from: 'this.memoizeStoredLog(id, stored);',
    to: 'this.memoizeStoredLog(id, stored, Number(prepared.sourceIdentity.size));' },
  { name: 'published bytes', from: 'this.memoizeStoredLog(id, published);',
    to: 'this.memoizeStoredLog(id, published, Number(identity.size));' },
  { name: 'bounded handoff', from: ['memoizeStoredLog(id, stored) {',
    'this.coldLogMemo.delete(id);', 'this.coldLogMemo.set(id, stored);',
    'for (const oldest of this.coldLogMemo.keys()) {',
    '\tif (this.coldLogMemo.size <= COLD_LOG_MEMO_MAX_ENTRIES) break;',
    '\tthis.coldLogMemo.delete(oldest);', '}',
  ].join('\n\t\t'), to: 'memoizeStoredLog(id, stored, bytes) {\n\t\tthis.coldLogMemo.set(id, stored, bytes);' },
  { name: 'scanner owner', from: 'this.restore = parsed.restore;',
    to: 'this.restore = parsed.restore;\n\t\tthis.dshPtc = dshBuildScanner(this.restore.collector, freezeStoredEvent, dshBuildPtcHistory, dshScannedLogs);' },
  { name: 'pack settled rows', from: 'this.eventCount += 1;\n\t\tthis.committedBytes = endByte;',
    to: 'this.dshPtc.drain();\n\t\tthis.eventCount += 1;\n\t\tthis.committedBytes = endByte;' },
  { name: 'check all relationships', from: 'assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES);',
    to: 'this.dshPtc.check(artifact.events, this.inputBytes, () => assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES));' },
  { name: 'restore', from: 'function freezeStoredEvents(events) {\n\tfor (const event of events) freezeStoredEvent(event);',
    to: [helper, common, inject(dshBuildMemo), inject(dshBuildZstd), inject(dshBuildScanner),
      'const dshScannedLogs = new WeakMap();',
      'function freezeStoredEvents(events) {',
      '\tif (!dshScannedLogs.has(events)) {',
      '\t\tconst packPtc = dshBuildPtcHistory(freezeStoredEvent);',
      '\t\tevents = events.map(event => { freezeStoredEvent(event); return packPtc(event); });',
      '\t}',
    ].join('\n') },
]

const query = [
  { name: 'prepared read owner', from: 'var SessionObservationReader = class {',
    to: `${common}\nvar SessionObservationReader = class {\n\tdshRead = dshBuildReads();` },
  { name: 'share prepared reads', from: 'data = await this.loadSource(sessionId, signal);',
    to: 'data = await this.dshRead(sessionId, persistence.identity, snapshot.revision, signal, false, shared => this.loadSource(sessionId, shared));' },
  { name: 'keep cancellation classification', from: 'if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error;',
    to: 'throwIfObservationAborted(signal);\n\t\t\t\t\tif (!hasCode(error, SESSION_DATA_CORRUPT)) throw error;' },
  { name: 'reuse concurrent lease entry', from: 'entry = {\n\t\t\t\t\tpersistedEventCount: data.persistedEventCount ?? data.seq,',
    to: 'entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision) ?? {\n\t\t\t\t\tdshBytes: snapshot.sizeBytes,\n\t\t\t\t\tpersistedEventCount: data.persistedEventCount ?? data.seq,' },
  { name: 'cache only successful observations', from: 'this.store(sessionId, entry);',
    to: '// Publish only after projection succeeds.' },
  { name: 'pin before returning', from: 'return this.preparedLease(sessionId, entry, projections);',
    to: 'this.store(sessionId, entry);\n\t\t\treturn this.preparedLease(sessionId, entry, projections);' },
  { name: 'budget idle observations', from: ['evictPastCapacity(keep) {',
    'if (this.cache.size <= this.cacheCapacity) return;',
    'for (const [id, candidate] of this.cache) {',
    '\tif (candidate === keep || candidate.refs > 0) continue;',
    '\tthis.cache.delete(id);', '\tif (this.cache.size <= this.cacheCapacity) return;', '}',
  ].join('\n\t\t'), to: 'evictPastCapacity(keep) {\n\t\tdshBuildTrim(this.cache, this.cacheCapacity, dshHistoryBudget, keep);' },
]
const resume = [
  { name: 'confirm startup recovery', from: 'policy: policySchema.default("resume")',
    to: 'policy: policySchema.default("ask")' },
  { name: 'one startup worker', from: 'concurrency: Schema.natural().min(1).default(2)',
    to: 'concurrency: Schema.natural().min(1).default(1)' },
]

const targets = [
  ['live', 'core', 'session-store', live],
  ['cold', 'session', 'session-persistence-jsonl', cold],
  ['query', 'session-query', 'session-query', query],
  ['resume', 'experimental', 'session-auto-resume', resume],
]

export function patchText(source, kind) {
  const target = targets.find(([name]) => name === kind)
  if (!target) throw new Error(`${label}: unknown target ${kind}`)
  const normalized = source.replaceAll('\r\n', '\n')
  const edits = target[3].map(edit => {
    if (!edit.from.includes('"')) return edit
    const single = edit.from.replaceAll('"', "'")
    if (!normalized.includes(single) && !normalized.includes(edit.to.replaceAll('"', "'"))) return edit
    if (normalized.includes(edit.from) || normalized.includes(edit.to) && edit.to.includes('"')) {
      throw new Error(`${label}: duplicate ${kind} shapes`)
    }
    return { ...edit, from: single, to: edit.to.replaceAll('"', "'") }
  })
  const freezeAnchor = { live: 'const event = deepFreeze({', cold: 'function freezeStoredEvent(event) {' }[kind]
  if (freezeAnchor && countOccurrences(normalized, freezeAnchor) !== 1) throw new Error(`${label}: ${kind} freeze function changed`)
  const marked = edits.some(e => normalized.includes(e.to))
  if (marked) {
    const original = edits.reduceRight((s, edit) => s.replace(edit.to, () => edit.from), normalized)
    if (edits.some(e => countOccurrences(normalized, e.to) !== 1 || countOccurrences(original, e.from) !== 1)
      || /function dshBuild(?:PtcHistory|Reads|Scanner)\(/.test(original)) throw new Error(`${label}: partial or duplicate ${kind} patch`)
    return source
  }
  const { text, applied } = applyEditsToText(normalized, edits, label, kind)
  if (applied.length !== edits.length) throw new Error(`${label}: mixed ${kind} patch`)
  return source.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text
}

// The scanner consumes a private collector. Refuse a changed codec at build
// time, before any of the four modules is replaced.
function checkCollector(source) {
  for (const anchor of ['this.decoder.decodeRow(rowValue, this.collector);', 'events: this.collector.values',
    'collector = new SessionFormatEventCollector();']) {
    if (countOccurrences(source, anchor) !== (anchor.startsWith('this.') ? 1 : 2)) {
      throw new Error(`${label}: session format collector changed at ${anchor}`)
    }
  }
}

function changes({ exists, read }, file, check) {
  checkCollector(read(file('session', 'session-format')))
  const result = []
  for (const [kind, group, name] of targets) {
    let path = file(group, name)
    if (kind === 'live' && !exists(path)) path = file('core', 'session')
    const before = read(path)
    const after = patchText(before, kind)
    if (after === before) continue
    if (check) throw new Error(`${label}: missing ${kind} patch in ${path}`)
    result.push({ path, after })
  }
  return result
}

export function verifyHistory(fs) {
  changes(fs, (_, name) => `dsh-${name}/lib/index.js`, true)
}

export function patchHistory(root) {
  const build = existsSync(join(root, 'packages', 'core', 'session'))
  const file = (group, name) => join(root, ...(build ? ['packages', group, name] : ['dsh-' + name]), 'lib', 'index.js')
  const updates = changes({ exists: existsSync, read: path => readFileSync(path, 'utf8') }, file, false)
  for (const { path, after } of updates) writeFileSync(path, after)
  return updates.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.')
  if (process.argv[3] === '--check') {
    verifyHistory({
      exists: path => existsSync(join(root, path)),
      read: path => readFileSync(join(root, path), 'utf8'),
    })
    console.log(`${label}: verified ${targets.length} modules and the restore collector`)
  } else console.log(`${label}: ${patchHistory(root)} modules changed`)
}
