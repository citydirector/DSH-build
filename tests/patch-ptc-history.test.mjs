import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serialize } from 'node:v8'
import { dshBuildPtcHistory, patchHistory, patchText, verifyHistory } from '../portable/patch-ptc-history.mjs'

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
export { Session }`
const cold = `
const COLD_LOG_MEMO_MAX_ENTRIES = 2
const KNOWN_SESSION_EVENT_TYPES = new Set()
function assertReleasedV4Relationships(artifact) { artifact.validate?.(artifact.events) }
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
    const artifact = this.restore.finish()
    assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES);
    return freezeStoredEvents(artifact.events)
  }
}
const fileRevision = info => info.revision
let info = { size: 8, revision: 1 }
const stat = async () => info
const readStableJsonlFile = async () => ({ identity: info, bytes: Buffer.alloc(1) })
class Backend {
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
    const decodedFrames = frames.values()
    const SessionLogScanner = class {
      constructor(header) { this.data = [header] }
      checkpoint() { return this.data }
    }
    const headerFrame = decodedFrames.next();
			const scanner = new SessionLogScanner(headerFrame.value);
			let remainingFrames = frames.length - 1;
    for (const frame of decodedFrames) scanner.data.push(frame)
    const complete = scanner.checkpoint();
    if (tornStart === undefined) return { complete }
    return { complete, tornTruncateTo: tornStart, tail: buffer.subarray(tornStart) }
  }
  async decodeStoredLog(path, expectedId, buffer, revision, signal) {
    this.calls++
    let parsed
    if (this.compression === "zstd") parsed = await this.readZstdPrefix(buffer, signal);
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
const hasCode = (e, c) => e.code === c
function throwIfObservationAborted(signal) { if (signal?.aborted) throw Error('query aborted') }
var SessionObservationReader = class {
  cache = new Map()
  cacheCapacity = 5
  async read(sessionId, snapshot, signal, persistence, project) {
    const { revision } = snapshot
    let entry = this.cachedEntry(persistence.identity, sessionId, revision)
    if (!entry) {
      let data
      try { data = await this.loadSource(sessionId, signal); } catch (error) {
        if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error;
        throw Error('corrupt')
      }
      throwIfObservationAborted(signal)
      entry = {
					persistedEventCount: data.persistedEventCount ?? data.seq,
        data, revision, owner: persistence.identity, refs: 0,
      }
      this.store(sessionId, entry);
    }
    const projections = project(entry)
    return this.preparedLease(sessionId, entry, projections);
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

const load = text => import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'))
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
    const f = path('session', 'session-format')
    mkdirSync(path('core', 'session'), { recursive: true })
    for (const dir of [a, b, c, d, f]) mkdirSync(dir, { recursive: true })
    const file = dir => join(dir, 'index.js')
    writeFileSync(file(a), live)
    writeFileSync(file(c), query)
    writeFileSync(file(d), resume)
    writeFileSync(file(f), format)
    writeFileSync(file(b), cold.replace('for (const event of events)', 'changed'))
    assert.throws(() => patchHistory(base), /expected exactly 1 occurrence.*found 0/)
    assert.equal(readFileSync(file(a), 'utf8'), live)
    writeFileSync(file(b), cold)
    writeFileSync(file(d), resume.replace('policy:', 'changed:'))
    assert.throws(() => patchHistory(base), /resume|recovery/)
    assert.equal(readFileSync(file(b), 'utf8'), cold)
    writeFileSync(file(d), resume)
    assert.equal(patchHistory(base), 4)
    assert.equal(patchHistory(base), 0)
    const access = { exists: () => mode !== 'legacy', read: p => readFileSync(file(
      p.includes('jsonl') ? b : p.includes('query') ? c : p.includes('resume') ? d : p.includes('format') ? f : a), 'utf8') }
    verifyHistory(access)
    writeFileSync(file(f), format.replace('this.decoder', 'other'))
    assert.throws(() => verifyHistory(access), /collector/)
    writeFileSync(file(f), format)
    writeFileSync(file(a), live)
    assert.throws(() => verifyHistory(access), /missing live/)
  }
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

test('observations share one open but own their leases, discard failures and classify aborts', async () => {
  const { SessionObservationReader } = await load(patchText(query, 'query'))
  const reader = new SessionObservationReader()
  let calls = 0
  const wait = Promise.withResolvers()
  reader.loadSource = () => { calls++; return wait.promise }
  const observe = (signal, project = () => {}) => reader.read('A', { revision: 1, sizeBytes: 10 ** 9 }, signal, { identity: 'p' }, project)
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
