import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dshBuildBudget, dshHistoryPool } from '../portable/lib/history-budget.mjs'
import { dshBuildMemo, dshBuildTrim } from '../portable/lib/history-reads.mjs'

test('one host pool is shared across generated modules and gated before lookup', () => {
  const before = process.env.DSH_HISTORY_MANAGED
  try {
    process.env.DSH_HISTORY_MANAGED = '1'
    const pool = dshHistoryPool()
    assert.equal(dshHistoryPool(), pool)
    assert.ok(pool.limit >= 64 * 1024 * 1024)
    process.env.DSH_HISTORY_MANAGED = '0'
    assert.equal(dshHistoryPool(), undefined)
  } finally {
    if (before === undefined) delete process.env.DSH_HISTORY_MANAGED
    else process.env.DSH_HISTORY_MANAGED = before
  }
})

test('share eviction across restored logs, projections and decoded pages, never drop a lease', () => {
  const pool = dshBuildBudget(8192)
  const memo = dshBuildMemo(8, 8192, pool)
  const obs = new Map()
  const lease = { refs: 0, dshBytes: 4096 }
  obs.set(1, lease)
  memo.set(1, {}, 4096)
  const trim = keep => dshBuildTrim(obs, 8, 8192, keep, pool)
  trim()
  assert.equal(pool.stats().used, 8192)
  trim(lease)
  lease.refs++
  assert.equal(obs.get(1), lease)
  const release = pool.reserve('io', 6144)
  assert.equal(memo.get(1), undefined)
  assert.equal(obs.get(1), lease)
  lease.refs--
  release()
  release()
  trim()
  assert.equal(pool.retain({}, 8192, () => {}), true)
  assert.equal(obs.size, 0)
  assert.equal(pool.stats().evictions, 2)
  assert.equal(pool.stats().peak, 8192)
})

test('read queue releases on error, aborts waiting sessions, coexists with short reads', async () => {
  const pool = dshBuildBudget(100)
  const first = Promise.withResolvers()
  const blocked = new AbortController()
  const a = pool.run(50, undefined, () => first.promise, true)
  const b = pool.run(25, blocked.signal, () => assert.fail(), true)
  const c = pool.run(50, undefined, () => 3)
  assert.equal(pool.stats().waiting, 1)
  assert.equal(pool.stats().io, 100)
  blocked.abort()
  await assert.rejects(b, { name: 'AbortError' })
  assert.equal(await c, 3)
  const d = pool.run(50, undefined, () => 4, true)
  assert.equal(pool.stats().waiting, 1)
  first.reject(Error('bad data'))
  await assert.rejects(a, /bad data/)
  assert.equal(await d, 4)
  assert.equal(pool.stats().active, 0)
  assert.equal(pool.stats().used, 0)
  await assert.rejects(pool.run(51, undefined, () => assert.fail()), RangeError)
})

test('immutable reservations leave headroom and LRU evicts only admitted entries', () => {
  const pool = dshBuildBudget(100)
  const evicted = []
  assert.equal(pool.reserve('packed', 51), null)
  assert.equal(pool.reserve('index', -1), null)
  const free = pool.reserve('index', 50)
  assert.equal(pool.reserve('packed', 1), null)
  assert.equal(pool.retain(1, 25, () => evicted.push(1)), true)
  assert.equal(pool.retain(2, 25, () => evicted.push(2)), true)
  pool.touch(1)
  assert.equal(pool.retain(3, 51, () => evicted.push(3)), false)
  const io = pool.reserve('io', 24)
  assert.deepEqual(evicted, [2])
  io()
  free()
  pool.drop(1)
  assert.equal(pool.stats().used, 0)
})

test('pressure releases only evictable bytes and preserves outstanding owners', () => {
  const pool = dshBuildBudget(4096)
  const done = pool.reserve('io', 1000)
  let drops = 0
  assert.equal(pool.retain({}, 2048, () => drops++), true)
  assert.equal(pool.trim(), 2048)
  assert.equal(pool.trim(), 0)
  assert.equal(drops, 1)
  assert.equal(pool.stats().used, 1000)
  done()
  assert.equal(pool.stats().used, 0)
})
