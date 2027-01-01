import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, constants } from 'node:zlib'
import { createFrameIndex, createFrameReader } from '../tools/history-frame-index.mjs'

const pack = text => zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const line = seq => JSON.stringify({ seq, text: '历史'.repeat(60) })
const raw = pack(line(0) + '\n' + line(1) + '\n')
const entry = { first: 0, count: 2, rows: 2, complete: true, start: 20, end: 20 + raw.length }
const checked = { revision: 'a', validated: true, eventCount: 2 }
const settings = { size: entry.end, version: 'a', indexLimit: 3072 }
const limits = { compressedLimit: 1024, decodedLimit: 2048 }
const reader = createFrameReader(limits)
function fixture(data = raw, options = {}) {
  const counters = { opens: 0, closed: 0, reads: 0, checks: 0 }
  const index = createFrameIndex({ ...settings, size: 20 + data.length,
    current: async (h, version) => version === 'a' && ++counters.checks !== options.stale,
    async open() {
      counters.opens++
      return {
        close() { counters.closed++ },
        async read(bytes, offset, length, position) {
          assert.equal(position, 20 + offset)
          counters.reads++
          await options.onRead?.(counters)
          if (options.short) return { bytesRead: 0 }
          return { bytesRead: data.copy(bytes, offset, offset, offset + Math.min(length, 11)) }
        },
      }
    },
  })
  assert.ok(index.add({ ...entry, end: 20 + data.length }))
  return { index: index.finish(checked), counters }
}

test('locate across 4 GiB, empty frames and directory page boundaries', () => {
  const base = 2 ** 32 + 42
  const idx = createFrameIndex({ ...settings, size: base + 260 * 20, indexLimit: 6144 })
  let seq = 0
  for (let i = 0; i < 260; i++) {
    const empty = [0, 254, 255, 259].includes(i)
    const start = base + 20 * i, count = empty ? 0 : 1
    assert.ok(idx.add({ first: seq, start, end: start + 20, rows: count, count, empty, complete: true }))
    seq += count
  }
  const result = idx.finish({ ...checked, eventCount: seq })
  assert.equal(result.indexBytes, 6144)
  assert.equal(result.locate(0).start, base + 20)
  assert.deepEqual(result.locate(253), { first: 253, start: base + 5120, length: 20 })
  assert.equal(result.locate(255).length, 20)
  for (const bad of [-1, 0.5, seq, NaN]) assert.equal(result.locate(bad), null)
  assert.equal(idx.add(entry), false)
  assert.equal(idx.finish(checked), null)
})

test('unverified generation, partial frame, sequence gap and non-1:1 decoder miss safely', () => {
  for (const change of [{ first: 1 }, { count: 0, rows: 0 }, { rows: 1 }, { complete: false }, { end: 20 }]) {
    const idx = createFrameIndex(settings)
    assert.equal(idx.add({ ...entry, ...change }), false)
    assert.equal(idx.finish(checked), null)
  }
  for (const bad of [{ revision: 'b' }, { validated: false }, { eventCount: 1 }]) {
    const idx = createFrameIndex(settings)
    idx.add(entry)
    assert.equal(idx.finish({ ...checked, ...bad }), null)
  }
  const idx = createFrameIndex({ ...settings, indexLimit: 3071 })
  assert.equal(idx.add(entry), false)
  assert.throws(() => createFrameReader({ ...limits, decodedLimit: 0 }), RangeError)
})

test('same-frame calls coalesce, partial reads work, no permanent payload cache', async () => {
  const { index, counters } = fixture()
  assert.deepEqual(await Promise.all([reader(index, 0), reader(index, 1)]), [line(0), line(1)])
  assert.equal(counters.opens, 1)
  assert.ok(counters.reads > 1)
  assert.equal(await reader(index, 1), line(1))
  assert.equal(counters.closed, 2)
  assert.equal(await createFrameReader({ ...limits, compressedLimit: raw.length - 1 })(index, 0), null)
  assert.equal(counters.opens, 2)
  assert.equal(await createFrameReader({ ...limits, decodedLimit: 40 })(index, 0), null)
})

test('version change before or after I/O, torn rows and short reads never return a stale record', async () => {
  for (const options of [{ stale: 1 }, { stale: 2 }, { short: true }]) {
    const { index, counters } = fixture(raw, options)
    assert.equal(await reader(index, 0), null)
    assert.equal(counters.closed, 1)
    if (options.stale === 1) assert.equal(counters.reads, 0)
  }
  for (const data of [pack(line(0)), pack(line(1) + '\n'), zstdCompressSync('x')]) {
    assert.equal(await reader(fixture(data).index, 0), null)
  }
})

test('one cancellation keeps a shared read alive, I/O errors propagate and are not cached', async () => {
  const ac = new AbortController()
  const { index, counters } = fixture(raw, { onRead: () => ac.abort() })
  const pair = await Promise.allSettled([reader(index, 0, ac.signal), reader(index, 1)])
  assert.equal(pair[0].reason.name, 'AbortError')
  assert.equal(pair[1].value, line(1))
  await assert.rejects(reader(index, 0, ac.signal), { name: 'AbortError' })
  assert.equal(counters.opens, 1)
  const failing = fixture(raw, { onRead(c) { if (c.reads === 1) throw new Error('I/O failure') } })
  await assert.rejects(reader(failing.index, 0), /I\/O failure/)
  assert.equal(await reader(failing.index, 0), line(0))
  assert.equal(failing.counters.closed, 2)
})

test('last cancellation closes its handle and the next generation can run', async () => {
  const ac = new AbortController()
  const a = fixture(raw, { onRead() { ac.abort() } })
  const b = fixture(raw, { onRead() { assert.equal(a.counters.closed, 1) } })
  const pair = await Promise.allSettled([reader(a.index, 0, ac.signal), reader(b.index, 0)])
  assert.equal(pair[0].reason.name, 'AbortError')
  assert.equal(pair[1].value, line(0))
  assert.equal(a.counters.reads, 1)
  assert.equal(b.counters.closed, 1)
})

test('corrupt checksum rejects and releases the handle', async () => {
  const damaged = Buffer.from(raw)
  damaged[damaged.length - 1] ^= 1
  const { index, counters } = fixture(damaged)
  await assert.rejects(reader(index, 0), error => /checksum/i.test(error.message + error.code))
  assert.equal(counters.closed, 1)
})
