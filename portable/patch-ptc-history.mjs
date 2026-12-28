// Usage: node portable/patch-ptc-history.mjs <upstream-root | @deepseek-ai directory>
// Why: createAppendEvent and freezeStoredEvents retain all nested tool payloads.
// The v4 reader compares both argument copies. Truncating either one breaks replay,
// and the spill hook covers only content. Keep the wire and disk representations intact.
// Pack each settled row before the scanner retains the next one. Waiting for
// freezeStoredEvents alone leaves a full uncompressed log live during validation.
// Yield between native v4 checks rather than validating independent chunks:
// an interrupted compaction or nested call can straddle any chunk boundary.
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

  // Creating or dereferencing a WeakRef keeps its target alive for the entire
  // JavaScript job. A synchronous history walk must be able to collect past
  // fields before it returns. Keep just the two most recent decoded objects
  // per owner for adjacent reads, then release both at the microtask checkpoint.
  let last, previous
  function clearDecoded() {
    last = previous = undefined
  }
  function reader(bytes, compressed) {
    return function readPtcField() {
      if (replay?.checking) {
        if (replay.last?.bytes === bytes) return replay.last.value
      } else {
        if (last?.bytes === bytes) return last.value
        if (previous?.bytes === bytes) return previous.value
      }
      const value = deserialize(compressed ? zstdDecompressSync(bytes) : bytes)
      if (value !== null && typeof value === 'object') {
        freeze(value)
        if (replay?.checking) replay.last = { bytes, value }
        else {
          if (!last) queueMicrotask(clearDecoded)
          previous = last
          last = { bytes, value }
        }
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

  // Compare one recent start before recompressing the matching result. Cap the
  // extra scratch space independently of the number of outstanding subcalls.
  function encode(value, remember, match) {
    if (value == null) return
    let raw
    try {
      raw = serialize(value)
    } catch (error) {
      // The upstream JSON walker accepts deeper trees than V8's recursive serializer.
      if (error instanceof RangeError) return
      throw error
    }
    if (raw.length < 4096) return
    if (match && raw.equals(match.raw)) return match.encoded
    if (tooDeep(value)) return
    const packed = zstdCompressSync(raw, options)
    const compressed = packed.length < raw.length
    // A short zstd result can be a slice of a much larger native output slab.
    const bytes = compressed ? Buffer.allocUnsafeSlow(packed.length) : raw
    if (compressed) packed.copy(bytes)
    const encoded = { bytes, compressed, get: reader(bytes, compressed) }
    if (remember && raw.length <= 1024 * 1024) replay.pair = { raw, encoded }
    return encoded
  }

  return function packPtcEvent(event) {
    if (event.type === 'turn/end') {
      pending.clear()
      if (replay) replay.pair = undefined
    }
    const start = event.type === 'tool/ptc-dispatch-start'
    if (!start && event.type !== 'tool/ptc-dispatch') return event
    const { data } = event
    const id = data.subCallId
    const prior = pending.get(id)
    pending.delete(id)
    const pair = !start && prior && replay?.pair?.encoded === prior ? replay.pair : undefined
    if (replay && (start || pair)) replay.pair = undefined
    let copy
    for (const field of ['arguments', 'content', 'meta']) {
      if (!Object.hasOwn(data, field)) continue
      const args = field === 'arguments'
      let encoded = encode(data[field], args && start && replay?.checking, args && pair)
      if (!encoded) continue
      if (args) {
        if (start) pending.set(id, encoded)
        else if (prior && prior !== encoded && prior.compressed === encoded.compressed && prior.bytes.equals(encoded.bytes)) encoded = prior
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
export function dshBuildScanner(collector, freeze, packHistory, scanned, scheduler, clock = performance) {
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
  function begin(events) {
    if (events !== collector.values) throw new Error('JSONL restore replaced its event collector')
    drain()
    replay.pair = undefined
  }
  function release() {
    // Keep only the most recently decoded pair across a pause, never the full
    // validation pass. Resume bounded caching even on abort or corruption.
    replay.checking = false
    replay.last = undefined
    replay.pair = undefined
  }
  function check(events, bytes, validate) {
    try {
      begin(events)
      validate()
      scanned.set(events, bytes)
    } finally {
      release()
    }
  }
  async function checkAsync(events, bytes, steps, signal) {
    // One time budget for all three passes. A large nested call can cost more
    // than many ordinary rows, so check elapsed time rather than a row count.
    const sliceMs = 16
    try {
      signal?.throwIfAborted()
      begin(events)
      let deadline = clock.now() + sliceMs
      for (const _ of steps) {
        if (clock.now() < deadline) continue
        await scheduler.yield()
        signal?.throwIfAborted()
        deadline = clock.now() + sliceMs
      }
      signal?.throwIfAborted()
      scanned.set(events, bytes)
    } finally {
      release()
    }
  }
  return { drain, check, checkAsync }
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
// Keep the upstream predicates and their order. Both entry points drive the
// same generator: migrations drain it synchronously, cold reads can pause it.
const v4 = [
  { name: 'resumable compaction prepass',
    from: 'this.knownEventTypes = knownEventTypes;\n\t\tlet start;\n\t\tfor (const event of artifact.events) {',
    to: ['this.knownEventTypes = knownEventTypes;', '\t}', '\t*dshOrphans() {',
      '\t\tconst { artifact, knownEventTypes } = this;', '\t\tlet start;',
      '\t\tfor (const event of artifact.events) {', '\t\t\tyield;',
    ].join('\n') },
  { name: 'one lifecycle state across pauses',
    from: ['function assertV4LifecycleRelationships(artifact, knownEventTypes) {',
      '\tconst state = new Relationships(artifact, knownEventTypes);',
      '\tfor (const event of artifact.events) state.accept(event);', '}',
    ].join('\n'),
    to: ['function* assertV4LifecycleRelationships(artifact, knownEventTypes) {',
      '\tconst state = new Relationships(artifact, knownEventTypes);',
      '\tyield* state.dshOrphans();',
      '\tfor (const event of artifact.events) {', '\t\tyield;', '\t\tstate.accept(event);', '\t}', '}',
    ].join('\n') },
  { name: 'sync validation contract', from: 'function assertReleasedV4Relationships(artifact, knownEventTypes) {',
    to: ['function assertReleasedV4Relationships(artifact, knownEventTypes) {',
      '\tfor (const _ of dshBuildV4Steps(artifact, knownEventTypes)) {}', '}',
      'export function* dshBuildV4Steps(artifact, knownEventTypes) {',
    ].join('\n') },
  { name: 'resumable catalog and message checks',
    from: 'for (const event of artifact.events) {\n\t\tif (!knownEventTypes.has(event.type)) continue;\n\t\tassertV4DeveloperData(event);',
    to: 'for (const event of artifact.events) {\n\t\tyield;\n\t\tif (!knownEventTypes.has(event.type)) continue;\n\t\tassertV4DeveloperData(event);' },
  { name: 'delegate lifecycle pass', from: 'assertV4LifecycleRelationships(artifact, knownEventTypes);',
    to: 'yield* assertV4LifecycleRelationships(artifact, knownEventTypes);' },
]
const cold = [
  { name: 'load native validation steps',
    from: 'import { assertReleasedV4Relationships, assertV4RowAdmission, historicalChildCatalogSource } from "@deepseek-ai/dsh-session-format-v3-to-v4";',
    to: 'import { dshBuildV4Steps, assertReleasedV4Relationships, assertV4RowAdmission, historicalChildCatalogSource } from "@deepseek-ai/dsh-session-format-v3-to-v4";' },
  { name: 'plain history signal', from: 'function scanLog(buffer) {', to: 'function scanLog(buffer, signal) {' },
  { name: 'finish plain history', from: 'return scanner.finish();', to: 'return scanner.finishAsync(signal);' },
  { name: 'await plain history', from: '= scanLog(buffer);', to: '= await scanLog(buffer, signal);' },
  { name: 'finish complete frames', from: 'if (tornStart === void 0) {\n\t\t\t\tconst prefix = scanner.finish();',
    to: 'if (tornStart === void 0) {\n\t\t\t\tconst prefix = await scanner.finishAsync(signal);' },
  { name: 'finish recovered frames', from: 'scanner.write(recoveredPlaintext);\n\t\t\tconst prefix = scanner.finish();',
    to: 'scanner.write(recoveredPlaintext);\n\t\t\tconst prefix = await scanner.finishAsync(signal);' },
  { name: 'drop unused handoff on close', from: 'this.storage.releaseHandle(this, this.state.materialized);',
    to: 'this.state.dshFirstRead = void 0;\n\t\t\tthis.storage.releaseHandle(this, this.state.materialized);' },
  { name: 'backend read coordinator', from: 'coldLogMemo = /* @__PURE__ */ new Map();',
    to: 'coldLogMemo = dshBuildMemo(COLD_LOG_MEMO_MAX_ENTRIES, dshHistoryBudget);\n\tdshRead = dshBuildReads();' },
  // A full read returns a slice. Its owner retains that slice but the weak
  // memo points at the original stored log. Keep the two alive together only
  // during a full observation, without pinning a log from an individual event.
  { name: 'full read backing', from: [
    'this.observedLength = source.events.length;', 'return {',
    '\teventState: source.eventState,', '\tevents: source.events.slice(offset, offset + length)', '};',
  ].join('\n\t\t'), to: [
    'this.observedLength = source.events.length;', 'const result = {',
    '\teventState: source.eventState,', '\tevents: source.events.slice(offset, offset + length)', '};',
    'if (offset === 0 && length >= source.events.length && source.status === "current") dshReadSources.set(result, source);',
    'return result;',
  ].join('\n\t\t') },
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
    to: 'this.restore = parsed.restore;\n\t\tthis.dshPtc = dshBuildScanner(this.restore.collector, freezeStoredEvent, dshBuildPtcHistory, dshScannedLogs, scheduler);' },
  { name: 'pack settled rows', from: 'this.eventCount += 1;\n\t\tthis.committedBytes = endByte;',
    to: 'this.dshPtc.drain();\n\t\tthis.eventCount += 1;\n\t\tthis.committedBytes = endByte;' },
  { name: 'check all relationships',
    from: ['finish() {', 'this.finished = true;', 'const artifact = this.restore.finish();',
      'assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES);',
    ].join('\n\t\t'),
    to: ['finish() {', '\t\tthis.finished = true;', '\t\tconst artifact = this.restore.finish();',
      '\t\tthis.dshPtc.check(artifact.events, this.inputBytes, () => assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES));',
      '\t\treturn this.dshResult(artifact);', '\t}',
      '\tasync finishAsync(signal) {', '\t\tthis.finished = true;', '\t\tconst artifact = this.restore.finish();',
      '\t\tawait this.dshPtc.checkAsync(artifact.events, this.inputBytes, dshBuildV4Steps(artifact, KNOWN_SESSION_EVENT_TYPES), signal);',
      '\t\treturn this.dshResult(artifact);', '\t}', '\tdshResult(artifact) {',
    ].join('\n') },
  { name: 'restore', from: 'function freezeStoredEvents(events) {\n\tfor (const event of events) freezeStoredEvent(event);',
    to: [helper, common, inject(dshBuildMemo), inject(dshBuildZstd), inject(dshBuildScanner),
      'const dshScannedLogs = new WeakMap();',
      'const dshReadSources = new WeakMap();',
      'function freezeStoredEvents(events) {',
      '\tif (!dshScannedLogs.has(events)) {',
      '\t\tconst packPtc = dshBuildPtcHistory(freezeStoredEvent);',
      '\t\tevents = events.map(event => { freezeStoredEvent(event); return packPtc(event); });',
      '\t}',
    ].join('\n') },
]

// A retained read-only SessionData instance owns the exact validated read,
// including the physical prefix before any synthetic interrupted-turn closers.
// A WeakMap keeps the association private and drops it with the observation.
const persisted = [
  { name: 'read ownership', from: 'var ReadonlyPersistedSessionData = class extends ReadonlyArraySessionData {',
    to: 'const dshFrozenReads = new WeakMap();\nvar ReadonlyPersistedSessionData = class extends ReadonlyArraySessionData {' },
  { name: 'retain validated prefix',
    from: 'const data = new ReadonlyPersistedSessionData(log, this, { persistedEventCount: SessionLogOffset(stored.length) });',
    to: 'const data = new ReadonlyPersistedSessionData(log, this, { persistedEventCount: SessionLogOffset(stored.length) });\n\t\tif (read.eventState === "shared-frozen") dshFrozenReads.set(data, read);' },
]

const query = [
  { name: 'prepared read owner', from: 'var SessionObservationReader = class {',
    to: `${common}\nvar SessionObservationReader = class {\n\tdshRead = dshBuildReads();` },
  { name: 'bound observation retries', from: 'for (;;) {\n\t\t\tthrowIfObservationAborted(signal);\n\t\t\tconst live = this.ctx.sessions.get(sessionId);',
    to: 'let dshRetried = false;\n\t\tfor (;;) {\n\t\t\tthrowIfObservationAborted(signal);\n\t\t\tconst live = this.ctx.sessions.get(sessionId);' },
  { name: 'capture source before stat', from: 'const snapshot = await this.statSource(persistence, sessionId, signal);',
    to: 'const dshOwner = persistence.identity;\n\t\t\tconst dshBefore = this.cache.get(sessionId);\n\t\t\tconst snapshot = await this.statSource(persistence, sessionId, signal);' },
  { name: 'check source after stat', from: 'let entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision);',
    to: ['throwIfObservationAborted(signal);',
      'const dshChanged = () => this.ctx.get("sessionPersistence")?.identity !== dshOwner;',
      'if (dshChanged()) {',
      '\tif (dshRetried) throw new SessionQueryError("Session backend changed during both reads", "SESSION_QUERY_SOURCE_CONFLICT");',
      '\tdshRetried = true;', '\tcontinue;', '}',
      'let entry = this.cachedEntry(dshOwner, sessionId, snapshot.revision);',
    ].join('\n\t\t\t') },
  { name: 'share prepared reads', from: 'data = await this.loadSource(sessionId, signal);',
    to: 'data = await this.dshRead(sessionId, dshOwner, snapshot.revision, signal, false, shared => this.loadSource(sessionId, shared));' },
  { name: 'keep cancellation classification', from: 'if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error;',
    to: 'throwIfObservationAborted(signal);\n\t\t\t\t\tif (!hasCode(error, SESSION_DATA_CORRUPT)) throw error;' },
  // SessionData does not carry the file revision. Bracket the open with stat,
  // and do not replace a different generation published while either stat waited.
  { name: 'validate observation before publication', from: 'entry = {\n\t\t\t\t\tpersistedEventCount: data.persistedEventCount ?? data.seq,',
    to: ['const dshAfter = dshChanged() ? undefined : await this.statSource(persistence, sessionId, signal);',
      'throwIfObservationAborted(signal);',
      'const dshLive = this.ctx.sessions.get(sessionId);',
      'if (dshLive !== undefined) return this.live(dshLive, projectionMode);',
      'entry = this.cachedEntry(dshOwner, sessionId, snapshot.revision);',
      'if (!dshAfter || dshChanged() || dshAfter.revision !== snapshot.revision || dshAfter.sizeBytes !== snapshot.sizeBytes',
      '  || (!entry && this.cache.has(sessionId) && this.cache.get(sessionId) !== dshBefore)) {',
      '\tif (dshRetried) throw new SessionQueryError("Session changed during both reads", "SESSION_QUERY_SOURCE_CONFLICT");',
      '\tdshRetried = true;', '\tcontinue;', '}',
      'entry ??= {', '\tdshBytes: dshAfter.sizeBytes,',
      '\tpersistedEventCount: data.persistedEventCount ?? data.seq,',
    ].join('\n\t\t\t\t') },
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
  ['persisted', 'session', 'session-data-persisted', persisted],
  ['v4', 'session', 'session-format-v3-to-v4', v4],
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
  // A second caller could silently skip a now-lazy generator or its prepass.
  if (kind === 'v4' && (countOccurrences(normalized, 'new Relationships(') !== 1
    || countOccurrences(normalized, 'assertV4LifecycleRelationships(') !== 2)) {
    throw new Error(`${label}: unexpected v4 lifecycle call sites`)
  }
  if (kind === 'cold' && (countOccurrences(normalized, 'scanLog(') !== 2
    || !/^import \{ scheduler \} from ["']node:timers\/promises["'];?$/m.test(normalized))) {
    throw new Error(`${label}: unexpected cold read scheduler or scanLog call sites`)
  }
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
// time, before any target module is replaced.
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
