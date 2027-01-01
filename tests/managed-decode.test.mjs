import assert from 'node:assert/strict'
import { constants as bufferConstants } from 'node:buffer'
import { closeSync, openSync, readSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { constants, createZstdDecompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from 'node:zlib'
import { promisify } from 'node:util'
import { parseAsarHeader } from '../portable/asar-format.mjs'
import { edits, targets } from '../portable/lib/managed-decode.mjs'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'

const [target] = targets
const label = 'managed-decode'
const healthKey = Symbol.for('dsh-build.desktop.health')
const zstdPrefix = promisify(zstdDecompress)
const MiB = 1024 * 1024
const SLICE_BYTES = 256 * 1024

// Keep the repository test independent of any installed build. An optional
// managed48 archive runs the same behavioral checks against the real routines.
function fixture(table) {
  const anchor = name => {
    const entry = table.find(edit => edit.name === name)
    assert.ok(entry, name)
    return entry.from
  }
  return [
    anchor('Enable bounded frame decoding and scanning'),
    'const ZSTD_DECODE_YIELD_INTERVAL_MS = 500;',
    'class NodePrivateZstdFrameDecoder {',
    'constructor(stream, errorKey) {',
    '  this.stream = stream; this.errorKey = errorKey; this.output = Buffer.alloc(DECODE_CHUNK_SIZE);',
    '  this.stream.on("error", error => { this.decoderError ??= error; });',
    '}',
    '*decode(source, frames) {',
    '  try {',
    '    for (const frame of frames) try {',
    anchor('Hold the direct frame reservation through consumption'),
    '    } catch (cause) { throw new Error(`bad frame at ${frame.start}`, { cause }); }',
    '  } finally { this.close(); }',
    '}',
    anchor('Accept a preallocated buffer in the private decoder'),
    '  const handle = this.stream._handle;',
    '  let inputOffset = 0, inputRemaining = input.length, outputBytes = 0;',
    anchor('Keep the native chunk list when direct output is unavailable'),
    '    handle.writeSync(this.stream._defaultFlushFlag, input, inputOffset, inputRemaining, this.output, 0, this.output.length);',
    '    if (this.decoderError) throw this.decoderError;',
    '    if (this.stream[this.errorKey]) throw this.stream[this.errorKey];',
    '    const [outputAfter, inputAfter] = this.stream._writeState;',
    '    const consumed = inputRemaining - inputAfter;',
    '    const produced = this.output.length - outputAfter;',
    '    outputBytes += produced;',
    anchor('Validate the total produced before returning direct output'),
    '      if (!fullChunks.length) return finalChunk;',
    '      if (produced) fullChunks.push(Buffer.from(finalChunk));',
    '      return Buffer.concat(fullChunks, outputBytes);',
    '    }',
    anchor('Avoid full chunk copies when output is preallocated'),
    '    inputOffset += consumed; inputRemaining = inputAfter;',
    '  }',
    '}',
    'close() {',
    '  if (this.closed) return;',
    '  this.closed = true;',
    anchor('Pair direct frame budget release with decoder closure'),
    'function createZstdFrameDecoder() {',
    '  const stream = createZstdDecompress({ chunkSize: DECODE_CHUNK_SIZE });',
    '  const key = Reflect.ownKeys(stream).find(key => typeof key === "symbol" && key.description === "kError");',
    '  return new NodePrivateZstdFrameDecoder(stream, key);',
    '}',
    'function scanZstdFrames(buffer) {',
    '  const frames = [];',
    '  let offset = 0;',
    '  while (offset < buffer.length) {',
    '    const start = offset;',
    '    if (buffer.length - offset < 5) return { frames, tornStart: start };',
    '    if (buffer.readUInt32LE(offset) !== 0xFD2FB528) throw Error("bad magic");',
    '    const descriptor = buffer[offset + 4]; offset += 5;',
    '    if ((descriptor & 24) !== 0) throw Error("reserved header");',
    '    const single = (descriptor & 32) !== 0;',
    '    const dictionaryFlag = descriptor & 3;',
    '    const sizeFlag = descriptor >>> 6;',
    '    const contentSizeBytes = sizeFlag ? 1 << sizeFlag : Number(single);',
    '    const remainingHeaderBytes = Number(!single) + [0, 1, 2, 4][dictionaryFlag] + contentSizeBytes;',
    '    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };',
    anchor('Read content size from a structurally scanned frame'),
    '      if (buffer.length - offset < 3) return { frames, tornStart: start };',
    '      const block = buffer.readUIntLE(offset, 3); offset += 3;',
    '      offset += (block >>> 1 & 3) === 1 ? 1 : block >>> 3;',
    '      if (offset > buffer.length) return { frames, tornStart: start };',
    '      if (block & 1) break;',
    '    }',
    '    if (descriptor & 4) offset += 4;',
    '    if (offset > buffer.length) return { frames, tornStart: start };',
    anchor('Expose content size only for complete frames'),
    '  }',
    '  return { frames };',
    '}',
    'class Reader {',
    '  async readZstdPrefix(buffer, signal, part) {',
    '    signal?.throwIfAborted();',
    '    const { frames, tornStart } = part ?? scanZstdFrames(buffer);',
    '    const decoder = createZstdFrameDecoder();',
    anchor('Share one deadline across frames and scanner chunks'),
    '    try {',
    '      const decodedFrames = decoder.decode(buffer, frames);',
    '      const header = decodedFrames.next().value;',
    '      assertZstdHeaderFrame(header);',
    '      const scanner = new SessionLogScanner(header);',
    '      let remainingFrames = frames.length - 1;',
    '      for (const plaintext of decodedFrames) {',
    '        signal?.throwIfAborted();',
    anchor('Scan bounded raw slices at the frame consumer'),
    '      }',
    '      const complete = scanner.checkpoint();',
    '      if (complete.committedBytes !== complete.inputBytes) throw Error("torn JSONL record");',
    '      if (tornStart !== undefined) scanner.write(await decompressZstdPrefix(buffer.subarray(tornStart)));',
    '      const prefix = await scanner.finishAsync(signal);',
    '      return { ...prefix, tornTruncateTo: tornStart, recoveredTail: prefix.events.slice(complete.eventCount) };',
    '    } finally { decoder.close(); }',
    '  }',
    '}'
  ].join('\n')
}

function readBaseline(path) {
  const fd = openSync(path, 'r')
  try {
    const read = (length, position) => {
      const bytes = Buffer.alloc(length)
      assert.equal(readSync(fd, bytes, 0, length, position), length)
      return bytes
    }
    const size = read(8, 0)
    const { header, dataOffset } = parseAsarHeader(size, read(size.readUInt32LE(4), 8))
    const path = `dsh/node_modules/@deepseek-ai/dsh-${target}/lib/index.js`
    const entry = path.split('/').reduce((node, part) => node.files[part], header)
    return read(entry.size, dataOffset + Number(entry.offset)).toString()
  } finally {
    closeSync(fd)
  }
}

const baseline = process.env.DSH_MANAGED_DECODE_BASELINE
const table = edits(target)
const stock = baseline ? readBaseline(baseline) : fixture(table)
const patched = applyManagedEdits(stock, table, label)

function section(source, start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, start)
  return source.slice(from, to)
}

function load({ source = patched, flag = '1', allow = true, managed = true, onYield, throwingDiagnostics = false,
  limit = 64 * MiB, nonEvictableBytes = 0, cache = 0, pageHeadroom = 0 } = {}) {
  const counts = new Map()
  const requests = []
  let held = 0
  let clock = 0
  const pool = {
    pageHeadroom,
    stats: () => ({ limit, cache, used: nonEvictableBytes + held + cache }),
    reserve(kind, bytes) {
      assert.equal(kind, 'io')
      requests.push(bytes)
      if (!allow) return null
      held += bytes
      return () => { held -= bytes }
    },
  }
  const process = { env: { DSH_HISTORY_SLICE: flag } }
  process[healthKey] = { count(name, delta) {
    if (throwingDiagnostics) throw Error('diagnostics failure')
    counts.set(name, (counts.get(name) ?? 0) + delta)
  } }
  const fakeScanner = class {
    constructor(header) {
      this.meta = JSON.parse(header)
      this.inputBytes = this.committedBytes = header.length
      this.events = []
      this.carry = Buffer.alloc(0)
    }
    write(chunk) {
      const bytes = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk
      const offset = this.inputBytes - this.carry.length
      this.inputBytes += chunk.length
      let start = 0
      for (let end; (end = bytes.indexOf(10, start)) !== -1;) {
        this.events.push(JSON.parse(bytes.toString('utf8', start, end)))
        start = end + 1
        this.committedBytes = offset + start
      }
      this.carry = Buffer.from(bytes.subarray(start))
    }
    checkpoint() { return { inputBytes: this.inputBytes, committedBytes: this.committedBytes, eventCount: this.events.length } }
    async finishAsync(signal) {
      signal?.throwIfAborted()
      return { meta: this.meta, inheritedEventCount: 0, events: this.events }
    }
  }
  const code = baseline ? [
    section(source, 'const DECODE_CHUNK_SIZE', '//#region lib/types/migration-verifier.js'),
    section(source, 'var SessionLogScanner = class', '/**\n* Parse a complete or torn JSONL'),
    'const ZSTD_DECODE_YIELD_INTERVAL_MS = 500;',
    'class Reader {',
    section(source, '\tasync readZstdPrefix(', '\n\t/** Enumerate selected physical'),
    '}'
  ].join('\n') : source
  const api = runInNewContext(code + '\n;({ Reader, NodePrivateZstdFrameDecoder });', {
    Buffer, Uint32Array, createZstdDecompress, constants, zstdDecompress, zstdDecompressSync, promisify,
    zstdCompress: zstdCompressSync, constants$1: bufferConstants, process, dshPool: managed ? pool : undefined,
    performance: { now: () => (clock += 5) },
    scheduler: { async yield() { await new Promise(setImmediate); onYield?.(held) } },
    SessionLogScanner: fakeScanner,
    SessionLogOffset: value => value,
    SessionFormatUnsupportedMigrationError$1: Error,
    KNOWN_SESSION_EVENT_TYPES: new Set(),
    dshBuildV4Steps: () => [],
    dshBuildScanner: () => ({ drain() {}, async checkAsync() {} }),
    dshBuildPtcHistory() {},
    freezeStoredEvent() {},
    dshScannedLogs: new WeakMap(),
    dshPages: undefined,
    parseHeaderRecord(bytes) {
      const events = []
      return { meta: JSON.parse(bytes), restore: {
        collector: { values: events },
        decodeRow: event => events.push(event),
        finish: () => ({ events, inheritedEventCount: 0 }),
      } }
    },
    assertV4RowAdmission() {},
    assertZstdHeaderFrame(bytes) {
      if (bytes.indexOf(10) !== bytes.length - 1) throw Error('invalid header')
    },
    decompressZstdPrefix: input => zstdPrefix(input, { finishFlush: constants.ZSTD_e_flush }),
  })
  const reader = new api.Reader()
  return {
    read: (bytes, signal) => reader.readZstdPrefix(bytes, signal),
    Decoder: api.NodePrivateZstdFrameDecoder,
    counts, requests, held: () => held,
  }
}

function compress(bytes, hasSize = 1) {
  return zstdCompressSync(bytes, { params: {
    [constants.ZSTD_c_checksumFlag]: 1,
    [constants.ZSTD_c_contentSizeFlag]: hasSize,
  } })
}

function line(row) {
  return Buffer.from(JSON.stringify(row) + '\n')
}

const header = compress(line({ type: 'session', version: 4 }))
const lead = Buffer.byteLength(JSON.stringify({ seq: 0, text: '' })) - 2
const events = [
  { seq: 0, text: 'a'.repeat(SLICE_BYTES - lead - 1) + '界🙂'.repeat(180000) },
  { seq: 1, text: '尾' },
]
const body = Buffer.concat(events.map(line))
const frame = compress(body)
const log = bytes => Buffer.concat([header, bytes])
const json = value => JSON.stringify(value)

test('anchors support both quotes, idempotence, reversal and fail-closed edits', () => {
  assert.deepEqual(edits('unknown'), [])
  assert.equal(applyManagedEdits(patched, table, label), patched)
  assert.equal(applyManagedEdits(patched, table, label, true), stock)
  const first = table[0]
  assert.throws(() => applyManagedEdits(stock.replace(first.from, ''), table, label), /found 0/)
  assert.throws(() => applyManagedEdits(stock + first.from, table, label), /found 2/)
  assert.throws(() => applyManagedEdits(stock.replace(first.from, first.to), table, label), /missing or duplicate replacement/)
  const single = edits(target, "'")
  const src = fixture(single)
  assert.equal(applyManagedEdits(applyManagedEdits(src, single, label), single, label, true), src)
})

test('large frame uses one reservation through yields and preserves a split UTF-8 row', async () => {
  assert.ok(body.length > MiB)
  assert.equal(frame[4] >>> 6, 2)
  assert.equal(body[SLICE_BYTES] & 0xc0, 0x80)
  const heldAtYield = []
  const enabled = load({ onYield: held => heldAtYield.push(held) })
  const disabled = load({ flag: 'true' })
  const original = load({ source: stock })
  const parsed = await enabled.read(log(frame))
  assert.equal(json(parsed.events), json(events))
  assert.equal(json(parsed), json(await original.read(log(frame))))
  assert.equal(json(parsed), json(await disabled.read(log(frame))))
  assert.deepEqual(disabled.requests, [])
  assert.equal(disabled.counts.size, 0)
  assert.deepEqual(enabled.requests, [body.length])
  assert.equal(enabled.held(), 0)
  assert.equal(enabled.counts.get('directFrames'), 1)
  assert.equal(enabled.counts.get('frameBytes'), body.length)
  assert.ok(enabled.counts.get('frameSlices') > 1)
  assert.equal(enabled.counts.get('frameYields'), heldAtYield.length)
  assert.ok(heldAtYield.length > 0 && heldAtYield.every(bytes => bytes === body.length))
})

test('budget denial, unknown lengths, oversize declarations and diagnostics preserve fallback', async () => {
  const denied = load({ allow: false })
  assert.equal(json((await denied.read(log(frame))).events), json(events))
  assert.deepEqual(denied.requests, [body.length])
  assert.equal(denied.counts.has('directFrames'), false)
  assert.ok(denied.counts.get('frameSlices') > 1)
  const unmanaged = load({ managed: false })
  assert.equal(json((await unmanaged.read(log(frame))).events), json(events))
  assert.deepEqual(unmanaged.requests, [])
  assert.equal(unmanaged.counts.has('directFrames'), false)
  const unknown = compress(body, 0)
  assert.equal(unknown[4] >>> 6, 0)
  const fallback = load()
  assert.equal(json((await fallback.read(log(unknown))).events), json(events))
  assert.deepEqual(fallback.requests, [])
  const oversized = Buffer.from(frame)
  oversized.writeUInt32LE(512 * MiB, 5 + Number(!(oversized[4] & 32)))
  await assert.rejects(fallback.read(log(oversized)))
  assert.deepEqual(fallback.requests, [])
  assert.equal(json((await load({ throwingDiagnostics: true }).read(log(frame))).events), json(events))
})

test('large restores leave room for a foreground preview and page headroom', async () => {
  const rows = Array.from({ length: 768 }, (_, seq) => line({ seq, text: 'x'.repeat(16384) }))
  const plaintext = Buffer.concat(rows)
  const input = log(compress(plaintext))
  const nonEvictableBytes = 32 * MiB
  const pages = load({ nonEvictableBytes, pageHeadroom: 8 * MiB + 4 })
  const cached = load({ nonEvictableBytes, cache: 12 * MiB })
  assert.equal(json(await pages.read(input)), json(await cached.read(input)))
  assert.deepEqual(pages.requests, [])
  assert.equal(pages.counts.has('directFrames'), false)
  assert.ok(pages.counts.get('frameSlices') > 1)
  assert.ok(pages.counts.get('frameYields') > 0)
  assert.deepEqual(cached.requests, [plaintext.length])
  assert.equal(cached.counts.get('directFrames'), 1)
})

test('cancellation between slices and malformed headers release decoder reservations', async () => {
  const ac = new AbortController()
  const reason = Error('slice abort')
  const canceled = load({ onYield: held => { assert.equal(held, body.length); ac.abort(reason) } })
  await assert.rejects(canceled.read(log(frame), ac.signal), err => err === reason)
  assert.equal(canceled.counts.get('frameSlices'), 1)
  assert.equal(canceled.held(), 0)
  const badHeader = load()
  await assert.rejects(badHeader.read(frame), /header/)
  assert.deepEqual(badHeader.requests, [body.length])
  assert.equal(badHeader.held(), 0)
})

test('checksum errors, torn tails and complete-frame partial rows keep their original behavior', async () => {
  const broken = Buffer.from(frame)
  broken[broken.length - 1] ^= 1
  const enabled = load()
  const original = load({ source: stock })
  const error = async (reader, bytes) => {
    try { await reader.read(bytes) } catch (error) { return error }
    assert.fail('expected decoder to reject')
  }
  const originalError = await error(original, log(broken))
  const patchedError = await error(enabled, log(broken))
  assert.equal(patchedError.message, originalError.message)
  assert.ok(originalError.cause)
  assert.equal(patchedError.cause.message, originalError.cause.message)
  assert.equal(patchedError.cause.code, originalError.cause.code)
  assert.equal(enabled.held(), 0)
  for (const trim of [1, 4, 9, 18]) {
    const torn = log(frame.subarray(0, -trim))
    const parsed = await enabled.read(torn)
    assert.equal(parsed.tornTruncateTo, header.length)
    assert.equal(json(parsed), json(await original.read(torn)))
  }
  await assert.rejects(enabled.read(log(compress(body.subarray(0, -1)))), /torn JSONL record/)
})

test('direct output refuses actual sizes that differ from the destination', () => {
  const { Decoder } = load()
  const errorKey = Symbol('error')
  const stream = {
    [errorKey]: null,
    _handle: { writeSync(_flag, _input, _offset, _remaining, _output, _start, size) {
      stream._writeState[0] = size - 6
    } },
    _writeState: new Uint32Array(2),
    on() {},
  }
  const decoder = new Decoder(stream, errorKey)
  for (const wrongSize of [5, 7]) {
    assert.throws(() => decoder.decodeFrame(Buffer.alloc(0), Buffer.alloc(wrongSize)), /declared content size/)
  }
})
