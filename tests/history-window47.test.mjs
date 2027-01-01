import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { readHistoryHeader, readStoredWindow } from '../portable/lib/history-window.mjs'
import { readHistoryTail } from '../portable/lib/history-tail.mjs'

import { scanZstdFrames } from './fixtures/zstd-frames.mjs'
const ZSTD_CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

const header = { type: 'session', version: 4, id: 'test', createdAt: 0, isSeeded: false, delegationDepth: 0, cwd: 'project' }
const TOKEN = 'a'.repeat(64)
const N = 120

// The tail holds incompressible padding so a full reverse scan is measurably expensive.
function buildLog() {
  const lines = []
  for (let seq = 0; seq < N; seq++) {
    const data = seq >= 100 ? { v: randomBytes(450000).toString('base64') } : { n: seq }
    lines.push(JSON.stringify({ type: seq % 2 ? 'assistant/message' : 'user/message', seq, time: 0, data, surfaceOp: 'append' }) + '\n')
  }
  const parts = [zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'), ZSTD_CHECKSUM_OPTIONS)]
  const starts = []
  for (let start = 0; start < lines.length; start += 8) {
    starts.push(parts.reduce((sum, part) => sum + part.length, 0))
    parts.push(zstdCompressSync(Buffer.from(lines.slice(start, start + 8).join('')), ZSTD_CHECKSUM_OPTIONS))
  }
  return { file: Buffer.concat(parts), frameStart: k => starts[k] }
}

function fixture(file, positions = new Map(), revision = 'r1') {
  const source = { header, formatStatus: 'current', location: { kind: 'jsonl', path: 'log' }, sizeBytes: file.length, revision }
  const tracker = { writers: new Map(), pending: new Map(), reservations: new Map() }
  const store = { tracker, compression: 'zstd', stat: async () => source, locate: () => source.location }
  const stats = { bytes: 0 }
  const info = { isFile: () => true }
  const handle = {
    async stat() { return info },
    async close() {},
    async read(target, offset, length, position) {
      if (position >= file.length) return { bytesRead: 0, buffer: target }
      const count = Math.min(length, file.length - position)
      file.copy(target, offset, position, position + count)
      stats.bytes += count
      return { bytesRead: count, buffer: target }
    },
  }
  const starts = []
  const api = {
    lstat: async () => info,
    open: async () => handle,
    fileRevision: () => revision,
    readHeader: (fd, signal) => readHistoryHeader(fd, signal, scanZstdFrames, zstdDecompressSync, bytes => ({ meta: JSON.parse(bytes.toString('utf8').trim()) })),
    sameHeader: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    token: () => TOKEN,
    positions,
    scanZstdFrames,
    decompress: zstdDecompressSync,
    decode: line => JSON.parse(line),
    readTail: args => { starts.push(args.size); return readHistoryTail(args) },
  }
  return { store, api, stats, starts }
}

const request = (beforeSeq, throughSeq = N - 1) => ({ beforeSeq, throughSeq, maxMessages: 12, dshTail: TOKEN })
const seqs = page => {
  assert.ok(page, 'expected a proven history page instead of fallback')
  return page.events.map(event => event.seq)
}
const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i)

test('a seek reuses the lowest recorded boundary above its end and matches a full tail scan', async () => {
  const { file, frameStart } = buildLog()
  assert.ok(file.length >= 8 * 1024 * 1024)
  const positions = new Map()
  const f = fixture(file, positions)
  const signal = new AbortController().signal
  const first = await readStoredWindow(f.store, 'test', request(100), signal, f.api)
  assert.deepEqual(seqs(first), range(88, 100))
  assert.equal(first.throughSeq, 119)
  assert.deepEqual(positions.get(TOKEN + ':88'), { size: frameStart(11), seq: 87, cursor: 119 })
  const bytesFirst = f.stats.bytes
  f.stats.bytes = 0
  f.starts.length = 0
  const second = await readStoredWindow(f.store, 'test', request(40), signal, f.api)
  assert.deepEqual(f.starts, [frameStart(11)])
  assert.deepEqual(seqs(second), range(28, 40))
  assert.equal(second.throughSeq, 119)
  const bytesSecond = f.stats.bytes
  const base = fixture(file)
  const baseline = await readStoredWindow(base.store, 'test', request(40), signal, base.api)
  assert.deepEqual(second.events, baseline.events)
  assert.equal(second.hasMore, baseline.hasMore)
  assert.deepEqual(base.starts, [file.length])
  assert.ok(bytesSecond * 4 < base.stats.bytes, `resumed ${bytesSecond} vs full ${base.stats.bytes}`)
  assert.ok(bytesSecond * 4 < bytesFirst)
  f.starts.length = 0
  const third = await readStoredWindow(f.store, 'test', request(16), signal, f.api)
  assert.equal(positions.get(TOKEN + ':28').seq, 31)
  assert.deepEqual(f.starts, [frameStart(4)])
  const base16 = fixture(file)
  const baseline16 = await readStoredWindow(base16.store, 'test', request(16), signal, base16.api)
  assert.deepEqual(third.events, baseline16.events)
  assert.deepEqual(seqs(third), range(4, 16))
})

test('a boundary below the requested end is never reused', async () => {
  const { file, frameStart } = buildLog()
  const positions = new Map([[TOKEN + ':88', { size: frameStart(11), seq: 87, cursor: 119 }]])
  const f = fixture(file, positions)
  const page = await readStoredWindow(f.store, 'test', request(100), new AbortController().signal, f.api)
  assert.deepEqual(f.starts, [file.length])
  assert.deepEqual(seqs(page), range(88, 100))
})

test('stale cursors, other revisions, undersized sequences and out-of-range sizes are ignored', async () => {
  const { file, frameStart } = buildLog()
  const signal = new AbortController().signal
  const cases = [
    [TOKEN + ':88', { size: frameStart(11), seq: 87, cursor: 118 }],
    ['b'.repeat(64) + ':88', { size: frameStart(11), seq: 87, cursor: 119 }],
    [TOKEN + ':88', { size: frameStart(11), seq: 10, cursor: 119 }],
    [TOKEN + ':88', { size: file.length + 1, seq: 87, cursor: 119 }],
  ]
  for (const [key, entry] of cases) {
    const f = fixture(file, new Map([[key, entry]]))
    const page = await readStoredWindow(f.store, 'test', request(40), signal, f.api)
    assert.deepEqual(f.starts, [file.length])
    assert.deepEqual(seqs(page), range(28, 40))
  }
  const stale = fixture(file)
  assert.equal(await readStoredWindow(stale.store, 'test', request(40, 118), signal, stale.api), null)
})

test('cancellation still aborts before any read even when a boundary exists', async () => {
  const { file, frameStart } = buildLog()
  const positions = new Map([[TOKEN + ':88', { size: frameStart(11), seq: 87, cursor: 119 }]])
  const f = fixture(file, positions)
  await assert.rejects(readStoredWindow(f.store, 'test', request(40), AbortSignal.abort(), f.api), { name: 'AbortError' })
  assert.deepEqual(f.starts, [])
  assert.equal(f.stats.bytes, 0)
})

test('injected entry points keep their names and standalone source', async () => {
  const mod = await import('../portable/lib/history-window.mjs')
  assert.deepEqual(Object.keys(mod).sort(), ['browseHistory', 'decodeHistoryRow', 'readHistoryHeader', 'readStoredWindow', 'verifyHistoryWindow'])
  assert.match(readStoredWindow.toString(), /^async function readStoredWindow\(store, id, spec, signal, api\)/)
})
