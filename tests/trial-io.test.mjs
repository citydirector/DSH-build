import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/trial-io.mjs'

const changes = edits(targets[0])
const apply = (source, reverse) => applyManagedEdits(source, changes, targets[0], reverse)
const anchor = name => changes.find(edit => edit.name === name).from
const stable = anchor('gate history I/O counters')
const headerAnchors = ['keep optional compressed header capacity apart from used bytes',
  'count compressed header reads', 'grow compressed header capacity geometrically']

test('patch anchors fail closed and forward/reverse are exact for LF and CRLF', () => {
  const original = changes.map(edit => edit.from).join('\n')
  assert.deepEqual(edits(targets[0], '"'), edits(targets[0], "'"))
  for (const source of [original, original.replaceAll('\n', '\r\n')]) {
    const patched = apply(source)
    assert.equal(apply(patched), patched)
    assert.equal(apply(patched, true), source)
  }
  for (const edit of changes) {
    assert.throws(() => apply(original.replace(edit.from, '')), /expected exactly 1 occurrence, found 0/)
    assert.throws(() => apply(original + '\n' + edit.from), /expected exactly 1 occurrence, found 2/)
    assert.throws(() => apply(apply(original).replace(edit.to, '')), /missing or duplicate/)
  }
})

function executeMeasured(name, body, { on = true, BufferImpl = Buffer, grow = false, count } = {}) {
  const clauses = changes.filter(edit => [name].flat().includes(edit.name))
  const source = [stable, '}', body].join('\n')
  const patched = applyManagedEdits(source, [changes[0], ...clauses], 'synthetic I/O')
  const env = { DSH_DESKTOP_DIAGNOSTICS: on ? '1' : '', DSH_HISTORY_IO: grow ? '1' : '' }
  return compileFunction(patched, ['process', 'Buffer', 'dshPageCount'])({ env }, BufferImpl, count)
}

test('read and decode counters report bytes at the actual I/O boundaries', async () => {
  const cases = [
    ['count each stable snapshot read', 'const path = "synthetic", signal = undefined, fs = { readFile: async () => Buffer.alloc(n) };', { ioStableReadBytes: 7 }],
    ['count reads of Zstandard streams', 'const file = handle, bytes = Buffer.alloc(12), used = 0, offset = 0, block = 12, target = 12;', { ioZstdReadBytes: 7 }],
    ['count validated indexed-frame reads', 'let used = 0; const part = await handle.read();', { ioIndexedReadBytes: 7 }],
    ['count plaintext header reads', 'const buf = Buffer.alloc(8192);', { ioPlainHeaderReadBytes: 7 }],
    ['count compressed header reads', 'const chunk = Buffer.alloc(8192);', { ioZstdHeaderReadBytes: 7 }],
    ['count validated tail reads', 'let done = 0; const result = await handle.read();', { ioTailReadBytes: 7 }],
    ['count preview header reads', 'const prefix = Buffer.alloc(128 * 1024), used = 0;', { ioPreviewHeaderReadBytes: 7 }],
  ]
  for (const [name, setup, expected] of cases) {
    const counts = {}
    const count = (key, bytes) => { counts[key] = (counts[key] ?? 0) + bytes }
    const source = `return async (n, handle) => {
${setup}
${anchor(name)}
}`
    const handle = { read: async () => ({ bytesRead: 7 }) }
    await executeMeasured(name, source, { on: false, count })(7, handle)
    assert.deepEqual(counts, {})
    await executeMeasured(name, source, { count })(7, handle)
    assert.deepEqual(counts, expected)
  }
  for (const [kind, name, setup] of [
    ['Indexed', 'count indexed decompression input and output', 'let raw; const bytes = Buffer.alloc(7), inflate = decoder;'],
    ['Tail', 'count new tail decompressions before frame validation', 'let decoded; const frameBytes = Buffer.alloc(7), decodeFrame = decoder;'],
  ]) {
    const recorded = []
    const source = `return async decoder => {
${setup}
${anchor(name)}
}`
    const decode = executeMeasured(name, source, { count: (...entry) => recorded.push(entry) })
    await decode(() => Buffer.alloc(23))
    const error = new Error('decoder rejected frame')
    await assert.rejects(decode(() => { throw error }), e => e === error)
    assert.deepEqual(recorded, [
      [`io${kind}InflateInputBytes`, 7], [`io${kind}InflateOutputBytes`, 23], [`io${kind}InflateInputBytes`, 7],
    ])
  }
})

test('writes count UTF-8 or encoded bytes only after sync succeeds', async () => {
  for (const [name, key] of [
    ['count fully synced materialization bytes', 'ioMaterializeSyncBytes'],
    ['count fully synced append bytes', 'ioAppendSyncBytes'],
  ]) {
    const calls = []
    const source = `return async (handle, content) => {
${anchor(name)}
}`
    const write = executeMeasured(name, source, { count: (...pair) => calls.push(pair) })
    const error = new Error('storage failure')
    for (const failAt of ['write', 'sync', undefined]) {
      const handle = {
        async writeFile() { calls.push('write'); if (failAt === 'write') throw error },
        async sync() { calls.push('sync'); if (failAt === 'sync') throw error },
      }
      calls.length = 0
      if (failAt) {
        await assert.rejects(write(handle, '测'), e => e === error)
        assert.deepEqual(calls, failAt === 'write' ? ['write'] : ['write', 'sync'])
      } else {
        await write(handle, '测')
        await write(handle, Buffer.alloc(5))
        assert.deepEqual(calls, ['write', 'sync', [key, 3], 'write', 'sync', [key, 5]])
      }
    }
  }
})

function sampleBytes(size) {
  const bytes = Buffer.alloc(size)
  let state = 123456789
  for (let i = 0; i < size; i++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    bytes[i] = state >>> 24
  }
  return bytes
}

function headerHarness(file, frame, options = {}) {
  let copied = 0
  const allocations = []
  function profileBuffer(bytes) {
    bytes.copy = (...args) => {
      const count = Buffer.prototype.copy.call(bytes, ...args)
      copied += count
      return count
    }
    bytes.subarray = (...args) => profileBuffer(Buffer.prototype.subarray.call(bytes, ...args))
    return bytes
  }
  const BufferImpl = {
    alloc: size => profileBuffer(Buffer.alloc(size)),
    allocUnsafe(size) {
      allocations.push(size)
      if (size > (options.maxCapacity ?? Infinity)) throw new RangeError('simulated capacity limit')
      return profileBuffer(Buffer.allocUnsafe(size))
    },
    concat(parts) {
      const result = Buffer.concat(parts)
      copied += result.length
      return result
    },
  }
  const reads = []
  const scans = []
  let offset = 0
  let closes = 0
  const handle = {
    async read(bytes, start, length, position) {
      reads.push([start, length, position])
      options.onRead?.()
      const bytesRead = Math.min(options.shortRead ?? length, file.length - offset)
      file.copy(bytes, start, offset, offset + bytesRead)
      offset += bytesRead
      return { bytesRead }
    },
    async close() { closes++ },
  }
  function scan(bytes, limit) {
    assert.equal(limit, 1)
    scans.push(bytes.length)
    assert.deepEqual(Buffer.from(bytes), file.subarray(0, bytes.length))
    return { frames: bytes.length < frame.length ? [] : [{ start: 0, end: frame.length }] }
  }
  const source = [ 'return async (handle, signal, scan, decompress) => {',
    'try {', anchor(headerAnchors[0]), 'for (;;) {', 'signal?.throwIfAborted();',
    anchor(headerAnchors[1]), 'signal?.throwIfAborted();', 'if (bytesRead === 0) return undefined;',
    'signal?.throwIfAborted();', anchor(headerAnchors[2]), 'signal?.throwIfAborted();',
    'const first = scan(content, 1).frames[0];', 'if (!first) continue;',
    'const plaintext = decompress(content.subarray(first.start, first.end));', 'signal?.throwIfAborted();',
    'return plaintext.subarray(0, -1).toString("utf8");', '}', '} finally { await handle.close() }',
    '}' ].join('\n')
  const read = executeMeasured(headerAnchors, source, {
    on: false, BufferImpl, grow: options.grow,
  })
  return {
    async run() { return read(handle, options.signal, scan, zstdDecompressSync) },
    reads, scans, allocations, copied: () => copied, closes: () => closes,
  }
}

test('large Zstandard header keeps the exact read and scan windows while reducing copies', async t => {
  const text = JSON.stringify({ header: sampleBytes(384 * 1024).toString('hex') + '测' })
  const frame = zstdCompressSync(text + '\n')
  const file = Buffer.concat([frame, Buffer.alloc(24 * 1024)])
  const original = headerHarness(file, frame, { shortRead: 4093 })
  const optimized = headerHarness(file, frame, { shortRead: 4093, grow: true })
  assert.equal(await original.run(), text)
  assert.equal(await optimized.run(), text)
  assert.deepEqual(optimized.reads, original.reads)
  assert.deepEqual(optimized.scans, original.scans)
  assert.equal(optimized.closes(), 1)
  assert.equal(optimized.reads.length, Math.ceil(frame.length / 4093))
  assert.ok(optimized.copied() < frame.length * 3)
  assert.ok(original.copied() > optimized.copied() * 10)
  t.diagnostic(`frame=${frame.length} old copies=${original.copied()} new copies=${optimized.copied()}`)
  const smallFrame = zstdCompressSync(sampleBytes(12 * 1024).toString('hex') + '\n')
  const capped = headerHarness(smallFrame, smallFrame, { grow: true, maxCapacity: smallFrame.length })
  assert.equal(Buffer.byteLength(await capped.run()) + 1, zstdDecompressSync(smallFrame).length)
  assert.deepEqual(capped.allocations, [8192, 16384, smallFrame.length])
})

test('abort, read failure and incomplete headers close without extra reads', async () => {
  const frame = zstdCompressSync('header\n')
  for (const grow of [false, true]) {
    const abort = new AbortController()
    const reason = new Error('stop read')
    const aborted = headerHarness(frame, frame, { grow, signal: abort.signal, onRead: () => abort.abort(reason) })
    await assert.rejects(aborted.run(), e => e === reason)
    const failed = headerHarness(frame, frame, { grow, onRead: () => { throw reason } })
    await assert.rejects(failed.run(), e => e === reason)
    for (const probe of [aborted, failed]) {
      assert.equal(probe.closes(), 1)
      assert.equal(probe.reads.length, 1)
      assert.equal(probe.scans.length, 0)
    }
    const incomplete = headerHarness(frame.subarray(0, -1), frame, { grow })
    assert.equal(await incomplete.run(), undefined)
    assert.equal(incomplete.closes(), 1)
    assert.equal(await headerHarness(frame, frame, { grow }).run(), 'header')
  }
})
