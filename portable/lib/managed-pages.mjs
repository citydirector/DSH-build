// Applied by the desktop managed patch runner after managed48 history patches.
// dshBuildPacked processes getters synchronously, while recovery and indexing
// yield between slices. DSH_HISTORY_PAGE_BATCH=1 retains charged pages through
// intervening microtasks and reserves room for a synchronous authoritative read.

export const targets = [
  'session-persistence-jsonl',
  'session-store',
  'session-query',
  'session-search-sqlite',
]

function dshPageCount(name, delta = 1) {
  try { process[Symbol.for('dsh-build.desktop.health')]?.count?.(name, delta) } catch {}
}

const lines = (...rows) => rows.join('\n')
const enabled = "process.env.DSH_HISTORY_PAGE_BATCH === '1'"
const poolSymbol = "Symbol.for('dsh.build.history.pool.v1')"

const budgetEdits = [
  { name: 'reserve room for one synchronous packed page',
    from: 'function dshBuildBudget(limit) {',
    to: lines(
      'function dshBuildBudget(limit) {',
      '  // Largest default page: one 8 MiB value plus its length prefix.',
      `  const pageHeadroom = ${enabled} ? Math.min(8 * 1024 * 1024 + 4, Math.floor(limit / 4)) : 0`,
    ) },
  { name: 'keep page capacity clear of non-evictable reservations',
    from: '    if (used - totals.cache + bytes > limit) return false',
    to: lines(
      "    const workingLimit = kind === 'cache' ? limit : limit - pageHeadroom",
      '    if (used - totals.cache + bytes > workingLimit) return false',
    ) },
  { name: 'leave the full restore reservation available',
    from: "    if (kind !== 'io' && bytes + totals.index + totals.packed > limit / 2) return null",
    to: "    if (kind !== 'io' && bytes + totals.index + totals.packed > limit / 2 - pageHeadroom) return null" },
  { name: 'expose budget state for optional history warmup',
    from: '  return Object.freeze({ reserve, retain, drop, touch, run, idle, stats, trim, limit,',
    to: lines(
      '  return Object.freeze({ reserve, retain, drop, touch, run, idle, stats, trim, limit, pageHeadroom,',
      '    canWarmPages() {',
      '      return !pending.length && limit - pageHeadroom - (used - totals.cache) >= 32 * 1024 * 1024',
      '    },',
    ) },
]

const packedEdits = [
  { name: 'enable charged decoded-page batches',
    from: 'function dshBuildPacked(builtin, budget) {',
    to: lines(dshPageCount.toString(), 'function dshBuildPacked(builtin, budget) {',
      `  const pageBatch = ${enabled} && budget?.pageHeadroom > 4`,
      '  let batchImmediate',
    ) },
  { name: 'release charged pages before a recovery yield',
    from: '  const decodePage = page => {',
    to: lines(
      '  const releaseBatch = () => {',
      '    if (batchImmediate === undefined) return',
      '    clearImmediate(batchImmediate)',
      '    batchImmediate = undefined',
      '    clearCache()',
      '  }',
    '',
    '  const decodePage = page => {',
    ) },
  { name: 'meter actual page decoding',
    from: lines('    if (page.error) throw page.error', '    try {', '      let buffer = page.bytes',
      '      if (page.compressed) buffer = zstdDecompressSync(buffer, { maxOutputLength: page.rawBytes })'),
    to: lines('    if (page.error) throw page.error', '    try {',
      "      if (pageBatch) dshPageCount('pageDecodes')",
      '      let buffer = page.bytes',
      '      if (page.compressed) buffer = zstdDecompressSync(buffer, { maxOutputLength: page.rawBytes })',
      "      if (pageBatch && buffer) dshPageCount('pageBytes', buffer.length)",
    ) },
  { name: 'charge a page before expanding it',
    from: lines('    const values = decodePage(page)', '    let accepted = true'),
    to: lines('    let values = pageBatch ? undefined : decodePage(page)', '    let accepted = true') },
  { name: 'drop a failed decode reservation and retain through the microtask queue',
    from: lines(
      '    if (accepted) {', '      const old = cache.prev', '      cache.prev = cache.last',
      '      cache.last = { page, values, retained }', '      releaseEntry(old)',
      '      if (!clearScheduled) {', '        clearScheduled = true', '        queueMicrotask(clearCache)',
      '      }', '    }', '    return values',
    ),
    to: lines(
      '    if (pageBatch) {',
      '      try { values = decodePage(page) } catch (error) {',
      "        if (retained) budgetCall('drop', [page], undefined)",
      '        throw error',
      '      }',
      '    }',
      '    if (accepted) {', '      const old = cache.prev', '      cache.prev = cache.last',
      '      cache.last = { page, values, retained }', '      releaseEntry(old)',
      '      if (!clearScheduled) {', '        clearScheduled = true',
      '        if (pageBatch) batchImmediate = setImmediate(() => {',
      '          batchImmediate = undefined',
      '          clearCache()',
      '        }).unref()',
      '        else queueMicrotask(clearCache)',
      '      }', '    }', '    return values',
    ) },
  { name: 'bound pages by guaranteed read capacity',
    from: lines(
      '    const pageBytes = intOption(opts.pageBytes, 256 * 1024, 16, 64 * 1024 * 1024)',
      '    const maxEventBytes = intOption(opts.maxEventBytes, 8 * 1024 * 1024, 16, 64 * 1024 * 1024)',
    ),
    to: lines(
      '    const requestedPageBytes = intOption(opts.pageBytes, 256 * 1024, 16, 64 * 1024 * 1024)',
      '    const requestedEventBytes = intOption(opts.maxEventBytes, 8 * 1024 * 1024, 16, 64 * 1024 * 1024)',
      '    // Every serialized slot is at least as long as its length prefix.',
      '    const pageBytes = pageBatch ? Math.min(requestedPageBytes, Math.floor(budget.pageHeadroom / 2)) : requestedPageBytes',
      '    const maxEventBytes = pageBatch ? Math.min(requestedEventBytes, budget.pageHeadroom - 4) : requestedEventBytes',
    ) },
  { name: 'publish the packed-page slice boundary',
    from: '  return { open }\n}',
    to: '  return { open, releaseBatch }\n}' },
]

const restoreEdits = [
  { name: 'end page batches at relationship scan pauses',
    from: lines('      for (const _ of steps) {', '        if (clock.now() < deadline) continue', '        await scheduler.yield()'),
    to: lines('      for (const _ of steps) {', '        if (clock.now() < deadline) continue',
      '        packed?.releaseBatch?.()', '        await scheduler.yield()') },
  { name: 'end page batches at stored event scan pauses',
    from: lines('			for (const _ of validateStoredEvents.dshSteps(parsed.meta, parsed.events, location)) {',
      '				if (performance.now() < deadline) continue;', '				await scheduler.yield();'),
    to: lines('			for (const _ of validateStoredEvents.dshSteps(parsed.meta, parsed.events, location)) {',
      '				if (performance.now() < deadline) continue;', '				dshPages?.releaseBatch?.();',
      '				await scheduler.yield();') },
]

function warmupEdits(q) {
  const anchor = lines(`	background = (origin = ${q}query${q}) => {`, '		this.clearScheduled();', '		const started = Date.now();')
  return [{ name: 'defer optional search warming under history pressure', from: anchor, to: lines(
    ...anchor.split('\n').slice(0, 2),
    `		if (${enabled}) {`,
    '			if (this.closed) return;',
    `			if (globalThis[${poolSymbol}]?.canWarmPages?.() === false) {`,
    "				try { process[Symbol.for('dsh-build.desktop.health')]?.count?.('pageDeferrals', 1); } catch {}",
    '				this.scheduleBackground(origin, Math.max(50, this.resolved.backgroundPauseMs));',
    '				return;',
    '			}',
    '		}',
    '		const started = Date.now();',
  ) }]
}

export function edits(target, q = '"') {
  switch (target) {
    case 'session-persistence-jsonl': return [...budgetEdits, ...packedEdits, ...restoreEdits]
    case 'session-store': return [...budgetEdits, ...packedEdits]
    case 'session-query': return [...budgetEdits]
    case 'session-search-sqlite': return warmupEdits(q)
    default: throw new Error(`Unknown managed pages target: ${target}`)
  }
}
