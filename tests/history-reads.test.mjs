import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { dshBuildReads, dshBuildTrim, dshBuildMemo, dshBuildZstd } from '../portable/lib/history-reads.mjs'

test('joining a read isolates cancelled consumers and releases listeners', async () => {
  const read = dshBuildReads()
  const wait = Promise.withResolvers()
  const a = new AbortController(), b = new AbortController()
  const shared = []
  const load = signal => { shared.push(signal); return wait.promise }
  const request = c => read('A', 'backend', 'v1', c.signal, true, load)
  const first = request(a), second = request(b)
  await tick()
  assert.equal(shared.length, 1)
  a.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(shared[0].aborted, false)
  wait.resolve(123)
  assert.equal(await second, 123)
  assert.equal(await request(b), 123)
  assert.equal(shared.length, 2)
})

test('the last cancellation aborts the underlying operation and an immediate retry starts fresh', async () => {
  const read = dshBuildReads()
  const started = Promise.withResolvers()
  const a = new AbortController()
  const result = read('A', 'p', 1, a.signal, true, signal => new Promise((_, reject) => {
    started.resolve(signal)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const backend = await started.promise
  a.abort()
  const retry = read('A', 'p', 1, undefined, true, () => 'fresh')
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(backend.aborted, true)
  assert.equal(await retry, 'fresh')
})

test('large reads serialize, small reads bypass, cancelled queued work never touches disk', async () => {
  const read = dshBuildReads()
  const wait = Promise.withResolvers()
  const order = []
  const first = read('A', 'p', 1, undefined, true, () => { order.push('first'); return wait.promise })
  const c = new AbortController()
  const skip = read('B', 'p', 1, c.signal, true, () => order.push('cancelled'))
  const last = read('C', 'p', 1, undefined, true, () => order.push('last'))
  await read('D', 'p', 1, undefined, false, () => order.push('small'))
  c.abort()
  await assert.rejects(skip, { name: 'AbortError' })
  assert.deepEqual(order, ['first', 'small'])
  wait.reject(new Error('I/O error'))
  await assert.rejects(first, /I\/O error/)
  await last
  assert.deepEqual(order, ['first', 'small', 'last'])
  assert.equal(await read('A', 'p', 1, undefined, true, () => 7), 7)
})

test('revisions and backend identity isolate results, old completions cannot clear a replacement', async () => {
  const read = dshBuildReads()
  const wait = Promise.withResolvers()
  const call = (owner, rev, fn) => read('A', owner, rev, undefined, false, fn)
  const first = call('p', 1, () => 1)
  const second = call('p', 2, () => 2)
  const third = call('q', 2, () => wait.promise)
  const original = call('p', 1, () => 99)
  const otherVersion = call('p', 2, () => 99)
  assert.deepEqual(await Promise.all([first, second]), [1, 2])
  assert.deepEqual(await Promise.all([original, otherVersion]), [1, 2])
  const joined = call('q', 2, () => 99)
  wait.resolve(3)
  assert.deepEqual(await Promise.all([third, joined]), [3, 3])
})

// Tiny length-prefixed frames exercise short reads and arbitrary boundaries
// without depending on a specific Node Zstd encoder's framing choices.
function frameFile(bytes, options = {}) {
  const report = { opens: 0, closes: 0, largestRead: 0, finals: 0 }
  const identity = { dev: 1, ino: 2, size: bytes.length }
  const io = {
    async open() {
      report.opens++
      return {
        stat: async () => identity,
        async read(buffer, start, length, at) {
          report.largestRead = Math.max(report.largestRead, length)
          options.onRead?.()
          return { bytesRead: bytes.copy(buffer, start, at, at + Math.min(length, 3)) }
        },
        async close() { report.closes++ },
      }
    },
    stat: async () => ({ ...identity, ...options.change?.(report.opens) }),
    revision: info => `${info.ino}/${info.size}`,
    scan(buffer) {
      const frames = []
      for (let i = 0; i < buffer.length;) {
        if (buffer[i] === 255) throw Error('bad frame')
        const next = i + 1 + buffer[i]
        if (next > buffer.length) return { frames, tornStart: i }
        frames.push(buffer.subarray(i + 1, next).toString())
        i = next
      }
      return { frames }
    },
    consume(buffer, { final, frames, scanner = [], offset, tornStart }) {
      scanner.push(...frames)
      if (!final) return scanner
      report.finals++
      return { scanner, torn: tornStart === undefined ? null : offset + tornStart }
    },
  }
  return { report, read: (signal = new AbortController().signal) => dshBuildZstd('test', signal, io, 8) }
}

test('streaming tolerates partial reads, split headers, multi-block frames and every torn suffix', async () => {
  const data = ['header', 'a'.repeat(34), 'b', 'c'.repeat(7)]
  const bytes = Buffer.concat(data.map(s => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)])))
  for (let i = 0; i <= bytes.length; i++) {
    const { read, report } = frameFile(bytes.subarray(0, i))
    const { batch } = await read()
    let end = 0
    const complete = data.filter(s => (end += s.length + 1) <= i)
    const offset = complete.reduce((n, s) => n + s.length + 1, 0)
    assert.deepEqual(batch.parsed, { scanner: complete, torn: offset === i ? null : offset })
    assert.ok(report.largestRead <= 8)
    assert.equal(report.finals, 1)
    assert.equal(report.closes, 1)
  }
})

test('streamed snapshots retry a changed revision, accept a busy append prefix and refuse replacements', async () => {
  const bytes = Buffer.from([1, 65])
  for (const change of [n => n === 1 ? { ino: 3 } : {}, () => ({ size: 5 })]) {
    const { report, read } = frameFile(bytes, { change })
    const result = await read()
    assert.equal(result.identity.size, 2)
    assert.deepEqual(result.batch.parsed.scanner, ['A'])
    assert.equal(report.closes, 2)
  }
  for (const change of [{ ino: 3 }, { size: 1 }]) {
    const { report, read } = frameFile(bytes, { change: () => change })
    await assert.rejects(read(), /changed/)
    assert.equal(report.closes, 2)
  }
})

test('streaming closes handles on abort and separates I/O errors from malformed frames', async () => {
  const c = new AbortController()
  const bytes = Buffer.from([255])
  const cancelled = frameFile(bytes, { onRead: () => c.abort() })
  await assert.rejects(cancelled.read(c.signal), { name: 'AbortError' })
  assert.equal(cancelled.report.closes, 1)
  const failed = frameFile(bytes, { onRead: () => { throw Error('disk') } })
  await assert.rejects(failed.read(), /disk/)
  assert.equal(failed.report.closes, 1)
  const broken = frameFile(bytes)
  assert.match((await broken.read()).batch.error.message, /bad frame/)
  assert.equal(broken.report.closes, 1)
})

test('byte budget preserves active leases and evicts oversized, unknown and oldest idle entries', () => {
  const entries = [3, 7, 1, 80, undefined, null, '5', NaN, -1].map(dshBytes => ({ dshBytes, refs: 0 }))
  const cache = new Map(entries.entries())
  entries[3].refs = 1
  dshBuildTrim(cache, 4, 10, entries[2])
  assert.deepEqual([...cache.keys()], [0, 1, 2, 3])
  dshBuildTrim(cache, 4, 10)
  assert.deepEqual([...cache.keys()], [1, 2, 3])
  entries[3].refs--
  dshBuildTrim(cache, 4, 10)
  assert.deepEqual([...cache.keys()], [1, 2])
  dshBuildTrim(cache, 1, 10)
  assert.deepEqual([...cache.keys()], [2])
})

test('active large handoffs do not compete with the two idle slots or cross revisions', () => {
  const memo = dshBuildMemo(2, 10)
  const small = { status: 'current' }
  const active = Array.from({ length: 4 }, (_, revision) => ({ status: 'current', revision }))
  memo.set('a', small, 10)
  active.forEach((value, i) => memo.set(i, value, 11))
  assert.equal(memo.get('a'), small)
  active.forEach((value, i) => assert.equal(memo.get(i), value))
  memo.set(0, active[3], 11)
  assert.equal(memo.get(0), active[3])
  memo.set(0, small, 10)
  assert.equal(memo.get(0), small)
  assert.equal(memo.get('a'), undefined)
  memo.set(0, active[0], 11)
  assert.equal(memo.get(0), active[0])
  memo.set(0, { status: 'prepared' }, 11)
  assert.equal(memo.get(0), undefined)
  assert.equal(memo.delete(1), true)
  assert.equal(memo.get(1), undefined)
  assert.equal(memo.get(2), active[2])
})

test('memo keeps byte charges across hits and never reuses unknown or oversized migrations', () => {
  const memo = dshBuildMemo(2, 10)
  const a = {}, b = {}, huge = { status: 'current' }
  memo.set('a', a, 7)
  memo.set('b', b, 3)
  memo.set('a', memo.get('a'))
  memo.set('c', {}, 4)
  assert.equal(memo.get('b'), undefined)
  assert.equal(memo.get('a'), undefined)
  memo.set('huge', huge, 11)
  assert.equal(memo.get('huge'), huge)
  memo.set('m', { status: 'prepared' }, 11)
  assert.equal(memo.get('m'), undefined)
  memo.set('unknown', {})
  assert.equal(memo.get('unknown'), undefined)
  memo.delete('huge')
  assert.equal(memo.get('huge'), undefined)
})
