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
export function dshBuildTrim(cache, capacity, budget, keep) {
  let total = 0
  for (const [id, entry] of cache) {
    if (entry === keep || entry.refs > 0) continue
    const size = entry.dshBytes
    if (!Number.isSafeInteger(size) || size < 0 || size > budget) cache.delete(id)
    else total += entry.dshBytes
  }
  for (const [id, entry] of cache) {
    if (cache.size <= capacity && total <= budget) break
    if (entry === keep || entry.refs > 0) continue
    total -= entry.dshBytes
    cache.delete(id)
  }
}

// Keep at most the previous two validated generations. An oversize generation
// is a weak handoff to a following promotion, never a strong cache root.
export function dshBuildMemo(limit, budget) {
  const items = new Map()
  const sizes = new WeakMap()
  return {
    delete: id => items.delete(id),
    get(id) {
      const item = items.get(id)
      return item?.weak ? item.weak.deref() : item?.value
    },
    set(id, value, bytes = sizes.get(value)) {
      items.delete(id)
      if (!Number.isSafeInteger(bytes) || bytes < 0) return
      sizes.set(value, bytes)
      if (bytes > budget) {
        if (value.status === 'current') items.set(id, { weak: new WeakRef(value), dshBytes: 0 })
      } else items.set(id, { value, dshBytes: bytes })
      dshBuildTrim(items, limit, budget)
    },
  }
}
