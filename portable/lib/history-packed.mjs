// In-memory page packing for frozen session events.
//
// Injected verbatim into built Host modules. No imports and no external
// closure: the only runtime dependencies are the Node builtins supplied by
// builtin() (v8 for lossless structured serialization, zlib for Zstandard).
//
// Eligible frozen events in the caller's live array (and its mirrors) are
// replaced in place with frozen shells. Every enumerable own property of the
// original event is kept, in order; data becomes an enumerable getter that
// decodes its page on demand and returns a deeply frozen object. The
// compressed page is the only synchronous backing for those shells and is
// never evicted: it is reachable only through the shells' closures and is
// collected with them.
//
// Events whose data already carries accessor properties (the PTC payload
// getters) are skipped untouched, so re-packing never expands those payloads.
// Nothing here reads from disk or uses WeakRef/FinalizationRegistry.
//
// Budget use:
//   reserve('packed', rawBytes) - temporary in-flight compression occupancy,
//     released as soon as the page bytes exist; null defers the page.
//   retain(pageObject, decodedBytes, evict) - only the evictable decoded page
//     cache (current job window). evict drops that cache entry; the page bytes
//     stay. touch(pageObject) refreshes it; drop(pageObject) releases it at
//     the microtask checkpoint.
//
// API:
//   const packed = dshBuildPacked(builtin, budget)
//   const handle = packed.open({ events, mirrors, tail, start, pageBytes, maxEventBytes, maxDepth })
//   handle.sync({ pin }) -> stats
// sync() only processes indices in [start, min(events.length - tail, pin)).
// pin defaults to events.length; pass the durable cursor to protect
// unpersisted events. Mirrors must hold the same event references at the same
// indices. The caller must invalidate any cached full snapshot (for example
// data.eventsSnapshot) after sync replaces entries; snapshots already handed
// out stay valid because they keep their old frozen events.

export function dshBuildPacked(builtin, budget) {
  const hasBudget = budget !== null && typeof budget === 'object'
  const noop = () => {}
  const budgetCall = (name, args, fallback) => {
    if (!hasBudget || typeof budget[name] !== 'function') return fallback
    try { return budget[name](...args) } catch { return fallback }
  }

  const load = name => typeof builtin === 'function' ? builtin(name) : builtin?.[name] ?? builtin?.['node:' + name]

  const v8 = load('v8')
  const zlib = load('zlib')
  const serialize = v8 && v8.serialize
  const deserialize = v8 && v8.deserialize
  const zstdCompressSync = zlib && zlib.zstdCompressSync
  const zstdDecompressSync = zlib && zlib.zstdDecompressSync
  const zstdConstants = zlib && zlib.constants
  const canPack = typeof serialize === 'function' && typeof deserialize === 'function'

  const intOption = (value, fallback, min, max) => (
    Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
  )

  if (!canPack) {
    const empty = () => ({ packed: 0, pages: 0, bytes: 0, rawBytes: 0, skipped: 0, cursor: 0 })
    return { open() { return { sync: empty } } }
  }

  const compression = zstdConstants && zstdConstants.ZSTD_c_compressionLevel !== undefined
    ? { params: { [zstdConstants.ZSTD_c_compressionLevel]: 1 } }
    : undefined
  const SHELL = Symbol('dshPackedEvent')

  // Freeze without invoking accessors: packed data never contains accessors,
  // but a defensive descriptor walk costs nothing and keeps decoded values
  // deeply frozen even if a getter slipped in through an unusual input.
  const deepFreeze = value => {
    if (value === null || typeof value !== 'object') return value
    const seen = new Set()
    const stack = [value]
    while (stack.length > 0) {
      const node = stack.pop()
      if (node === null || typeof node !== 'object' || seen.has(node)) continue
      seen.add(node)
      if (!Object.isFrozen(node)) Object.freeze(node)
      const keys = Object.keys(node)
      for (let i = 0; i < keys.length; i++) {
        const d = Object.getOwnPropertyDescriptor(node, keys[i])
        if (d && 'value' in d && d.value !== null && typeof d.value === 'object') stack.push(d.value)
      }
    }
    return value
  }

  // Reject accessors anywhere, excessive depth, and graphs v8 cannot walk.
  // A top-level accessor on data means the event is already lazily packed by
  // the PTC reader; it is skipped rather than invoked.
  const isPlainSafe = (root, maxDepth) => {
    if (root === null || typeof root !== 'object') return true
    const seen = new Set()
    const stack = [[root, 0]]
    while (stack.length > 0) {
      const [node, depth] = stack.pop()
      if (depth > maxDepth) return false
      if (node === null || typeof node !== 'object' || seen.has(node)) continue
      seen.add(node)
      const array = Array.isArray(node)
      if (!array && Object.getPrototypeOf(node) !== Object.prototype) return false
      const keys = Object.keys(node)
      if (Reflect.ownKeys(node).length !== keys.length + Number(array)) return false
      for (let i = 0; i < keys.length; i++) {
        const d = Object.getOwnPropertyDescriptor(node, keys[i])
        if (!d) continue
        if (!('value' in d)) return false
        const child = d.value
        if (child !== null && typeof child === 'object') stack.push([child, depth + 1])
      }
    }
    return true
  }

  // Decoded-page cache lives outside open(), so getters never capture the
  // caller's arrays, mirrors, session, or any other page through it. Entries
  // are accounted through budget.retain under the page object; eviction drops
  // the entry and never touches the page's compressed bytes.
  const cache = { last: null, prev: null }
  let clearScheduled = false

  const removeEntry = page => {
    for (const slot of ['last', 'prev']) {
      const entry = cache[slot]
      if (entry && entry.page === page) {
        entry.retained = false
        cache[slot] = null
      }
    }
  }

  const releaseEntry = entry => {
    if (!entry) return
    if (entry.retained) {
      entry.retained = false
      if (hasBudget && typeof budget.drop === 'function') {
        budget.drop(entry.page)
      }
      removeEntry(entry.page)
    }
  }

  const clearCache = () => {
    clearScheduled = false
    const a = cache.last
    const b = cache.prev
    cache.last = null
    cache.prev = null
    releaseEntry(a)
    releaseEntry(b)
  }

  const decodePage = page => {
    if (page.error) throw page.error
    try {
      let buffer = page.bytes
      if (page.compressed) buffer = zstdDecompressSync(buffer, { maxOutputLength: page.rawBytes })
      if (!buffer || buffer.length < 4) throw new Error('packed history page is truncated')
      const values = new Array(page.count)
      let offset = 0
      for (let i = 0; i < page.count; i++) {
        if (offset + 4 > buffer.length) throw new Error('packed history page is truncated')
        const length = buffer.readUInt32LE(offset)
        offset += 4
        if (length > buffer.length - offset) throw new Error('packed history page is truncated')
        const value = deserialize(buffer.subarray(offset, offset + length))
        offset += length
        values[i] = deepFreeze(value)
      }
      if (offset !== buffer.length) throw new Error('packed history page has trailing bytes')
      return values
    } catch (error) {
      page.error = error
      throw error
    }
  }

  const decodeCached = page => {
    if (cache.last && cache.last.page === page) {
      if (cache.last.retained) budgetCall('touch', [page], undefined)
      return cache.last.values
    }
    if (cache.prev && cache.prev.page === page) {
      if (cache.prev.retained) budgetCall('touch', [page], undefined)
      return cache.prev.values
    }
    const values = decodePage(page)
    let accepted = true
    let retained = false
    if (hasBudget && typeof budget.retain === 'function') {
      try { accepted = Boolean(budget.retain(page, page.rawBytes, () => removeEntry(page))) } catch { accepted = false }
      retained = accepted
    }
    if (accepted) {
      const old = cache.prev
      cache.prev = cache.last
      cache.last = { page, values, retained }
      releaseEntry(old)
      if (!clearScheduled) {
        clearScheduled = true
        queueMicrotask(clearCache)
      }
    }
    return values
  }

  const readSlot = (page, slot) => {
    if (page.error) throw page.error
    return decodeCached(page)[slot]
  }

  // Getter factory outside open(): the closure holds only the page and slot.
  const dataGetter = (page, slot) => function packedEventData() { return readSlot(page, slot) }

  const makeShell = (event, page, slot) => {
    const shell = {}
    const keys = Object.keys(event)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      if (key === 'data') {
        Object.defineProperty(shell, 'data', { enumerable: true, configurable: false, get: dataGetter(page, slot) })
      } else {
        const d = Object.getOwnPropertyDescriptor(event, key)
        Object.defineProperty(shell, key, { enumerable: true, configurable: false, writable: false, value: d.value })
      }
    }
    Object.defineProperty(shell, SHELL, { enumerable: false, configurable: false, writable: false, value: true })
    return Object.freeze(shell)
  }

  const encodeEvent = (event, maxDepth, maxEventBytes) => {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return null
    if (!Object.isFrozen(event) || event[SHELL] === true) return null
    const keys = Object.keys(event)
    if (Reflect.ownKeys(event).length !== keys.length) return null
    let data
    for (let i = 0; i < keys.length; i++) {
      const d = Object.getOwnPropertyDescriptor(event, keys[i])
      if (!d || !('value' in d)) return null
      if (keys[i] === 'data') data = d.value
    }
    if (data === null || typeof data !== 'object' || !Object.isFrozen(data)) return null
    if (Array.isArray(data)) {
      if (Object.keys(data).length !== data.length) return null
      if (!isPlainSafe(data, maxDepth)) return null
    } else {
      const proto = Object.getPrototypeOf(data)
      if (proto !== Object.prototype && proto !== null) return null
      if (Reflect.ownKeys(data).length !== Object.keys(data).length) return null
      if (!isPlainSafe(data, maxDepth)) return null
    }
    let raw
    try {
      raw = serialize(data)
    } catch {
      return null
    }
    if (!raw || typeof raw.length !== 'number' || raw.length < 4 || raw.length > maxEventBytes) return null
    if (!Buffer.isBuffer(raw)) raw = Buffer.from(raw)
    return raw
  }

  const open = options => {
    const opts = options || {}
    const events = opts.events
    if (!Array.isArray(events)) throw new TypeError('dshBuildPacked.open requires an events array')
    const mirrors = []
    if (Array.isArray(opts.mirrors)) {
      for (const mirror of opts.mirrors) if (Array.isArray(mirror) && mirror !== events && mirrors.indexOf(mirror) === -1) mirrors.push(mirror)
    }
    const pageBytes = intOption(opts.pageBytes, 256 * 1024, 16, 64 * 1024 * 1024)
    const maxEventBytes = intOption(opts.maxEventBytes, 8 * 1024 * 1024, 16, 64 * 1024 * 1024)
    const maxDepth = intOption(opts.maxDepth, 128, 4, 1024)
    const defaultTail = intOption(opts.tail, 64, 0, Number.MAX_SAFE_INTEGER)
    const start = intOption(opts.start, 0, 0, Number.MAX_SAFE_INTEGER)

    let cursor = Math.min(start, events.length)
    const totals = { packed: 0, pages: 0, bytes: 0, rawBytes: 0, skipped: 0 }

    const snapshotStats = () => ({
      packed: totals.packed,
      pages: totals.pages,
      bytes: totals.bytes,
      rawBytes: totals.rawBytes,
      skipped: totals.skipped,
      cursor,
    })

    const commitPage = pending => {
      let total = 0
      for (let i = 0; i < pending.length; i++) total += 4 + pending[i].raw.length
      let release
      if (hasBudget && typeof budget.reserve === 'function') {
        try { release = budget.reserve('packed', total) } catch { release = null }
        if (release === undefined) release = null
      } else {
        release = noop
      }
      if (typeof release !== 'function') return false
      let pageRaw
      let compressed = false
      let bytes
      try {
        pageRaw = Buffer.allocUnsafe(total)
        let offset = 0
        for (let i = 0; i < pending.length; i++) {
          const raw = pending[i].raw
          pageRaw.writeUInt32LE(raw.length, offset)
          offset += 4
          raw.copy(pageRaw, offset)
          offset += raw.length
        }
        if (typeof zstdCompressSync === 'function') {
          try {
            const packed = zstdCompressSync(pageRaw, compression)
            if (packed && packed.length < pageRaw.length) {
              bytes = Buffer.allocUnsafeSlow(packed.length)
              packed.copy(bytes)
              compressed = true
            }
          } catch {
            // No replacement on a codec failure. The original event stays readable.
            release()
            return false
          }
        }
        if (!bytes) {
          bytes = Buffer.allocUnsafeSlow(pageRaw.length)
          pageRaw.copy(bytes)
        }
      } catch {
        release()
        return false
      }
      release()
      const page = { bytes, compressed, count: pending.length, rawBytes: total, error: null }
      const built = new Array(pending.length)
      for (let i = 0; i < pending.length; i++) built[i] = makeShell(pending[i].event, page, i)
      for (let i = 0; i < pending.length; i++) {
        const { index, event } = pending[i]
        const shell = built[i]
        if (events[index] === event) events[index] = shell
        for (let m = 0; m < mirrors.length; m++) if (mirrors[m][index] === event) mirrors[m][index] = shell
      }
      totals.packed += pending.length
      totals.pages += 1
      totals.bytes += bytes.length
      totals.rawBytes += total
      return true
    }

    const sync = opts => {
      const call = opts || {}
      const tail = intOption(call.tail, defaultTail, 0, Number.MAX_SAFE_INTEGER)
      let pin = call.pin === undefined || call.pin === null ? events.length : call.pin
      if (typeof pin === 'function') {
        try { pin = pin(events) } catch { return snapshotStats() }
      }
      if (typeof pin !== 'number' || Number.isNaN(pin)) return snapshotStats()
      if (pin === Infinity) pin = events.length
      pin = Math.max(0, Math.min(events.length, Math.floor(pin)))
      const limit = Math.max(0, Math.min(events.length - tail, pin))
      if (cursor > events.length) cursor = events.length
      if (cursor >= limit) return snapshotStats()

      let pending = []
      let pendingBytes = 0
      let pendingStart = -1

      const flush = () => {
        if (pending.length === 0) return true
        const ok = commitPage(pending)
        pending = []
        pendingBytes = 0
        pendingStart = -1
        return ok
      }

      for (let i = cursor; i < limit; i++) {
        const event = events[i]
        if (event === null || typeof event !== 'object' || event[SHELL] === true) {
          cursor = i + 1
          continue
        }
        let raw = null
        try { raw = encodeEvent(event, maxDepth, maxEventBytes) } catch { raw = null }
        if (!raw) {
          totals.skipped += 1
          cursor = i + 1
          continue
        }
        if (pending.length > 0 && pendingBytes + raw.length > pageBytes) {
          const startIndex = pendingStart
          if (!flush()) {
            cursor = startIndex
            break
          }
        }
        if (pending.length === 0) pendingStart = i
        pending.push({ index: i, event, raw })
        pendingBytes += raw.length
        cursor = i + 1
        if (pendingBytes >= pageBytes) {
          const startIndex = pendingStart
          if (!flush()) {
            cursor = startIndex
            break
          }
        }
      }
      if (pending.length > 0) {
        const startIndex = pendingStart
        if (!flush()) cursor = startIndex
      }
      return snapshotStats()
    }

    return { sync }
  }

  return { open }
}
