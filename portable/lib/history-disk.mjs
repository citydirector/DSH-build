// On-demand frame directory for validated Zstandard session logs.
//
// Injected into built Host modules as a standalone factory: it must not close
// over module imports or helpers. The owner supplies the builtin loader and the
// shared history budget. Frames are collected while an existing full scan
// decodes them and are published only after the caller certifies that the whole
// generation passed native identity and relationship validation. A miss returns
// null so the caller falls back to the native reader. This module only reads
// session files; it never writes, repairs, or admits a log.
export function dshBuildDisk(builtin, budget) {
  const get = typeof builtin === 'function' ? name => builtin(name) : name => builtin?.[name]
  const zlib = get('zlib')
  const fs = get('fs')
  if (!zlib || typeof zlib.zstdDecompress !== 'function') throw new TypeError('dshBuildDisk requires zlib')
  if (!fs || !fs.promises || typeof fs.promises.open !== 'function') throw new TypeError('dshBuildDisk requires fs.promises')
  if (!budget || typeof budget.reserve !== 'function' || typeof budget.retain !== 'function' ||
      typeof budget.drop !== 'function' || typeof budget.touch !== 'function') {
    throw new TypeError('dshBuildDisk requires the shared history budget')
  }
  const fsp = fs.promises
  const PAGE_SIZE = 256
  const STRIDE = 3
  const PAGE_BYTES = PAGE_SIZE * STRIDE * Uint32Array.BYTES_PER_ELEMENT
  const INDEX_LIMIT = 4 * 1024 * 1024
  const COMPRESSED_LIMIT = 4 * 1024 * 1024
  const DECODED_LIMIT = 16 * 1024 * 1024
  const HI = 2 ** 32
  const MAGIC = 0xfd2fb528
  // Reserve the decoded allowance before inflating. Frames that would expand
  // beyond this per-read cap are declined and the native reader handles them.
  const declaredLimit = Number.isSafeInteger(budget.limit) && budget.limit > 0 ? budget.limit : null
  const DECODED_CAP = declaredLimit ? Math.min(DECODED_LIMIT, Math.max(1024, Math.floor(declaredLimit / 8))) : DECODED_LIMIT

  // identity key -> published entry. Budget keys are private object tokens so
  // several injected copies sharing one budget pool can never collide by name.
  const published = new Map()
  // identity key -> active tracker
  const building = new Map()
  // frame read key -> { controller, promise, users, done }
  const inflight = new Map()
  const counters = {
    published: 0, rejected: 0, evicted: 0, reads: 0, hits: 0, misses: 0,
    dedup: 0, aborted: 0, indexBytes: 0,
  }

  function abortError(signal) {
    if (signal && signal.reason !== undefined) return signal.reason
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    return error
  }
  function checkAbort(signal) {
    if (!signal || !signal.aborted) return
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
    throw abortError(signal)
  }
  // Must match the native fileRevision(stat): dev:ino:size:mtimeNs:ctimeNs.
  function revisionOf(st) {
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':')
  }
  function isText(value) {
    return typeof value === 'string' && value.length > 0 && !value.includes('\0')
  }
  function keyOf(identity) {
    if (!identity || typeof identity !== 'object') return null
    if (!isText(identity.id) || !isText(identity.path) || !isText(identity.revision)) return null
    return identity.id + '\0' + identity.path + '\0' + identity.revision
  }
  function normalize(identity) {
    const key = keyOf(identity)
    if (!key) return null
    if (!Number.isSafeInteger(identity.size) || identity.size <= 0) return null
    return { key, id: identity.id, path: identity.path, revision: identity.revision, size: identity.size }
  }
  function inflate(bytes) {
    return new Promise((resolve, reject) => {
      zlib.zstdDecompress(bytes, { maxOutputLength: DECODED_CAP }, (error, result) => {
        if (error) reject(error)
        else resolve(result)
      })
    })
  }

  function firstSeq(entry, i) {
    return entry.pages[Math.floor(i / PAGE_SIZE)][(i % PAGE_SIZE) * STRIDE + 2]
  }
  function position(entry, i) {
    const page = entry.pages[Math.floor(i / PAGE_SIZE)]
    const slot = (i % PAGE_SIZE) * STRIDE
    return page[slot] + HI * page[slot + 1]
  }
  function locateIn(entry, seq) {
    if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0) || seq >= entry.through) return null
    let lo = 0, end = entry.frames
    while (lo + 1 < end) {
      const mid = Math.floor((lo + end) / 2)
      if (firstSeq(entry, mid) <= seq) lo = mid
      else end = mid
    }
    const start = position(entry, lo)
    const stop = end === entry.frames ? entry.size : position(entry, end)
    const first = firstSeq(entry, lo)
    const nextFirst = end === entry.frames ? entry.through : firstSeq(entry, end)
    const count = nextFirst - first
    if (count <= 0 || stop <= start) return null
    return Object.freeze({ start, length: stop - start, first, count })
  }
  function entryFor(identity) {
    const key = keyOf(identity)
    if (!key) return null
    const entry = published.get(key)
    if (!entry) return null
    if (identity.size !== undefined && identity.size !== entry.size) return null
    return { key, entry }
  }

  // Synchronous lookup only: never performs disk I/O. A hit refreshes the
  // shared cache order; an evicted entry becomes an ordinary miss.
  function locate(identity, seq) {
    const found = entryFor(identity)
    if (!found) return null
    const frame = locateIn(found.entry, seq)
    if (!frame) return null
    budget.touch(found.entry.token)
    return frame
  }
  // Verified event count for a published generation, or undefined on a miss.
  function count(identity) {
    const found = entryFor(identity)
    return found ? found.entry.through : undefined
  }

  async function load(entry, frame, signal) {
    checkAbort(signal)
    let releaseCompressed = null, releaseDecoded = null
    counters.reads++
    try {
      releaseCompressed = budget.reserve('io', frame.length)
      if (typeof releaseCompressed !== 'function') { counters.misses++; return null }
      releaseDecoded = budget.reserve('io', DECODED_CAP)
      if (typeof releaseDecoded !== 'function') { counters.misses++; return null }
      const bytes = Buffer.allocUnsafe(frame.length)
      const handle = await fsp.open(entry.path, 'r')
      try {
        checkAbort(signal)
        const before = await handle.stat({ bigint: true })
        if (!before.isFile() || revisionOf(before) !== entry.revision || Number(before.size) !== entry.size) {
          counters.misses++
          return null
        }
        let used = 0
        while (used < bytes.length) {
          checkAbort(signal)
          const part = await handle.read(bytes, used, bytes.length - used, frame.start + used)
          if (!part || !Number.isInteger(part.bytesRead) || part.bytesRead <= 0 || part.bytesRead > bytes.length - used) {
            counters.misses++
            return null
          }
          used += part.bytesRead
        }
        checkAbort(signal)
        if (bytes.length < 5 || bytes.readUInt32LE(0) !== MAGIC || !(bytes[4] & 4)) {
          counters.misses++
          return null
        }
        const afterRead = await handle.stat({ bigint: true })
        if (!afterRead.isFile() || revisionOf(afterRead) !== entry.revision || Number(afterRead.size) !== entry.size) {
          counters.misses++
          return null
        }
      } finally {
        await handle.close()
      }
      checkAbort(signal)
      // A path swap after the handle was closed must not attach this payload to
      // the old generation.
      const pathStat = await fsp.lstat(entry.path, { bigint: true })
      if (!pathStat.isFile() || revisionOf(pathStat) !== entry.revision || Number(pathStat.size) !== entry.size) {
        counters.misses++
        return null
      }
      let raw
      try {
        raw = await inflate(bytes)
      } catch (error) {
        checkAbort(signal)
        if (error && error.code === 'ERR_BUFFER_TOO_LARGE') { counters.misses++; return null }
        throw error
      }
      checkAbort(signal)
      if (!raw || raw.length === 0 || raw[raw.length - 1] !== 10) { counters.misses++; return null }
      let newlines = 0
      for (let i = 0; i < raw.length; i++) if (raw[i] === 10) newlines++
      if (newlines !== frame.count) { counters.misses++; return null }
      const finalStat = await fsp.lstat(entry.path, { bigint: true })
      if (!finalStat.isFile() || revisionOf(finalStat) !== entry.revision || Number(finalStat.size) !== entry.size) {
        counters.misses++
        return null
      }
      checkAbort(signal)
      counters.hits++
      return raw
    } finally {
      try {
        if (releaseDecoded) releaseDecoded()
      } finally {
        if (releaseCompressed) releaseCompressed()
      }
    }
  }

  function finishJob(key, job) {
    job.done = true
    if (inflight.get(key) === job) inflight.delete(key)
  }

  // Concurrent readers of the same generation and frame share one open/read/
  // decode. Only the last waiter's cancellation aborts the underlying work.
  function sharedRead(key, entry, frame, signal) {
    checkAbort(signal)
    let job = inflight.get(key)
    if (!job) {
      const controller = new AbortController()
      const created = { controller, promise: null, users: 0, done: false }
      created.promise = load(entry, frame, controller.signal).then(
        value => { finishJob(key, created); return value },
        error => { finishJob(key, created); throw error },
      )
      created.promise.catch(() => {})
      inflight.set(key, created)
      job = created
    } else {
      counters.dedup++
    }
    job.users++
    if (!signal) return job.promise
    return new Promise((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        counters.aborted++
        reject(abortError(signal))
        if (--job.users || job.done) return
        if (inflight.get(key) === job) inflight.delete(key)
        job.controller.abort(signal.reason)
      }
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
      job.promise.then(value => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }, error => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
    })
  }

  async function readFrame(identity, seq, signal) {
    checkAbort(signal)
    const found = entryFor(identity)
    if (!found) { counters.misses++; return null }
    const frame = locateIn(found.entry, seq)
    if (!frame || frame.length > COMPRESSED_LIMIT || frame.count <= 0) { counters.misses++; return null }
    budget.touch(found.entry.token)
    const frameKey = found.key + '\0' + frame.start + ':' + frame.length
    const raw = await sharedRead(frameKey, found.entry, frame, signal)
    checkAbort(signal)
    if (!raw) return null
    return Object.freeze({ start: frame.start, end: frame.start + frame.length, first: frame.first, count: frame.count, raw })
  }

  // Raw JSONL row text only; the caller still applies the canonical decoder.
  async function readRow(identity, seq, signal) {
    checkAbort(signal)
    const frame = await readFrame(identity, seq, signal)
    checkAbort(signal)
    if (!frame) return null
    const raw = frame.raw
    let start = 0
    for (let i = frame.first; i < seq; i++) {
      start = raw.indexOf(10, start) + 1
      if (start === 0) return null
    }
    const end = raw.indexOf(10, start)
    if (end <= start) return null
    const line = raw.toString('utf8', start, end)
    let row
    try { row = JSON.parse(line) } catch { return null }
    if (!row || typeof row !== 'object' || row.seq !== seq) return null
    return line
  }

  function begin(identity, signal) {
    const ident = normalize(identity)
    if (!ident || signal?.aborted) return null
    if (building.has(ident.key) || published.has(ident.key)) return null
    const state = {
      valid: true, sealed: false, headerSet: false, headerEnd: -1,
      pages: [], frames: 0, through: 0, offset: 0, reserved: 0,
    }
    state.abort = abort
    building.set(ident.key, state)
    const onAbort = () => abort()
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
    function releaseAll() {
      let firstError
      for (const page of state.pages) {
        try { page.release() } catch (error) { if (firstError === undefined) firstError = error }
      }
      state.reserved = 0
      if (firstError !== undefined) throw firstError
    }
    function fail() {
      if (!state.valid) return false
      state.valid = false
      const pages = state.pages
      state.pages = []
      try {
        let firstError
        for (const page of pages) {
          try { page.release() } catch (error) { if (firstError === undefined) firstError = error }
        }
        state.reserved = 0
        if (firstError !== undefined) throw firstError
        return false
      } finally {
        close()
      }
    }
    function header(end) {
      if (state.sealed || !state.valid || state.headerSet || state.frames !== 0) return fail()
      if (!Number.isSafeInteger(end) || end <= 0 || end > ident.size) return fail()
      state.headerSet = true
      state.headerEnd = end
      state.offset = end
      return true
    }
    function frame(observation) {
      if (state.sealed || !state.valid) return false
      if (!state.headerSet) return fail()
      if (signal?.aborted) return fail()
      if (!observation || typeof observation !== 'object') return fail()
      const { start, end, plaintext, emitted, added } = observation
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start !== state.offset || end <= start || end > ident.size) return fail()
      if (!(plaintext instanceof Uint8Array)) return fail()
      if (!Number.isSafeInteger(emitted) || !Number.isSafeInteger(added)) return fail()
      let count = 0
      const length = plaintext.length
      if (length === 0) {
        if (emitted !== 0 || added !== 0) return fail()
      } else {
        // The native scanner already decoded and validated every row. Only
        // physical 1:1 bookkeeping is checked here: each newline-terminated
        // line emitted exactly one scanned event and one collected value.
        if (plaintext[length - 1] !== 10) return fail()
        let pos = 0
        while (pos < length) {
          const nl = plaintext.indexOf(10, pos)
          if (nl <= pos) return fail()
          count++
          pos = nl + 1
        }
        if (emitted !== count || added !== count) return fail()
      }
      if (state.through >= HI || state.through + count > HI) return fail()
      if (state.frames % PAGE_SIZE === 0) {
        if ((state.pages.length + 1) * PAGE_BYTES > INDEX_LIMIT) return fail()
        let release
        try { release = budget.reserve('index', PAGE_BYTES) } catch (error) { fail(); throw error }
        if (typeof release !== 'function') return fail()
        state.pages.push({ page: new Uint32Array(PAGE_SIZE * STRIDE), release })
        state.reserved += PAGE_BYTES
      }
      const target = state.pages[state.pages.length - 1].page
      const slot = (state.frames % PAGE_SIZE) * STRIDE
      target[slot] = start % HI
      target[slot + 1] = Math.floor(start / HI)
      target[slot + 2] = state.through
      state.through += count
      state.frames++
      state.offset = end
      return true
    }
    function close() {
      if (state.sealed) return
      state.sealed = true
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
      if (building.get(ident.key) === state) building.delete(ident.key)
    }
    function abort() {
      if (state.sealed) return
      state.valid = false
      const pages = state.pages
      state.pages = []
      try {
        let firstError
        for (const page of pages) {
          try { page.release() } catch (error) { if (firstError === undefined) firstError = error }
        }
        state.reserved = 0
        if (firstError !== undefined) throw firstError
      } finally {
        close()
      }
    }
    function finish(meta) {
      if (state.sealed) return false
      if (signal?.aborted || !state.valid || !state.headerSet || state.frames === 0 || state.through === 0) {
        abort()
        counters.rejected++
        return false
      }
      if (!meta || typeof meta !== 'object' || meta.validated !== true || meta.revision !== ident.revision ||
          meta.size !== ident.size || meta.eventCount !== state.through || state.offset !== ident.size) {
        abort()
        counters.rejected++
        return false
      }
      const pages = state.pages
      const bytes = pages.length * PAGE_BYTES
      releaseAll()
      state.pages = []
      // Retained bytes now move from transient index reservations into the
      // shared cache pool; on refusal nothing is published.
      const entry = {
        identity: { id: ident.id, path: ident.path, revision: ident.revision, size: ident.size },
        path: ident.path, revision: ident.revision, size: ident.size,
        token: {}, pages: pages.map(page => page.page), frames: state.frames,
        through: state.through, bytes,
      }
      try {
        for (const [oldKey, oldEntry] of Array.from(published)) {
          if (oldKey !== ident.key && oldEntry.identity.id === ident.id && oldEntry.identity.path === ident.path) {
            budget.drop(oldEntry.token)
            if (published.get(oldKey) === oldEntry) {
              published.delete(oldKey)
              counters.evicted++
              counters.indexBytes -= oldEntry.bytes
            }
          }
        }
        const kept = budget.retain(entry.token, bytes, () => {
          if (published.get(ident.key) === entry) {
            published.delete(ident.key)
            counters.evicted++
            counters.indexBytes -= bytes
          }
        }) === true
        if (!kept) {
          counters.rejected++
          return false
        }
        published.set(ident.key, entry)
        counters.published++
        counters.indexBytes += bytes
        return true
      } finally {
        close()
      }
    }
    return Object.freeze({ header, frame, finish, abort })
  }

  function invalidate(identity) {
    const key = keyOf(identity)
    if (!key) return false
    let hit = false
    const active = building.get(key)
    if (active) { active.abort(); hit = true }
    const entry = published.get(key)
    if (entry) {
      const dropped = budget.drop(entry.token) === true
      if (published.get(key) === entry) {
        published.delete(key)
        counters.evicted++
        counters.indexBytes -= entry.bytes
      }
      hit = true
    }
    return hit
  }

  function stats() {
    return {
      ...counters,
      building: building.size,
      inflight: inflight.size,
      entries: published.size,
      indexBytes: Array.from(published.values()).reduce((sum, entry) => sum + entry.bytes, 0),
    }
  }

  return Object.freeze({ begin, count, locate, readFrame, readRow, invalidate, stats })
}
