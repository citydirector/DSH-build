import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import v8 from 'node:v8'
import vm from 'node:vm'
import { dshBuildPacked } from '../portable/lib/history-packed.mjs'

const builtin = name => process.getBuiltinModule(name)

let gcFn = typeof globalThis.gc === 'function' ? globalThis.gc : null
if (!gcFn) {
  try {
    v8.setFlagsFromString('--expose_gc')
    gcFn = vm.runInNewContext('gc')
  } catch {}
}

function freeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) freeze(value[key])
  return value
}

function event(seq, data, extra = {}) {
  return freeze({ type: 'user/message', seq, time: 1000 + seq, data: freeze(data), surfaceOp: 'append', ...extra })
}

function makeBudget(options = {}) {
  const calls = { reserve: [], retain: [], drop: [], touch: [], evict: [], release: 0 }
  const entries = new Map()
  const budget = {
    calls,
    entries,
    reserve(kind, bytes) {
      calls.reserve.push([kind, bytes])
      if (typeof options.reserve === 'function') return options.reserve(kind, bytes)
      if (options.reserve === false) return null
      return () => { calls.release += 1 }
    },
    retain(key, bytes, evict) {
      calls.retain.push([key, bytes])
      if (options.retain === false) return false
      entries.set(key, { bytes, evict })
      return true
    },
    drop(key) {
      calls.drop.push(key)
      const entry = entries.get(key)
      if (!entry) return false
      entries.delete(key)
      calls.evict.push(key)
      entry.evict()
      return true
    },
    touch(key) { calls.touch.push(key) },
    evictKey(key) {
      const entry = entries.get(key)
      if (!entry) return false
      entries.delete(key)
      entry.evict()
      return true
    },
  }
  return budget
}

test('packs frozen events by page losslessly, preserving enumerable properties and freeze semantics', async () => {
  const originals = [
    event(0, { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
    event(1, { message: { role: 'assistant', content: [{ type: 'text', text: 'world'.repeat(80) }] }, usage: { input: 12, output: 34 } }),
    event(2, { nested: { a: [1, 2, { b: true }], c: null, d: -0, e: 1.5 }, text: 'x'.repeat(300) }, { sourceEventSeqs: freeze([0, 1]), ignorable: false }),
    event(3, { message: { role: 'user', content: 'unicode 中文 🚀' } }),
    event(4, { turn: 1, step: 2 }),
    event(5, { message: { role: 'user', content: 'tail-one' } }),
    event(6, { message: { role: 'user', content: 'tail-two' } }),
  ]
  const events = originals.slice()
  const log = originals.slice()
  const budget = makeBudget()
  const packed = dshBuildPacked(builtin, budget)
  const handle = packed.open({ events, mirrors: [log], tail: 2, pageBytes: 512 })
  const stats = handle.sync()
  assert.equal(stats.packed, 5)
  assert.ok(stats.pages >= 2, 'small pageBytes should produce multiple pages')
  assert.ok(stats.bytes > 0 && stats.rawBytes > 0)
  assert.equal(stats.skipped, 0)

  for (let i = 0; i < 5; i++) {
    const shell = events[i]
    const original = originals[i]
    assert.notEqual(shell, original)
    assert.equal(log[i], shell, 'mirror array holds the same shell')
    assert.equal(Object.isFrozen(shell), true)
    assert.deepEqual(Object.keys(shell), Object.keys(original))
    assert.deepEqual(Object.getOwnPropertyNames(shell), Object.getOwnPropertyNames(original))
    for (const key of Object.keys(original)) {
      const d = Object.getOwnPropertyDescriptor(shell, key)
      assert.equal(d.enumerable, true)
      assert.equal(d.configurable, false)
      if (key === 'data') {
        assert.equal(typeof d.get, 'function')
        assert.equal('value' in d, false)
      } else {
        assert.equal(d.writable, false)
        assert.equal(d.value, original[key])
      }
    }
    const data = shell.data
    assert.equal(Object.isFrozen(data), true)
    assert.deepEqual(data, original.data)
    assert.equal(JSON.stringify(shell), JSON.stringify(original))
    assert.equal(JSON.stringify(data), JSON.stringify(original.data))
    if (data.nested) {
      assert.equal(Object.isFrozen(data.nested), true)
      assert.equal(Object.isFrozen(data.nested.a), true)
      assert.equal(Object.isFrozen(data.nested.a[2]), true)
    }
    assert.throws(() => { shell.seq = 99 }, TypeError)
  }
  assert.equal(events[5], originals[5])
  assert.equal(events[6], originals[6])
  assert.equal(log[5], originals[5])
  assert.equal(events[0].data === events[0].data, true, 'same-job decode cache returns the same object')
  assert.equal(budget.calls.retain.length > 0, true)
  assert.equal(typeof budget.calls.retain[0][0], 'object', 'decoded cache key is the page object')
  assert.equal(budget.calls.reserve.every(([kind]) => kind === 'packed'), true)
  assert.equal(budget.calls.release, budget.calls.reserve.length, 'in-flight compression reservation released')
  const again = handle.sync()
  assert.equal(again.packed, stats.packed, 'sync is idempotent')
  await tick()
  assert.equal(budget.entries.size, 0, 'decoded cache released at microtask checkpoint')
  assert.ok(budget.calls.drop.length > 0)
})

test('skips events whose data already carries PTC accessor getters without invoking them', async () => {
  let calls = 0
  const payload = freeze({ huge: 'p'.repeat(5000) })
  const data = {}
  Object.defineProperty(data, 'subCallId', { enumerable: true, value: 'call-1' })
  Object.defineProperty(data, 'arguments', {
    enumerable: true,
    get() { calls += 1; return payload },
  })
  Object.defineProperty(data, 'content', { enumerable: true, value: 'small' })
  Object.freeze(data)
  const ptc = freeze({ type: 'tool/ptc-dispatch-start', seq: 0, time: 10, data })
  const normal = event(1, { message: { role: 'user', content: 'plain' } })
  const events = [ptc, normal]
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, tail: 0, pageBytes: 128 })
  const stats = handle.sync()
  assert.equal(calls, 0, 'getter must not run while packing')
  assert.equal(events[0], ptc, 'accessor-bearing event stays untouched')
  assert.notEqual(events[1], normal)
  assert.equal(stats.packed, 1)
  assert.equal(stats.skipped, 1)
  handle.sync()
  assert.equal(calls, 0, 'repeated sync still does not expand the getter')
  assert.equal(events[0].data.arguments, payload)
  assert.equal(calls, 1)
  const source = readFileSync(fileURLToPath(new URL('../portable/lib/history-packed.mjs', import.meta.url)), 'utf8')
  assert.equal(/\bnew\s+(?:WeakRef|FinalizationRegistry)\b|\.deref\(/.test(source), false, 'no weak references in the packer')
  await tick()
})

test('protects the hot tail and pin boundary, and packs older events as the session grows', async () => {
  const originals = Array.from({ length: 6 }, (_, i) => event(i, { message: { role: 'user', content: 'm' + i + ':' + 'z'.repeat(120) } }))
  const events = originals.slice()
  const log = originals.slice()
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, mirrors: [log], tail: 2, pageBytes: 256 })

  let stats = handle.sync({ pin: 2 })
  assert.equal(stats.packed, 2)
  assert.notEqual(events[0], originals[0])
  assert.notEqual(events[1], originals[1])
  for (let i = 2; i < 6; i++) assert.equal(events[i], originals[i], 'unpersisted and hot events stay raw')

  for (let i = 6; i < 10; i++) {
    const e = event(i, { message: { role: 'user', content: 'm' + i + ':' + 'z'.repeat(120) } })
    events.push(e)
    log.push(e)
  }
  stats = handle.sync({ pin: 6 })
  assert.equal(stats.packed, 6)
  for (let i = 2; i < 6; i++) assert.notEqual(events[i], originals[i])
  for (let i = 6; i < 10; i++) assert.equal(events[i].data.message.content.startsWith('m' + i + ':'), true)
  assert.equal(events[6].data !== undefined, true)

  stats = handle.sync({ pin: 10 })
  assert.equal(stats.packed, 8)
  assert.equal(log[0], events[0])
  assert.equal(log[7], events[7])
  assert.equal(events[8].seq, 8)
  assert.equal(events[9].seq, 9)
  for (let i = 0; i < 8; i++) {
    assert.equal(Object.isFrozen(events[i]), true)
    assert.equal(Object.isFrozen(events[i].data), true)
    assert.equal(events[i].seq, i)
    assert.equal(log[i], events[i])
  }
  await tick()
})

test('budget: reserve covers compression only; retain/evict/touch/drop cover the decoded cache', async () => {
  const originals = [event(0, { text: 'a'.repeat(400) }), event(1, { text: 'b'.repeat(400) })]
  const events = originals.slice()
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, tail: 0, pageBytes: 64 })
  handle.sync()
  assert.ok(budget.calls.reserve.length >= 2)
  assert.equal(budget.calls.retain.length, 0, 'no decoded cache is registered before any data read')
  assert.equal(budget.calls.release, budget.calls.reserve.length)
  const first = events[0].data
  assert.equal(budget.calls.retain.length, 1)
  const pageKey = budget.calls.retain[0][0]
  assert.equal(typeof pageKey, 'object')
  assert.ok(budget.calls.retain[0][1] > 0)
  assert.equal(budget.entries.has(pageKey), true)
  assert.equal(events[0].data, first)
  assert.deepEqual(budget.calls.touch, [pageKey])

  budget.evictKey(pageKey)
  assert.equal(budget.entries.has(pageKey), false)
  const afterEvict = events[0].data
  assert.deepEqual(afterEvict, originals[0].data, 'compressed page stays readable after decoded cache eviction')
  assert.equal(Object.isFrozen(afterEvict), true)
  assert.equal(budget.calls.retain.length, 2, 'evicted page decodes again on next read')
  assert.equal(budget.calls.retain[1][0], pageKey, 'same page object key')

  await tick()
  assert.equal(budget.entries.size, 0)
  assert.ok(budget.calls.drop.includes(pageKey))
  assert.deepEqual(events[1].data, originals[1].data, 'other page still readable')
  await tick()
})

test('budget refusal degrades safely: reserve null defers the page, retain false skips caching', async () => {
  let allowReserve = false
  const originals = [event(0, { text: 'r'.repeat(300) }), event(1, { text: 's'.repeat(300) })]
  const events = originals.slice()
  const budget = makeBudget({ reserve: () => (allowReserve ? () => { budget.calls.release += 1 } : null), retain: false })
  const handle = dshBuildPacked(builtin, budget).open({ events, tail: 0, pageBytes: 64 })
  let stats = handle.sync()
  assert.equal(stats.packed, 0)
  assert.equal(stats.cursor, 0)
  assert.equal(events[0], originals[0])
  assert.equal(budget.calls.retain.length, 0)

  allowReserve = true
  stats = handle.sync()
  assert.equal(stats.packed, 2)
  assert.equal(budget.calls.release, 2, 'only accepted reservations are released')
  assert.deepEqual(events[0].data, originals[0].data)
  assert.equal(budget.calls.retain.length, 1, 'decoded cache registration attempted')
  assert.equal(budget.entries.size, 0, 'retain false means no cache entry')
  const a = events[0].data
  assert.equal(events[0].data === a, false, 'uncached page decodes per read')
  assert.deepEqual(events[0].data, originals[0].data)
  await tick()
})

test('skips deep, oversized, unfrozen and unserializable events while packing neighbours', async () => {
  let deep = { leaf: 'x' }
  for (let i = 0; i < 200; i++) deep = { next: deep }
  const deepEvent = event(0, deep)
  const bigEvent = event(1, { blob: 'q'.repeat(600) })
  const unfrozen = { type: 'user/message', seq: 2, time: 3, data: freeze({ text: 'raw' }) }
  const badData = { fn: () => 1, ok: true }
  const badEvent = event(3, badData)
  let nestedGetterCalls = 0
  const inner = {}
  Object.defineProperty(inner, 'secret', { enumerable: true, get() { nestedGetterCalls += 1; return 'hidden' } })
  Object.freeze(inner)
  const nestedEvent = Object.freeze({ type: 'user/message', seq: 4, time: 5, data: Object.freeze({ nested: inner }) })
  const goodA = event(5, { message: { role: 'user', content: 'good-a' } })
  const goodB = event(6, { message: { role: 'user', content: 'good-b' } })
  const originals = [deepEvent, bigEvent, unfrozen, badEvent, nestedEvent, goodA, goodB]
  const events = originals.slice()
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, tail: 0, pageBytes: 1024, maxEventBytes: 400, maxDepth: 64 })
  const stats = handle.sync()
  assert.equal(stats.packed, 2)
  assert.equal(stats.skipped, 5)
  assert.equal(nestedGetterCalls, 0, 'nested getter is detected by descriptor and never invoked')
  assert.equal(events[0], deepEvent)
  assert.equal(events[1], bigEvent)
  assert.equal(events[2], unfrozen)
  assert.equal(events[3], badEvent)
  assert.equal(events[4], nestedEvent)
  assert.notEqual(events[5], goodA)
  assert.notEqual(events[6], goodB)
  assert.deepEqual(events[5].data, goodA.data)
  assert.deepEqual(events[6].data, goodB.data)
  let deepRef = events[0].data
  for (let i = 0; i < 200; i++) deepRef = deepRef.next
  assert.equal(deepRef.leaf, 'x')
  await tick()
})

test('synchronous snapshots, eventAt and message projections stay equivalent after packing', async () => {
  function derive(event) {
    if (event.type === 'user/message') return event.data
    if (event.type === 'assistant/message' || event.type === 'tool/result') return event.data.message
    return null
  }
  class FakeData {
    constructor(events) { this.events = events; this.eventsSnapshot = undefined }
    snapshotEvents(from = 0, to = this.events.length) {
      if (from === 0 && to === this.events.length) {
        this.eventsSnapshot ??= Object.freeze([...this.events])
        return this.eventsSnapshot
      }
      return Object.freeze(this.events.slice(from, to))
    }
    eventAt(seq) { return this.events[seq] }
    readEvents(from, to) { return Promise.resolve(this.snapshotEvents(from, to)) }
  }
  const originals = [
    event(0, { role: 'user', content: [{ type: 'text', text: 'ask' }] }),
    freeze({ type: 'turn/start', seq: 1, time: 11, data: freeze({ turn: 1 }) }),
    freeze({ type: 'assistant/message', seq: 2, time: 12, data: freeze({ message: freeze({ role: 'assistant', content: [{ type: 'text', text: 'answer '.repeat(60) }] }) }), surfaceOp: 'append' }),
    freeze({ type: 'tool/result', seq: 3, time: 13, data: freeze({ message: freeze({ role: 'tool', content: [{ type: 'text', text: 'result '.repeat(60) }] }) }), surfaceOp: 'append' }),
  ]
  const data = new FakeData(originals.slice())
  const session = { id: 's1', data, log: originals.slice(), derived: originals.map(derive).filter(Boolean) }
  const beforeSnapshot = data.snapshotEvents()
  const beforeDerived = session.derived.map(message => structuredClone(message))
  assert.equal(beforeSnapshot[0], originals[0])
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events: data.events, mirrors: [session.log], tail: 0, pageBytes: 128 })
  handle.sync()
  // The host clears the full-snapshot cache after in-place replacement.
  data.eventsSnapshot = undefined
  assert.equal(beforeSnapshot[0], originals[0], 'previously returned snapshot still holds valid old events')
  assert.deepEqual(beforeSnapshot.map(e => e.data), originals.map(e => e.data))
  for (let i = 0; i < originals.length; i++) {
    assert.equal(session.log[i], data.events[i])
    assert.equal(data.eventAt(i), data.events[i])
  }
  const afterSnapshot = data.snapshotEvents()
  assert.equal(afterSnapshot[0], data.events[0])
  assert.deepEqual(afterSnapshot.map(e => e.data), originals.map(e => e.data))
  assert.equal(Object.isFrozen(afterSnapshot), true)
  assert.equal(Object.isFrozen(afterSnapshot[2].data.message), true)
  const afterDerived = data.events.map(derive).filter(Boolean)
  assert.deepEqual(afterDerived, beforeDerived, 'message projections are unchanged')
  assert.deepEqual(session.derived, beforeDerived, 'already-derived messages stay valid')
  assert.deepEqual(afterDerived[0], afterSnapshot[0].data, 'derived user message equals decoded data')
  const readBack = await data.readEvents()
  assert.equal(readBack[2].data.message.content[0].text, originals[2].data.message.content[0].text)
  await tick()
})

test('a corrupt page reports its error per page and leaves other pages readable', async () => {
  const originals = [event(0, { text: 'c'.repeat(300) }), event(1, { text: 'd'.repeat(300) }), event(2, { text: 'e'.repeat(300) })]
  const events = originals.slice()
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, tail: 0, pageBytes: 64 })
  handle.sync()
  const firstPage = events[0].data
  assert.deepEqual(firstPage, originals[0].data)
  const pageKey = budget.calls.retain[0][0]
  await tick()
  budget.evictKey(pageKey)
  pageKey.bytes = Buffer.from([1, 2, 3])
  assert.throws(() => events[0].data, Error)
  let firstError
  try { void events[0].data } catch (error) { firstError = error }
  let secondError
  try { void events[0].data } catch (error) { secondError = error }
  assert.equal(firstError, secondError, 'page error is remembered')
  assert.deepEqual(events[2].data, originals[2].data, 'another page still decodes')
  await tick()
})

test('packing releases the original event and data references for collection', { skip: !gcFn }, async () => {
  const events = [event(0, { message: { role: 'user', content: 'g'.repeat(500) } })]
  let first = events[0]
  const eventRef = new WeakRef(first)
  const dataRef = new WeakRef(first.data)
  const expected = JSON.stringify(first.data)
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, tail: 0, pageBytes: 256 })
  handle.sync()
  first = null
  for (let i = 0; i < 3; i++) {
    await tick()
    gcFn()
  }
  assert.equal(eventRef.deref(), undefined, 'original event is collectable after replacement')
  assert.equal(dataRef.deref(), undefined, 'original data is collectable after page compression')
  assert.equal(JSON.stringify(events[0].data), expected)
  assert.equal(Object.isFrozen(events[0].data), true)
  await tick()
})

test('start skips an already restored prefix and the getter closure holds neither events nor the handle', async () => {
  const originals = Array.from({ length: 6 }, (_, i) => event(i, { text: 's' + i + ':' + 'w'.repeat(150) }))
  const events = originals.slice()
  const log = originals.slice()
  const budget = makeBudget()
  const handle = dshBuildPacked(builtin, budget).open({ events, mirrors: [log], tail: 0, start: 4, pageBytes: 128 })
  const stats = handle.sync()
  assert.equal(stats.packed, 2)
  for (let i = 0; i < 4; i++) {
    assert.equal(events[i], originals[i], 'prefix before start is untouched')
    assert.equal(log[i], originals[i])
  }
  assert.notEqual(events[4], originals[4])
  assert.notEqual(events[5], originals[5])
  assert.equal(log[4], events[4])
  assert.deepEqual(events[4].data, originals[4].data)
  assert.deepEqual(events[5].data, originals[5].data)

  const clamped = dshBuildPacked(builtin, makeBudget()).open({ events: originals.slice(), tail: 0, start: 99 })
  assert.equal(clamped.sync().packed, 0, 'start past the end packs nothing')

  await tick()
  if (gcFn) {
    let liveEvents = [event(0, { text: 'g'.repeat(200) })]
    let liveHandle = dshBuildPacked(builtin, makeBudget()).open({ events: liveEvents, tail: 0, pageBytes: 64 })
    liveHandle.sync()
    const shell = liveEvents[0]
    const eventsRef = new WeakRef(liveEvents)
    const expected = JSON.stringify(shell.data)
    liveEvents = null
    liveHandle = null
    for (let i = 0; i < 3; i++) { await tick(); gcFn() }
    assert.equal(eventsRef.deref(), undefined, 'getter does not retain the caller events array or handle')
    assert.equal(JSON.stringify(shell.data), expected, 'shell still decodes from its own page')
    await tick()
  }
})
