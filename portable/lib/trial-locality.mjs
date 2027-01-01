// Injected after managed pages by patch-desktop-trial.mjs. A sparse read should
// not deserialize unrelated events. DSH_HISTORY_LOCALITY=1 promotes revisited
// pages within a slice while a sequential scan occupies just two cold entries.
export const targets = ['session-persistence-jsonl', 'session-store', 'session-search-sqlite']

export function makeLocalReader(budget, inflate, deserialize, freeze, count, sample) {
  const seen = new WeakMap()
  let epoch = {}
  const cold = new Map(), hot = new Map()
  const limit = budget.pageHeadroom
  let held = 0, timer, misses = 0
  function forget(page) {
    const entry = cold.get(page) ?? hot.get(page)
    if (!entry) return
    held -= entry.cost
    cold.delete(page)
    hot.delete(page)
  }
  function drop(page) {
    forget(page)
    budget.drop(page)
  }
  function clear() {
    if (timer !== undefined) clearImmediate(timer)
    timer = undefined
    epoch = {}
    for (const page of cold.keys()) drop(page)
    for (const page of hot.keys()) drop(page)
  }
  function reserve(page, entry) {
    // A single slot retains only the decoded value. Multi-slot pages can
    // keep both backing bytes and decoded values until the last slot is read.
    const cost = page.count === 1 ? page.rawBytes : page.rawBytes * 2 + page.count * 12
    if (cost > limit) return false
    const target = entry.again ? hot : cold
    if (target.size >= (entry.again ? 32 : 2)) drop(target.keys().next().value)
    while (held + cost > limit) drop((cold.size ? cold : hot).keys().next().value)
    if (!budget.retain(page, cost, () => forget(page))) return false
    held += cost
    entry.cost = cost
    target.set(page, entry)
    if (timer === undefined) {
      timer = setImmediate(clear)
      timer.unref?.()
    }
    return true
  }
  function read(page, slot) {
    if (page.error) throw page.error
    let entry = cold.get(page) ?? hot.get(page)
    if (entry) {
      count('pageHits')
      budget.touch(page)
      if (entry.again) { hot.delete(page); hot.set(page, entry) }
    } else {
      const last = seen.get(page)
      const again = last === epoch
      seen.set(page, epoch)
      count(last ? 'pageRepeat' : 'pageFirst')
      count('pageDecodes')
      if (sample && misses++ % 128 === 0) sample()
      entry = { again, cost: 0 }
      if (!reserve(page, entry)) count('pageUncached')
    }
    try {
      if (!entry.values) {
        const raw = page.compressed ? inflate(page.bytes, { maxOutputLength: page.rawBytes }) : page.bytes
        if (!raw || raw.length !== page.rawBytes) throw Error('packed history page size mismatch')
        count('pageBytes', raw.length)
        const starts = new Uint32Array(page.count)
        let cursor = 0
        for (let i = 0; i < starts.length; i++) {
          if (cursor + 4 > raw.length) throw Error('packed history page is truncated')
          const length = raw.readUInt32LE(cursor)
          starts[i] = cursor + 4
          cursor += 4 + length
          if (cursor > raw.length) throw Error('packed history page is truncated')
        }
        if (cursor !== raw.length) throw Error('packed history page has trailing bytes')
        entry.raw = raw
        entry.starts = starts
        entry.values = new Array(page.count)
        entry.remaining = page.count
      }
      if (!Object.hasOwn(entry.values, slot)) {
        const from = entry.starts[slot]
        const to = entry.starts[slot + 1] ? entry.starts[slot + 1] - 4 : entry.raw.length
        entry.values[slot] = freeze(deserialize(entry.raw.subarray(from, to)))
        count('pageSlots')
        if (--entry.remaining === 0) entry.raw = entry.starts = undefined
      }
      return entry.values[slot]
    } catch (error) {
      if (entry.cost) drop(page)
      page.error = error
      throw error
    }
  }
  return { clear, read }
}

// Sample only the category. No stack, path, session identifier or text is retained.
function samplePageCaller() {
  try {
    const frames = process.getBuiltinModule('util').getCallSites(18)
    let category = 'pageOther'
    for (const frame of frames) {
      const fn = frame.functionName ?? ''
      if (/dshReplay|dshDrive|replaySurfaceEvent|dshResume|prepareSeed/.test(fn)) { category = 'pageReplay'; break }
      if (/dshRecordReceipts|dshPrompt|[Rr]eceipt/.test(fn)) { category = 'pageAdmission'; break }
      if (/checkAsync|assertV4|[Vv]alidate.*(Event|Session)|[Rr]elationship/.test(fn)) { category = 'pageValidation'; break }
      const name = frame.scriptName ?? ''
      if (/dsh-session-data[/\\]|dsh-session-projection-cache/.test(name)) { category = 'pageProjection'; break }
      if (/session-search|session-query/.test(name)) { category = 'pageQuery'; break }
      if (/compaction|weave/.test(name)) { category = 'pageCompact'; break }
      if (/session-log-deepseek/.test(name)) { category = 'pageExport'; break }
    }
    dshPageCount(category)
  } catch { dshPageCount('pageOther') }
}

function prefixScanEdits() {
  const loop = [
    '			let end = Math.max(indexed, start);',
    '			while (end < events.length) {',
    '				const event = events[end];',
    '				writer.addEvent(key, end, event.time, extractEventFields(event.type, event.data, this.extraction));',
    '				end += 1;',
    '				if (this.options.now() - started >= budget.ms) {',
    '					budget.spent = true;',
    '					break;',
    '				}',
    '			}',
    '			const prefix = this.hashEvents(events, hashed, end, hash);',
  ]
  return [{ name: 'hash each indexed event while its packed page is resident', from: loop.join('\n'), to: [
    loop[0],
    "			const slicePrefix = process.env.DSH_HISTORY_MANAGED === '1' &&",
    "				process.env.DSH_HISTORY_PAGE_BATCH === '1' && process.env.DSH_HISTORY_LOCALITY === '1'",
    '				? this.hashEvents(events, hashed, end, hash) : undefined;',
    ...loop.slice(1, 4),
    '				if (slicePrefix) this.hashEvents(events, end, end + 1, slicePrefix);',
    ...loop.slice(4, -1),
    '			const prefix = slicePrefix ?? this.hashEvents(events, hashed, end, hash);',
  ].join('\n') }]
}

export function edits(target) {
  if (target === 'session-search-sqlite') return prefixScanEdits()
  if (!targets.includes(target)) return []
  const start = '  const releaseBatch = () => {'
  const read = '    return decodeCached(page)[slot]'
  return [
    { name: 'bound sparse page materialization to the shared slice', from: start, to: [
      makeLocalReader, samplePageCaller,
      "  const localReader = pageBatch && process.env.DSH_HISTORY_LOCALITY === '1'",
      "    ? makeLocalReader(budget, zstdDecompressSync, deserialize, deepFreeze, dshPageCount,",
      "      process.env.DSH_DESKTOP_DIAGNOSTICS === '1' ? samplePageCaller : undefined) : undefined",
      start,
      '    localReader?.clear()',
    ].join('\n') },
    { name: 'read an immutable slot', from: read, to: '    if (localReader) return localReader.read(page, slot)\n' + read },
  ]
}
