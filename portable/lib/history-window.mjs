// Host-only adapters for the optional read-only history window. Injected by patch-lazy-history.
// Never construct SessionData or publish a partial log to the query / projection caches.
export function decodeHistoryRow(line, known, admit, ranges, adopt) {
  const row = JSON.parse(line)
  if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.type !== 'string' ||
      !Number.isSafeInteger(row.seq) || row.seq < 0 || Object.is(row.seq, -0) || !Number.isSafeInteger(row.time) ||
      !Object.hasOwn(row, 'data') || (row.ignorable !== undefined && row.ignorable !== true) ||
      (!known.has(row.type) && row.ignorable !== true) ||
      Object.keys(row).some(k => !['type', 'seq', 'time', 'data', 'surfaceOp', 'sourceEventSeqs', 'ignorable'].includes(k))) {
    throw new Error('Unsupported history row')
  }
  admit(row, known)
  if (row.sourceEventSeqs !== undefined) {
    const ids = ranges(row.sourceEventSeqs, Math.min(65536, row.seq))
    if (ids.some(id => id >= row.seq) || new Set(ids).size !== ids.length) throw new Error('Invalid history references')
    row.sourceEventSeqs = ids
  }
  return known.has(row.type) ? adopt(row) : row
}

// Read the header and file revision through the owning backend. A lease, pending deletion,
// stale page token or concurrent publication invalidates the entire attempt.
export async function readStoredWindow(store, id, spec, signal, api) {
  const busy = () => store.tracker.writers.has(id) || store.tracker.pending.has(id) || store.tracker.reservations.has(id)
  if (store.compression !== 'zstd' || busy()) return null
  signal.throwIfAborted()
  const source = await store.stat(id, { signal })
  const header = source?.header
  // stat reports compressed bytes. The managed pool can admit a smaller cold log
  // alongside a full restore while keeping small, cheap native openings.
  const minBytes = (api.pool ? 2 : 8) * 1024 * 1024
  if (!header || source.formatStatus !== 'current' || source.location?.kind !== 'jsonl' || header.id !== id ||
      header.version !== 4 || !header.cwd || header.origin !== undefined || header.isSeeded !== false ||
      header.parentSession !== undefined || header.delegationDepth !== 0 || !Number.isSafeInteger(source.sizeBytes) ||
      source.sizeBytes < minBytes || store.locate(header).path !== source.location.path || busy()) return null
  const revision = api.token(id, source.revision)
  if (spec.beforeSeq !== undefined && spec.dshTail !== revision) return null
  // A 64 MiB host must fit a 32 MiB restore, one page and a separate
  // indexed frame read without evicting the index being published.
  const workBytes = api.pool && Math.min(128 * 1024 * 1024, Math.floor(api.pool.limit / 4))
  const readPage = async () => {
    signal.throwIfAborted()
    const path = source.location.path
    const unchanged = info => info.isFile() && api.fileRevision(info) === source.revision && !busy()
    if (!unchanged(await api.lstat(path, { bigint: true }))) return null
    signal.throwIfAborted()
    const handle = await api.open(path, 'r')
    try {
      if (!unchanged(await handle.stat({ bigint: true }))) return null
      const head = await api.readHeader(handle, signal)
      if (!api.sameHeader(header, head)) return null
      let remainingSources = 262144
      // Only retain frame offsets. Re-enter the boundary frame if a page split it.
      // A different revision, cursor, or provider cannot reuse this position.
      const positions = api.positions
      // A recorded frame boundary can serve any page ending at or below its last sequence.
      // Take the lowest usable one so a seek resumes there instead of rescanning the file tail.
      let resume
      if (spec.beforeSeq !== undefined && positions) {
        const prefix = revision + ":"
        for (const [key, entry] of positions) {
          if (!key.startsWith(prefix) || !entry || entry.cursor !== spec.throughSeq) continue
          if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > source.sizeBytes) continue
          if (!Number.isSafeInteger(entry.seq) || entry.seq < spec.beforeSeq - 1) continue
          if (!resume || entry.size < resume.size) resume = entry
        }
      }
      // Seek straight to the boundary frame even if the previous page position
      // was evicted. The original reverse reader handles earlier frames in bulk.
      let nextPosition
      const identity = { id, path, revision: source.revision, size: source.sizeBytes }
      const count = api.disk?.count(identity)
      const endSeq = spec.beforeSeq ?? count
      let firstFrame
      if (count && endSeq > 0 && endSeq <= count &&
          (spec.beforeSeq === undefined || spec.throughSeq === count - 1)) {
        firstFrame = await api.disk.readFrame(identity, endSeq - 1, signal)
        if (firstFrame && !busy()) {
          resume = { size: firstFrame.end, seq: firstFrame.first + firstFrame.count - 1, cursor: count - 1 }
        } else firstFrame = undefined
      }
      if (busy()) return null
      const page = await api.readTail({
        firstFrame, workBytes,
        handle, size: resume?.size ?? source.sizeBytes, signal, beforeSeq: spec.beforeSeq, maxMessages: spec.maxMessages,
        boundary(size, seq) { nextPosition = { size, seq } },
        turnWindow: spec.turnWindow, parseFrames: api.scanZstdFrames, deadlineMs: 1500,
        decodeFrame(bytes) {
          if (!(bytes[4] & 4)) throw new Error('Missing frame checksum')
          return api.decompress(bytes, { maxOutputLength: Math.min(24 * 1024 * 1024, workBytes ?? Infinity) })
        },
        decodeRow(line) {
          const event = api.decode(line)
          remainingSources -= event.sourceEventSeqs?.length ?? 0
          if (remainingSources < 0) throw new Error('Excessive source references')
          return event
        },
      })
      signal.throwIfAborted()
      if (!page?.events.length || !Number.isSafeInteger(page.throughSeq) || page.throughSeq < 0 ||
          (resume ? page.throughSeq !== resume.seq : spec.throughSeq !== undefined && page.throughSeq !== spec.throughSeq) ||
          !unchanged(await handle.stat({ bigint: true })) || !unchanged(await api.lstat(path, { bigint: true }))) return null
      signal.throwIfAborted()
      const cursor = resume?.cursor ?? page.throughSeq
      const end = spec.beforeSeq ?? cursor + 1
      const base = end - page.events.length
      if (base < 0 || end > page.throughSeq + 1 || page.hasMore !== (base > 0) ||
          page.events.some((event, offset) => event.seq !== base + offset)) return null
      // Unfinished turns require the persisted service's synthetic closers. Only a proven
      // closed tail may be browsed. Older pages share the opening's exact revision.
      if (spec.beforeSeq === undefined && page.events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')?.type !== 'turn/end') return null
      if (base > 0 && positions && nextPosition) {
        const key = revision + ":" + base
        positions.delete(key)
        positions.set(key, { ...nextPosition, cursor })
        if (positions.size > 128) positions.delete(positions.keys().next().value)
      }
      return { ...page, throughSeq: cursor, header, inheritedEventCount: 0, revision }
    } finally {
      await handle.close()
    }
  }
  return api.pool ? api.pool.run(workBytes, signal, readPage) : readPage()
}

export async function readHistoryHeader(handle, signal, scan, decompress, parse) {
  const prefix = Buffer.allocUnsafe(128 * 1024)
  let used = 0
  while (used < prefix.length) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(prefix, used, Math.min(16384, prefix.length - used), used)
    if (bytesRead === 0) break
    used += bytesRead
    const frame = scan(prefix.subarray(0, used), 1).frames[0]
    if (!frame) continue
    if (!(prefix[4] & 4)) break
    return parse(decompress(prefix.subarray(0, frame.end), { maxOutputLength: 1024 * 1024 })).meta
  }
  throw new Error('Incomplete history header')
}

// Keep the original address validation and page serializer. Re-run the native paginator
// over an offset view to reject changed message, group or turn boundaries before publishing.
export function verifyHistoryWindow(page, spec, paginate) {
  const start = page.events[0].seq
  const view = { length: page.throughSeq + 1, slice: (a, b) => a === start && b === start + page.events.length ? page.events : [] }
  const events = new Proxy(view, { get(obj, key) {
    if (key in obj) return obj[key]
    const offset = Number(key) - start
    if (offset < 0 || offset >= page.events.length) throw new Error('Incomplete history window')
    return page.events[offset]
  } })
  const verified = paginate(events, spec.beforeSeq, spec.maxMessages, page.throughSeq, spec.turnWindow)
  return verified.events === page.events && verified.hasMore === page.hasMore
}

// This route is negotiated only by the patched browser. Old clients and read APIs keep
// their original contract. Never persist a partial result as a prepared session.
export async function browseHistory(ctx, spec, signal, api) {
  if (!api.enabled || spec.address.kind !== 'session') return null
  const opening = spec.beforeSeq === undefined
  if (opening ? spec.dshTail !== 'tail-v1' || spec.throughSeq !== undefined || !spec.activate || !spec.assistantStream
    : typeof spec.dshTail !== 'string' || !/^[a-f0-9]{64}$/.test(spec.dshTail) || spec.throughSeq === undefined) return null
  const id = spec.address.sessionId
  signal.throwIfAborted()
  let page, cached
  try {
    const query = ctx.sessionQuery
    if (ctx.sessions.get(id) || !query.dshBrowseHistory) return null
    const request = { ...spec, maxMessages: Math.min(spec.maxMessages, 12), turnWindow: undefined }
    page = await query.dshBrowseHistory(id, request, signal)
    signal.throwIfAborted()
    if (!page || ctx.sessions.get(id) || !api.verify(page, request, api.paginate)) return null
    const origin = Symbol.for('cordis.original')
    if ((ctx.sessionQuery?.[origin] ?? ctx.sessionQuery) !== (query[origin] ?? query)) return null
    if (opening) {
      const state = ctx.sessionProjections.getProjectionsFromCache(page.header)
      if (state?.asOfSeq === page.throughSeq && Object.values(state.meta).every(row => row.seq === page.throughSeq && !row.error)) {
        cached = { asOfSeq: state.asOfSeq, values: state.values }
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error?.name === 'AbortError') throw error
    return null
  }
  signal.throwIfAborted()
  api.validate(spec.address, page)
  const tail = { cursor: page.throughSeq, records: api.records(page.events), hasMore: page.hasMore, dshTail: page.revision }
  return opening ? { ...tail, type: 'history-preview', header: { ...page.header }, ...(cached && { projections: cached }) } : tail
}
