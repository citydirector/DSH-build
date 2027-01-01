import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { serialize, deserialize } from 'node:v8'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { runInNewContext } from 'node:vm'
import { dshBuildBudget } from '../portable/lib/history-budget.mjs'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits as managedPagesEdits } from '../portable/lib/managed-pages.mjs'
import { edits as localityEdits, makeLocalReader } from '../portable/lib/trial-locality.mjs'
import { markStateReducers, stageStateReaders } from '../portable/lib/trial-states.mjs'
import { edits as tokenEdits } from '../portable/lib/trial-token.mjs'

function buildPage(values) {
  const raw = Buffer.concat(values.map(value => {
    const encoded = serialize(value)
    const length = Buffer.alloc(4)
    length.writeUInt32LE(encoded.length)
    return Buffer.concat([length, encoded])
  }))
  return { bytes: zstdCompressSync(raw), compressed: true, count: values.length, rawBytes: raw.length }
}
function makeReader(headroom = 65536) {
  const budget = { ...dshBuildBudget(Math.max(1 << 20, headroom * 4)), pageHeadroom: headroom }
  const counters = {}
  const count = (key, amount = 1) => { counters[key] = (counters[key] ?? 0) + amount }
  const reader = makeLocalReader(budget, zstdDecompressSync, deserialize, Object.freeze, count)
  return { reader, counters, budget }
}

test('sparse and cyclic reads charge pages, promote on reuse and release at the checkpoint', async () => {
  const pages = [0, 1, 2, 3].map(id => buildPage([{ id }, undefined, false, null]))
  const { reader, counters, budget } = makeReader()
  for (let i = 0; i < 8; i++) for (const [id, page] of pages.entries()) {
    const value = reader.read(page, 0)
    assert.equal(value.id, id)
    assert.ok(Object.isFrozen(value))
  }
  // Only the two displaced pages need promotion. The last two stay cold.
  assert.equal(counters.pageDecodes, 6)
  assert.equal(counters.pageSlots, 6)
  assert.equal(counters.pageHits, 26)
  const p = pages[0]
  for (const slot of [1, 1, 2, 3]) assert.equal(reader.read(p, slot), [0, undefined, false, null][slot])
  assert.equal(counters.pageSlots, 9)
  assert.ok(budget.stats().cache > 0 && budget.stats().cache <= budget.pageHeadroom)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(budget.stats().used, 0)
  assert.equal(reader.read(p, 0).id, 0)
  reader.clear()
  assert.equal(budget.stats().used, 0)
})

test('a single large slot uses one reservation up to the exact headroom', () => {
  const page = buildPage(['x'.repeat(1024)])
  const { reader, budget, counters } = makeReader(page.rawBytes)
  assert.equal(reader.read(page, 0), reader.read(page, 0))
  assert.equal(counters.pageDecodes, 1)
  assert.equal(budget.stats().cache, page.rawBytes)
  reader.clear()
  assert.equal(budget.stats().used, 0)
  const less = makeReader(page.rawBytes - 1)
  assert.equal(less.reader.read(page, 0).length, 1024)
  assert.equal(less.counters.pageUncached, 1)
  assert.equal(less.budget.stats().used, 0)
})

function scanFixture(reader, pageCount) {
  const events = []
  for (let i = 0; i < pageCount; i++) {
    const entries = Array.from({ length: 32 }, (_, slot) => ({
      value: `${i}:${slot}:${'x'.repeat(6144)}`,
    }))
    const page = buildPage(entries)
    for (const slot of entries.keys()) {
      const seq = events.length
      const type = seq % 7 === 0 ? 'other' : 'tool/result'
      events.push({ type, seq, time: seq, get data() { return reader.read(page, slot) } })
    }
  }
  return events
}

function indexSliceSource(quote) {
  return [
    'class Source {',
    `  indexedTypes = new Set([${quote}tool/result${quote}]);`,
    '  options = { now: () => ++this.tick };',
    '  hashEvents(events, from, end, hash) {',
    '    for (let seq = from; seq < end; seq += 1) {',
    '      const event = events[seq];',
    String.raw`      if (this.indexedTypes.has(event.type)) hash.update(JSON.stringify(event)).update(${quote}\n${quote});`,
    '    }',
    '    return hash;',
    '  }',
    '  slice(events, indexed, start, hashed, hash, budget, writer) {',
    '    this.tick = 0;',
    '    const started = this.options.now(), key = 1;',
    '			let end = Math.max(indexed, start);',
    '			while (end < events.length) {',
    '				const event = events[end];',
    '				writer.addEvent(key, end, event.time, extractEventFields(event.type, event.data, this.extraction));',
    '				end += 1;',
    '				if (this.options.now() - started >= budget.ms) {',
    '					budget.spent = true;',
    '					break;',
    '				}',
    '			}',
    '			const prefix = this.hashEvents(events, hashed, end, hash);',
    '    return { through: end, prefix };',
    '  }',
    '}',
    'new Source()',
  ].join('\n')
}

const indexingEnv = { DSH_HISTORY_MANAGED: '1', DSH_HISTORY_PAGE_BATCH: '1', DSH_HISTORY_LOCALITY: '1' }
function runIndexSlices(source, env, pageCount, inherited, sliceEvents) {
  const { reader, counters, budget } = makeReader(8 * 1024 * 1024 + 4)
  const events = scanFixture(reader, pageCount)
  const fields = []
  const writer = { addEvent(_key, seq, time, value) { fields.push([seq, time, value]) } }
  const index = runInNewContext(source, { process: { env }, extractEventFields: (type, data) =>
    type === 'tool/result' ? data.value : undefined })
  let through = 0, prefix = createHash('sha256')
  const slices = []
  do {
    const slice = { ms: sliceEvents, spent: false }
    try {
      const result = index.slice(events, through, inherited, through, prefix.copy(), slice, writer)
      through = result.through
      prefix = result.prefix
      slices.push([through, prefix.copy().digest('hex'), slice.spent])
    } finally {
      reader.clear()
      assert.equal(budget.stats().used, 0)
    }
  } while (through < events.length)
  return { fields, slices, decodes: counters.pageDecodes, repeats: counters.pageRepeat ?? 0, peak: budget.stats().peak }
}

test('extracting and hashing in event order avoids rereads without changing postings or digests', () => {
  const edits = localityEdits('session-search-sqlite')
  for (const quote of ['"', "'"]) {
    const warmup = managedPagesEdits('session-search-sqlite', quote)
    const source = indexSliceSource(quote)
    const base = applyManagedEdits(`${warmup[0].from}\n${source}`, warmup, 'search warmup')
    const patched = applyManagedEdits(source, edits, 'index slice')
    assert.equal(applyManagedEdits(patched, edits, 'index slice'), patched)
    assert.equal(applyManagedEdits(patched, edits, 'index slice', true), source)
    const combined = applyManagedEdits(base, edits, 'index slice')
    assert.equal(applyManagedEdits(combined, edits, 'index slice', true), base)
    for (const [pages, total] of [[2, 2], [7, 12], [40, 80]]) {
      const baseline = runIndexSlices(source, indexingEnv, pages, 0, Infinity)
      const candidate = runIndexSlices(patched, indexingEnv, pages, 0, Infinity)
      assert.equal(baseline.decodes, total)
      assert.equal(candidate.decodes, pages)
      assert.equal(candidate.repeats, 0)
      assert.ok(candidate.peak <= baseline.peak)
      assert.deepEqual(candidate.fields, baseline.fields)
      assert.deepEqual(candidate.slices, baseline.slices)
    }
  }
})

test('index slicing preserves inherited prefixes, expiry and every off switch', () => {
  const source = indexSliceSource('"')
  const edits = localityEdits('session-search-sqlite')
  const patched = applyManagedEdits(source, edits, 'index slice')
  assert.throws(() => applyManagedEdits('', edits, 'absent index slice'), /index slice/)
  assert.throws(() => applyManagedEdits(`${source}\n${source}`, edits, 'double index slice'), /index slice/)
  for (const inherited of [33, 224]) {
    const baseline = runIndexSlices(source, indexingEnv, 7, inherited, 75)
    const candidate = runIndexSlices(patched, indexingEnv, 7, inherited, 75)
    assert.deepEqual(candidate.fields, baseline.fields)
    assert.deepEqual(candidate.slices, baseline.slices)
    assert.ok(candidate.decodes <= baseline.decodes)
    if (inherited === 33) {
      assert.equal(candidate.fields[0][0], 33)
      assert.deepEqual(candidate.slices.map(([through]) => through), [108, 183, 224])
      assert.ok(candidate.decodes < baseline.decodes)
    } else assert.equal(candidate.fields.length, 0)
  }
  const baseline = runIndexSlices(source, indexingEnv, 7, 0, Infinity)
  for (const key of Object.keys(indexingEnv)) {
    const disabled = runIndexSlices(patched, { ...indexingEnv, [key]: '0' }, 7, 0, Infinity)
    assert.deepEqual(disabled, baseline)
  }
})

test('a long one-pass scan keeps a fixed cold window and decodes each page once', () => {
  const { reader, counters, budget } = makeReader(8 * 1024 * 1024 + 4)
  const events = scanFixture(reader, 40)
  for (const event of events) assert.equal(typeof event.data.value, 'string')
  assert.equal(counters.pageDecodes, 40)
  assert.equal(counters.pageRepeat ?? 0, 0)
  assert.equal(counters.pageSlots, events.length)
  assert.equal(budget.stats().entries, 2)
  assert.ok(budget.stats().peak <= budget.pageHeadroom)
  budget.trim()
  assert.equal(budget.stats().used, 0)
  assert.match(events.at(-1).data.value, /^39:31:/)
  assert.equal(counters.pageRepeat, 1)
  reader.clear()
})

test('an extraction or digest failure escapes the slice and leaves the saved prefix reusable', () => {
  const source = indexSliceSource('"')
  const patched = applyManagedEdits(source, localityEdits('session-search-sqlite'), 'index slice')
  const error = Error('event failed')
  const good = { type: 'tool/result', time: 0, data: { value: 'first' } }
  const saved = createHash('sha256').update('previous slice')
  const previousDigest = saved.copy().digest('hex')
  for (const text of [source, patched]) {
    for (const failInDigest of [false, true]) {
      const bad = { ...good, seq: 1, toJSON() { if (failInDigest) throw error; return good } }
      const extractEventFields = (_type, data) => { if (!failInDigest && data === bad.data) throw error; return data.value }
      bad.data = { value: 'second' }
      const index = runInNewContext(text, { process: { env: indexingEnv }, extractEventFields })
      const writer = { addEvent() {} }
      assert.throws(() => index.slice([good, bad], 0, 0, 0, saved.copy(), { ms: Infinity }, writer),
        failure => failure === error)
      assert.equal(saved.copy().digest('hex'), previousDigest)
    }
  }
})

test('eviction, refused retention and corrupt page framing are independent', () => {
  const { reader, budget, counters } = makeReader(1024)
  const large = buildPage(['x'.repeat(1024)])
  assert.equal(reader.read(large, 0).length, 1024)
  assert.equal(counters.pageUncached, 1)
  const page = buildPage([1, 2])
  assert.equal(reader.read(page, 0), 1)
  budget.trim()
  assert.equal(budget.stats().used, 0)
  assert.equal(reader.read(page, 1), 2)
  reader.clear()
  for (const count of [1, 3]) {
    const bad = { ...page, count }
    assert.throws(() => reader.read(bad, 0), /trailing|truncated/)
    assert.throws(() => reader.read(bad, 0), error => error === bad.error)
    assert.equal(budget.stats().used, 0)
  }
})

function staged() {
  const proc = { env: { DSH_STATE_SLICES: '1' } }
  const events = Object.freeze([0, 1, 2].map(seq => Object.freeze({ seq })))
  const view = { header: { n: 7 }, inheritedEventCount: 1, snapshotEvents: () => events }
  const make = (key, apply) => ({ key, init: (header, cut) => header.n + cut, apply })
  const defs = [
    make('first', (n, event) => n + event.seq),
    make('fails', (n, event) => { if (event.seq === 1) throw Error('stopped'); return n + 1 }),
    make('plugin', assert.fail),
  ]
  markStateReducers(proc, defs.slice(0, 2))
  const known = proc[Symbol.for('dsh.build.reducers')]
  const identities = new WeakMap()
  const entries = new Map(defs.map(registration => {
    const def = { ...registration }
    if (known.has(registration)) identities.set(def, { registration, functions: known.get(registration) })
    return [def.key, { refs: 1, def, cells: new WeakMap() }]
  }))
  const steps = stageStateReaders({ entries }, view, events, identities, () => {})
  const run = () => {
    for (;;) { const step = steps.next(); if (step.done) return step.value }
  }
  return { entries, defs, view, steps, run }
}

test('native replay respects inherited state, error watermark and plugin isolation', () => {
  const { entries, view, run } = staged()
  const publish = run()
  for (const entry of entries.values()) assert.ok(!entry.cells.has(view))
  publish()
  assert.deepEqual(entries.get('first').cells.get(view), { state: 11, observedSeq: 2 })
  const failed = entries.get('fails').cells.get(view)
  assert.equal(failed.observedSeq, 0)
  assert.equal(failed.state, 9)
  assert.match(failed.failure.error.message, /stopped/)
  assert.ok(!entries.get('plugin').cells.has(view))
})

test('changed definitions, replaced snapshots, cancelled replay and competing reads cannot publish stale cells', () => {
  for (const change of [
    x => { x.entries.get('first').refs = 0 },
    x => { x.defs[0].apply = assert.fail },
    x => { x.entries.set('first', { ...x.entries.get('first') }) },
    x => { x.view.snapshotEvents = () => [] },
    x => { x.entries.get('first').cells.set(x.view, { state: 777 }) },
    x => x.steps.return(),
  ]) {
    const x = staged()
    x.steps.next()
    change(x)
    x.run()?.()
    assert.ok(!x.entries.get('fails').cells.has(x.view))
    assert.notEqual(x.entries.get('first').cells.get(x.view)?.state, 11)
  }
})

test('pricing preserves pre-assistant nodes across appends, image offload and replacement', () => {
  const edits = tokenEdits('token-meter')
  const [meter, snapshot, price, offload, commit] = edits.map(e => e.from)
  const fixture = [
    'const priceSurface = rows => ({ surfaceTokens: rows.slice() }), pricing = null, fileText = null;',
    'const commitSurfaceTokens = (rows, plan) => plan.target === "append" ? rows.push(plan.node) : rows.splice(plan.target.startIdx, 1, plan.node);',
    meter,
    'static fold(state, plan, event) {',
    'if (event.type === "image/offload") {', offload,
    'state.surface = state.surface.map(n => offloaded.has(n.seq) ? { ...n, changed: true } : n); }',
    'if (event.type === "assistant/message") {', snapshot, '}', commit, '}',
    'static price(state) { return ', price, ' } }; TokenMeter',
  ].join(' ')
  const patched = applyManagedEdits(fixture, edits, 'token-meter')
  const fold = (source, enabled, action) => {
    const meter = runInNewContext(source, { Service: class {}, process: { env: { DSH_TOKEN_PREFIX: enabled } } })
    const state = { surface: [] }
    for (let i = 0; i < 10; i++) {
      meter.fold(state, { target: 'append', node: { seq: i } }, { type: i % 2 ? 'assistant/message' : 'user/message' })
    }
    action(meter, state)
    return JSON.stringify([meter.price(state), state.surface])
  }
  for (const action of [
    (m, s) => m.fold(s, undefined, { type: 'image/offload', data: { targets: [{ seq: 2, imageIndexes: [1] }] } }),
    (m, s) => m.fold(s, { target: { startIdx: 0 }, node: { seq: 11 } }, { type: 'user/message' }),
    (m, s) => m.fold(s, { target: 'append', node: { seq: 11 } }, { type: 'user/message' }),
  ]) {
    const expected = fold(fixture, '0', action)
    for (const value of ['0', '1']) assert.equal(fold(patched, value, action), expected)
  }
})
