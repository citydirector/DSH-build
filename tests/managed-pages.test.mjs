import assert from 'node:assert/strict'
import { closeSync, openSync, readSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Script } from 'node:vm'
import * as v8 from 'node:v8'
import * as zlib from 'node:zlib'
import { test } from 'node:test'
import { parseAsarHeader, walkAsarEntries } from '../portable/asar-format.mjs'
import { dshBuildBudget } from '../portable/lib/history-budget.mjs'
import { dshBuildPacked } from '../portable/lib/history-packed.mjs'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/managed-pages.mjs'
import { dshBuildScanner } from '../portable/patch-ptc-history.mjs'

const MiB = 1024 * 1024
const health = Symbol.for('dsh-build.desktop.health')
const poolKey = Symbol.for('dsh.build.history.pool.v1')
const file = process.env.DSH_MANAGED_PAGES_ASAR

function readModules(path) {
  const fd = openSync(path, 'r')
  function read(size, offset) {
    const bytes = Buffer.alloc(size)
    assert.equal(readSync(fd, bytes, 0, size, offset), size)
    return bytes
  }
  try {
    const size = read(8, 0)
    const { header, dataOffset } = parseAsarHeader(size, read(size.readUInt32LE(4), 8))
    const files = new Map(walkAsarEntries(header).map(({ path, entry }) => [path, entry]))
    return new Map(targets.map(target => {
      const entry = files.get(`dsh/node_modules/@deepseek-ai/dsh-${target}/lib/index.js`)
      assert.ok(entry, target)
      return [target, read(entry.size, dataOffset + Number(entry.offset)).toString('utf8')]
    }))
  } finally { closeSync(fd) }
}

const baseline = file ? readModules(file) : null
const range = (text, from, to) => {
  const start = text.indexOf(from)
  const end = text.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, from)
  return text.slice(start, end)
}

function compile(text, exports, bindings = {}) {
  const script = new Script(`(function(${Object.keys(bindings).join(', ')}) {
${text}
return { ${exports.join(', ')} };
})`)
  return script.runInThisContext()(...Object.values(bindings))
}

const backend = 'session-persistence-jsonl'
const store = 'session-store'
const search = 'session-search-sqlite'

function modules(name, on = '1', { fail = false, metricThrows = false } = {}) {
  const source = baseline?.get(name)
  const scanner = name === backend ? (source
    ? range(source, 'function dshBuildScanner(', 'function dshBuildDisk(')
    : dshBuildScanner.toString()) : ''
  const budget = source ? range(source, 'function dshBuildBudget(', 'function dshHistoryPool(') : dshBuildBudget.toString()
  const packed = source ? range(source, 'function dshBuildPacked(', 'const dshPages =') : dshBuildPacked.toString()
  const selection = edits(name).filter(edit => !edit.name.startsWith('end page batches') ||
    edit.name.includes('relationship'))
  const code = applyManagedEdits([budget, packed, scanner].join('\n'), selection, name)
  const metrics = {}
  let loads = 0
  const codecError = Error('damaged compressed page')
  const fakeProcess = { env: { DSH_HISTORY_PAGE_BATCH: on }, [health]: { count(name, delta) {
    if (metricThrows) throw Error('diagnostic failed')
    metrics[name] = (metrics[name] ?? 0) + delta
  } } }
  const api = compile(code, ['dshBuildBudget', 'dshBuildPacked', ...(scanner ? ['dshBuildScanner'] : [])], { process: fakeProcess })
  const pool = api.dshBuildBudget(64 * MiB)
  const builtin = { v8, zlib: { ...zlib, zstdDecompressSync(...args) {
    loads += 1
    if (fail) throw codecError
    return zlib.zstdDecompressSync(...args)
  } } }
  return { ...api, pool, builtin, packed: api.dshBuildPacked(builtin, pool), metrics, codecError, loads: () => loads }
}

const events = count => Array.from({ length: count }, (_, seq) => Object.freeze({
  seq,
  type: 'user/message',
  data: Object.freeze({ seq, text: '甲a🙂'.repeat(1024), nested: Object.freeze({ seq }) }),
}))

test('managed pages reject missing, repeated and mixed anchors and reverse both quote styles', () => {
  const patch = edits(backend)
  const fixture = patch.map(edit => edit.from).join('\n\n')
  const patched = applyManagedEdits(fixture, patch, backend)
  assert.equal(applyManagedEdits(patched, patch, backend), patched)
  assert.equal(applyManagedEdits(patched, patch, backend, true), fixture)
  assert.throws(() => applyManagedEdits(fixture.replace(patch[0].from, ''), patch, backend))
  assert.throws(() => applyManagedEdits(`${fixture}\n${patch[0].from}`, patch, backend))
  assert.throws(() => applyManagedEdits(fixture.replace(patch[0].from, patch[0].to), patch, backend))
  assert.throws(() => applyManagedEdits(fixture, patch, backend, true))
  for (const q of ['"', "'"]) {
    const [warm] = edits(search, q)
    const updated = applyManagedEdits(warm.from, [warm], search)
    assert.equal(applyManagedEdits(updated, [warm], search, true), warm.from)
  }
})

test('all managed48 ASAR targets patch and restore exactly', { skip: !baseline }, () => {
  for (const [target, source] of baseline) {
    const patch = edits(target)
    const updated = applyManagedEdits(source, patch, target)
    assert.equal(applyManagedEdits(updated, patch, target), updated)
    assert.equal(applyManagedEdits(updated, patch, target, true), source)
  }
})

test('sequential getters batch through microtasks for both cold and live packed data', async t => {
  for (const name of [backend, store]) {
    const managed = modules(name)
    const disabled = modules(name, 'true')
    const counts = []
    for (const version of [managed, disabled]) {
      const log = events(768)
      const original = log[0].data
      const mirror = log.slice()
      const packed = version.packed.open({ events: log, mirrors: [mirror], tail: 0 }).sync()
      assert.equal(packed.packed, log.length)
      assert.ok(packed.pages > 1)
      assert.equal(mirror[0], log[0])
      assert.ok(Object.isFrozen(log[0]))
      const held = log[0].data
      assert.deepEqual(held, original)
      assert.ok(Object.isFrozen(held) && Object.isFrozen(held.nested))
      assert.throws(() => { held.nested.seq = -1 }, TypeError)
      for (const event of log) {
        assert.equal(event.data.nested.seq, event.seq)
        await Promise.resolve()
      }
      counts.push(version.loads())
      if (version === managed) {
        assert.equal(version.loads(), packed.pages)
        assert.equal(managed.metrics.pageDecodes, packed.pages)
        assert.equal(managed.metrics.pageBytes, packed.rawBytes)
        assert.ok(version.pool.stats().cache > 0)
      } else {
        assert.equal(version.loads(), log.length)
        assert.deepEqual(version.metrics, {})
      }
      await nextTurn()
      assert.equal(version.pool.stats().used, 0)
      assert.deepEqual(held, original)
    }
    t.diagnostic(`${name}: ${counts[1]} -> ${counts[0]} actual zstd loads for 768 events`)
  }
})

test('foreground retains one page at saturated budget without growing the pool', async () => {
  const { pool, packed, loads, metrics } = modules(backend)
  const log = events(30)
  const result = packed.open({ events: log, tail: 0 }).sync()
  assert.equal(result.pages, 1)
  const release = pool.reserve('io', pool.limit - pool.pageHeadroom)
  assert.equal(typeof release, 'function')
  assert.equal(pool.reserve('io', 1), null)
  assert.equal(pool.canWarmPages(), false)
  const retired = []
  const ordinary = {}
  assert.equal(pool.retain(ordinary, pool.pageHeadroom, () => retired.push(ordinary)), true)
  try {
    for (const event of log) assert.equal(event.data.seq, event.seq)
    assert.equal(loads(), 1)
    assert.deepEqual(retired, [ordinary])
    assert.equal(metrics.pageBytes, result.rawBytes)
    assert.ok(pool.stats().peak <= pool.limit)
  } finally { release() }
  await nextTurn()
  assert.equal(pool.stats().used, 0)
  assert.equal(pool.canWarmPages(), true)
  const disabled = modules(backend, '0')
  const full = disabled.pool.reserve('io', disabled.pool.limit)
  assert.equal(typeof full, 'function')
  full()
})

test('maximum index and packing reservations leave a full restore runnable', async () => {
  const { pool } = modules(backend)
  assert.equal(pool.reserve('index', 32 * MiB), null)
  const releaseIndex = pool.reserve('index', 20 * MiB)
  const releasePacked = pool.reserve('packed', 12 * MiB - pool.pageHeadroom)
  assert.equal(typeof releaseIndex, 'function')
  assert.equal(typeof releasePacked, 'function')
  assert.equal(pool.reserve('packed', 1), null)
  const signal = AbortSignal.timeout(1000)
  try {
    const used = await pool.run(32 * MiB, signal, () => pool.stats().used, true)
    assert.equal(used, pool.limit - pool.pageHeadroom)
    assert.equal(pool.stats().waiting, 0)
  } finally {
    releasePacked()
    releaseIndex()
  }
  assert.equal(pool.stats().used, 0)
})

test('corruption releases its charge, and throwing counters leave valid reads intact', () => {
  const broken = modules(backend, '1', { fail: true })
  const log = events(10)
  broken.packed.open({ events: log, tail: 0 }).sync()
  assert.throws(() => log[0].data, error => error === broken.codecError)
  assert.throws(() => log[1].data, error => error === broken.codecError)
  assert.equal(broken.loads(), 1)
  assert.equal(broken.pool.stats().used, 0)
  assert.deepEqual(broken.metrics, { pageDecodes: 1 })

  const observed = modules(backend, '1', { metricThrows: true })
  const other = events(2)
  observed.packed.open({ events: other, tail: 0 }).sync()
  assert.deepEqual(other[1].data.nested, { seq: 1 })
  observed.packed.releaseBatch()
  assert.equal(observed.pool.stats().used, 0)
})

test('the relationship recovery driver releases page charges and observes cancellation at the slice', async () => {
  const version = modules(backend)
  const log = events(16)
  const scanned = new WeakMap()
  const signal = new AbortController()
  const cause = Error('stop restoration')
  let now = 0
  let yields = 0
  const visits = []
  const scanner = version.dshBuildScanner({ values: log }, Object.freeze, () => event => event, scanned, {
    async yield() {
      assert.equal(version.pool.stats().cache, 0)
      yields += 1
      signal.abort(cause)
    },
  }, { now: () => now }, version.packed)
  function* steps() {
    for (const event of log) {
      visits.push(event.data.seq)
      now += 2
      yield
    }
  }
  await assert.rejects(scanner.checkAsync(log, 1024, steps(), signal.signal), error => error === cause)
  assert.equal(yields, 1)
  assert.deepEqual(visits, [0, 1])
  assert.equal(version.loads(), 1)
  assert.equal(scanned.has(log), false)
  assert.equal(version.pool.stats().used, 0)
})

test('the stored-log validator batches decoded events until its time slice expires', { skip: !baseline }, async () => {
  const version = modules(backend)
  const log = events(12)
  version.packed.open({ events: log, tail: 0 }).sync()
  const source = applyManagedEdits(baseline.get(backend), edits(backend), backend)
  const method = range(source, '	async decodeStoredLog(', '	memoizeStoredLog(')
  let clock = 0
  let yields = 0
  const { TestStore } = compile(`class TestStore {${method}}`, ['TestStore'], {
    dshPool: version.pool,
    dshPages: version.packed,
    SESSION_FORMAT_VERSION: 4,
    dshHistoryBudget: version.pool.limit,
    dshScannedLogs: new WeakMap(),
    assertStoredId() {},
    freezeStoredEvents: events => ({ events, eventState: 'shared-frozen' }),
    performance: { now: () => clock },
    scheduler: { async yield() {
      assert.equal(version.pool.stats().cache, 0)
      yields += 1
    } },
    validateStoredEvents: { *dshSteps(_meta, rows) {
      for (const event of rows) {
        assert.equal(event.data.seq, event.seq)
        clock += 1
        yield
      }
    } },
  })
  const store = new TestStore()
  store.assertStoredIdentity = async () => {}
  store.locate = () => ({})
  store.memoizeStoredLog = () => {}
  const memo = await store.decodeStoredLog('synthetic', 'session', undefined, 'rev', undefined, { parsed: { meta: {}, events: log } })
  assert.equal(memo.events, log)
  assert.equal(memo.eventState, 'shared-frozen')
  assert.equal(yields, 3)
  assert.equal(version.loads(), 3)
  assert.equal(version.pool.stats().used, 0)
})

test('SQLite background warming defers and reuses the normal scheduler while explicit updates run', async () => {
  const edit = edits(search)[0]
  const source = baseline?.get(search)
  const original = source ? range(source, '	background = (origin =', '	capabilities() {') : [
    edit.from, '		return this.update(false);', '	};',
  ].join('\n')
  const code = applyManagedEdits(original, [edit], search)
  const { pool } = modules(backend)
  const observed = []
  const process = { env: { DSH_HISTORY_PAGE_BATCH: '1' }, [health]: { count: (...args) => observed.push(args) } }
  const globalThis = { [poolKey]: pool }
  const { Warmup } = compile(`class Warmup {${code}}`, ['Warmup'], { process, globalThis })
  const service = new Warmup()
  service.resolved = { backgroundPauseMs: 5, warmupCooldownMultiplier: 0, maxWarmupPauseMs: 2000 }
  service.clearScheduled = () => {}
  service.scheduleBackground = (...args) => observed.push(args)
  service.update = async active => { observed.push(['update', active]); return { idle: true } }
  const release = pool.reserve('io', pool.limit - pool.pageHeadroom)
  assert.equal(typeof release, 'function')
  try {
    service.background('warmup')
    assert.deepEqual(observed, [['pageDeferrals', 1], ['warmup', 50]])
    await service.update(true)
    process.env.DSH_HISTORY_PAGE_BATCH = '0'
    service.background('warmup')
    assert.deepEqual(observed.slice(2), [['update', true], ['update', false]])
  } finally { release() }
  process.env.DSH_HISTORY_PAGE_BATCH = '1'
  service.background('warmup')
  assert.deepEqual(observed.at(-1), ['update', false])
  service.closed = true
  service.background('warmup')
  assert.equal(observed.length, 5)
})
