import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serialize } from 'node:v8'
import { dshBuildPtcHistory, dshBuildScanner, patchHistory, patchText, verifyHistory } from '../portable/patch-ptc-history.mjs'

const seedFixture = `
function acceptSeedEvents(seed, mode, log) {
  for (const [index, source] of seed.entries()) {
    const snapshot = validateSeedEvent(source, index, mode);
    log.push(snapshot)
  }
}
function validateSeedEvent(event, index) {
  if (event.seq !== index) throw Error("bad seed " + index)
  return event
}
function checkSessionLog(id, header, seed, inheritedEventCount, mode) {
  const events = []
  if (header.bad) throw Error("bad header")
  if (seed !== void 0) acceptSeedEvents(seed, mode, events);
  if (inheritedEventCount > events.length) throw Error("bad cut")
  return { header, events, inheritedEventCount }
}
function openTurnClosers(events, cause) {
  const seen = []
  const recovery = { observe(event) { seen.push(event.seq) } }
  for (const event of events) {
		recovery.observe(event);
  }
  return { seen, cause }
}
function interruptedTurnClosers(events) {
  return openTurnClosers(events, { kind: "interrupted" });
}
export { checkSessionLog, interruptedTurnClosers }`
const loopFixture = `async function setup(ctx, data, resume, signal) {
  return SessionPreparation.create(ctx.sessions.prepare(data, { mode: resume ? "restore" : "create" }))
}`

const live = `
function deepFreeze(value) {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(deepFreeze)
  return value
}
const SessionSeq = n => n
function createAppendEvent(snapshot, seq) {
  const event = deepFreeze({ ...snapshot, seq })
  return event
}
var Session = class Session {
  log = []
  constructor(data = { snapshotEvents: () => [] }, projections = []) {
    this.surfaceManager = new SurfaceManager(this.log, SessionLogOffset(0), projections);
		replaySurfaceEvents(data.snapshotEvents(), this.log, this.surfaceManager);
    this.data = data
    this.firstLiveSeq = SessionLogOffset(this.log.length);
  }
  append(snapshot) {
    const event = createAppendEvent(snapshot, SessionSeq(this.log.length));
    this.log.push(event)
    return event
  }
  batch(snapshots) {
    const startSeq = this.log.length
    const events = snapshots.map((snapshot, index) => createAppendEvent(snapshot, SessionSeq(startSeq + index)));
    this.log.push(...events)
    return events
  }
}
function replaySurfaceEvents(events, log, surface) {
  for (const [index, event] of events.entries()) {
    replaySurfaceEvent(event, index, surface);
    log.push(event)
  }
}
function replaySurfaceEvent(event, index, surface) { surface.validateNext(event, index) }
function validateSessionLog(header, events, inheritedEventCount, eventState, projections = []) {
  const log = []
  replaySurfaceEvents(events, log, new SurfaceManager(log, 0, projections))
}
const SessionLogOffset = n => n
class SurfaceManager {
  constructor(log, offset, projections) { this.log = log; this.projections = projections }
  validateNext(e) { if (e.fail) throw Error("bad surface") }
}
class SessionPreparation {}
class Service {}
var SessionStore = class extends Service {
  store = new Map()
  projections = []
  prepare(data) { return new Session(data, this.projections) }
}
export { Session, SessionStore, SessionPreparation, validateSessionLog }`
const v4 = `
var Relationships = class {
	orphanCompactions = /* @__PURE__ */ new Set();
	constructor(artifact, knownEventTypes) {
		this.artifact = artifact;
		this.knownEventTypes = knownEventTypes;
		let start;
		for (const event of artifact.events) {
			if (!knownEventTypes.has(event.type)) continue;
			if (event.type === "compaction/start") start = event.seq;
      if (event.type === 'session/end-seed') this.orphanCompactions.add(start)
    }
  }
  accept(event) { this.artifact.accept(event, this.orphanCompactions) }
}
function assertV4LifecycleRelationships(artifact, knownEventTypes) {
	const state = new Relationships(artifact, knownEventTypes);
	for (const event of artifact.events) state.accept(event);
}
function assertReleasedV4Relationships(artifact, knownEventTypes) {
	const ids = /* @__PURE__ */ new Set();
	const names = /* @__PURE__ */ new Set();
	for (const event of artifact.events) {
		if (!knownEventTypes.has(event.type)) continue;
		assertV4DeveloperData(event);
    if (event.id && ids.has(event.id)) throw Error('duplicate id')
    if (event.id) ids.add(event.id)
  }
	assertV4LifecycleRelationships(artifact, knownEventTypes);
}
function assertV4DeveloperData(event) { if (event.bad) throw Error('invalid row') }
export { assertReleasedV4Relationships }`
const validation = `function validateStoredEvents(meta, events, location) {
	for (const event of events) {
    if (event.bad) throw Error('bad type')
  }
  for (const [index, event] of events.entries()) events[index] = adoptSessionEvent(event);
  return events
}
const adoptSessionEvent = event => { if (event.fail) throw Error('bad row'); return event }
export { validateStoredEvents }`
const cold = `
import { scheduler } from 'node:timers/promises'
import { assertReleasedV4Relationships, assertV4RowAdmission, historicalChildCatalogSource } from '@deepseek-ai/dsh-session-format-v3-to-v4';
function scanLog(buffer) {
  const scanner = new Scanner(buffer)
  return scanner.finish();
}
const COLD_LOG_MEMO_MAX_ENTRIES = 2
const ZSTD_DECODE_YIELD_INTERVAL_MS = 500;
export const trace = { decoded: [], decoders: 0, closed: 0, finished: 0 }
function createZstdFrameDecoder() {
  trace.decoders++
  return {
    *decode(buffer, frames) {
      for (const frame of frames) {
        trace.decoded.push(frame)
        trace.onFrame?.(frame)
        yield frame
      }
    },
    close() { trace.closed++ }
  }
}
const scanZstdFrames = frames => ({ frames })
const KNOWN_SESSION_EVENT_TYPES = new Set()
class Scanner {
  constructor(parsed) {
    this.restore = parsed.restore;
    this.eventCount = 0
  }
  add(row, endByte) {
    this.restore.collector.values.push(...row)
    this.inputBytes = endByte
		this.eventCount += 1;
		this.committedBytes = endByte;
  }
  finish() {
		this.finished = true;
		const artifact = this.restore.finish();
		assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES);
    return freezeStoredEvents(artifact.events)
  }
}
const fileRevision = info => info.revision
let info = { size: 8, revision: 1 }
const stat = async () => info
const readStableJsonlFile = async () => ({ identity: info, bytes: Buffer.alloc(1) })
class Backend {
  async write(batch) { await this.persist(batch); this.state.cursor += batch.length; }
  coldLogMemo = /* @__PURE__ */ new Map();
  calls = 0
  async open(id, selected, signal) {
		const probe = fileRevision(await stat(selected.sourcePath, { bigint: true }));
		const memoized = this.coldLogMemo.get(id);
		if (memoized?.status === "current" && memoized.revision === probe) {
			this.coldLogMemo.delete(id);
			this.coldLogMemo.set(id, memoized);
			return memoized;
		}
		const current = await readStableJsonlFile(selected.sourcePath, signal);
		return this.decodeStoredLog(selected.sourcePath, id, current.bytes, fileRevision(current.identity), signal);
  }
  readRange(source, offset, length) {
		this.observedLength = source.events.length;
		return {
			eventState: source.eventState,
			events: source.events.slice(offset, offset + length)
		};
  }
  handoff(stored) {
    let state
    if (!stored) state = {}
			else state = {
				cursor: 0,
				materialized: true,
				inheritedEventCount: stored.inheritedEventCount
    }
    this.state = state
  }
  async read(path, signal) {
    const source = await this.storage.readStoredLog(path, this.id, signal);
    return source
  }
  close() {
    this.storage.releaseHandle(this, this.state.materialized);
  }
  async readStoredLog(path, expectedId, signal) {
		signal?.throwIfAborted();
		const probe = fileRevision(await stat(path, { bigint: true }));
		const { bytes, identity } = await readStableJsonlFile(path, signal);
		return this.decodeStoredLog(path, expectedId, bytes, fileRevision(identity), signal);
  }
  async readZstdPrefix(buffer, signal) {
		signal?.throwIfAborted();
		const { frames, tornStart } = scanZstdFrames(buffer);
		signal?.throwIfAborted();
		if (frames.length === 0) throw Error('missing header')
    const decoder = createZstdFrameDecoder();
    let yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;
    try {
      const decodedFrames = decoder.decode(buffer, frames);
      const SessionLogScanner = class {
        constructor(header) { this.data = [header] }
        checkpoint() { return this.data }
        write(frame) { if (!Buffer.isBuffer(frame)) this.data.push(frame) }
        async finishAsync() { trace.finished++; return this.data }
      }
      const headerFrame = decodedFrames.next();
			const scanner = new SessionLogScanner(headerFrame.value);
			let remainingFrames = frames.length - 1;
			for (const plaintext of decodedFrames) {
				signal?.throwIfAborted();
				scanner.write(plaintext);
				remainingFrames -= 1;
				if (remainingFrames > 0 && performance.now() >= yieldDeadline) {
					await scheduler.yield();
					signal?.throwIfAborted();
					yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;
				}
			}
			signal?.throwIfAborted();
      const complete = scanner.checkpoint();
      if (!complete.length) throw Error('empty frame list')
      if (tornStart === void 0) {
				const prefix = scanner.finish();
        return { complete: prefix }
      }
      const recoveredPlaintext = buffer.subarray(tornStart)
      scanner.write(recoveredPlaintext);
			const prefix = scanner.finish();
      return { complete: prefix, tornTruncateTo: tornStart, tail: buffer.subarray(tornStart) }
    } finally { decoder.close() }
  }
  async decodeStoredLog(path, expectedId, buffer, revision, signal) {
    this.calls++
    let parsed
    if (this.compression === "zstd") parsed = await this.readZstdPrefix(buffer, signal);
    if (this.compression === "plain") parsed = scanLog(buffer);
    const validateStoredEvents = () => {}
    if (parsed?.events) { validateStoredEvents(parsed.meta, parsed.events, location); }
    const events = parsed?.complete ?? []
    const stored = { events, revision, status: 'current' }
    this.memoizeStoredLog(expectedId, stored);
    return stored
  }
  migrate(id, stored, prepared, published, identity) {
    this.memoizeStoredLog(id, stored);
    this.memoizeStoredLog(id, published);
  }
  memoizeStoredLog(id, stored) {
		this.coldLogMemo.delete(id);
		this.coldLogMemo.set(id, stored);
		for (const oldest of this.coldLogMemo.keys()) {
			if (this.coldLogMemo.size <= COLD_LOG_MEMO_MAX_ENTRIES) break;
			this.coldLogMemo.delete(oldest);
		}
  }
}
export { Scanner, Backend, info }
function freezeStoredEvent(event) {
  if (event && typeof event === 'object') Object.values(Object.freeze(event)).forEach(freezeStoredEvent)
}
function freezeStoredEvents(events) {
\tfor (const event of events) freezeStoredEvent(event);
  Object.freeze(events)
  return { events }
}
export { freezeStoredEvents }`
const persisted = `
class Fixture {
  async writer(id, handle, read, signal) {
    const closers = interruptedTurnClosers(read.events);
    const log = checkSessionLog(id, structuredClone(handle.header), [...read.events, ...closers], handle.inheritedEventCount, read.eventState);
    return new PersistedSessionData(log, this, {
				handle,
				storedCount: log.events.length
			});
  }
  async reader(id, handle, read, signal) {
    const stored = read.events
    const events = [...stored, ...interruptedTurnClosers(stored)];
    let log
    try {
      log = checkSessionLog(id, structuredClone(handle.header), events, handle.inheritedEventCount, read.eventState);
      validateSessionLog(log.header, log.events, log.inheritedEventCount, read.eventState, this.ctx.get("sessions")?.messageProjections);
    } catch (error) {
      throw new HarnessError(error instanceof Error ? error.message : "unknown error", SESSION_DATA_CORRUPT, { cause: error });
    }
  }
}
class ReadonlyArraySessionData {}
var ReadonlyPersistedSessionData = class extends ReadonlyArraySessionData {
  constructor(log) { super(); this.events = log.events }
};
export function openRead(read) {
  const stored = read.events
  const log = { events: [...stored, { type: "turn/end" }] }
  const data = new ReadonlyPersistedSessionData(log, this, { persistedEventCount: SessionLogOffset(stored.length) });
  return data
}
const SessionLogOffset = n => n`
const format = [
  'this.decoder.decodeRow(rowValue, this.collector);',
  'events: this.collector.values', 'events: this.collector.values',
  'collector = new SessionFormatEventCollector();', 'collector = new SessionFormatEventCollector();',
].join('\n')
const resume = `policy: policySchema.default("resume"),
unsettledPolicy: policySchema.default("ask"),
concurrency: Schema.natural().min(1).default(2)`
const query = `
const SESSION_DATA_CORRUPT = 'corrupt'
class SessionQueryError extends Error { constructor(message, code) { super(message); this.code = code } }
const hasCode = (e, c) => e.code === c
function throwIfObservationAborted(signal) { if (signal?.aborted) throw Error('query aborted') }
var SessionObservationReader = class {
  cache = new Map()
  cacheCapacity = 5
  statSource(persistence, id, signal) { return persistence.stat(signal) }
  async read(sessionId, options = {}) {
    const { signal, project = () => {} } = options
		for (;;) {
			throwIfObservationAborted(signal);
			const live = this.ctx.sessions.get(sessionId);
      if (live) return live
      const persistence = this.ctx.get("sessionPersistence");
			const snapshot = await this.statSource(persistence, sessionId, signal);
			const attachedDuringStat = this.ctx.sessions.get(sessionId);
      if (attachedDuringStat) return attachedDuringStat
			let entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision);
      if (!entry) {
        let data
        try { data = await this.loadSource(sessionId, signal); } catch (error) {
          if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error;
          throw Error("corrupt")
        }
        throwIfObservationAborted(signal)
        const attached = this.ctx.sessions.get(sessionId)
        if (attached) return attached
        entry = {
					persistedEventCount: data.persistedEventCount ?? data.seq,
          data, revision: snapshot.revision, owner: persistence.identity, refs: 0,
        }
        this.store(sessionId, entry);
      }
      const projections = project(entry)
      return this.preparedLease(sessionId, entry, projections);
    }
  }
  cachedEntry(owner, id, rev) {
    const e = this.cache.get(id)
    return e?.owner === owner && e.revision === rev ? e : undefined
  }
  store(id, e) { this.cache.set(id, e); this.evictPastCapacity(e) }
  preparedLease(id, e) {
    e.refs++
    return { entry: e, release: () => { e.refs--; this.evictPastCapacity() } }
  }
  evictPastCapacity(keep) {
		if (this.cache.size <= this.cacheCapacity) return;
		for (const [id, candidate] of this.cache) {
			if (candidate === keep || candidate.refs > 0) continue;
			this.cache.delete(id);
			if (this.cache.size <= this.cacheCapacity) return;
		}
  }
}
export { SessionObservationReader }
`

// Keep the package specifier in the anchor fixture; only execution uses the stub.
const formatStub = [
  'export function assertReleasedV4Relationships(a) { a.validate?.(a.events) }',
  'export function* dshBuildV4Steps(a) { yield; a.validate?.(a.events) }',
  'export const assertV4RowAdmission = 0, historicalChildCatalogSource = 0',
].join('\n')
const url = text => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64')
const load = text => import(url(text.replace('@deepseek-ai/dsh-session-format-v3-to-v4', url(formatStub))))
const start = 'tool/ptc-dispatch-start'
const end = 'tool/ptc-dispatch'
const big = '汉语🌊'.repeat(2500)
const event = (type, subCallId, arg = big) => ({ type, data: { name: 'read', subCallId, arguments: { arg } } })
const getter = (ev, key = 'arguments') => Object.getOwnPropertyDescriptor(ev.data, key)?.get

for (const [kind, code, anchors] of [
  ['live', live, ['var Session = class', 'const event = createAppend', '=> createAppendEvent']],
  ['cold', cold, ['for (const event of events) freezeStoredEvent', 'this.restore = parsed.restore', 'this.committedBytes = endByte',
    'this.memoizeStoredLog(expectedId, stored)', 'this.storage.releaseHandle', 'this.eventCount += 1', 'assertReleasedV4Relationships(artifact, KNOWN']],
]) {
  test(`${kind} applies once and rejects missing, repeated and partial anchors`, () => {
    const extra = code.slice(code.indexOf(kind === 'live' ? 'var Session' : 'function freezeStoredEvents'))
    for (const input of [code, code.replaceAll('\n', '\r\n')]) {
      const patched = patchText(input, kind)
      assert.notEqual(patched, input)
      assert.equal(patchText(patched, kind), patched)
      assert.throws(() => patchText(patched.replace('const pending = new Map()', ''), kind), /partial/)
      assert.throws(() => patchText(patched + extra, kind), /duplicate/)
    }
    for (const anchor of anchors) {
      const missing = code.replace(anchor, 'changed')
      assert.throws(() => patchText(missing, kind), /expected exactly 1 occurrence.*found 0/)
    }
    assert.throws(() => patchText(code + extra, kind), /expected exactly 1 occurrence.*found 2/)
    assert.throws(() => patchText(code.replaceAll(/deepFreeze|freezeStoredEvent/g, 'renamed'), kind), /freeze function/)
  })
}

for (const [kind, sample, anchor, marker] of [
  ['seed', seedFixture, 'acceptSeedEvents(seed, mode, log)', 'function* dshCheckSeed'],
  ['loop', loopFixture, 'SessionPreparation.create(', 'await SessionPreparation.dshResume'],
  ['persisted', persisted, 'const closers = interruptedTurnClosers(read.events)', 'dshWriters.add'],
]) {
  test(`${kind} checks both quote styles and rejects changed replay call sites`, () => {
    for (const input of [sample, sample.replaceAll('"', "'")]) {
      const built = patchText(input, kind)
      assert.equal(patchText(built, kind), built)
      assert.throws(() => patchText(input.replace(anchor, "missing"), kind))
      assert.throws(() => patchText(input + input, kind))
      assert.throws(() => patchText(built.replace(marker, "incomplete"), kind))
    }
  })
}

test('seed and recovery steps preserve return values and first validation failure', async () => {
  const { dshDrive } = await import('../portable/lib/history-replay.mjs')
  const mod = await load(patchText(seedFixture, 'seed'))
  const ok = Array.from({ length: 32 }, (_, seq) => ({ seq }))
  for (const [fn, args] of [[mod.interruptedTurnClosers, [ok]], [mod.checkSessionLog, [1, {}, ok, 3]]]) {
    assert.deepEqual(await dshDrive(fn.dshSteps(...args), () => {}), fn(...args))
  }
  for (const [header, expected] of [[{ bad: true }, /bad header/], [{}, /bad seed 0/]]) {
    const inputs = [1, header, [{ seq: 1 }], 10]
    assert.throws(() => mod.checkSessionLog(...inputs), expected)
    await assert.rejects(dshDrive(mod.checkSessionLog.dshSteps(...inputs), () => {}), expected)
  }
})

test('a cancelled slice closes its iterator before the next event', async () => {
  const { dshDrive } = await import('../portable/lib/history-replay.mjs')
  let count = 0, closed = false, checks = 0
  function* events() {
    try { while (true) { count++; yield } } finally { closed = true }
  }
  await assert.rejects(dshDrive(events(), () => {
    if (++checks === 2) throw Error('cancelled')
  }), /cancelled/)
  assert.ok(count > 0 && closed)
})

test('a staged restore adopts the checked log once and rejects a projection change', async () => {
  const built = patchText(live, 'live').replace('const dshPool = dshHistoryPool();', 'const dshPool = {};')
  const { SessionPreparation, SessionStore, validateSessionLog } = await load(built)
  const sessions = new SessionStore()
  sessions[Symbol.for('cordis.original')] = sessions
  const events = Object.freeze([{ seq: 0 }, { seq: 1 }])
  let snapshots = 0
  const data = { header: { id: 1 }, snapshotEvents() { snapshots++; return events } }
  validateSessionLog.dshWriters.add(data)
  const session = await SessionPreparation.dshResume({ sessions }, data, () => {})
  assert.equal(snapshots, 2)
  assert.equal(session.surfaceManager.log, session.log)
  assert.deepEqual(session.log, events)
  assert.equal(validateSessionLog.dshWriters.has(data), false)
  validateSessionLog.dshWriters.add(data)
  await assert.rejects(SessionPreparation.dshResume({ sessions }, data, () => {
    sessions.projections.push({})
  }), /projections changed/)
  assert.equal(sessions.store.size, 0)
  assert.equal(validateSessionLog.dshWriters.has(data), false)
})

test('both built layouts are checked before writes and the smoke detects lost edits', t => {
  const root = mkdtempSync(join(tmpdir(), 'ptc-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const mode of ['source', 'portable', 'legacy']) {
    const base = join(root, mode)
    const path = (group, name) => mode === 'source' ? join(base, 'packages', group, name, 'lib') : join(base, 'dsh-' + name, 'lib')
    const a = path('core', mode === 'legacy' ? 'session' : 'session-store')
    const b = path('session', 'session-persistence-jsonl')
    const c = path('session-query', 'session-query')
    const d = path('experimental', 'session-auto-resume')
    const p = path('session', 'session-data-persisted')
    const f = path('session', 'session-format')
    const v = path('session', 'session-format-v3-to-v4')
    const core = path('core', 'session')
    const loop = path('core', 'agent-loop')
    for (const dir of [a, b, c, d, f, v, p, core, loop]) mkdirSync(dir, { recursive: true })
    const file = dir => join(dir, 'index.js')
    const original = a === core ? seedFixture + '\n' + live : live
    writeFileSync(file(core), seedFixture)
    writeFileSync(file(loop), loopFixture)
    writeFileSync(file(a), original)
    writeFileSync(file(v), v4)
    writeFileSync(file(c), query)
    const check = path('session', 'session-persistence')
    mkdirSync(check, { recursive: true })
    writeFileSync(file(p), persisted)
    writeFileSync(file(d), resume)
    writeFileSync(file(check), validation)
    writeFileSync(file(f), format)
    writeFileSync(file(b), cold.replace('for (const event of events)', 'changed'))
    assert.throws(() => patchHistory(base), /expected exactly 1 occurrence.*found 0/)
    assert.equal(readFileSync(file(a), 'utf8'), original)
    writeFileSync(file(b), cold)
    writeFileSync(file(d), resume.replace('policy:', 'changed:'))
    assert.throws(() => patchHistory(base), /resume|recovery/)
    assert.equal(readFileSync(file(b), 'utf8'), cold)
    writeFileSync(file(d), resume)
    writeFileSync(file(v), v4.replace('state.accept(event)', 'other'))
    assert.throws(() => patchHistory(base), /v4/)
    assert.equal(readFileSync(file(b), 'utf8'), cold)
    writeFileSync(file(v), v4)
    assert.equal(patchHistory(base), a === core ? 8 : 9)
    assert.equal(patchHistory(base), 0)
    const access = { exists: () => mode !== 'legacy', read: name => readFileSync(file(
      name.includes('agent-loop') ? loop : name.includes('session/lib') ? core : name.includes('persisted') ? p : name.includes('jsonl') ? b : name.includes('query') ? c : name.includes('resume') ? d
        : name.includes('v3-to-v4') ? v : name.includes('format') ? f : name.includes('session-persistence') ? check : a), 'utf8') }
    verifyHistory(access)
    const patchedV4 = readFileSync(file(v), 'utf8')
    writeFileSync(file(v), v4)
    assert.throws(() => verifyHistory(access), /missing v4/)
    writeFileSync(file(v), patchedV4)
    writeFileSync(file(f), format.replace('this.decoder', 'other'))
    assert.throws(() => verifyHistory(access), /collector/)
    writeFileSync(file(f), format)
    writeFileSync(file(a), original)
    assert.throws(() => verifyHistory(access), a === core ? /missing seed/ : /missing live/)
  }
})

test('a synchronous walk retains two recent fields per owner and releases them at the next microtask', async () => {
  const pack = dshBuildPtcHistory(Object.freeze)
  const [a, b, c] = ['a', 'b', 'c'].map(id => pack(event(end, id)))
  const first = a.data.arguments
  const second = b.data.arguments
  assert.equal(a.data.arguments, first)
  const other = dshBuildPtcHistory(Object.freeze)(event(end, 'a'))
  assert.notEqual(other.data.arguments, first)
  const third = c.data.arguments
  assert.equal(b.data.arguments, second)
  assert.notEqual(a.data.arguments, first)
  assert.equal(c.data.arguments, third)
  await Promise.resolve()
  assert.notEqual(c.data.arguments, third)
  assert.deepEqual(c.data.arguments, third)
  assert.ok(Object.isFrozen(c.data.arguments))
})

test('only a matching start within the scratch limit avoids a second compression', t => {
  const replay = { checking: true }
  const zlib = process.getBuiltinModule('zlib')
  const compress = t.mock.method(zlib, 'zstdCompressSync')
  const pack = dshBuildPtcHistory(Object.freeze, replay)
  const startA = pack(event(start, 'a'))
  assert.equal(getter(startA), getter(pack(event(end, 'a'))))
  assert.equal(compress.mock.callCount(), 1)
  assert.equal(replay.pair, undefined)
  const startB = pack(event(start, 'b'))
  const changed = pack(event(end, 'b', big.slice(0, -2) + '🐳'))
  assert.notEqual(getter(changed), getter(startB))
  assert.equal(compress.mock.callCount(), 3)
  const threshold = 1024 * 1024
  const sized = size => 'a'.repeat(size - serialize({ arg: 'a'.repeat(threshold) }).length + threshold)
  const at = pack(event(start, 'at', sized(threshold)))
  assert.equal(replay.pair.raw.length, threshold)
  assert.equal(getter(at), getter(pack(event(end, 'at', sized(threshold)))))
  assert.equal(compress.mock.callCount(), 4)
  const arg = sized(threshold + 1)
  assert.equal(serialize({ arg }).length, threshold + 1)
  const large = pack(event(start, 'c', arg))
  assert.equal(replay.pair, undefined)
  assert.equal(getter(large), getter(pack(event(end, 'c', arg))))
  assert.equal(compress.mock.callCount(), 6)
  pack(event(start, 'd'))
  pack({ type: 'turn/end' })
  assert.equal(replay.pair, undefined)
})

test('only complete current reads can keep the physical log through read-only promotion', async () => {
  const code = patchText(persisted, 'persisted')
  assert.equal(patchText(code, 'persisted'), code)
  assert.throws(() => patchText(persisted.replace('const data =', 'var data ='), 'persisted'), /retain validated prefix/)
  assert.throws(() => patchText(persisted + persisted, 'persisted'), /found 2/)
  assert.throws(() => patchText(code.replace('dshFrozenReads.set', 'different.set'), 'persisted'), /partial/)
  const { Backend, dshReadSources } = await load(patchText(cold, 'cold') + '\nexport { dshReadSources }')
  const { openRead, dshFrozenReads } = await load(code + '\nexport { dshFrozenReads }')
  const handle = new Backend()
  const source = { status: 'current', eventState: 'shared-frozen', events: Object.freeze([{}, {}]) }
  const read = handle.readRange(source, 0, Number.MAX_SAFE_INTEGER)
  const data = openRead(read)
  assert.equal(dshReadSources.get(dshFrozenReads.get(data)), source)
  assert.equal(source.events.length, 2)
  assert.equal(data.events.length, 3)
  assert.notEqual(read.events, source.events)
  assert.equal(read.events[0], source.events[0])
  assert.equal(dshReadSources.has(handle.readRange(source, 0, 1)), false)
  assert.equal(dshReadSources.has(handle.readRange(source, 1, 2)), false)
  assert.equal(dshReadSources.has(handle.readRange({ ...source, status: 'prepared' }, 0, 2)), false)
  assert.equal(dshFrozenReads.has(openRead({ ...read, eventState: 'detached' })), false)
})

test('live and restored payloads remain lossless, share paired getters and retain frozen snapshots', async () => {
  const { Session } = await load(patchText(live, 'live'))
  const { freezeStoredEvents } = await load(patchText(cold, 'cold'))
  const session = new Session()
  const first = event(start, 'a')
  const last = event(end, 'a')
  last.data.content = [{ type: 'text', text: big + '\ud800' }]
  last.data.meta = { lines: Array.from({ length: 600 }, (_, i) => ({ i, line: 'path' })) }
  const source = [first, event(start, 'b'), event(end, 'b'), last]
  const expected = source.map((v, seq) => ({ ...v, seq }))
  session.append(first)
  session.batch(source.slice(1))
  const original = JSON.stringify(expected)
  const { events } = freezeStoredEvents(JSON.parse(original))
  assert.ok(Object.isFrozen(events))
  for (const rows of [session.log, events]) {
    assert.equal(typeof getter(rows[0]), 'function')
    assert.equal(getter(rows[0]), getter(rows[3]))
    assert.equal(getter(rows[1]), getter(rows[2]))
    assert.notEqual(getter(rows[0]), getter(rows[1]))
    for (const key of ['content', 'meta']) assert.equal(typeof getter(rows[3], key), 'function')
    assert.equal(JSON.stringify(rows), original)
    assert.deepEqual(structuredClone(rows), expected)
    assert.throws(() => { rows[3].data.meta.lines[0].i++ }, TypeError)
    assert.throws(() => { rows[0].data.arguments.arg = 'x' }, TypeError)
    assert.ok(Object.isFrozen(rows[3].data) && Object.isFrozen(rows[3]))
  }
})

test('different arguments, owners and interrupted calls never substitute another payload', () => {
  const a = dshBuildPtcHistory(Object.freeze)
  const b = dshBuildPtcHistory(Object.freeze)
  const first = a(event(start, 'a'))
  assert.notEqual(getter(first), getter(b(event(end, 'a'))))
  const different = a(event(end, 'a', big + '!'))
  assert.notEqual(getter(first), getter(different))
  assert.equal(different.data.arguments.arg, big + '!')
  const pending = a(event(start, 'b'))
  a({ type: 'turn/end' })
  assert.notEqual(getter(pending), getter(a(event(end, 'b'))))
  const normal = event('tool/result', 'x')
  assert.equal(a(normal), normal)
})

test('the serialized byte threshold includes exactly 4096 bytes', () => {
  const pack = dshBuildPtcHistory(Object.freeze)
  const build = size => event(end, 'a', 'a'.repeat(size - serialize({ arg: 'a'.repeat(4000) }).length + 4000))
  const below = build(4095)
  assert.equal(serialize(below.data.arguments).length, 4095)
  assert.equal(pack(below), below)
  const at = build(4096)
  assert.equal(serialize(at.data.arguments).length, 4096)
  assert.ok(getter(pack(at)))
})

test('deep payloads keep their original readable data even when V8 decoding would overflow', () => {
  const pack = dshBuildPtcHistory(Object.freeze)
  function nested(n) {
    let data = big
    while (n--) data = Object.freeze({ child: data })
    return { type: end, data: { arguments: data, subCallId: 'deep' } }
  }
  assert.ok(getter(pack(nested(128))))
  for (const n of [129, 1800, 5000]) {
    const input = nested(n)
    assert.equal(pack(input), input)
  }
})

test('scanner packs runs and final events once, with a single temporary decode slot', async () => {
  const { Scanner } = await load(patchText(cold, 'cold'))
  const values = []
  let checks = 0
  const scanner = new Scanner({ restore: { collector: { values }, finish() {
    values.push(event(end, 'b'))
    return { events: values, validate(rows) {
      checks++
      assert.equal(getter(rows[0]), getter(rows[2]))
      assert.equal(getter(rows[1]), getter(rows[3]))
      const before = rows[0].data.arguments
      assert.equal(before, rows[2].data.arguments)
      assert.notEqual(before, rows[1].data.arguments)
      assert.notEqual(before, rows[0].data.arguments)
      assert.ok(Object.isFrozen(before))
    } }
  } } })
  scanner.add([event(start, 'a'), event(start, 'b')], 100)
  const first = getter(values[0])
  assert.equal(typeof first, 'function')
  scanner.add([event(end, 'a')], 200)
  const { events } = scanner.finish()
  assert.equal(checks, 1)
  assert.equal(events, values)
  assert.equal(getter(events[0]), first)
  const a = events[0].data.arguments
  assert.equal(events[1].data.arguments.arg, big)
  assert.equal(a, events[2].data.arguments)
})

test('relationship failure is preserved and never poisons a later scanner', async () => {
  const { Scanner } = await load(patchText(cold, 'cold'))
  const values = []
  const scanner = new Scanner({ restore: { collector: { values }, finish: () => ({
    events: values, validate(rows) { assert.deepEqual(rows[0].data.arguments, rows[1].data.arguments) },
  }) } })
  scanner.add([event(start, 'a'), event(end, 'a', big + 'changed')], 8)
  assert.throws(() => scanner.finish(), assert.AssertionError)
  assert.ok(!Object.isFrozen(values))
})

test('v4 preserves all three ordered passes, including inherited compaction state, across yields', async () => {
  const source = patchText(v4, 'v4')
  assert.equal(patchText(source, 'v4'), source)
  assert.throws(() => patchText(source.replace('yield* state.dshOrphans();', ''), 'v4'), /partial/)
  assert.throws(() => patchText(v4 + v4, 'v4'), /lifecycle call sites/)
  assert.throws(() => patchText(v4 + 'new Relationships(a, b)', 'v4'), /lifecycle call sites/)
  assert.throws(() => patchText(cold.replace('node:timers/promises', 'other'), 'cold'), /scheduler/)
  assert.throws(() => patchText(cold + 'scanLog(bytes)', 'cold'), /call sites/)
  assert.throws(() => patchText(cold.replace('dsh-session-format-v3-to-v4', 'other'), 'cold'), /native validation steps/)
  assert.throws(() => patchText(v4 + 'assertV4LifecycleRelationships(a, b)', 'v4'), /lifecycle call sites/)
  const original = await load(v4)
  const { assertReleasedV4Relationships: sync, dshBuildV4Steps: steps } = await load(source)
  const events = [{ type: 'compaction/start', seq: 4, id: 'x' }, { type: 'ignored', bad: true },
    { type: 'session/end-seed' }, { type: 'end', id: 'y' }]
  const known = new Set(['compaction/start', 'session/end-seed', 'end'])
  const seen = []
  const artifact = { events, accept(row, orphans) { assert.ok(orphans.has(4)); seen.push(row.type) } }
  assert.equal(sync(artifact, known), undefined)
  assert.deepEqual(seen.splice(0), events.map(e => e.type))
  assert.equal([...steps(artifact, known)].length, 3 * events.length)
  assert.deepEqual(seen.splice(0), events.map(e => e.type))
  events.at(-1).id = 'x'
  for (const validate of [original.assertReleasedV4Relationships, sync, () => [...steps(artifact, known)]]) {
    assert.throws(() => validate(artifact, known), /duplicate id/)
  }
  assert.deepEqual(seen, [])
})

test('sliced validation aborts at the next pause, closes the iterator and never publishes a prefix', async () => {
  const controller = new AbortController()
  const values = [], scanned = new WeakMap()
  let now = 0, pauses = 0, closed = false, replay, visited = 0
  const scheduler = { async yield() { pauses++; controller.abort() } }
  const capture = (_, state) => { replay = state; return row => row }
  const scanner = dshBuildScanner({ values }, Object.freeze, capture, scanned, scheduler, { now: () => now })
  function* steps() {
    try {
      replay.last = { value: {} }
      for (let i = 0; i < 3; i++) { visited++; now += 100; yield }
    } finally { closed = true }
  }
  await assert.rejects(scanner.checkAsync(values, 91, steps(), controller.signal), { name: 'AbortError' })
  assert.deepEqual({ pauses, visited, closed }, { pauses: 1, visited: 1, closed: true })
  assert.equal(scanned.has(values), false)
  assert.equal(replay.checking, false)
  assert.equal(replay.last, undefined)
  const fresh = dshBuildScanner({ values }, Object.freeze, capture, scanned, scheduler, { now: () => now })
  await fresh.checkAsync(values, 91, [])
  assert.equal(scanned.get(values), 91)
  assert.equal(pauses, 1)
})

test('async restore keeps the native iterator across pauses and rejects a late exception', async () => {
  const { dshBuildV4Steps } = await load(patchText(v4, 'v4'))
  const events = [{ type: 'compaction/start', seq: 9 }, { type: 'session/end-seed' }]
  const known = new Set(events.map(row => row.type))
  const scanned = new WeakMap()
  let pauses = 0, now = 0, visits = 0
  const scheduler = { async yield() { pauses++; assert.equal(scanned.has(events), false) } }
  const scanner = dshBuildScanner({ values: events }, Object.freeze, () => row => row, scanned, scheduler,
    { now: () => (now += 100) })
  const error = new Error('late relationship mismatch')
  const artifact = { events, accept(row, orphans) {
    assert.ok(orphans.has(9))
    visits++
    if (row === events[1]) throw error
  } }
  await assert.rejects(scanner.checkAsync(events, 33, dshBuildV4Steps(artifact, known)), e => e === error)
  assert.equal(visits, 2)
  assert.equal(pauses, 6)
  assert.equal(scanned.has(events), false)
})

test('async and synchronous finish both reject a mismatched pair; plain restore awaits validation', async () => {
  const { Scanner, Backend } = await load(patchText(cold, 'cold'))
  const corrupt = () => {
    const values = [event(start, 'a'), event(end, 'a', big + 'changed')]
    return { restore: { collector: { values }, finish: () => ({ events: values,
      validate(rows) { assert.deepEqual(rows[0].data.arguments, rows[1].data.arguments) },
    }) } }
  }
  assert.throws(() => new Scanner(corrupt()).finish(), assert.AssertionError)
  await assert.rejects(new Scanner(corrupt()).finishAsync(), assert.AssertionError)
  const backend = Object.assign(new Backend(), { compression: 'plain' })
  await assert.rejects(backend.decodeStoredLog('path', 'id', corrupt(), 1), assert.AssertionError)
  assert.equal(backend.coldLogMemo.get('id'), undefined)
})

test('frame scheduling rejects missing, duplicate and disconnected deadlines', () => {
  const budget = 'const ZSTD_DECODE_YIELD_INTERVAL_MS = 500;'
  assert.throws(() => patchText(cold.replace(budget, ''), 'cold'), /cooperative frame budget.*found 0/)
  assert.throws(() => patchText(cold + budget, 'cold'), /cooperative frame budget.*found 2/)
  for (const source of [cold, patchText(cold, 'cold')]) {
    for (const anchor of ['let yieldDeadline', 'performance.now() >= yieldDeadline', 'await scheduler.yield();',
      'yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;']) {
      assert.throws(() => patchText(source.replace(anchor, 'changed'), 'cold'), /frame scheduling/)
    }
    const pause = 'await scheduler.yield();\n\t\t\t\t\tsignal?.throwIfAborted();'
    assert.throws(() => patchText(source.replace(pause, 'await scheduler.yield();'), 'cold'), /cancellation/)
  }
  const quoted = cold.replaceAll("'", '"')
  const patched = patchText(quoted, 'cold')
  assert.equal(patchText(patched, 'cold'), patched)
  assert.throws(() => patchText(patched.replace('DSH_HISTORY_COOPERATIVE', 'other'), 'cold'), /partial/)
})

// Isolate the environment, clock and scheduler inside the fixture module.
async function frameBackend(flag, onPause) {
  const source = patchText(cold, 'cold').replace("import { scheduler } from 'node:timers/promises'", [
    `const process = { env: { DSH_HISTORY_COOPERATIVE: ${JSON.stringify(flag)} } }`,
    'const performance = { now: () => trace.now }',
    'const scheduler = { async yield() { trace.pause() } }',
  ].join('\n'))
  const { Backend, trace } = await load(source)
  const pauses = []
  Object.assign(trace, { now: 0, decoded: [], decoders: 0, closed: 0, finished: 0,
    onFrame(frame) { trace.now += frame.ms ?? 0 },
    pause() {
      pauses.push(trace.decoded.length)
      trace.now += 1000 // Time spent waiting must not count toward the next slice.
      onPause?.()
    },
  })
  return { backend: Object.assign(new Backend(), { compression: 'zstd' }), trace, pauses }
}

test('only explicit opt-in shortens native frame slices, including resets and the final boundary', async () => {
  const frames = ['header', { ms: 3.75 }, { ms: 0.25 }, { ms: 3 }, { ms: 493 }, { ms: 501 }]
  for (const [flag, expected] of [[undefined, [5]], ['0', [5]], ['true', [5]], ['1', [3, 5]]]) {
    const { backend, trace, pauses } = await frameBackend(flag)
    const result = await backend.readZstdPrefix(frames)
    assert.deepEqual(pauses, expected)
    assert.deepEqual(result.complete, frames)
    assert.deepEqual(trace.decoded, frames)
    assert.deepEqual([trace.decoders, trace.closed, trace.finished], [1, 1, 1])
  }
})

test('a resumed block checks elapsed time from its first frame and reuses the scanner', async () => {
  const { backend, pauses, trace } = await frameBackend('1')
  const first = { frames: ['header', { ms: 7 }], final: false }
  const scanner = await backend.readZstdPrefix([], undefined, first)
  assert.deepEqual(pauses, [])
  assert.equal(trace.finished, 0)
  const last = { frames: [{ ms: 4 }, { ms: 9 }], scanner, final: true }
  const result = await backend.readZstdPrefix([], undefined, last)
  assert.deepEqual(pauses, [3])
  assert.deepEqual(result.complete, [...first.frames, ...last.frames])
  assert.deepEqual([trace.decoders, trace.closed, trace.finished], [2, 2, 1])
})

test('abort at a frame pause closes the decoder before reading or publishing more data', async () => {
  const controller = new AbortController()
  const { backend, pauses, trace } = await frameBackend('1', () => controller.abort())
  const frames = ['header', { ms: 4 }, { ms: 1 }]
  await assert.rejects(backend.decodeStoredLog('log', 'id', frames, 1, controller.signal), { name: 'AbortError' })
  assert.deepEqual(pauses, [2])
  assert.deepEqual(trace.decoded, frames.slice(0, 2))
  assert.deepEqual([trace.decoders, trace.closed, trace.finished], [1, 1, 0])
  assert.equal(backend.coldLogMemo.get('id'), undefined)
  await assert.rejects(backend.readZstdPrefix(frames, controller.signal), { name: 'AbortError' })
  assert.equal(trace.decoders, 1)
})

test('batched restore consumes one header and only repairs the final partial frame at its absolute offset', async () => {
  const { Backend } = await load(patchText(cold, 'cold'))
  const backend = new Backend()
  const read = (frames, scanner, tail, final) => backend.readZstdPrefix(Buffer.from('data'), undefined,
    { frames, scanner, tornStart: tail, final, offset: 100 })
  await assert.rejects(read([], undefined, 0, true), /missing header/)
  const first = await read(['header', 'a'], undefined, 2, false)
  const next = await read(['b', 'c'], first, undefined, false)
  const result = await read([], next, 0, true)
  assert.deepEqual(result.complete, ['header', 'a', 'b', 'c'])
  assert.equal(result.tornTruncateTo, 100)
  assert.equal(result.tail.toString(), 'data')
  const batch = { parsed: await read(['d'], next, 3, true) }
  assert.equal(batch.parsed.tornTruncateTo, 103)
  assert.equal(batch.parsed.tail.toString(), 'a')
  const stored = await backend.decodeStoredLog('p', 'id', undefined, 1, undefined, batch)
  assert.deepEqual(stored.events, ['header', 'a', 'b', 'c', 'd'])
  await assert.rejects(backend.decodeStoredLog('p', 'id', undefined, 1, undefined, { error: Error('broken') }), /broken/)
})

test('persistence read handoff expires on a changed revision and is released on close', async () => {
  const { Backend, info } = await load(patchText(cold, 'cold'))
  const backend = new Backend()
  const handle = Object.assign(new Backend(), { id: 'a', storage: backend })
  backend.releaseHandle = () => {}
  const first = await backend.open('a', { sourcePath: 'file' })
  handle.handoff(first)
  assert.equal(await handle.read('file'), first)
  assert.equal(backend.calls, 1)
  assert.equal(handle.state.dshFirstRead, undefined)
  handle.handoff(first)
  info.revision++
  assert.notEqual(await handle.read('file'), first)
  assert.equal(backend.calls, 2)
  handle.handoff(first)
  handle.close()
  assert.equal(handle.state.dshFirstRead, undefined)
})

async function observationFixture() {
  const { SessionObservationReader } = await load(patchText(query, 'query'))
  const reader = new SessionObservationReader()
  const source = { identity: 'p', revision: 1, sizeBytes: 16, stats: 0, opens: 0,
    stat() { this.stats++; return { revision: this.revision, sizeBytes: this.sizeBytes } },
  }
  reader.ctx = { get: () => source, sessions: { get: () => undefined } }
  reader.loadSource = async () => ({ seq: ++source.opens })
  return { reader, source, observe: signal => reader.read('A', { signal }) }
}

test('growth on open retries the new generation once and charges its actual size', async () => {
  const { reader, source, observe } = await observationFixture()
  reader.loadSource = async () => {
    source.revision = 2
    source.sizeBytes = 142447693
    return { seq: ++source.opens }
  }
  const [a, b] = await Promise.all([observe(), observe()])
  assert.equal(source.opens, 2)
  assert.equal(a.entry, b.entry)
  assert.equal(a.entry.revision, 2)
  assert.equal(a.entry.dshBytes, source.sizeBytes)
  a.release(); b.release()
  assert.equal(reader.cache.size, 0)
})

test('unstable size, generation or backend cannot poison the cache or loop', async () => {
  for (const field of ['revision', 'sizeBytes', 'identity']) {
    const { reader, source, observe } = await observationFixture()
    reader.loadSource = async () => { source[field] += 1; return { seq: ++source.opens } }
    await assert.rejects(observe(), { code: 'SESSION_QUERY_SOURCE_CONFLICT' })
    assert.equal(source.opens, 2)
    assert.equal(reader.cache.size, 0)
  }
})

test('a late stale read cannot replace a newer entry, even if its last stat is stale', async () => {
  const { reader, source, observe } = await observationFixture()
  const slow = Promise.withResolvers(), started = Promise.withResolvers()
  const stat = source.stat.bind(source)
  source.stat = () => {
    const snapshot = stat()
    if (source.stats !== 2) return snapshot
    started.resolve()
    return slow.promise.then(() => snapshot)
  }
  const old = observe()
  await started.promise
  source.revision++
  const recent = await observe()
  slow.resolve()
  const late = await old
  assert.equal(late.entry, recent.entry)
  assert.equal(source.opens, 2)
  recent.release(); late.release()
})

test('post-load cancellation and failed revalidation leave no entry behind', async () => {
  const { reader, source, observe } = await observationFixture()
  const controller = new AbortController()
  const stat = source.stat.bind(source)
  source.stat = () => {
    const snapshot = stat()
    if (source.stats === 2) controller.abort()
    if (source.stats === 4) throw Error('stat failed')
    return snapshot
  }
  await assert.rejects(observe(controller.signal), /query aborted/)
  await assert.rejects(observe(), /stat failed/)
  assert.equal(reader.cache.size, 0)
  const ok = await observe()
  ok.release()
  assert.equal(source.opens, 3)
})

test('observations share one open but own their leases, discard failures and classify aborts', async () => {
  const { reader, source } = await observationFixture()
  source.sizeBytes = 10 ** 9
  let calls = 0
  const wait = Promise.withResolvers()
  reader.loadSource = () => { calls++; return wait.promise }
  const observe = (signal, project = () => {}) => reader.read('A', { signal, project })
  const controller = new AbortController()
  const abandoned = observe(controller.signal), first = observe(), second = observe()
  controller.abort()
  await assert.rejects(abandoned, /query aborted/)
  wait.resolve({ seq: 3 })
  const a = await first, b = await second
  assert.equal(calls, 1)
  assert.equal(a.entry, b.entry)
  a.release()
  assert.equal(reader.cache.size, 1)
  b.release()
  assert.equal(reader.cache.size, 0)
  await assert.rejects(observe(undefined, () => { throw Error('invalid') }), /invalid/)
  assert.equal(reader.cache.size, 0)
  const c = await observe()
  assert.equal(calls, 3)
  c.release()
})

for (const [kind, source, anchor] of [['query', query, 'this.loadSource('], ['resume', resume, 'policy:']]) {
  test(`${kind} guards missing, repeated and partial changes across both quotation styles`, () => {
    for (const code of [source, source.replaceAll('"', "'")]) {
      const patched = patchText(code, kind)
      assert.equal(patchText(patched, kind), patched)
      assert.throws(() => patchText(code.replace(anchor, 'missing'), kind))
      assert.throws(() => patchText(code + code, kind))
      assert.throws(() => patchText(patched.replace(kind === 'query' ? 'dshRead =' : 'default(1)', 'changed'), kind))
      if (kind === 'resume') {
        assert.match(patched, /policySchema.default\(['"]ask['"]\)/)
        assert.match(patched, /concurrency: .*default\(1\)/)
      }
    }
  })
}
