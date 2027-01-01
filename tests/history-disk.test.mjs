import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, rename, appendFile, stat, open as fspOpen, lstat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import zlib from 'node:zlib'
import * as fsp from 'node:fs/promises'
import { dshBuildDisk } from '../portable/lib/history-disk.mjs'
import { dshBuildBudget } from '../portable/lib/history-budget.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP_ROOT = path.join(repoRoot, '_skadi_temp', 'opt44-index')
const CHECKSUM = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const realBuiltin = name => process.getBuiltinModule(name)

async function tempDir(t) {
  await mkdir(TMP_ROOT, { recursive: true })
  const dir = await mkdtemp(path.join(TMP_ROOT, 't-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
function revisionOf(st) {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
}
async function identityOf(file, id = 'sess-1') {
  const st = await stat(file, { bigint: true })
  return { id, path: file, revision: revisionOf(st), size: Number(st.size) }
}
function row(seq) {
  return JSON.stringify({ type: 'user/message', seq, time: 1000 + seq, data: { text: '历史-' + seq } })
}
function rows(from, to) {
  const out = []
  for (let i = from; i < to; i++) out.push(row(i))
  return out.join('\n') + (to > from ? '\n' : '')
}
function pack(text, checksum = true) {
  return zlib.zstdCompressSync(Buffer.from(text), checksum ? CHECKSUM : undefined)
}
// Builds header frame + event frames. Each event frame is an array of seq ranges
// or raw plaintext strings. Returns absolute frame offsets and decoded bytes.
async function writeLog(dir, frames = [[0, 4], [4, 8]], options = {}) {
  const file = path.join(dir, options.name ?? 'session.jsonl.zst')
  const headerText = options.headerText ?? JSON.stringify({ type: 'session', version: 4, id: 'sess-1', createdAt: 1, isSeeded: false, delegationDepth: 0 }) + '\n'
  const headerFrame = pack(headerText, options.headerChecksum ?? true)
  const parts = [headerFrame]
  const decoded = []
  for (const spec of frames) {
    const text = Array.isArray(spec) ? rows(spec[0], spec[1]) : spec
    const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text)
    parts.push(pack(bytes, options.checksum ?? true))
    decoded.push(bytes)
  }
  const whole = Buffer.concat(parts)
  if (options.mutate) options.mutate(whole, headerFrame.length)
  await writeFile(file, whole)
  const eventFrames = []
  let offset = headerFrame.length
  for (let i = 0; i < decoded.length; i++) {
    const length = parts[i + 1].length
    eventFrames.push({ start: offset, end: offset + length, plaintext: decoded[i] })
    offset += length
  }
  const identity = await identityOf(file)
  return { file, identity, headerEnd: headerFrame.length, frames: eventFrames, raw: whole }
}
function newlines(buf) {
  let n = 0
  for (const b of buf) if (b === 10) n++
  return n
}
function feed(disk, identity, log, { signal, skip = [], override = {}, auto = true } = {}) {
  const tracker = disk.begin(identity, signal)
  assert.ok(tracker, 'expected a tracker')
  assert.equal(tracker.header(log.headerEnd), true)
  for (let i = 0; i < log.frames.length; i++) {
    const f = log.frames[i]
    if (skip.includes(i)) continue
    const n = newlines(f.plaintext)
    const obs = auto
      ? { start: f.start, end: f.end, plaintext: f.plaintext, emitted: n, added: n, ...override }
      : { ...override }
    assert.equal(tracker.frame(obs), true, 'frame ' + i)
  }
  return tracker
}
function metaOf(identity, log, eventCount = 8) {
  return { revision: identity.revision, size: identity.size, eventCount, validated: true }
}
function trackedBudget(limit, onIdle) {
  const inner = dshBuildBudget(limit)
  const live = { index: 0, io: 0, cache: 0 }
  const calls = { reserve: 0, denied: 0, retain: 0, drop: 0, touch: 0 }
  const keys = []
  return {
    inner, live, calls, keys, limit: inner.limit,
    reserve(kind, bytes) {
      calls.reserve++
      const release = inner.reserve(kind, bytes)
      if (typeof release !== 'function') { calls.denied++; return null }
      live[kind] = (live[kind] ?? 0) + bytes
      let done = false
      return () => {
        if (done) return
        done = true
        live[kind] -= bytes
        release()
        if (kind === 'io' && live.io === 0) onIdle?.()
      }
    },
    retain(key, bytes, evict) {
      calls.retain++
      keys.push(key)
      const ok = inner.retain(key, bytes, () => { live.cache -= bytes; evict() })
      if (ok) live.cache += bytes
      return ok
    },
    drop(key) { calls.drop++; const ok = inner.drop(key); return ok },
    touch(key) { calls.touch++; return inner.touch(key) },
  }
}
function builtinWith(hooks = {}) {
  return name => {
    if (name === 'zlib') return hooks.zlib ?? zlib
    if (name === 'fs') return {
      promises: {
        open: async (...args) => {
          hooks.opens = (hooks.opens ?? 0) + 1
          const handle = await fspOpen(...args)
          return hooks.wrapHandle ? hooks.wrapHandle(handle) : handle
        },
        lstat: (...args) => lstat(...args),
      },
    }
    throw new Error('unexpected builtin ' + name)
  }
}
async function buildValid(disk, log, eventCount = 8) {
  const tracker = feed(disk, log.identity, log)
  assert.equal(tracker.finish(metaOf(log.identity, log, eventCount)), true)
}

test('builds from scanned frames, publishes only after finish, and reads rows/frames by index', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 3], [3, 3], [3, 7], [7, 8]])
  const budget = trackedBudget(16384)
  const hooks = {}
  const disk = dshBuildDisk(builtinWith(hooks), budget)
  assert.equal(disk.count(log.identity), undefined)
  const tracker = feed(disk, log.identity, log)
  assert.equal(disk.count(log.identity), undefined, 'not visible before finish')
  assert.equal(disk.locate(log.identity, 0), null)
  assert.equal(disk.begin(log.identity), null, 'duplicate build while scanning is refused')
  assert.equal(tracker.finish(metaOf(log.identity, log)), true)
  assert.equal(disk.count(log.identity), 8)
  assert.equal(budget.live.index, 0, 'transient index reservations released on publish')
  assert.equal(budget.live.cache, 3072)
  assert.equal(budget.inner.stats().used, 3072)

  // Empty frame at index 1 keeps its physical position; upper-bound search
  // resolves seq 3 to the following nonempty frame.
  const f0 = disk.locate(log.identity, 0)
  assert.deepEqual({ ...f0 }, { start: log.frames[0].start, length: log.frames[0].end - log.frames[0].start, first: 0, count: 3 })
  const f3 = disk.locate(log.identity, 3)
  assert.deepEqual({ ...f3 }, { start: log.frames[2].start, length: log.frames[2].end - log.frames[2].start, first: 3, count: 4 })
  assert.equal(disk.locate(log.identity, 7).first, 7)
  for (const bad of [-1, 8, 1.5, NaN, undefined]) assert.equal(disk.locate(log.identity, bad), null)
  assert.equal(disk.locate({ ...log.identity, revision: 'other' }, 0), null)
  assert.equal(disk.locate({ ...log.identity, id: 'other' }, 0), null)

  assert.equal(hooks.opens ?? 0, 0, 'locate/count are memory-only')
  const frame = await disk.readFrame(log.identity, 3)
  assert.equal(frame.first, 3)
  assert.equal(frame.count, 4)
  assert.deepEqual(Buffer.from(frame.raw), log.frames[2].plaintext)
  assert.equal(await disk.readRow(log.identity, 0), row(0))
  assert.equal(await disk.readRow(log.identity, 6), row(6))
  assert.equal(await disk.readRow(log.identity, 8), null)
  assert.equal(budget.live.io, 0, 'io reservations released after reads')
  assert.ok(disk.stats().hits >= 3)
})

test('rejects incomplete or non-1:1 frame evidence, then allows a retry', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2], [2, 4]])
  const cases = [
    ['emitted mismatch', { override: { emitted: 1, added: 2 } }],
    ['added mismatch', { override: { emitted: 2, added: 1 } }],
    ['pretty multi-line row', { override: { plaintext: Buffer.from('{\n  "seq": 0\n}\n'), emitted: 1, added: 1 } }],
    ['zero+double emit lookalike', { override: { plaintext: Buffer.from(row(0) + '\n' + row(1) + '\n'), emitted: 1, added: 1 } }],
    ['missing trailing newline', { override: { plaintext: Buffer.from(row(0)), emitted: 1, added: 1 } }],
    ['blank line', { override: { plaintext: Buffer.from('\n' + row(0) + '\n'), emitted: 2, added: 2 } }],
  ]
  for (const [label, options] of cases) {
    const budget = trackedBudget(16384)
    const disk = dshBuildDisk(realBuiltin, budget)
    const tracker = disk.begin(log.identity)
    assert.ok(tracker, label)
    assert.equal(tracker.header(log.headerEnd), true)
    const f = log.frames[0]
    const n = newlines(f.plaintext)
    assert.equal(tracker.frame({ start: f.start, end: f.end, plaintext: f.plaintext, emitted: n, added: n, ...options.override }), false, label)
    assert.equal(tracker.finish(metaOf(log.identity, log, 4)), false, label)
    assert.equal(disk.count(log.identity), undefined, label)
    assert.equal(budget.live.index, 0, label)
    assert.equal(disk.stats().building, 0, label)
    // The same generation can be attempted again after a failed attempt.
    assert.ok(disk.begin(log.identity), label + ' retry')
  }
  const budget = trackedBudget(16384)
  const disk = dshBuildDisk(realBuiltin, budget)
  const tracker = disk.begin(log.identity)
  assert.equal(tracker.frame({ start: log.frames[0].start, end: log.frames[0].end, plaintext: log.frames[0].plaintext, emitted: 2, added: 2 }), false, 'header required first')
  assert.equal(tracker.finish(metaOf(log.identity, log, 4)), false)
  // A gap or overlap in physical frame offsets rejects the whole attempt.
  const t2 = disk.begin(log.identity)
  assert.equal(t2.header(log.headerEnd), true)
  assert.equal(t2.frame({ start: log.frames[0].start + 1, end: log.frames[0].end, plaintext: log.frames[0].plaintext, emitted: 2, added: 2 }), false)
  assert.equal(t2.finish(metaOf(log.identity, log, 4)), false)
})

test('finish requires full native validation matching the started identity', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 4], [4, 8]])
  const bad = [
    { validated: false },
    { revision: 'other' },
    { size: log.identity.size + 1 },
    { eventCount: 7 },
  ]
  for (const change of bad) {
    const budget = trackedBudget(16384)
    const disk = dshBuildDisk(realBuiltin, budget)
    const tracker = feed(disk, log.identity, log)
    assert.equal(tracker.finish({ ...metaOf(log.identity, log), ...change }), false)
    assert.equal(disk.count(log.identity), undefined)
    assert.equal(budget.live.index, 0)
    assert.equal(budget.live.cache, 0)
    assert.equal(disk.stats().building, 0)
    assert.ok(disk.begin(log.identity), 'retry allowed')
  }
  // Truncated file: frames do not reach identity.size.
  const budget = trackedBudget(16384)
  const disk = dshBuildDisk(realBuiltin, budget)
  const tracker = feed(disk, log.identity, log, { skip: [1] })
  assert.equal(tracker.finish(metaOf(log.identity, log)), false)
  assert.equal(budget.live.index, 0)
  // Zero events never publish an empty directory.
  const emptyLog = await writeLog(dir, [[]], { name: 'empty.jsonl.zst' })
  const t2 = feed(disk, emptyLog.identity, emptyLog)
  assert.equal(t2.finish(metaOf(emptyLog.identity, emptyLog, 0)), false)
  assert.equal(disk.count(emptyLog.identity), undefined)
})

test('index and io budgets are bounded, released on refusal, and evicted through budget', async t => {
  const dir = await tempDir(t)
  // 300 one-event frames need two 3072-byte pages. Limit 8192 allows only one page.
  const many = []
  for (let i = 0; i < 300; i++) many.push([i, i + 1])
  const log = await writeLog(dir, many, { name: 'many.jsonl.zst' })
  const small = trackedBudget(8192)
  const disk = dshBuildDisk(realBuiltin, small)
  const tracker = disk.begin(log.identity)
  assert.equal(tracker.header(log.headerEnd), true)
  let accepted = 0
  for (const f of log.frames) {
    const n = newlines(f.plaintext)
    if (!tracker.frame({ start: f.start, end: f.end, plaintext: f.plaintext, emitted: n, added: n })) break
    accepted++
  }
  assert.equal(accepted, 256, 'second page refused by the shared index allowance')
  assert.equal(small.live.index, 0, 'first page reservation released after refusal')
  assert.equal(small.inner.stats().used, 0)
  assert.equal(tracker.finish(metaOf(log.identity, log, 300)), false)
  assert.ok(disk.begin(log.identity), 'can retry once budget allows')
  // Rebuild with enough index allowance.
  const enough = trackedBudget(16384)
  const disk2 = dshBuildDisk(realBuiltin, enough)
  await buildValid(disk2, log, 300)
  assert.equal(disk2.count(log.identity), 300)
  assert.equal(disk2.locate(log.identity, 255).first, 255)
  assert.equal(disk2.locate(log.identity, 256).first, 256)
  assert.equal(disk2.locate(log.identity, 299).first, 299)
  assert.equal(await disk2.readRow(log.identity, 299), row(299))

  // A zero-byte index reserve and a zero io reserve are both refusals.
  const denyIndex = { ...dshBuildBudget(16384), reserve: kind => kind === 'index' ? null : () => {}, retain: () => true, drop: () => true, touch: () => true }
  const disk3 = dshBuildDisk(realBuiltin, denyIndex)
  const t3 = disk3.begin(log.identity)
  assert.equal(t3.header(log.headerEnd), true)
  const firstFrame = log.frames[0]
  assert.equal(t3.frame({ start: firstFrame.start, end: firstFrame.end, plaintext: firstFrame.plaintext, emitted: 1, added: 1 }), false, 'index refusal aborts the frame')
  assert.equal(t3.finish(metaOf(log.identity, log, 300)), false)
  assert.equal(disk3.count(log.identity), undefined)

  const real = trackedBudget(16384)
  const disk4 = dshBuildDisk(realBuiltin, real)
  const short = await writeLog(dir, [[0, 2]], { name: 'short.jsonl.zst' })
  await buildValid(disk4, short, 2)
  const noIo = { ...real, reserve: (kind, bytes) => kind === 'io' ? null : real.reserve(kind, bytes) }
  const disk5 = dshBuildDisk(realBuiltin, noIo)
  assert.equal(await disk5.readRow(short.identity, 0), null, 'io refusal is a miss')
  assert.equal(disk5.stats().misses >= 1, true)
  assert.equal(real.live.io, 0)
})

test('retain refusal, eviction, drop and invalidate release entries cleanly', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2]])
  // retain refuses: pages released, nothing published, retry works.
  let refuseRetain = true
  const budget = trackedBudget(8192)
  const wrapped = { ...budget, retain: (...a) => { if (refuseRetain) { budget.calls.retain++; return false } return budget.retain(...a) } }
  const disk = dshBuildDisk(realBuiltin, wrapped)
  let tracker = feed(disk, log.identity, log)
  assert.equal(tracker.finish(metaOf(log.identity, log, 2)), false)
  assert.equal(disk.count(log.identity), undefined)
  assert.equal(budget.live.index, 0)
  assert.equal(budget.live.cache, 0)
  assert.equal(disk.stats().building, 0)
  refuseRetain = false
  tracker = feed(disk, log.identity, log)
  assert.equal(tracker.finish(metaOf(log.identity, log, 2)), true)
  assert.equal(disk.count(log.identity), 2)
  assert.equal(budget.live.cache, 3072)
  // budget.drop executes evict, which removes the disk entry.
  assert.equal(budget.keys.length, 1)
  for (const key of budget.keys) assert.notEqual(typeof key, 'string', 'budget keys are private tokens')
  assert.equal(disk.invalidate(log.identity), true)
  assert.equal(disk.count(log.identity), undefined)
  assert.equal(disk.locate(log.identity, 0), null)
  assert.equal(budget.inner.stats().entries, 0)
  assert.equal(budget.inner.stats().used, 0)
  assert.equal(disk.invalidate(log.identity), false)

  // Cache pressure evicts the oldest published session through the callback.
  const dir2 = await tempDir(t)
  const b = trackedBudget(8192)
  const d2 = dshBuildDisk(realBuiltin, b)
  const ids = []
  for (let i = 0; i < 3; i++) {
    const l = await writeLog(dir2, [[0, 1]], { name: 's' + i + '.jsonl.zst' })
    l.identity = { ...l.identity, id: 's' + i }
    await buildValid(d2, l, 1)
    ids.push(l.identity)
  }
  assert.equal(d2.count(ids[0]), undefined, 'oldest index evicted under budget pressure')
  assert.equal(d2.count(ids[1]), 1)
  assert.equal(d2.count(ids[2]), 1)
  assert.ok(b.inner.stats().evictions >= 1)
  assert.ok(d2.stats().evicted >= 1)
})

test('cancellation during a build releases reserved pages and keeps the build retryable', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2], [2, 4]])
  const budget = trackedBudget(16384)
  const disk = dshBuildDisk(realBuiltin, budget)
  const ac = new AbortController()
  const tracker = disk.begin(log.identity, ac.signal)
  assert.ok(tracker)
  assert.equal(tracker.header(log.headerEnd), true)
  const f = log.frames[0]
  const n = newlines(f.plaintext)
  assert.equal(tracker.frame({ start: f.start, end: f.end, plaintext: f.plaintext, emitted: n, added: n }), true)
  assert.equal(budget.live.index, 3072)
  ac.abort()
  assert.equal(budget.live.index, 0, 'abort listener releases immediately')
  assert.equal(disk.stats().building, 0)
  assert.equal(tracker.frame({ start: log.frames[1].start, end: log.frames[1].end, plaintext: log.frames[1].plaintext, emitted: 2, added: 2 }), false)
  assert.equal(tracker.finish(metaOf(log.identity, log, 4)), false)
  assert.equal(disk.count(log.identity), undefined)
  const pre = new AbortController()
  pre.abort()
  assert.equal(disk.begin(log.identity, pre.signal), null)
  // A fresh tracker on the same identity succeeds.
  await buildValid(disk, log, 4)
  assert.equal(disk.count(log.identity), 4)
})

test('concurrent frame reads deduplicate and the last cancellation aborts only its own I/O', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2], [2, 4]], { name: 'shared.jsonl.zst' })
  const hooks = {}
  const budget = trackedBudget(16384)
  const disk = dshBuildDisk(builtinWith(hooks), budget)
  await buildValid(disk, log, 4)
  assert.equal(hooks.opens ?? 0, 0)
  const [a, b, c] = await Promise.all([
    disk.readRow(log.identity, 0), disk.readRow(log.identity, 1), disk.readFrame(log.identity, 1),
  ])
  assert.equal(a, row(0))
  assert.equal(b, row(1))
  assert.deepEqual(Buffer.from(c.raw), log.frames[0].plaintext)
  assert.equal(hooks.opens, 1, 'three concurrent callers on one frame opened it once')
  assert.ok(disk.stats().dedup >= 2)
  assert.equal(await disk.readRow(log.identity, 2), row(2))
  assert.equal(hooks.opens, 2, 'no decoded payload cache between calls')

  // Controlled slow read: one waiter cancels, the other still receives data.
  let releaseRead, enteredRead
  const gate = new Promise(resolve => { releaseRead = resolve })
  const entered = new Promise(resolve => { enteredRead = resolve })
  let reads = 0, closed = 0
  const slowHooks = {
    wrapHandle(handle) {
      return {
        stat: (...args) => handle.stat(...args),
        close: async () => { closed++; return handle.close() },
        read: async (...args) => {
          reads++
          if (reads === 1) { enteredRead(); await gate }
          return handle.read(...args)
        },
      }
    },
  }
  const slowBudget = trackedBudget(16384)
  const slow = dshBuildDisk(builtinWith(slowHooks), slowBudget)
  await buildValid(slow, log, 4)
  const ac1 = new AbortController()
  const p1 = slow.readRow(log.identity, 0, ac1.signal)
  const p2 = slow.readRow(log.identity, 1)
  await entered
  ac1.abort()
  await assert.rejects(p1, { name: 'AbortError' })
  releaseRead()
  assert.equal(await p2, row(1))
  assert.equal(reads, 1, 'frame smaller than one read')
  assert.equal(closed, 1)
  assert.equal(slowBudget.live.io, 0)

  // Last waiter cancels: the pending read aborts before a second read and the
  // handle closes; the next attempt opens again and succeeds.
  let release2, entered2
  const gate2 = new Promise(resolve => { release2 = resolve })
  const enteredSecond = new Promise(resolve => { entered2 = resolve })
  let reads2 = 0, closed2 = 0
  const cancelHooks = {
    wrapHandle(handle) {
      return {
        stat: (...args) => handle.stat(...args),
        close: async () => { closed2++; return handle.close() },
        read: async (buf, off, len, pos) => {
          reads2++
          if (reads2 === 1) { entered2(); await gate2; return handle.read(buf, off, Math.min(4, len), pos) }
          return handle.read(buf, off, len, pos)
        },
      }
    },
  }
  // Cancellation resolves the waiter before the file handle has finished closing.
  const idle = Promise.withResolvers()
  const cancelBudget = trackedBudget(16384, idle.resolve)
  const cancel = dshBuildDisk(builtinWith(cancelHooks), cancelBudget)
  await buildValid(cancel, log, 4)
  const ac2 = new AbortController()
  const p3 = cancel.readRow(log.identity, 0, ac2.signal)
  await enteredSecond
  ac2.abort()
  await assert.rejects(p3, { name: 'AbortError' })
  assert.ok(cancelBudget.live.io > 0)
  release2()
  const deadline = AbortSignal.timeout(5000)
  await Promise.race([idle.promise, new Promise((_, reject) => {
    deadline.addEventListener('abort', () => reject(deadline.reason), { once: true })
  })])
  assert.equal(closed2, 1, 'aborted job closed its handle')
  assert.equal(reads2, 1, 'no further read after cancellation')
  assert.equal(cancelBudget.live.io, 0, 'io reservation released after abort')
  assert.equal(await cancel.readRow(log.identity, 0), row(0))
  assert.equal(closed2, 2)
  await assert.rejects(cancel.readRow(log.identity, 0, ac2.signal), { name: 'AbortError' })
})

test('file replacement, append, missing checksum and short reads fall back with null', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2]], { name: 'ident.jsonl.zst' })
  const disk = dshBuildDisk(realBuiltin, trackedBudget(16384))
  await buildValid(disk, log, 2)
  assert.equal(await disk.readRow(log.identity, 0), row(0))
  // Append changes size/mtime/ctime: identity check refuses before decoding.
  await appendFile(log.file, Buffer.from([1, 2, 3]))
  assert.equal(await disk.readRow(log.identity, 0), null)
  // Keep the old file alive so an equal-size replacement gets a distinct file
  // identity even if both writes fall within one filesystem clock tick.
  await rename(log.file, path.join(dir, 'previous.jsonl.zst'))
  const log2 = await writeLog(dir, [[0, 2]], { name: 'ident.jsonl.zst' })
  assert.equal(log2.identity.path, log.identity.path)
  assert.equal(log2.identity.size, log.identity.size)
  assert.equal(await disk.readRow(log.identity, 0), null)
  assert.notEqual(log2.identity.revision, log.identity.revision)
  // A new build for the replacement publishes under the new revision.
  await buildValid(disk, log2, 2)
  assert.equal(await disk.readRow(log2.identity, 1), row(1))

  // Frame written without a checksum bit is refused as a miss.
  const noSum = await writeLog(dir, [[0, 2]], { name: 'nosum.jsonl.zst', checksum: false })
  const d2 = dshBuildDisk(realBuiltin, trackedBudget(16384))
  await buildValid(d2, noSum, 2)
  assert.equal(await d2.readFrame(noSum.identity, 0), null)

  // Short read (file truncated in place before read) returns null, not a stale row.
  const short = await writeLog(dir, [[0, 2]], { name: 'short.jsonl.zst' })
  const d3 = dshBuildDisk(realBuiltin, trackedBudget(16384))
  await buildValid(d3, short, 2)
  await writeFile(short.file, short.raw.subarray(0, short.headerEnd + 4))
  assert.equal(await d3.readRow(short.identity, 0), null)
})

test('checksum and I/O failures propagate, are not cached, and release budgets', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2]], { name: 'corrupt.jsonl.zst' })
  // Flip the last checksum byte in the first event frame.
  const corrupt = Buffer.from(log.raw)
  corrupt[log.frames[0].end - 1] ^= 0xff
  await writeFile(log.file, corrupt)
  const identity = await identityOf(log.file)
  const budget = trackedBudget(16384)
  const disk = dshBuildDisk(realBuiltin, budget)
  const l = { ...log, identity }
  await buildValid(disk, l, 2)
  await assert.rejects(disk.readRow(identity, 0))
  assert.equal(budget.live.io, 0)
  const opensBefore = disk.stats().reads
  await assert.rejects(disk.readRow(identity, 0))
  assert.equal(disk.stats().reads, opensBefore + 1, 'failure was not cached')

  // Transient decode failure from the zlib builtin: first call rejects, second succeeds.
  const log2 = await writeLog(dir, [[0, 2]], { name: 'transient.jsonl.zst' })
  let failures = 1
  const zlibWrap = {
    zstdDecompress(...args) {
      if (failures-- > 0) {
        const error = new Error('checksum mismatch')
        error.code = 'ZSTD_error_checksum_wrong'
        const cb = args[args.length - 1]
        cb(error)
        return
      }
      return zlib.zstdDecompress(...args)
    },
  }
  const b2 = trackedBudget(16384)
  const d2 = dshBuildDisk(builtinWith({ zlib: zlibWrap }), b2)
  await buildValid(d2, log2, 2)
  await assert.rejects(d2.readRow(log2.identity, 0), /checksum mismatch/)
  assert.equal(b2.live.io, 0)
  assert.equal(await d2.readRow(log2.identity, 0), row(0))
  assert.equal(b2.live.io, 0)

  // I/O error propagates and releases the io reservation.
  const log3 = await writeLog(dir, [[0, 2]], { name: 'ioerr.jsonl.zst' })
  const ioHooks = {
    wrapHandle(handle) {
      return {
        stat: (...args) => handle.stat(...args),
        close: () => handle.close(),
        read: async () => { throw new Error('I/O failure') },
      }
    },
  }
  const b3 = trackedBudget(16384)
  const d3 = dshBuildDisk(builtinWith(ioHooks), b3)
  await buildValid(d3, log3, 2)
  await assert.rejects(d3.readRow(log3.identity, 0), /I\/O failure/)
  assert.equal(b3.live.io, 0)
  assert.equal(d3.stats().inflight, 0)
})

test('unsupported builtin or budget shapes are rejected at construction', () => {
  assert.throws(() => dshBuildDisk(realBuiltin, null), TypeError)
  assert.throws(() => dshBuildDisk(() => undefined, dshBuildBudget(16384)), TypeError)
  assert.throws(() => dshBuildDisk(realBuiltin, {}), TypeError)
})

test('decoded memory is reserved before inflation and oversized decodes miss', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2]], { name: 'decode.jsonl.zst' })
  const base = trackedBudget(16384)
  let ioReserves = 0
  const denyDecoded = {
    ...base,
    reserve(kind, bytes) {
      if (kind === 'io' && ++ioReserves === 2) return null
      return base.reserve(kind, bytes)
    },
  }
  let inflates = 0
  const countingZlib = {
    zstdDecompress(...args) {
      inflates++
      return zlib.zstdDecompress(...args)
    },
  }
  const disk = dshBuildDisk(builtinWith({ zlib: countingZlib }), denyDecoded)
  await buildValid(disk, log, 2)
  inflates = 0
  ioReserves = 0
  assert.equal(await disk.readRow(log.identity, 0), null, 'decoded reservation refusal is a miss')
  assert.equal(ioReserves, 2, 'compressed and decoded allowances requested before any inflation')
  assert.equal(inflates, 0, 'no inflation started when decoded memory was refused')
  assert.equal(base.live.io, 0)

  // Limit 8192 yields a 1024-byte decoded cap; a frame decoding larger misses.
  const bigRow = JSON.stringify({ type: 'user/message', seq: 0, time: 1, data: { text: 'x'.repeat(5000) } }) + '\n'
  const big = await writeLog(dir, [bigRow], { name: 'big.jsonl.zst' })
  let bigInflates = 0
  const bigZlib = { zstdDecompress(...args) { bigInflates++; return zlib.zstdDecompress(...args) } }
  const smallBudget = trackedBudget(8192)
  const bigDisk = dshBuildDisk(builtinWith({ zlib: bigZlib }), smallBudget)
  await buildValid(bigDisk, big, 1)
  assert.equal(await bigDisk.readRow(big.identity, 0), null)
  assert.equal(bigInflates, 1, 'inflation was attempted with the bounded output cap')
  assert.equal(smallBudget.live.io, 0)
  assert.equal(bigDisk.stats().misses >= 1, true)
})

test('budget exceptions propagate, release reservations, and leave builds retryable', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2]], { name: 'budget-throw.jsonl.zst' })
  const flags = { throwReserve: false, throwRetain: false, throwTouch: false, throwDrop: false }
  const base = trackedBudget(16384)
  const throwing = {
    ...base,
    limit: base.limit,
    reserve(kind, bytes) {
      if (kind === 'index' && flags.throwReserve) throw new Error('reserve exploded')
      return base.reserve(kind, bytes)
    },
    retain(...args) {
      if (flags.throwRetain) throw new Error('retain exploded')
      return base.retain(...args)
    },
    touch(...args) {
      if (flags.throwTouch) throw new Error('touch exploded')
      return base.touch(...args)
    },
    drop(...args) {
      if (flags.throwDrop) throw new Error('drop exploded')
      return base.drop(...args)
    },
  }
  const disk = dshBuildDisk(realBuiltin, throwing)
  // Reserve failure during frame bookkeeping: prior pages released, no stuck builder.
  flags.throwReserve = true
  let tracker = disk.begin(log.identity)
  assert.equal(tracker.header(log.headerEnd), true)
  const f0 = log.frames[0]
  assert.throws(() => tracker.frame({ start: f0.start, end: f0.end, plaintext: f0.plaintext, emitted: 2, added: 2 }), /reserve exploded/)
  assert.equal(base.live.index, 0)
  assert.equal(disk.stats().building, 0)
  assert.equal(disk.count(log.identity), undefined)
  flags.throwReserve = false
  // Retain failure at finish: pages released and retry succeeds once restored.
  flags.throwRetain = true
  tracker = feed(disk, log.identity, log)
  assert.throws(() => tracker.finish(metaOf(log.identity, log, 2)), /retain exploded/)
  assert.equal(base.live.index, 0)
  assert.equal(base.live.cache, 0)
  assert.equal(disk.stats().building, 0)
  assert.equal(disk.count(log.identity), undefined)
  flags.throwRetain = false
  tracker = feed(disk, log.identity, log)
  assert.equal(tracker.finish(metaOf(log.identity, log, 2)), true)
  // Touch failure on locate propagates; a later call works.
  flags.throwTouch = true
  assert.throws(() => disk.locate(log.identity, 0), /touch exploded/)
  flags.throwTouch = false
  assert.equal(disk.locate(log.identity, 0).first, 0)
  // Drop failure on invalidate propagates and keeps the entry; retry drops it.
  flags.throwDrop = true
  assert.throws(() => disk.invalidate(log.identity), /drop exploded/)
  assert.equal(disk.count(log.identity), 2)
  flags.throwDrop = false
  assert.equal(disk.invalidate(log.identity), true)
  assert.equal(disk.count(log.identity), undefined)
  assert.equal(base.inner.stats().used, 0)
})

test('several disk instances sharing one budget use distinct keys and do not evict each other', async t => {
  const dir = await tempDir(t)
  const log = await writeLog(dir, [[0, 2]], { name: 'one.jsonl.zst' })
  const log2 = await writeLog(dir, [[0, 3]], { name: 'two.jsonl.zst' })
  const budget = trackedBudget(16384)
  const d1 = dshBuildDisk(realBuiltin, budget)
  const d2 = dshBuildDisk(realBuiltin, budget)
  await buildValid(d1, log, 2)
  await buildValid(d2, log2, 3)
  assert.equal(d1.count(log.identity), 2)
  assert.equal(d2.count(log2.identity), 3)
  assert.equal(budget.inner.stats().entries, 2)
  assert.equal(new Set(budget.keys).size, 2, 'object tokens are distinct')
  // Invalidate in one instance must not remove the other's entry.
  assert.equal(d1.invalidate(log.identity), true)
  assert.equal(d2.count(log2.identity), 3)
  assert.equal(await d2.readRow(log2.identity, 2), row(2))
  // Same identity published independently by two instances: both stay usable.
  const b2 = trackedBudget(16384)
  const a = dshBuildDisk(realBuiltin, b2)
  const b = dshBuildDisk(realBuiltin, b2)
  await buildValid(a, log, 2)
  await buildValid(b, log, 2)
  assert.equal(a.count(log.identity), 2)
  assert.equal(b.count(log.identity), 2)
  assert.equal(b2.inner.stats().entries, 2)
  assert.notEqual(b2.keys[0], b2.keys[1])
  // External drop through the shared budget executes evict on the owning instance only.
  assert.equal(b2.inner.drop(b2.keys[1]), true)
  assert.equal(b.count(log.identity), undefined)
  assert.equal(a.count(log.identity), 2)
  assert.equal(a.invalidate(log.identity), true)
  assert.equal(b2.inner.stats().used, 0)
})
