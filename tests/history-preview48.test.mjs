import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { dshBuildBudget } from '../portable/lib/history-budget.mjs'
import { readHistoryTail } from '../portable/lib/history-tail.mjs'
import { browseHistory, decodeHistoryRow, readHistoryHeader, readStoredWindow, verifyHistoryWindow } from '../portable/lib/history-window.mjs'
import { scanZstdFrames } from './fixtures/zstd-frames.mjs'

const MiB = 1024 * 1024
const count = 1594
const id = 'small'
const header = { type: 'session', version: 4, id, cwd: 'project', createdAt: 0, isSeeded: false, delegationDepth: 0 }
const spec = { address: { kind: 'session', sessionId: id }, maxMessages: 50, activate: true, assistantStream: true, dshTail: 'tail-v1' }
const known = new Set(['turn/start', 'turn/end', 'user/message', 'assistant/message'])
const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

function buildLog() {
  const encode = rows => Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''))
  const chunks = [encode([header])]
  const rows = Array.from({ length: count }, (_, seq) => {
    if (seq === 0 || seq === count - 1) return { type: seq === 0 ? 'turn/start' : 'turn/end', seq, time: seq, data: {} }
    const type = seq % 2 ? 'user/message' : 'assistant/message'
    const text = randomBytes(1590).toString('base64').padEnd(4336, 'x')
    return { type, seq, time: seq, data: { text }, surfaceOp: 'append' }
  })
  for (let start = 0; start < rows.length; start += 32) chunks.push(encode(rows.slice(start, start + 32)))
  return {
    rawBytes: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
    file: Buffer.concat(chunks.map(chunk => zstdCompressSync(chunk, checksum))),
  }
}

const log = buildLog()

function fixture(pool, file = log.file) {
  const source = { header, formatStatus: 'current', location: { kind: 'jsonl', path: 'artifact' }, sizeBytes: file.length, revision: 'r1' }
  const tracker = { writers: new Map(), pending: new Map(), reservations: new Map() }
  const store = { compression: 'zstd', tracker, stat: async () => source, locate: () => source.location }
  const info = { isFile: () => true, revision: source.revision }
  const stats = { open: 0, close: 0, read: 0, active: 0 }
  const io = {
    pool, scanZstdFrames, lstat: async () => info, fileRevision: file => file.revision,
    token: (key, revision) => createHash('sha256').update(JSON.stringify([key, revision])).digest('hex'),
    positions: new Map(),
    async open(path, mode) {
      assert.equal(path, source.location.path)
      assert.equal(mode, 'r')
      stats.open++
      stats.active = pool?.stats().active ?? 0
      return {
        async stat() { return info },
        async close() { stats.close++ },
        async read(target, offset, length, position) {
          const bytesRead = file.copy(target, offset, position, position + length)
          stats.read += bytesRead
          return { bytesRead }
        },
      }
    },
    readHeader: (handle, signal) => readHistoryHeader(handle, signal, scanZstdFrames, zstdDecompressSync, bytes => ({ meta: JSON.parse(bytes.toString('utf8')) })),
    sameHeader: (observed, actual) => JSON.stringify(observed) === JSON.stringify(actual),
    readTail: readHistoryTail,
    decompress: zstdDecompressSync,
    decode: line => decodeHistoryRow(line, known, () => {}, assert.fail, event => event),
  }
  let native = 0
  const ctx = {
    sessions: new Map(),
    sessionQuery: { dshBrowseHistory: (id, req, signal) => readStoredWindow(store, id, req, signal, io) },
    sessionProjections: { getProjectionsFromCache: () => undefined },
  }
  const api = {
    enabled: true, verify: verifyHistoryWindow,
    paginate(events, beforeSeq, maxMessages) {
      const end = beforeSeq ?? events.length
      let start = end
      let messages = 0
      while (start && messages < maxMessages) {
        if (events[--start].surfaceOp === 'append') messages++
      }
      return { events: events.slice(start, end), hasMore: start > 0 }
    },
    validate: (address, page) => assert.equal(address.sessionId, page.header.id),
    records: events => events.map(event => ({ event })),
  }
  return {
    io, stats, source, info, store,
    async open(fallback, req = spec, signal = new AbortController().signal) {
      const page = await browseHistory(ctx, req, signal, api)
      if (page) return page
      native++
      return fallback()
    },
    native: () => native,
  }
}

test('the managed budget serves the 1594-event preview while a full restore is still active', { timeout: 5000 }, async t => {
  const pool = dshBuildBudget(64 * MiB)
  const releaseRestore = Promise.withResolvers()
  const restoreStarted = Promise.withResolvers()
  const restore = pool.run(32 * MiB, undefined, () => {
    restoreStarted.resolve()
    return releaseRestore.promise
  }, true)
  await restoreStarted.promise
  const f = fixture(pool)
  try {
    assert.ok(Math.abs(log.rawBytes / MiB - 6.73) < 0.03, `decoded=${log.rawBytes / MiB}`)
    assert.ok(Math.abs(log.file.length / MiB - 2.45) < 0.06, `compressed=${log.file.length / MiB}`)
    const start = performance.now()
    const opening = await f.open(assert.fail, spec, t.signal)
    const elapsed = performance.now() - start
    assert.equal(opening.type, 'history-preview')
    assert.equal(opening.cursor, count - 1)
    assert.equal(opening.records.length, 13)
    assert.equal(opening.records[0].event.seq, count - 13)
    assert.equal(opening.records.at(-1).event.type, 'turn/end')
    assert.equal(opening.hasMore, true)
    assert.equal(f.native(), 0)
    assert.equal(f.stats.active, 2)
    assert.equal(pool.stats().active, 1)
    assert.ok(f.stats.read < log.file.length / 4)
    const earlier = await f.open(assert.fail, { ...spec, dshTail: opening.dshTail, beforeSeq: count - 13, throughSeq: opening.cursor }, t.signal)
    assert.equal(earlier.cursor, opening.cursor)
    assert.equal(earlier.records.length, 12)
    assert.equal(earlier.records.at(-1).event.seq, count - 14)
    assert.equal(f.native(), 0)
    assert.equal(f.stats.open, f.stats.close)
    t.diagnostic(`compressed=${log.file.length} B decoded=${log.rawBytes} B opening=${elapsed.toFixed(1)} ms peakActive=${pool.stats().maxActive}`)
  } finally {
    releaseRestore.resolve()
    await restore
  }
  assert.equal(pool.stats().io, 0)
})

test('the new admission preserves native fallback for unmanaged, stale, corrupt and ineligible artifacts', async () => {
  const pool = dshBuildBudget(64 * MiB)
  const fallback = Symbol('native')
  const truncated = log.file.subarray(0, log.file.length - 1)
  const unmanaged = fixture(undefined)
  const corrupt = fixture(pool, truncated)
  const stale = fixture(pool)
  const wrongVersion = fixture(pool)
  const wrongPath = fixture(pool)
  const busy = fixture(pool)
  const small = fixture(pool, log.file.subarray(0, 2 * MiB - 1))
  stale.info.revision = 'r2'
  wrongVersion.source.header = { ...header, version: 3 }
  wrongPath.store.locate = () => ({ path: 'other' })
  busy.store.tracker.writers.set(id, true)
  for (const f of [unmanaged, corrupt, stale, wrongVersion, wrongPath, busy, small]) {
    assert.equal(await f.open(() => fallback), fallback)
    assert.equal(f.native(), 1)
    assert.equal(f.stats.open, f.stats.close)
    assert.equal(f.io.positions.size, 0)
  }
  assert.ok(corrupt.stats.read > 0)
  for (const f of [unmanaged, stale, wrongVersion, wrongPath, busy, small]) assert.equal(f.stats.open, 0)
  assert.equal(pool.stats().io, 0)
})

test('a waiting preview does not open an artifact and cancellation never starts fallback', { timeout: 5000 }, async () => {
  const pool = dshBuildBudget(64 * MiB)
  const blocked = [pool.reserve('io', 32 * MiB), pool.reserve('io', 32 * MiB)]
  const control = new AbortController()
  const f = fixture(pool)
  const opening = f.open(assert.fail, spec, control.signal)
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(pool.stats().waiting, 1)
    assert.equal(f.stats.open, 0)
    control.abort()
    await assert.rejects(opening, { name: 'AbortError' })
    assert.equal(pool.stats().waiting, 0)
    assert.equal(f.stats.open, 0)
    assert.equal(f.native(), 0)
  } finally {
    for (const release of blocked) release()
  }
  assert.equal(pool.stats().io, 0)
})
