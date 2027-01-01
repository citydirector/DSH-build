import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { diagnostics, edits, targets, watchHost } from '../portable/lib/managed-diagnostics.mjs'

for (const target of targets) for (const q of ["\"", "'"]) {
  test(`strict diagnostic edits for ${target} ${q}`, () => {
    const changes = edits(target, q)
    const apply = (s, undo = false) => applyManagedEdits(s, changes, target, undo)
    const source = changes.map(e => e.from).join('\n')
    const result = apply(source)
    assert.equal(apply(result), result)
    assert.equal(apply(result, true), source)
    assert.throws(() => apply(source, true))
    for (const e of changes) {
      assert.throws(() => apply(source.replace(e.from, '')))
      assert.throws(() => apply(source + e.from))
      assert.throws(() => apply(result + e.to))
      assert.throws(() => apply(result.replace(e.to, () => e.from)))
    }
  })
}

test('parent negotiates pulses, rejects invalid messages, records gaps and stops on close', async () => {
  let at = 0, tick, cancelled, staged
  const rows = [], child = new EventEmitter()
  child.pid = 45
  const fs = {
    async open(file, flag) {
      assert.equal(flag, 'wx')
      return { async writeFile(text) { staged = JSON.parse(text) }, async close() {} }
    },
    async rename() { rows.push(staged) },
  }
  const proc = { env: { DSH_HOME: 'home' }, pid: 23,
    getBuiltinModule: name => name === 'fs' ? { promises: fs } : { join: (...p) => p.join('/') } }
  assert.equal(watchHost(child, proc), undefined)
  proc.env.DSH_DESKTOP_DIAGNOSTICS = '1'
  const receive = watchHost(child, proc, () => at, fn => { tick = fn; return 12 }, id => { cancelled = id })
  const pulse = { type: 'dsh-build/heartbeat', at: 12, heap: 34, external: 56 }
  assert.equal(receive({ type: 'ready' }), false)
  for (const invalid of [null, { ...pulse, heap: -1 }, { ...pulse, extra: 'private' }, { ...pulse, at: NaN }]) {
    assert.equal(receive(invalid), false)
  }
  at = 1000
  assert.equal(receive(pulse), true)
  await setImmediate()
  at = 5999
  tick()
  assert.equal(rows.length, 1)
  at = 6000
  tick()
  tick()
  await setImmediate()
  assert.equal(rows.at(-1).state, 'late')
  at = 9000
  receive(pulse)
  await setImmediate()
  assert.deepEqual(rows.at(-1).gaps, [{ start: 1000, end: 9000, ms: 8000 }])
  for (let i = 0; i < 40; i++) { at += 5200; receive(pulse) }
  child.emit('close')
  await setImmediate()
  assert.equal(cancelled, 12)
  assert.equal(rows.at(-1).gaps.length, 32)
  assert.equal(rows.at(-1).state, 'closed')
  assert.equal(rows.at(-1).beats, 42)
  assert.ok(!JSON.stringify(rows).includes('private'))
})

test('a failed heartbeat cannot block a queued close or remove another writer’s file', async () => {
  for (const failure of ['open', 'write', 'rename']) {
    const files = [], removed = [], published = [], closed = []
    const child = new EventEmitter()
    child.pid = 45
    const fs = {
      async open(file, flag, mode) {
        files.push([file, flag, mode])
        const first = files.length === 1
        if (first && failure === 'open') throw Object.assign(Error(), { code: 'EEXIST' })
        return {
          async writeFile(text) {
            if (first && failure === 'write') throw Error('disk full')
            fs.row = JSON.parse(text)
          },
          async close() { closed.push(file) },
        }
      },
      async rename(file, dest) {
        if (files.length === 1 && failure === 'rename') throw Object.assign(Error(), { code: 'EBUSY' })
        published.push([dest, fs.row.state])
      },
      async unlink(file) { removed.push(file); throw Error('still busy') },
    }
    const proc = { env: { DSH_DESKTOP_DIAGNOSTICS: '1', DSH_HOME: 'home' }, pid: 23,
      getBuiltinModule: name => name === 'fs' ? { promises: fs } : { join: (...p) => p.join('/') } }
    const receive = watchHost(child, proc, () => 1, () => 12, () => {})
    receive({ type: 'dsh-build/heartbeat', at: 12, heap: 34, external: 56 })
    child.emit('close')
    await setImmediate()
    const file = 'home/desktop-heartbeat-1-23-45.json'
    assert.deepEqual(files, [1, 2].map(i => [`${file}.${i}.tmp`, 'wx', 0o600]))
    assert.deepEqual(removed, failure === 'open' ? [] : [file + '.1.tmp'])
    assert.deepEqual(closed, [...removed, file + '.2.tmp'])
    assert.deepEqual(published, [[file, 'closed']])
  }
})

test('counters are allowlisted and IPC stays bounded during backpressure and disconnects', () => {
  const sent = []
  const proc = { env: {}, ppid: 51, connected: true, send: (msg, cb) => sent.push({ msg, cb }),
    memoryUsage: () => ({ rss: 500, arrayBuffers: 20 }) }
  assert.equal(diagnostics(proc), undefined)
  proc.env.DSH_DESKTOP_DIAGNOSTICS = '1'
  const d = diagnostics(proc)
  d.count('private', 40)
  d.count('pageDecodes', -1)
  d.count('pageDecodes')
  const heap = { used_heap_size: 10, external_memory: 5 }
  const sample = d.tick(10, heap)
  assert.deepEqual(sample, { rss: 500, arrayBuffers: 20, counts: { pageDecodes: 1 } })
  assert.equal(sent.length, 0)
  proc.env.DSH_DESKTOP_BEAT_PARENT = '51'
  d.count('pageDecodes', 3)
  assert.equal(d.tick(11, heap).counts.pageDecodes, 4)
  assert.equal(sample.counts.pageDecodes, 1)
  d.tick(12, heap)
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].msg, { type: 'dsh-build/heartbeat', at: 11, heap: 10, external: 5 })
  sent[0].cb()
  proc.send = () => { throw Error('channel closed') }
  proc.memoryUsage = () => { throw Error('unavailable') }
  assert.deepEqual(d.tick(13, heap), { counts: { pageDecodes: 4 } })
})
