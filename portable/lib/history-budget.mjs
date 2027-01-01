// Shared by the built host modules. Bound optional history, not authoritative
// event data. A cache miss must never make a valid session impossible to read.
export function dshBuildBudget(limit) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('invalid history budget')
  const cache = new Map()
  const pending = []
  const owners = new WeakMap()
  const tickets = new WeakMap()
  const totals = { io: 0, cache: 0, index: 0, packed: 0 }
  let used = 0, peak = 0, evictions = 0, active = 0, maxActive = 0, restores = 0
  function drop(key, notify = true) {
    const item = cache.get(key)
    if (!item) return false
    cache.delete(key)
    used -= item.bytes
    totals.cache -= item.bytes
    if (notify) item.evict()
    return true
  }
  function touch(key) {
    const item = cache.get(key)
    if (!item) return false
    cache.delete(key)
    cache.set(key, item)
    return true
  }
  function charge(kind, bytes) {
    if (!Object.hasOwn(totals, kind) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limit) return false
    if (used - totals.cache + bytes > limit) return false
    while (used + bytes > limit && cache.size) {
      drop(cache.keys().next().value)
      evictions++
    }
    if (used + bytes > limit) return false
    used += bytes
    totals[kind] += bytes
    peak = Math.max(used, peak)
    return true
  }
  function retain(key, bytes, evict) {
    drop(key)
    if (typeof evict !== 'function' || !charge('cache', bytes)) return false
    cache.set(key, { bytes, evict })
    return true
  }
  // Keep half the pool available for a bounded restore or an on-demand read.
  // Never wait for collection of live backing pages to make forward progress.
  function reserve(kind, bytes) {
    if (kind === 'cache') return null
    if (kind !== 'io' && bytes + totals.index + totals.packed > limit / 2) return null
    if (!charge(kind, bytes)) return null
    let released = false
    return () => {
      if (released) return
      released = true
      used -= bytes
      totals[kind] -= bytes
      drain()
    }
  }
  // Serialize full restores across persistence instances. Short async windows
  // can proceed alongside a restore if the remaining transient budget allows.
  function drain() {
    for (let i = 0; i < pending.length;) {
      const item = pending[i]
      if (item.full && restores) { i++; continue }
      const release = reserve('io', item.bytes)
      if (!release) return
      pending.splice(i, 1)
      item.signal?.removeEventListener('abort', item.abort)
      if (item.full) restores++
      active++
      maxActive = Math.max(maxActive, active)
      item.grant(() => {
        active--
        if (item.full) restores--
        release()
      })
    }
  }
  async function run(bytes, signal, task, full = false) {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > limit / 2) throw new RangeError('history operation exceeds working set')
    const release = await new Promise((grant, reject) => {
      const item = { bytes, signal, full, grant, abort() {
        const i = pending.indexOf(item)
        if (i < 0) return
        pending.splice(i, 1)
        reject(signal.reason)
        drain()
      } }
      pending.push(item)
      signal?.addEventListener('abort', item.abort, { once: true })
      drain()
    })
    try {
      signal?.throwIfAborted()
      return await task()
    } finally { release() }
  }
  // A budget entry may outlive the reader. Only weakly reference the map and
  // its value so a disposed profile never stays alive via the global cache.
  function idle(map, id, entry, pinned) {
    const old = tickets.get(entry)
    if (old) {
      if (!pinned && touch(old)) return
      tickets.delete(entry)
      drop(old, false)
    }
    if (pinned) return
    const key = {}
    const bytes = Math.max(1024, entry.dshBytes)
    const remove = eviction(new WeakRef(map), id, new WeakRef(entry))
    if (retain(key, bytes, remove)) tickets.set(entry, key)
    else remove()
  }
  function eviction(owner, id, value) {
    return () => {
      const items = owner.deref()
      const entry = value.deref()
      if (entry && !entry.refs && items?.get(id) === entry) items.delete(id)
    }
  }
  // Only evict reconstructible entries. IO reservations and immutable page backing
  // stay owned by readers. Callbacks may synchronously remove other entries.
  function trim() {
    const before = totals.cache
    for (const key of [...cache.keys()]) if (drop(key)) evictions++
    return Math.max(0, before - totals.cache)
  }
  function stats() {
    return { ...totals, used, peak, limit, entries: cache.size, evictions, active, maxActive, waiting: pending.length }
  }
  return Object.freeze({ reserve, retain, drop, touch, run, idle, stats, trim, limit,
    bind(data, callback) { owners.set(data, callback) },
    persisted(data) { owners.get(data)?.() },
  })
}

// Use the same object across independent plugin module instances. Do not put
// session data, paths, or configuration secrets on the shared process object.
export function dshHistoryPool() {
  const runtime = globalThis.process
  if (!runtime?.versions?.node || runtime.env.DSH_HISTORY_MANAGED !== '1') return
  const symbol = Symbol.for('dsh.build.history.pool.v1')
  if (globalThis[symbol]) return globalThis[symbol]
  const mb = 1024 * 1024
  const configured = Number(runtime.env.DSH_HISTORY_BUDGET_MIB)
  const heap = runtime.getBuiltinModule('v8').getHeapStatistics().heap_size_limit
  const cap = Math.max(64, Math.min(256, Math.floor(heap / mb / 8)))
  const size = Number.isInteger(configured) && configured >= 64 && configured <= 512 ? configured : cap
  const pool = dshBuildBudget(size * mb)
  Object.defineProperty(globalThis, symbol, { value: pool })
  return pool
}
