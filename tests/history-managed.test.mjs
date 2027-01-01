import test from 'node:test'
import assert from 'node:assert/strict'
import { dshBindActive } from '../portable/patch-ptc-history.mjs'
import { dshBuildBudget } from '../portable/lib/history-budget.mjs'
import { dshBuildPacked } from '../portable/lib/history-packed.mjs'
import { dshRestoreIndexed, dshBuildMemo } from '../portable/lib/history-reads.mjs'
import { readStoredWindow } from '../portable/lib/history-window.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
test('active writes pin the durable cursor, clear memoized snapshots and retry after pressure', async () => {
  const pool = dshBuildBudget(65536)
  const original = Array.from({ length: 160 }, (_, seq) => Object.freeze({ seq, data: Object.freeze({ seq }) }))
  const state = { cursor: 0 }
  const owner = { log: [...original] }
  const data = { events: [...original], eventsSnapshot: original, handle: { state } }
  dshBindActive(owner, data, pool, dshBuildPacked(process.getBuiltinModule, pool))
  await tick()
  const release = pool.reserve('io', pool.limit)
  state.cursor = 10
  pool.persisted(state)
  await tick()
  assert.equal(data.eventsSnapshot, original)
  assert.equal(data.events[0], original[0])
  release()
  pool.persisted(state)
  await tick()
  assert.equal(data.eventsSnapshot, undefined)
  assert.notEqual(data.events[9], original[9])
  assert.equal(data.events[10], original[10])
  state.cursor = 160
  pool.persisted(state)
  await tick()
  await tick()
  assert.notEqual(data.events[95], original[95])
  assert.equal(data.events[96], original[96])
  assert.ok(data.events.every((event, i) => owner.log[i] === event))
  assert.deepEqual(data.events, original)
})

test('only a fully validated current generation with no recovered rows publishes an index', async () => {
  let commits = 0
  const source = { id: 'test', revision: 'r', size: 400 }
  const backend = { dshDisk: { begin: () => ({ finish() { commits++ }, abort() {} }) }, readZstdPrefix() {} }
  const current = { status: 'current', meta: { version: 4, id: 'test' }, events: [{}], revision: 'r', recoveredTail: [] }
  const run = (changes = {}, rev = 'r') => dshRestoreIndexed(backend, source, new AbortController().signal, consume => {
    consume(null, { offset: 0 })
    return { ...current, ...changes }
  }, () => rev, value => value)
  await run()
  assert.equal(commits, 1)
  await run({ recoveredTail: [{}] })
  await run({ tornTruncateTo: 12 })
  await run({}, 'changed')
  await run({ meta: { version: 3 } })
  assert.equal(commits, 1)
})

test('cold memo deletion and capacity eviction return shared budget immediately', () => {
  const pool = dshBuildBudget(65536)
  const memo = dshBuildMemo(1, pool.limit, pool)
  memo.set('first', {}, 2048)
  memo.set('next', {}, 4096)
  assert.equal(pool.stats().cache, 4096)
  memo.delete('next')
  assert.equal(pool.stats().used, 0)
})

test('a validated deep page bypasses reverse seeking, and a miss still uses the original tail', async () => {
  const pool = dshBuildBudget(64 * 1024 ** 2)
  const id = 'root', path = 'log', header = { id, version: 4, cwd: '.', isSeeded: false, delegationDepth: 0 }
  const tracker = { writers: new Map(), pending: new Map(), reservations: new Map() }
  const store = { tracker, compression: 'zstd', locate: () => ({ path }),
    stat: () => ({ header, revision: 'r', formatStatus: 'current', location: { kind: 'jsonl', path }, sizeBytes: 10 * 1024 ** 2 }) }
  const stat = () => ({ isFile: () => true })
  const signal = new AbortController().signal
  const restore = pool.reserve('io', 32 * 1024 ** 2)
  const index = pool.reserve('index', 1024 ** 2)
  assert(restore && index)
  let evicted = false
  assert(pool.retain({}, 1024 ** 2, () => { evicted = true }))
  let hits = 0
  const api = { pool, lstat: stat, open: () => ({ stat, close() {} }),
    readHeader: () => header, sameHeader: () => true, fileRevision: () => 'r', token: () => 'ok',
    disk: { count: () => 1200, readFrame(_, seq) {
      assert.equal(seq, 32)
      const release = pool.reserve('io', 12 * 1024 ** 2)
      assert(release)
      release()
      return hits++ ? null : { first: 30, count: 10, start: 30, end: 40 }
    } },
    readTail({ firstFrame, size }) {
      assert.equal(size, firstFrame ? 40 : 10 * 1024 ** 2)
      return { events: [{ seq: 32 }], hasMore: true, throughSeq: firstFrame ? 39 : 1199 }
    },
  }
  const spec = { beforeSeq: 33, throughSeq: 1199, dshTail: 'ok' }
  for (let n = 0; n < 2; n++) {
    const page = await readStoredWindow(store, id, spec, signal, api)
    assert.equal(page.throughSeq, 1199)
    assert.equal(page.events[0].seq, 32)
    assert.equal(evicted, false)
  }
  index()
  restore()
  assert.equal(hits, 2)
})
