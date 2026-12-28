import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import * as historyTail from '../portable/lib/history-tail.mjs'

const { readHistoryTail } = historyTail

const ZSTD_MAGIC = 4247762216
const ZSTD_CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])
const SURFACE_EVENT_TYPES = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])

// Upstream scanZstdFrames from dsh-session-persistence-jsonl/lib/zstd.ts.
function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

function isAppendSurfaceEvent(event) {
  return SURFACE_EVENT_TYPES.has(event.type) && event.surfaceOp === 'append'
}

// Upstream paginate from dsh-api-session-controller/lib/index.js.
function paginate(events, beforeSeq, maxMessages, throughSeq, turnWindow) {
  const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1)
  let count = 0
  let turns = 0
  let cut = 0
  for (let index = end - 1; index >= 0; index--) {
    const event = events[index]
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns++
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = index
        break
      }
    }
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    count++
    const sources = event.sourceEventSeqs
    let groupStart = event.seq
    if (sources !== undefined) for (const source of sources) if (source < groupStart) groupStart = source
    if (count >= maxMessages) {
      cut = groupStart
      break
    }
  }
  return { events: events.slice(cut, end), hasMore: cut > 0 }
}

function compressFrame(input) {
  return zstdCompressSync(input, ZSTD_CHECKSUM_OPTIONS)
}

function headerLine(overrides = {}) {
  return JSON.stringify({ type: 'session', version: 4, id: 'test', createdAt: 0, isSeeded: false, delegationDepth: 0, ...overrides }) + '\n'
}

function zstdLog(eventFrames, header = headerLine()) {
  const frames = [compressFrame(Buffer.from(header))]
  for (const frame of eventFrames) {
    const bytes = Buffer.isBuffer(frame) ? frame : Buffer.from(frame.map(event => JSON.stringify(event) + '\n').join(''))
    frames.push(compressFrame(bytes))
  }
  return Buffer.concat(frames)
}

function makeHandle(file, options = {}) {
  const stats = { reads: 0, bytes: 0, maxRead: 0 }
  const handle = {
    async read(target, offset, length, position) {
      stats.reads++
      stats.maxRead = Math.max(stats.maxRead, length)
      if (options.onRead) await options.onRead({ stats, position, length })
      if (position >= file.length) return { bytesRead: 0, buffer: target }
      const count = Math.min(length, file.length - position, options.maxChunk ?? Number.POSITIVE_INFINITY)
      file.copy(target, offset, position, position + count)
      stats.bytes += count
      return { bytesRead: count, buffer: target }
    },
  }
  return { handle, stats }
}

function readTail(file, options = {}) {
  const handle = options.handle ?? makeHandle(file, options.io).handle
  return readHistoryTail({
    handle,
    size: options.size ?? file.length,
    boundary: options.boundary,
    beforeSeq: options.beforeSeq,
    maxMessages: options.maxMessages,
    turnWindow: options.turnWindow,
    signal: options.signal,
    decodeRow: options.decodeRow ?? (line => JSON.parse(line)),
    parseFrames: options.parseFrames ?? scanZstdFrames,
    decodeFrame: options.decodeFrame ?? (frame => zstdDecompressSync(frame)),
    deadlineMs: options.deadlineMs ?? 5000,
  })
}

function sampleEvents() {
  const events = []
  for (let seq = 0; seq < 40; seq++) {
    if (seq % 9 === 0) events.push({ seq, type: 'turn/start', time: 0, data: {} })
    else if (seq % 7 === 0) events.push({ seq, type: 'plugin/x', time: 0, data: { seq } })
    else if (seq % 5 === 0) events.push({ seq, type: 'tool/result', time: 0, data: {}, surfaceOp: 'append' })
    else if (seq % 6 === 0) events.push({ seq, type: 'user/message', time: 0, data: {}, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } })
    else if (seq % 4 === 0) events.push({ seq, type: 'assistant/message', time: 0, data: {}, surfaceOp: 'append' })
    else if (seq === 13) events.push({ seq, type: 'user/message', time: 0, data: {}, surfaceOp: 'append', sourceEventSeqs: [10, 11] })
    else if (seq % 3 === 0) events.push({ seq, type: 'system/message', time: 0, data: {}, surfaceOp: 'append' })
    else events.push({ seq, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' })
  }
  return events
}

function groupEvents(events) {
  const frames = []
  for (let i = 0; i < events.length;) {
    const count = 1 + (i % 4)
    frames.push(events.slice(i, i + count))
    i += count
  }
  return frames
}

function sampleLog(events = sampleEvents()) {
  return { events, file: zstdLog(groupEvents(events)) }
}

const TOY_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function toyFrame(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const size = Buffer.alloc(4)
  size.writeUInt32LE(body.length, 0)
  return Buffer.concat([TOY_MAGIC, size, body])
}

function toyParseFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 8) return { frames, tornStart: start }
    if (!buffer.subarray(offset, offset + 4).equals(TOY_MAGIC)) throw new Error('bad toy magic')
    const size = buffer.readUInt32LE(offset + 4)
    if (size > buffer.length - offset - 8) return { frames, tornStart: start }
    offset += 8 + size
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

function toyDecode(frame) {
  return frame.subarray(8)
}

function toyLog(payloads) {
  return Buffer.concat(payloads.map(toyFrame))
}

function eventLine(event) {
  return Buffer.from(JSON.stringify(event) + '\n')
}

test('exports one self-contained async function for toString injection', () => {
  assert.deepEqual(Object.keys(historyTail), ['readHistoryTail'])
  const source = readHistoryTail.toString()
  assert.match(source, /^async function readHistoryTail\(/)
  assert.doesNotMatch(source, /^import |\brequire\(/m)
})

test('a deep page uses its boundary frame and retains every in-frame event', async () => {
  const { events, file } = sampleLog()
  let checkpoint
  const first = await readTail(file, { maxMessages: 2, boundary: (size, seq) => { checkpoint = { size, seq } } })
  const beforeSeq = first.events[0].seq
  assert.ok(checkpoint.size > 0 && checkpoint.size <= file.length)
  const second = await readTail(file, { beforeSeq, size: checkpoint.size, maxMessages: 3 })
  const full = await readTail(file, { beforeSeq, maxMessages: 3 })
  assert.equal(second.throughSeq, checkpoint.seq)
  assert.deepEqual(second.events, full.events)
  assert.deepEqual([...second.events, ...first.events], events.slice(second.events[0].seq))
})

test('returns the tail page without reading the whole large file', async () => {
  const events = []
  for (let i = 0; i < 16; i++) {
    events.push({ seq: events.length, type: 'plugin/blob', time: 0, data: { blob: randomBytes(30000).toString('base64') } })
  }
  events.push({ seq: 16, type: 'user/message', time: 0, data: { text: 'u' }, surfaceOp: 'append' })
  events.push({ seq: 17, type: 'plugin/x', time: 0, data: {} })
  events.push({ seq: 18, type: 'assistant/message', time: 0, data: { text: 'a' }, surfaceOp: 'append' })
  events.push({ seq: 19, type: 'plugin/end', time: 0, data: {} })
  const file = zstdLog(events.map(event => [event]))
  assert.ok(file.length > 3 * 128 * 1024)
  const { handle, stats } = makeHandle(file)
  const result = await readTail(file, { handle, maxMessages: 2 })
  assert.ok(result)
  assert.deepEqual(result.events.map(event => event.seq), [16, 17, 18, 19])
  assert.equal(result.events[1].type, 'plugin/x')
  assert.equal(result.events[3].type, 'plugin/end')
  assert.equal(result.hasMore, true)
  assert.equal(result.throughSeq, 19)
  assert.ok(stats.maxRead <= 128 * 1024)
  assert.equal(stats.bytes, 128 * 1024)
})

test('locates a complete frame that spans multiple 128 KiB chunks', async () => {
  const blob = randomBytes(220000).toString('base64')
  const events = [
    { seq: 0, type: 'user/message', time: 0, data: { text: 'hello' }, surfaceOp: 'append' },
    { seq: 1, type: 'plugin/blob', time: 0, data: { blob } },
    { seq: 2, type: 'assistant/message', time: 0, data: { text: 'bye' }, surfaceOp: 'append' },
  ]
  const file = zstdLog([[events[0]], [events[1], events[2]]])
  const { handle, stats } = makeHandle(file)
  const result = await readTail(file, { handle, maxMessages: 1 })
  assert.ok(result)
  assert.deepEqual(result.events.map(event => event.seq), [2])
  assert.equal(result.hasMore, true)
  assert.equal(result.throughSeq, 2)
  assert.ok(stats.maxRead <= 128 * 1024)
  assert.ok(stats.bytes > 128 * 1024)
})

test('matches upstream paginate across message budgets, beforeSeq and turn windows', async () => {
  const { events, file } = sampleLog()
  const { handle } = makeHandle(file)
  const beforeList = [undefined, 0, 1, 13, 39, 40, 41, 100]
  const maxList = [1, 2, 3, 5, 50]
  const turnWindows = [undefined, { minMessages: 1, minTurns: 1 }, { minMessages: 2, minTurns: 2 }, { minMessages: 1, minTurns: 3 }]
  let checks = 0
  for (const beforeSeq of beforeList) {
    for (const maxMessages of maxList) {
      for (const turnWindow of turnWindows) {
        if (turnWindow !== undefined && turnWindow.minMessages > maxMessages) continue
        const expected = paginate(events, beforeSeq, maxMessages, events.length - 1, turnWindow)
        const result = await readTail(file, { handle, beforeSeq, maxMessages, turnWindow })
        assert.ok(result)
        assert.equal(result.throughSeq, events.length - 1)
        assert.equal(result.hasMore, expected.hasMore)
        assert.deepEqual(result.events, expected.events)
        checks++
      }
    }
  }
  assert.ok(checks > 100)
})

test('pages through the full log without dropping plugin events', async () => {
  const { events, file } = sampleLog()
  const seen = []
  let beforeSeq
  let pages = 0
  for (;;) {
    const page = await readTail(file, { beforeSeq, maxMessages: 3 })
    assert.ok(page)
    assert.equal(page.throughSeq, events.length - 1)
    seen.unshift(...page.events)
    pages++
    if (!page.hasMore) break
    assert.ok(page.events.length > 0)
    beforeSeq = page.events[0].seq
    assert.ok(pages < 100)
  }
  assert.deepEqual(seen.map(event => event.seq), events.map(event => event.seq))
  assert.ok(seen.some(event => event.type === 'plugin/x'))
  assert.ok(seen.some(event => event.type === 'tool/result'))
})

test('turnWindow cuts at turn/start and only append messages count', async () => {
  const events = [
    { seq: 0, type: 'turn/start', time: 0, data: {} },
    { seq: 1, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' },
    { seq: 2, type: 'plugin/x', time: 0, data: {} },
    { seq: 3, type: 'assistant/message', time: 0, data: {}, surfaceOp: 'append' },
    { seq: 4, type: 'user/message', time: 0, data: {}, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
    { seq: 5, type: 'turn/start', time: 0, data: {} },
    { seq: 6, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' },
    { seq: 7, type: 'plugin/x', time: 0, data: {} },
    { seq: 8, type: 'assistant/message', time: 0, data: {}, surfaceOp: 'append' },
    { seq: 9, type: 'turn/start', time: 0, data: {} },
    { seq: 10, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' },
  ]
  const file = zstdLog(groupEvents(events))
  const windowed = await readTail(file, { maxMessages: 5, turnWindow: { minMessages: 2, minTurns: 1 } })
  assert.ok(windowed)
  assert.deepEqual(windowed.events.map(event => event.seq), [5, 6, 7, 8, 9, 10])
  assert.equal(windowed.events[0].type, 'turn/start')
  assert.equal(windowed.hasMore, true)

  const replaced = await readTail(file, { beforeSeq: 5, maxMessages: 2 })
  assert.ok(replaced)
  assert.deepEqual(replaced.events.map(event => event.seq), [1, 2, 3, 4])
  assert.equal(replaced.hasMore, true)

  const wholePrefix = await readTail(file, { beforeSeq: 5, maxMessages: 3 })
  assert.ok(wholePrefix)
  assert.deepEqual(wholePrefix.events.map(event => event.seq), [0, 1, 2, 3, 4])
  assert.equal(wholePrefix.hasMore, false)
})

test('sourceEventSeqs pulls the cut back across frames and supports range storage', async () => {
  const events = [
    { seq: 0, type: 'plugin/x', time: 0, data: {} },
    { seq: 1, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' },
    { seq: 2, type: 'plugin/x', time: 0, data: {} },
    { seq: 3, type: 'user/message', time: 0, data: {}, surfaceOp: 'append', sourceEventSeqs: [1, 2] },
    { seq: 4, type: 'plugin/x', time: 0, data: {} },
  ]
  const file = zstdLog(events.map(event => [event]))
  const result = await readTail(file, { maxMessages: 1 })
  assert.ok(result)
  assert.deepEqual(result.events.map(event => event.seq), [1, 2, 3, 4])
  assert.equal(result.hasMore, true)
  assert.equal(result.throughSeq, 4)

  const ranged = events.map(event => event.seq === 3 ? { ...event, sourceEventSeqs: [[1, 2]] } : event)
  const rangedFile = zstdLog(ranged.map(event => [event]))
  const rangedResult = await readTail(rangedFile, { maxMessages: 1 })
  assert.ok(rangedResult)
  assert.deepEqual(rangedResult.events.map(event => event.seq), [1, 2, 3, 4])
})

test('beforeSeq is exclusive and header-only or empty logs are handled', async () => {
  const { events, file } = sampleLog()
  const emptyPage = await readTail(file, { beforeSeq: 0, maxMessages: 50 })
  assert.deepEqual(emptyPage, { events: [], hasMore: false, throughSeq: events.length - 1 })
  const one = await readTail(file, { beforeSeq: 1, maxMessages: 50 })
  assert.deepEqual(one.events.map(event => event.seq), [0])
  assert.equal(one.throughSeq, events.length - 1)
  const excluded = await readTail(file, { beforeSeq: 39, maxMessages: 50 })
  assert.deepEqual(excluded.events.map(event => event.seq), Array.from({ length: 39 }, (_, index) => index))
  const all = await readTail(file, { beforeSeq: 40, maxMessages: 50 })
  assert.deepEqual(all.events.map(event => event.seq), events.map(event => event.seq))
  assert.equal(all.hasMore, false)
  const beyond = await readTail(file, { beforeSeq: 100, maxMessages: 50 })
  assert.deepEqual(beyond.events, all.events)

  const headerOnly = zstdLog([])
  assert.deepEqual(await readTail(headerOnly), { events: [], hasMore: false, throughSeq: -1 })
  assert.equal(await readTail(Buffer.alloc(0)), null)
})

test('rejects invalid inputs and impossible windows with null', async () => {
  const { file } = sampleLog()
  const base = {
    handle: makeHandle(file).handle,
    size: file.length,
    decodeRow: line => JSON.parse(line),
    parseFrames: scanZstdFrames,
    decodeFrame: frame => zstdDecompressSync(frame),
    deadlineMs: 1000,
  }
  const patches = [
    { handle: null }, { handle: {} }, { size: -1 }, { size: 1.5 }, { size: Number.MAX_SAFE_INTEGER + 1 },
    { maxMessages: 0 }, { maxMessages: -1 }, { maxMessages: 1.5 },
    { beforeSeq: -1 }, { beforeSeq: 1.5 }, { beforeSeq: -0 },
    { turnWindow: null }, { turnWindow: { minMessages: 0, minTurns: 1 } },
    { turnWindow: { minMessages: 2, minTurns: 1 }, maxMessages: 1 },
    { turnWindow: { minMessages: 1, minTurns: 0 } },
    { deadlineMs: 0 }, { deadlineMs: -1 }, { deadlineMs: NaN }, { deadlineMs: Infinity },
    { decodeRow: null }, { parseFrames: null }, { decodeFrame: null },
  ]
  for (const patch of patches) {
    assert.equal(await readHistoryTail({ ...base, ...patch }), null, JSON.stringify(patch))
  }
})

test('handles short reads and refuses premature EOF', async () => {
  const { events, file } = sampleLog()
  const result = await readTail(file, { io: { maxChunk: 997 }, maxMessages: 5 })
  assert.ok(result)
  const expected = paginate(events, undefined, 5, events.length - 1, undefined)
  assert.deepEqual(result.events, expected.events)
  assert.equal(result.hasMore, expected.hasMore)
  assert.equal(await readTail(file, { size: file.length + 10 }), null)
})

test('validates the header frame and version when the header is reached', async () => {
  const event = [{ seq: 0, type: 'plugin/x', time: 0, data: {} }]
  assert.equal(await readTail(zstdLog([event], headerLine({ version: 5 }))), null)
  assert.equal(await readTail(zstdLog([event], headerLine({ version: 3 }))), null)
  const messageAtZero = [{ seq: 0, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' }]
  assert.equal(await readTail(zstdLog([messageAtZero], headerLine({ version: 5 })), { maxMessages: 1 }), null)
  assert.equal(await readTail(zstdLog([event], 'not json\n')), null)
  assert.equal(await readTail(zstdLog([event], '')), null)
  const extraHeaderLine = Buffer.concat([compressFrame(Buffer.from(headerLine() + headerLine())), compressFrame(Buffer.from(JSON.stringify(event[0]) + '\n'))])
  assert.equal(await readTail(extraHeaderLine), null)
  const eventWithoutHeader = compressFrame(Buffer.from(JSON.stringify(event[0]) + '\n'))
  assert.equal(await readTail(eventWithoutHeader), null)
  const badUtf8Header = compressFrame(Buffer.from([0xff, 0x0a]))
  assert.equal(await readTail(badUtf8Header), null)
})

test('rejects torn tails, trailing garbage and corrupt frames', async () => {
  const events = [
    { seq: 0, type: 'plugin/x', time: 0, data: {} },
    { seq: 1, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' },
  ]
  const file = zstdLog(events.map(event => [event]))
  const compressedLast = compressFrame(eventLine(events[1]))
  assert.equal(await readTail(Buffer.concat([file, compressedLast.subarray(0, 10)])), null)
  assert.equal(await readTail(Buffer.concat([file, Buffer.from([1, 2, 3])])), null)
  const corrupted = Buffer.from(file)
  corrupted[corrupted.length - compressedLast.length] ^= 0xff
  assert.equal(await readTail(corrupted), null)

  const toyFile = toyLog([Buffer.from(headerLine()), eventLine(events[0]), eventLine(events[1])])
  assert.ok(await readTail(toyFile, { parseFrames: toyParseFrames, decodeFrame: toyDecode }))
  assert.equal(await readTail(Buffer.concat([toyFile, toyFrame(Buffer.from('x')).subarray(0, 9)]), { parseFrames: toyParseFrames, decodeFrame: toyDecode }), null)
  const truncatedTail = Buffer.from(toyFile)
  truncatedTail[truncatedTail.length - 1] = 0
  assert.equal(await readTail(truncatedTail, { parseFrames: toyParseFrames, decodeFrame: toyDecode }), null)
})

test('rejects sequence gaps, malformed rows and decoder failures', async () => {
  const header = toyFrame(Buffer.from(headerLine()))
  const event = (seq, extra = {}) => ({ seq, type: 'plugin/x', time: 0, data: {}, ...extra })
  const toyRead = (frames, options = {}) => readTail(Buffer.concat([header, ...frames]), { parseFrames: toyParseFrames, decodeFrame: toyDecode, ...options })

  assert.equal(await toyRead([toyFrame(eventLine(event(0))), toyFrame(eventLine(event(1))), toyFrame(eventLine(event(3)))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from([eventLine(event(0)), eventLine(event(1)), eventLine(event(3))].map(buffer => buffer.toString()).join('')))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from([eventLine(event(0)), eventLine(event(1)), eventLine(event(1))].map(buffer => buffer.toString()).join('')))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from(JSON.stringify(event(0))))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from([0x7b, 0xff, 0x0a]))]), null)
  assert.equal(await toyRead([toyFrame(eventLine(event(-1)))]), null)
  assert.equal(await toyRead([toyFrame(eventLine(event(0.5)))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from('null\n'))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from('[]\n'))]), null)
  assert.equal(await toyRead([toyFrame(Buffer.from('not json\n'))]), null)
  assert.equal(await toyRead([toyFrame(eventLine(event(0)))], { decodeRow: () => { throw new Error('decode failed') } }), null)
  assert.equal(await toyRead([toyFrame(eventLine(event(0)))], { decodeFrame: () => { throw new Error('inflate failed') } }), null)
  const badSources = [toyFrame(eventLine(event(0, { type: 'user/message', surfaceOp: 'append', sourceEventSeqs: 'bad' })))]
  assert.equal(await toyRead(badSources), null)
  const badRange = [toyFrame(eventLine(event(0, { type: 'user/message', surfaceOp: 'append', sourceEventSeqs: [[2, 1]] })))]
  assert.equal(await toyRead(badRange), null)
})

test('skips a false magic candidate embedded in frame bytes', async () => {
  const cleanEvent = eventLine({ seq: 0, type: 'user/message', time: 0, data: {}, surfaceOp: 'append' })
  const embedded = Buffer.concat([TOY_MAGIC, Buffer.from([0xff, 0xff, 0xff, 0x7f])])
  const payload = Buffer.concat([embedded, cleanEvent])
  const file = Buffer.concat([toyFrame(Buffer.from(headerLine())), toyFrame(payload)])
  const result = await readTail(file, {
    parseFrames: toyParseFrames,
    decodeFrame: frame => frame[8] === 0x28 ? frame.subarray(16) : frame.subarray(8),
  })
  assert.ok(result)
  assert.deepEqual(result.events.map(event => event.seq), [0])
  assert.equal(result.throughSeq, 0)
})

test('cancellation throws for pre-aborted, pending, and mid-decode signals', { timeout: 3000 }, async () => {
  const { file } = sampleLog()
  const pre = new AbortController()
  pre.abort()
  await assert.rejects(readTail(file, { signal: pre.signal }), { name: 'AbortError' })

  const reason = new Error('stop now')
  const preReason = new AbortController()
  preReason.abort(reason)
  await assert.rejects(readTail(file, { signal: preReason.signal }), error => error === reason)

  const pending = new AbortController()
  const started = Promise.withResolvers()
  const stuck = readHistoryTail({
    handle: { read: () => { started.resolve(); return new Promise(() => {}) } },
    size: file.length,
    maxMessages: 1,
    signal: pending.signal,
    decodeRow: line => JSON.parse(line),
    parseFrames: scanZstdFrames,
    decodeFrame: frame => zstdDecompressSync(frame),
    deadlineMs: 5000,
  })
  await started.promise
  pending.abort()
  await assert.rejects(stuck, { name: 'AbortError' })

  const inside = new AbortController()
  const midDecode = readHistoryTail({
    handle: makeHandle(file).handle,
    size: file.length,
    maxMessages: 1,
    signal: inside.signal,
    decodeRow: line => { inside.abort(); return JSON.parse(line) },
    parseFrames: scanZstdFrames,
    decodeFrame: frame => zstdDecompressSync(frame),
    deadlineMs: 5000,
  })
  await assert.rejects(midDecode, { name: 'AbortError' })
})

test('read, decoded-byte and time budgets return null', async () => {
  const size = 40 * 1024 * 1024
  const stats = { reads: 0, bytes: 0 }
  const zeros = {
    async read(target, offset, length, position) {
      stats.reads++
      const count = Math.min(length, size - position)
      target.fill(0, offset, offset + count)
      stats.bytes += count
      return { bytesRead: count, buffer: target }
    },
  }
  const readBudget = await readHistoryTail({
    handle: zeros,
    size,
    maxMessages: 1,
    decodeRow: line => JSON.parse(line),
    parseFrames: scanZstdFrames,
    decodeFrame: frame => zstdDecompressSync(frame),
    deadlineMs: 30000,
  })
  assert.equal(readBudget, null)
  assert.equal(stats.bytes, 32 * 1024 * 1024)
  assert.equal(stats.reads, 256)

  const toyFile = toyLog([Buffer.from(headerLine()), eventLine({ seq: 0, type: 'plugin/x', time: 0, data: {} })])
  const huge = Buffer.allocUnsafe(96 * 1024 * 1024 + 1)
  const decodedBudget = await readTail(toyFile, {
    parseFrames: toyParseFrames,
    decodeFrame: () => huge,
  })
  assert.equal(decodedBudget, null)

  const { file } = sampleLog()
  const deadline = await readTail(file, {
    deadlineMs: 5,
    decodeRow: line => {
      const until = performance.now() + 25
      while (performance.now() < until) {}
      return JSON.parse(line)
    },
  })
  assert.equal(deadline, null)
})
