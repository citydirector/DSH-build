// Read-only prototype for validated V4 history. The owner supplies an authorized
// open and a current-version check covering both the path and the open handle.
// A miss returns null to the native reader. Never use this to admit or repair a log.
import { zstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import { dshBuildReads } from '../portable/lib/history-reads.mjs'

const inflate = promisify(zstdDecompress)

// One coordinator for all histories. Only one frame can be in flight, and
// concurrent callers on that frame share its I/O. No decoded page is cached.
export function createFrameReader({ compressedLimit, decodedLimit }) {
  for (const n of [compressedLimit, decodedLimit]) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError('invalid frame budget')
  }
  const read = dshBuildReads()
  return async function readRow(index, seq, signal) {
    signal?.throwIfAborted()
    const frame = index?.locate(seq)
    if (!frame || frame.length > compressedLimit) return null
    const page = await read(frame.start, index, index.version, signal, true, async shared => {
      const handle = await index.open()
      try {
        shared.throwIfAborted()
        if (!await index.current(handle, index.version)) return null
        shared.throwIfAborted()
        const bytes = Buffer.allocUnsafe(frame.length)
        let n = 0
        while (n < bytes.length) {
          shared.throwIfAborted()
          const { bytesRead } = await handle.read(bytes, n, bytes.length - n, frame.start + n)
          if (!Number.isInteger(bytesRead) || bytesRead <= 0 || bytesRead > bytes.length - n) return null
          n += bytesRead
        }
        shared.throwIfAborted()
        if (bytes.length < 5 || bytes.readUInt32LE(0) !== 0xfd2fb528 || !(bytes[4] & 4)) return null
        let raw
        try {
          raw = await inflate(bytes, { maxOutputLength: decodedLimit })
        } catch (error) {
          if (error.code === 'ERR_BUFFER_TOO_LARGE') return null
          throw error
        }
        if (raw.at(-1) !== 10) return null
        shared.throwIfAborted()
        if (!await index.current(handle, index.version)) return null
        return raw
      } finally {
        await handle.close()
      }
    })
    signal?.throwIfAborted()
    if (!page) return null
    let start = 0
    for (let i = frame.first; i < seq; i++) {
      start = page.indexOf(10, start) + 1
      if (start === 0) return null
    }
    const end = page.indexOf(10, start)
    if (end <= start) return null
    const line = page.toString('utf8', start, end)
    // Return the raw line only. The canonical decoder must still apply its rules.
    return JSON.parse(line)?.seq === seq ? line : null
  }
}

// Feed only checked, self-contained event frames after the header. The scanner
// certifies complete only when every line emits exactly one event. A total
// count alone cannot distinguish two 1:1 rows from a zero and a double emit.
// Two u32 offsets plus a u32 sequence per frame support logs beyond 4 GiB.
export function createFrameIndex({ version, size, indexLimit, open, current }) {
  const pageSize = 256
  const stride = 3
  const pageBytes = pageSize * stride * Uint32Array.BYTES_PER_ELEMENT
  const hi = 2 ** 32
  if (!version || !Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(indexLimit) || indexLimit <= 0) {
    throw new RangeError('invalid log generation or budget')
  }
  const pages = []
  let frames = 0, through = 0, offset, valid = true, sealed = false
  function page(i) { return pages[Math.floor(i / pageSize)] }
  function slot(i) { return i % pageSize * stride }
  function position(i) { return page(i)[slot(i)] + hi * page(i)[slot(i) + 1] }
  function firstSeq(i) { return page(i)[slot(i) + 2] }
  function locate(seq) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= through) return null
    let lo = 0, end = frames
    while (lo + 1 < end) {
      const mid = Math.floor((lo + end) / 2)
      if (firstSeq(mid) <= seq) lo = mid
      else end = mid
    }
    const start = position(lo)
    return { start, length: (end === frames ? size : position(end)) - start, first: firstSeq(lo) }
  }
  return {
    add({ start, end, first, count, rows, complete, empty = false }) {
      if (sealed || !valid) return false
      // Verified empty frames preserve physical boundaries. Upper-bound search
      // selects the following nonempty frame with the same first sequence.
      if (complete !== true || rows !== count || !Number.isSafeInteger(count) || count < 0 ||
          empty !== (count === 0) || first >= hi ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > size ||
          (frames && start !== offset) || first !== through || through + count > hi) return (valid = false)
      if (frames % pageSize === 0) {
        if ((pages.length + 1) * pageBytes > indexLimit) return (valid = false)
        pages.push(new Uint32Array(pageSize * stride))
      }
      page(frames).set([start % hi, Math.floor(start / hi), first], slot(frames))
      through += count
      frames++
      offset = end
      return true
    },
    finish({ revision, eventCount, validated }) {
      if (sealed) return null
      sealed = true
      if (!valid || through === 0 || validated !== true || revision !== version || eventCount !== through || offset !== size) return null
      return Object.freeze({ version, open, current, locate, frames, indexBytes: pages.length * pageBytes })
    },
  }
}
