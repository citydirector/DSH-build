// Apply edits(target, quote) with applyManagedEdits to the managed49 ASAR text.
// A stall can outlive the rolling startup samples. Keep its endpoints in the
// same report, using the existing sampler and writer. Opt in with DSH_STALL_REPORT=1.
export const targets = ['app-boot', 'desktop-main']

// The existing desktop heartbeat treats a five-second gap as late. Use the
// same threshold on the host clock, independently of whether IPC delivered it.
function dshStallRecorder(names) {
  const memoryFields = ['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers']
  const recent = []
  let previous
  const own = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value
  const number = value => Number.isSafeInteger(value) && value >= 0
  const copyNumbers = (object, keys) => {
    const result = Object.create(null)
    for (const key of keys) {
      if (!Object.hasOwn(object, key)) continue
      const value = own(object, key)
      result[key] = number(value) ? value : undefined
    }
    return result
  }
  return {
    observe(sample) {
      const before = previous
      previous = undefined
      try {
        if (!sample) return
        const at = own(sample, 'at')
        if (!number(at) || (before && at <= before.at)) return
        const sourceCounts = own(sample, 'counts')
        const counts = sourceCounts && typeof sourceCounts === 'object' ? copyNumbers(sourceCounts, names) : undefined
        const after = { at, ...copyNumbers(sample, memoryFields), counts }
        previous = after
        if (!before || at - before.at < 5_000) return
        const delta = {}
        for (const key of memoryFields) {
          if (before[key] !== undefined && after[key] !== undefined) delta[key] = after[key] - before[key]
        }
        if (before.counts && after.counts) {
          const differences = Object.create(null)
          for (const key of names) {
            const left = own(before.counts, key)
            const right = own(after.counts, key)
            // Absent keys start at zero. Invalid values never become a zero.
            if (right === undefined || (left === undefined && Object.hasOwn(before.counts, key))) continue
            if (left !== undefined && right < left) continue
            differences[key] = right - (left ?? 0)
          }
          delta.counts = differences
        }
        if (recent.length === 32) recent.shift()
        recent.push({ gapMs: at - before.at, before, after, delta })
        return true
      } catch { /* A bad sample cannot interrupt the host. */ }
    },
    recent: () => [...recent],
  }
}

export function edits(target, _quote = '"') {
  const edit = (name, from, to) => ({ name, from, to })
  // These anchors come from earlier managed edits, whose quotes are fixed.
  if (target === 'desktop-main') {
    const env = 'env: { ...desktopNodeEnvironment(this.node, void 0, environment), DSH_DESKTOP_BEAT_PARENT:'
    return [edit('explicitly opt in the desktop host', env,
      "env: { ...desktopNodeEnvironment(this.node, void 0, environment), DSH_STALL_REPORT: process.env.DSH_STALL_REPORT === '1' ? '1' : '', DSH_DESKTOP_BEAT_PARENT:")]
  }
  if (target !== 'app-boot') throw Error(`unknown stall target ${target}`)
  const gate = "const dshDiag = (function diagnostics(proc) {\n  if (proc.env.DSH_DESKTOP_DIAGNOSTICS !== '1') return"
  const state = '    counts,\n    count(key, amount = 1) {'
  const trace = "const trace = !!dshDiag || proc.env.DSH_DESKTOP_STARTUP_TRACE === '1'"
  const heartbeat = 'if (!pending && proc.connected && proc.send && stats &&'
  const publish = 'if (!trace || !ended || closed) return'
  const saveReport = 'const dispose = save({ phases: { ...phases }, total, deferred, longest: [...longest], inactive,'
  const report = 'mcpCalls: { counts: { ...callCounts }, recent: [...calls] }, prompts: [...prompts] })'
  const sample = [
    'if (trace) {',
    '                const at = clock()',
  ].join('\n')
  const sampleRow = [
    'remember(samples, { at, heapUsed: heap?.used_heap_size, heapTotal: heap?.total_heap_size,',
    '                  external: heap?.external_memory, eventLoopP95Ms, eventLoopMaxMs, ...dshDiag?.tick(at, heap) }, 60)',
    '                dirty = true',
  ].join('\n')
  const samplingFailed = 'memory.samplingFailed = true\n              delay?.disable()'
  return [
    edit('allow standalone stall sampling', gate,
      "const dshStallEnabled = proc.env.DSH_STALL_REPORT === '1'\n  const dshDiag = (function diagnostics(proc) {\n  if (proc.env.DSH_DESKTOP_DIAGNOSTICS !== '1' && !dshStallEnabled) return"),
    edit('share the private counter whitelist', state, '    names,\n' + state),
    edit('retain the existing heartbeat gate', heartbeat,
      "if (proc.env.DSH_DESKTOP_DIAGNOSTICS === '1' &&" + '\n            ' + heartbeat.slice(4)),
    edit('create the bounded stall window', trace,
      `const dshStalls = dshStallEnabled ? (${dshStallRecorder})(dshDiag.names) : undefined\n  const trace = proc.env.DSH_DESKTOP_DIAGNOSTICS === '1' || proc.env.DSH_DESKTOP_STARTUP_TRACE === '1'`),
    edit('start the existing diagnostics for stalls', 'if (!trace && !background) return',
      'if (!trace && !background && !dshStalls) return'),
    edit('publish stalls through the startup writer', publish, 'if ((!trace && !dshStalls) || !ended || closed) return'),
    edit('publish only stall data without startup tracing', saveReport,
      'const dispose = save(!trace ? { updated, stalls: dshStalls.recent() } : { phases: { ...phases }, total, deferred, longest: [...longest], inactive,'),
    edit('include stalls after rolling samples', report,
      '...(dshStalls ? { stalls: dshStalls.recent() } : {}),\n        ' + report),
    edit('register the existing health interface for counters', 'if (trace) proc[healthKey] = health',
      'const activeHealth = trace ? health : dshStalls ? { count: health.count } : undefined\n  if (activeHealth) proc[healthKey] = activeHealth'),
    edit('release the registered health interface', 'if (proc[healthKey] === health) delete proc[healthKey]',
      'if (activeHealth && proc[healthKey] === activeHealth) delete proc[healthKey]'),
    edit('reuse the host timer and clock', sample, sample.replace('if (trace)', 'if (trace || dshStalls)')),
    edit('retain adjacent samples across a stall', sampleRow, [
      'const sample = { at, heapUsed: heap?.used_heap_size, heapTotal: heap?.total_heap_size,',
      '                  external: heap?.external_memory, eventLoopP95Ms, eventLoopMaxMs, ...dshDiag?.tick(at, heap) }',
      '                if (trace) { remember(samples, sample, 60); dirty = true }',
      '                if (dshStalls?.observe(sample)) dirty = true',
    ].join('\n')),
    edit('keep standalone sampling separate from the pressure policy', 'if (heap) health.sample',
      'if (heap && (trace || background)) health.sample'),
    edit('reset the baseline after a failed tick', samplingFailed,
      'dshStalls?.observe(undefined)\n              ' + samplingFailed),
    edit('keep sampling available memory after a probe fails', 'if (!trace) stopSampling()',
      'if (!trace && !dshStalls) stopSampling()'),
  ]
}
