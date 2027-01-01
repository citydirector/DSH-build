// Desktop instrumentation for the compiled shell and host. Injected functions
// use only their arguments and builtins. No payload, service or session identifiers.
export const targets = ['desktop-main', 'app-boot', 'api-session-controller']

// A report written only by the host cannot show the interval while that host stalls.
// Keep one bounded report per child, coalesce writes, never interrupt the child.
export function watchHost(child, proc, now = Date.now, every = setInterval, cancel = clearInterval) {
  if (proc.env.DSH_DESKTOP_DIAGNOSTICS !== '1' || !proc.env.DSH_HOME) return
  try {
    const fs = proc.getBuiltinModule('fs').promises
    const path = proc.getBuiltinModule('path')
    const file = path.join(proc.env.DSH_HOME, `desktop-heartbeat-${now()}-${proc.pid}-${child.pid}.json`)
    const gaps = []
    let last, sample, pending, writing = false, delayed = false, beats = 0
    let sequence = 0
    const publish = async row => {
      const tmp = `${file}.${++sequence}.tmp`
      const handle = await fs.open(tmp, 'wx', 0o600)
      try {
        try { await handle.writeFile(JSON.stringify(row) + '\n') }
        finally { await handle.close() }
        await fs.rename(tmp, file)
      } catch (error) {
        // Only remove a file created by this writer. A busy file cannot block the next report.
        await fs.unlink(tmp).catch(() => {})
        throw error
      }
    }
    const report = (state, at) => {
      pending = { state, at, last, sample, beats, gaps: [...gaps] }
      if (writing) return
      writing = true
      void (async () => {
        try {
          while (pending) {
            const row = pending
            pending = undefined
            try { await publish(row) } catch { /* Continue with any newer report, including close. */ }
          }
        } finally { writing = false }
      })()
    }
    const check = at => {
      if (last === undefined || delayed || at - last < 5000) return
      delayed = true
      report('late', at)
    }
    const timer = every(() => check(now()), 1000)
    timer.unref?.()
    child.once('close', () => {
      cancel(timer)
      report('closed', now())
    })
    return message => {
      if (message?.type === 'ready') last ??= now()
      if (message?.type !== 'dsh-build/heartbeat' || Object.keys(message).length !== 4) return false
      const { at, heap, external } = message
      if (![at, heap, external].every(n => Number.isSafeInteger(n) && n >= 0)) return false
      const time = now()
      check(time)
      if (delayed) {
        if (gaps.length === 32) gaps.shift()
        gaps.push({ start: last, end: time, ms: time - last })
      }
      last = time
      sample = { at, heap, external }
      beats++
      if (delayed || beats === 1) report('alive', time)
      delayed = false
      return true
    }
  } catch { return undefined }
}

export function diagnostics(proc) {
  if (proc.env.DSH_DESKTOP_DIAGNOSTICS !== '1') return
  const counts = Object.create(null)
  const names = new Set([
    'frameBytes', 'directFrames', 'frameSlices', 'frameYields', 'pageDecodes', 'pageBytes', 'pageDeferrals',
    'receiptSeeds', 'receiptHits', 'receiptFallbacks', 'jobsReleased', 'mcpWireBytes', 'mcpShared', 'mcpFrames', 'mcpWirePartial',
  ])
  let pending = false
  return {
    counts,
    count(key, amount = 1) {
      if (!names.has(key) || !Number.isSafeInteger(amount) || amount < 0) return
      counts[key] = Math.min(Number.MAX_SAFE_INTEGER, (counts[key] ?? 0) + amount)
    },
    tick(at, stats) {
      try {
        if (!pending && proc.connected && proc.send && stats &&
            proc.env.DSH_DESKTOP_BEAT_PARENT === String(proc.ppid)) {
          pending = true
          proc.send({ type: 'dsh-build/heartbeat', at, heap: stats.used_heap_size, external: stats.external_memory },
            () => { pending = false })
        }
      } catch { pending = false }
      try {
        const { rss, arrayBuffers } = proc.memoryUsage()
        return { rss, arrayBuffers, counts: { ...counts } }
      } catch { return { counts: { ...counts } } }
    },
  }
}

export function edits(target, q = '"') {
  const edit = (name, from, to) => ({ name, from, to })
  if (target === 'desktop-main') {
    const listen = `child.on(${q}message${q}, (message) => {`
    const env = 'env: desktopNodeEnvironment(this.node, void 0, environment),'
    return [
      edit('negotiate diagnostic channel', env,
        `env: { ...desktopNodeEnvironment(this.node, void 0, environment), DSH_DESKTOP_BEAT_PARENT: process.env.DSH_DESKTOP_DIAGNOSTICS === '1' && process.env.DSH_HOME ? String(process.pid) : '' },`),
      edit('inspect only valid host pulses', listen,
        `const dshWatch = (${watchHost})(child, process);\n\t\t${listen}\n\t\t\tif (dshWatch?.(message)) return;`),
    ]
  }
  if (target === 'app-boot') return [
    edit('enable the existing sample timer', "const trace = proc.env.DSH_DESKTOP_STARTUP_TRACE === '1'",
      `const dshDiag = (${diagnostics})(proc)\n  const trace = !!dshDiag || proc.env.DSH_DESKTOP_STARTUP_TRACE === '1'`),
    edit('count only known events', 'const health = {\n    prompt(row) {',
      'const health = {\n    count: dshDiag?.count,\n    prompt(row) {'),
    edit('include stage counters', 'updated, samples: [...samples],',
      'updated, samples: [...samples], counts: dshDiag ? { ...dshDiag.counts } : undefined,'),
    edit('sample native memory', 'external: heap?.external_memory, eventLoopP95Ms, eventLoopMaxMs }, 60)',
      'external: heap?.external_memory, eventLoopP95Ms, eventLoopMaxMs, ...dshDiag?.tick(at, heap) }, 60)'),
    edit('allow bounded admission timing fields', "'admitMs', 'flushMs', 'totalMs'",
      "'admitMs', 'flushMs', 'totalMs', 'admissionWaitMs', 'attachmentsMs', 'enqueueMs'"),
  ]
  if (target !== 'api-session-controller') throw Error(`unknown diagnostic target ${target}`)
  const signature = 'async dshAdmitPrompt(request, source, agent, signal, checkWriter) {'
  const start = 'const admit = async () => {'
  const content = 'const content = await this.ctx.attachments.admitPromptContent(admission.content);'
  const enqueue = `if (request.mode === ${q}steer${q}) agent.steer(message);`
  const completed = 'binding.commit();'
  return [
    edit('share the admission row', '    })\n    row.admitMs = now() - admitted',
      "    }, proc.env?.DSH_DESKTOP_DIAGNOSTICS === '1' ? row : undefined)\n    row.admitMs = now() - admitted"),
    edit('pass stage clock', signature, signature.replace('checkWriter)', 'checkWriter, dshRow)')),
    edit('track image queue wait', start,
      `const dshQueued = dshRow && performance.now();\n\t\t${start}\n\t\t\tif (dshRow) dshRow.admissionWaitMs = Math.round(performance.now() - dshQueued);`),
    edit('measure attachment admission', content,
      `const dshContentStart = dshRow && performance.now();\n${content}\nif (dshRow) dshRow.attachmentsMs = Math.round(performance.now() - dshContentStart);`),
    edit('time synchronous enqueue', enqueue, `const dshPush = dshRow && performance.now();\n${enqueue}`),
    edit('time binding commit', completed,
      `${completed}\nif (dshRow) dshRow.enqueueMs = Math.round(performance.now() - dshPush);`),
  ]
}
