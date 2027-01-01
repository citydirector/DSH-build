// Runtime helpers injected into built Host modules by patch-ptc-history.mjs.
// Byte limits are per cache, in source bytes. The smallest observed oversized
// artifact was 136 MiB. Leave room for both caches and expansion during replay.
export const historyBudget = 64 * 1024 * 1024

// One owner per backend. Small reads can run together. Only large physical
// reads queue, before allocating a file buffer. No result is cached here.
export function dshBuildReads() {
  const running = new Map()
  let tail = Promise.resolve()
  return async function read(id, owner, revision, signal, large, load) {
    signal?.throwIfAborted()
    const group = running.get(id) ?? new Set()
    const forget = item => {
      if (group.delete(item) && !group.size && running.get(id) === group) running.delete(id)
    }
    let job = Array.from(group).find(item => item.owner === owner && item.revision === revision)
    if (!job) {
      const controller = new AbortController()
      const start = () => {
        controller.signal.throwIfAborted()
        return load(controller.signal)
      }
      const promise = (large ? tail : Promise.resolve()).then(start)
      const created = { owner, revision, controller, promise, users: 0, done: false }
      const finish = () => {
        created.done = true
        forget(created)
      }
      const settled = promise.then(finish, finish)
      if (large) tail = settled
      group.add(created)
      running.set(id, group)
      job = created
    }
    job.users++
    if (!signal) return job.promise
    return new Promise((resolve, reject) => {
      const abort = () => {
        reject(signal.reason)
        if (--job.users || job.done) return
        forget(job)
        job.controller.abort()
      }
      signal.addEventListener('abort', abort, { once: true })
      job.promise.then(resolve, reject).then(() => {
        signal.removeEventListener('abort', abort)
      })
    })
  }
}

// The normal readFile path holds the entire compressed generation alongside
// its decoded events and fails at 2 GiB. Feed complete frames to the same
// scanner, carrying an incomplete frame until EOF. Only EOF permits repair.
export async function dshBuildZstd(path, signal, { open, stat, revision, scan, consume }, block = 4 * 1024 * 1024) {
  async function read(file, size) {
    let bytes = Buffer.allocUnsafe(Math.min(size, block))
    let offset = 0, used = 0, scanner
    for (;;) {
      signal.throwIfAborted()
      const target = Math.min(bytes.length, size - offset)
      while (used < target) {
        const { bytesRead } = await file.read(bytes, used, Math.min(block, target - used), offset + used)
        signal.throwIfAborted()
        if (!bytesRead) return undefined // shortened during the read
        used += bytesRead
      }
      const final = offset + used === size
      const view = bytes.subarray(0, used)
      let end
      try {
        const { frames, tornStart } = scan(view)
        end = tornStart ?? used
        if (frames.length || final) {
          const result = await consume(view, { frames, tornStart, scanner, offset, final })
          if (final) return { parsed: result }
          scanner = result
        }
      } catch (error) {
        signal.throwIfAborted()
        // Let decodeStoredLog apply the original corruption/unsupported taxonomy
        // after verifying the revision. File I/O errors propagate separately.
        return { error }
      }
      offset += end
      used -= end
      if (end === 0) {
        // A single large frame may cross many blocks. Grow geometrically.
        const larger = Buffer.allocUnsafe(Math.min(size - offset, bytes.length * 2))
        view.copy(larger)
        bytes = larger
      } else if (used < block && bytes.length > block) {
        bytes = Buffer.allocUnsafe(block)
        view.copy(bytes, 0, end)
      } else bytes.copyWithin(0, end, end + used)
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    const file = await open(path, 'r')
    try {
      const before = await file.stat({ bigint: true })
      const batch = await read(file, Number(before.size))
      signal.throwIfAborted()
      const after = await stat(path, { bigint: true })
      signal.throwIfAborted()
      // Match readStableSnapshot's second-attempt prefix for a busy writer.
      // Never attach a replacement file's revision to bytes from the old handle.
      const appended = after.dev === before.dev && after.ino === before.ino && after.size > before.size
      if (batch && (revision(before) === revision(after) || (attempt && appended))) {
        return { identity: before, batch }
      }
    } finally {
      await file.close()
    }
  }
  throw new Error(`session log changed during both reads: ${path}`)
}

// Never evict an outstanding observation lease. When the last lease drops,
// discard oversized entries before evicting the smaller, reusable entries.
export function dshBuildTrim(cache, capacity, budget, keep, pool) {
  let total = 0
  for (const [id, entry] of cache) {
    if (entry === keep || entry.refs > 0) continue
    const size = entry.dshBytes
    if (!Number.isSafeInteger(size) || size < 0 || size > budget) {
      pool?.idle(cache, id, entry, true)
      cache.delete(id)
    }
    else total += entry.dshBytes
  }
  for (const [id, entry] of cache) {
    if (cache.size <= capacity && total <= budget) break
    if (entry === keep || entry.refs > 0) continue
    total -= entry.dshBytes
    pool?.idle(cache, id, entry, true)
    cache.delete(id)
  }
  if (pool) for (const [id, entry] of cache) {
    pool.idle(cache, id, entry, entry === keep || entry.refs > 0)
  }
}

// The idle cache has independent byte and entry limits. Large current logs
// are reachable through a full read during promotion. Index them weakly so
// unrelated reads cannot evict a still-owned generation or keep it alive.
export function dshBuildMemo(limit, budget, pool) {
  const items = new Map()
  const sizes = new WeakMap()
  const handoffs = new Map()
  const retired = new FinalizationRegistry(({ id, ref }) => {
    if (handoffs.get(id) === ref) handoffs.delete(id)
  })
  function forget(id) {
    const ref = handoffs.get(id)
    if (ref) {
      retired.unregister(ref)
      return handoffs.delete(id)
    }
    const entry = items.get(id)
    if (entry) pool?.idle(items, id, entry, true)
    return items.delete(id)
  }
  return {
    delete: forget,
    get(id) {
      return items.get(id)?.value ?? handoffs.get(id)?.deref()
    },
    set(id, value, bytes = sizes.get(value)) {
      forget(id)
      if (!Number.isSafeInteger(bytes) || bytes < 0) return
      sizes.set(value, bytes)
      if (bytes > budget) {
        if (value.status !== 'current') return
        const ref = new WeakRef(value)
        handoffs.set(id, ref)
        retired.register(value, { id, ref }, ref)
        return
      }
      items.set(id, { value, dshBytes: bytes })
      dshBuildTrim(items, limit, budget, undefined, pool)
    },
  }
}

// Observe the native scanner after it consumes each reusable decoder view.
// Only fully admitted one-event rows can be addressed by physical line.
export function* dshIndexFrames(decoded, frames, part, current) {
  let n = 0
  for (const plaintext of decoded) {
    const { start, end } = frames[n++]
    const scanner = current()
    const emitted = scanner?.eventCount
    const added = scanner?.restore.collector.values.length
    yield plaintext
    if (!scanner) part.index.header(part.offset + end)
    else part.index.frame({
      start: part.offset + start, end: part.offset + end, plaintext,
      emitted: scanner.eventCount - emitted,
      added: scanner.dshPtc.aligned ? scanner.restore.collector.values.length - added : -1,
    })
  }
}

// A failed or restarted scan never leaves a partial index. A concurrent
// append can return a legitimate earlier prefix, but cannot publish that prefix.
export async function dshRestoreIndexed(backend, source, signal, read, stat, revision) {
  let tracker
  try {
    const stored = await read((view, part) => {
      if (part.offset === 0) {
        tracker?.abort()
        tracker = backend.dshDisk?.begin(source, signal)
      }
      return backend.readZstdPrefix(view, signal, { ...part, index: tracker })
    })
    if (tracker && stored.status === 'current' && stored.meta.version === 4 && stored.meta.id === source.id &&
        stored.revision === source.revision && stored.tornTruncateTo === undefined && !stored.recoveredTail?.length) {
      const info = await stat(source.path, { bigint: true })
      signal.throwIfAborted()
      if (revision(info) === source.revision) tracker.finish({
        revision: source.revision, size: source.size, eventCount: stored.events.length, validated: true,
      })
    }
    return stored
  } finally { tracker?.abort() }
}
