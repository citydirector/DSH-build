// Usage: node portable/patch-desktop-startup.mjs <upstream root>
// A slow optional MCP handshake delays boot() even when failure would be tolerated.
// DSH_DESKTOP_ASYNC_MCP=1 releases only the first wait in the desktop root.
// The original connection supervisor owns tool registration, errors and disposal.
// DSH_DESKTOP_STARTUP_TRACE=1 adds bounded runtime and MCP metrics to the atomic report.
// Unset both switches for upstream startup.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

// Keep a single pending rename and the latest snapshot. A Windows reader can
// temporarily block replacement after the exclusive write has succeeded.
export function dshStartupWriter(file, fs, schedule = setTimeout, cancel = clearTimeout) {
  const temp = file + '.tmp'
  let latest, pending = false, retry, retries = 0, closed = false
  const flush = () => {
    retry = undefined
    try {
      while (pending || latest !== undefined) {
        if (!pending) {
          fs.writeFileSync(temp, JSON.stringify(latest) + '\n', { flag: 'wx', mode: 0o600 })
          latest = undefined
          pending = true
        }
        fs.renameSync(temp, file)
        pending = false
        retries = 0
      }
    } catch (error) {
      if (pending && error?.code === 'ENOENT') pending = false
      if (closed || !['EACCES', 'EPERM', 'EBUSY'].includes(error?.code) || retries >= 5) return
      retry = schedule(flush, 25 * 2 ** retries++)
      retry.unref?.()
    }
  }
  const write = report => {
    if (closed) return
    latest = report
    if (retry === undefined) {
      retries = 0
      flush()
    }
  }
  write.dispose = () => {
    if (closed) return
    closed = true
    if (retry !== undefined) cancel(retry)
    flush()
    latest = undefined
    if (pending) {
      try { fs.unlinkSync(temp) } catch { /* Optional report remains at the last committed snapshot. */ }
    }
  }
  return write
}

// Inspect only bounded protocol fields. Arbitrary structured objects and metadata
// can be huge or contain accessors; skip them and mark the estimate incomplete.
export function dshEstimateMcpOutput(result) {
  const byteLimit = 64 * 1024
  const contentLimit = 32
  const own = (object, key) => object == null ? undefined : Object.getOwnPropertyDescriptor(object, key)?.value
  let bytes = 0, partial = false
  const add = value => {
    if (typeof value !== 'string') return
    const remaining = byteLimit - bytes
    if (value.length > remaining) partial = true
    const size = Buffer.byteLength(value.slice(0, remaining))
    if (size > remaining) partial = true
    bytes += Math.min(size, remaining)
  }
  const content = own(result, 'content')
  if (Array.isArray(content)) {
    const count = Math.min(content.length, contentLimit)
    for (let i = 0; i < count && bytes < byteLimit; i++) {
      const item = own(content, i)
      add(own(item, 'text'))
      add(own(item, 'data'))
      const resource = own(item, 'resource')
      add(own(resource, 'text'))
      add(own(resource, 'blob'))
      if (!['text', 'image', 'audio', 'resource'].includes(own(item, 'type'))) partial = true
    }
    if (content.length > count || bytes === byteLimit) partial = true
  }
  if (own(result, 'structuredContent') !== undefined || own(result, '_meta') !== undefined) partial = true
  return { outputBytesApprox: bytes, outputPartial: partial }
}

// These helpers are embedded in separate modules. Context.root is shared only by
// plugins in one Cordis tree. A WeakMap keeps simultaneous boot calls independent.
export function dshDesktopStartup(ctx, proc, root, save) {
  if (!proc.versions.electron || !proc.connected || !proc.env.DSH_HOME ||
      !/[\\/]dsh-desktop-host[\\/]lib[\\/]index[.]js$/i.test(proc.argv[1] ?? '')) return
  const trace = proc.env.DSH_DESKTOP_STARTUP_TRACE === '1'
  const background = proc.env.DSH_DESKTOP_ASYNC_MCP === '1'
  if (!trace && !background) return
  const key = Symbol.for('dsh-build.desktop.startup')
  const registry = proc[key] ??= new WeakMap()
  const clock = () => Math.round(proc.uptime() * 1000)
  const phases = { boot: clock() }
  const states = Object.create(null)
  const running = new Map()
  const longest = []
  let detach, total = 0, deferred = 0
  const add = row => {
    longest.push(row)
    longest.sort((a, b) => b.ms - a.ms)
    if (longest.length > 12) longest.pop()
  }
  if (trace) {
    detach = ctx.on('internal/status', fiber => {
      try {
        const state = fiber.state
        if (!Number.isInteger(state) || state < 0 || state > 15) return
        states[state] = (states[state] ?? 0) + 1
        if (state === 1) {
          const kind = fiber.name === 'mcp-client' ? 'mcp' : 'plugin'
          running.set(fiber, { kind, index: ++total, start: clock() })
        } else if (running.has(fiber)) {
          const row = running.get(fiber)
          running.delete(fiber)
          add({ ...row, ms: clock() - row.start, state })
        }
      } catch { /* Optional metrics cannot veto a plugin transition. */ }
    }, { global: true })
  }
  const writers = { created: 0, resumed: 0, missing: 0, changed: 0, failed: 0 }
  const services = []
  const memory = { peak: 0, trims: 0, released: 0 }
  const samples = [], calls = [], prompts = []
  const callCounts = { ok: 0, toolError: 0, error: 0, cancelled: 0 }
  let ended = false, closed = false, inactive, timer, delay, v8, disposeWriter
  let underPressure = false, highBand = 0, updated = -Infinity, dirty = false
  const remember = (window, row, limit) => {
    if (window.length === limit) window.shift()
    window.push(row)
  }
  const publish = () => {
    if (!trace || !ended || closed) return
    updated = clock()
    dirty = false
    try {
      const dispose = save({ phases: { ...phases }, total, deferred, longest: [...longest], inactive,
        transitions: { ...states }, connections: services.map(row => ({ ...row })),
        writers: { ...writers }, memory: { ...memory }, updated, samples: [...samples],
        mcpCalls: { counts: { ...callCounts }, recent: [...calls] }, prompts: [...prompts] })
      if (typeof dispose === 'function') disposeWriter = dispose
    } catch { /* Diagnostics cannot affect startup or writes. */ }
  }
  const changed = () => {
    dirty = true
    if (timer === undefined) publish()
  }
  const memorySnapshot = () => {
    try {
      v8 ??= proc.getBuiltinModule('v8')
      const heap = v8.getHeapStatistics()
      return { heapUsed: heap.used_heap_size, external: heap.external_memory }
    } catch { return undefined }
  }
  const health = {
    prompt(row) {
      if (closed) return
      try {
        const outcome = Object.getOwnPropertyDescriptor(row, 'outcome')?.value
        const allowed = ['ok', 'error', 'cancelled', 'stored', 'native', 'unconfirmed']
        const clean = { outcome: allowed.includes(outcome) ? outcome : 'unknown' }
        for (const key of ['at', 'resolveMs', 'indexMs', 'admitMs', 'flushMs', 'totalMs']) {
          const value = Object.getOwnPropertyDescriptor(row, key)?.value
          if (Number.isFinite(value) && value >= 0) clean[key] = value
        }
        remember(prompts, clean, 32)
        changed()
      } catch { /* Optional metrics cannot affect sending. */ }
    },
    writer(state) {
      if (!trace || closed || !Object.hasOwn(writers, state)) return
      writers[state]++
      if (state === 'missing' || state === 'changed' || state === 'failed') publish()
      else changed()
    },
    mcp(server) {
      if (closed) return
      try {
        const kind = typeof server === 'string' && server.length === 6 && server.toLowerCase() === 'foxmcp' ? 'foxmcp' : 'other'
        const start = clock()
        const before = memorySnapshot()
        return (result, aborted) => {
          if (closed) return
          try {
            const ms = clock() - start
            const after = memorySnapshot()
            const outcome = result === undefined ? (aborted ? 'cancelled' : 'error')
              : Object.getOwnPropertyDescriptor(result, 'isError')?.value === true ? 'toolError' : 'ok'
            callCounts[outcome]++
            const size = result === undefined ? {} : dshEstimateMcpOutput(result)
            remember(calls, { kind, outcome, ms, before, after, ...size }, 32)
            changed()
          } catch { /* Optional metrics cannot alter a tool result. */ }
        }
      } catch { return undefined }
    },
    sample(heap, pool) {
      const { used_heap_size: used, heap_size_limit: limit, total_available_size: available } = heap
      memory.peak = Math.max(memory.peak, used)
      memory.limit = limit
      const margin = Math.min(limit - used, available ?? limit)
      // Persist at most eight new high-water marks even when the cache is empty.
      // Cache accounting covers history only, not the entire V8 heap.
      const band = Math.floor(8 * used / limit)
      if (trace && band > highBand) {
        highBand = band
        memory.sampleMs = clock()
        memory.heapTotal = heap.total_heap_size
        memory.external = heap.external_memory
        const stats = pool?.stats?.()
        if (stats) {
          memory.history = {}
          for (const key of ['io', 'cache', 'index', 'packed', 'used', 'peak', 'limit', 'entries', 'evictions', 'active', 'maxActive', 'waiting']) {
            if (Number.isFinite(stats[key])) memory.history[key] = stats[key]
          }
        }
        changed()
      }
      if (margin > limit / 3) {
        if (underPressure) { underPressure = false; memory.after ??= used; memory.recovered = used; publish() }
        return
      }
      if (underPressure) {
        if (memory.after === undefined) { memory.after = used; publish() }
        return
      }
      if (margin > limit / 4) return
      delete memory.after
      delete memory.recovered
      underPressure = true
      memory.pressure = used
      memory.available = margin
      if (background && pool?.trim) {
        const bytes = pool.trim()
        memory.trims++
        memory.released += bytes
      }
      publish()
    },
  }
  const healthKey = Symbol.for('dsh-build.desktop.health')
  if (trace) proc[healthKey] = health
  const stopSampling = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    delay?.disable()
    delay = undefined
  }
  const dispose = () => {
    stopSampling()
    if (dirty) publish()
    closed = true
    if (proc[healthKey] === health) delete proc[healthKey]
    disposeWriter?.()
  }
  const entry = {
    background, released: () => { deferred++ },
    audit(count) { inactive = count },
    observe(status, owner, asyncStart) {
      if (!trace || !status) return
      const row = { index: services.length + 1, deferred: asyncStart, start: clock() }
      services.push(row)
      const update = ({ state }) => {
        const known = ['connecting', 'connected', 'reconnecting', 'waiting-credentials', 'waiting-authorization', 'failed', 'closed']
        row.state = known.includes(state) ? state : 'unknown'
        row.ms = clock() - row.start
        if (state === 'connected') row.firstReadyMs ??= row.ms
        if (state === 'failed') row.failures = (row.failures ?? 0) + 1
        if (state === 'failed') publish()
        else changed()
      }
      update(status.current())
      const off = status.onChange(update)
      owner.effect(() => off)
    },
  }
  registry.set(root, entry)
  return {
    mark(phase) { phases[phase] = clock() },
    finish() {
      if (registry.get(root) !== entry) return
      registry.delete(root)
      detach?.()
      phases.end = clock()
      for (const row of running.values()) add({ ...row, ms: phases.end - row.start, state: 1 })
      running.clear()
      ended = true
      publish()
      if (phases.audited === undefined || !ctx.effect || !proc.getBuiltinModule) {
        if (phases.audited === undefined) dispose()
        return
      }
      try {
        v8 ??= proc.getBuiltinModule('v8')
        ctx.effect(() => {
          if (trace) try {
            delay = proc.getBuiltinModule('perf_hooks').monitorEventLoopDelay({ resolution: 100 })
            delay.enable()
          } catch {
            delay = undefined
            memory.eventLoopSamplingFailed = true
          }
          timer = setInterval(() => {
            try {
              const heap = memory.samplingFailed ? undefined : v8.getHeapStatistics()
              if (trace) {
                const at = clock()
                const eventLoopP95Ms = delay?.count ? Math.max(0, Math.round(delay.percentile(95) / 1e6) - 100) : undefined
                const eventLoopMaxMs = delay?.count ? Math.max(0, Math.round(delay.max / 1e6) - 100) : undefined
                delay?.reset()
                remember(samples, { at, heapUsed: heap?.used_heap_size, heapTotal: heap?.total_heap_size,
                  external: heap?.external_memory, eventLoopP95Ms, eventLoopMaxMs }, 60)
                dirty = true
              }
              if (heap) health.sample(heap, globalThis[Symbol.for('dsh.build.history.pool.v1')])
            } catch {
              memory.samplingFailed = true
              delay?.disable()
              delay = undefined
              publish()
              if (!trace) stopSampling()
            }
            if (dirty && clock() - updated >= 10_000) publish()
          }, 1000)
          timer.unref()
          return dispose
        })
      } catch {
        stopSampling()
        memory.samplingFailed = true
        publish()
      }
    },
  }
}

// Keep the native section and its replacement semantics. Do not carry an old
// instruction through a disconnect or infer readiness from the desktop UI.
export function dshMcpInstructions(connection, cell) {
  if (!cell) return connection.instructions()
  const state = cell.current().state
  if (state === 'connected') return connection.instructions()
  if (state === 'connecting' || state === 'reconnecting') {
    return 'This MCP server is still connecting. Its tools may become available on a later step. Use only the tools declared for this step.'
  }
  return 'This MCP server is currently unavailable. Do not assume that an operation succeeded or that its tools have been removed permanently.'
}

export function dshReleaseOptionalMcp(proc, ctx, config, root, scope, ready, status) {
  const entry = proc[Symbol.for('dsh-build.desktop.startup')]?.get(root)
  if (!entry || scope(ctx) !== undefined) return false
  const release = entry.background && config.failOnStartupError === false && config.startupTimeoutMs === undefined &&
    config.oauth === undefined && (config.transport === 'stdio' || config.transport === 'streamable-http')
  try { entry.observe(status, ctx, release) } catch { /* Status listeners are optional. */ }
  if (!release) return false
  // startConnection resolves { error } and publishes diagnostics on ordinary failure.
  // Handle unexpected rejections without exposing server details in logs.
  void ready.catch(() => { try { ctx.logger.warn('MCP startup promise rejected') } catch {} })
  entry.released()
  return true
}

const boot = 'async function boot(binName, absoluteConfigPath, patches, prepare, bareModuleBaseUrl) {'
const mount = 'await mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName);'
const ready = 'const outcome = await connection.ready;'
const tab = '\t'
const lines = (...rows) => rows.join('\n')
const shape = (name, from, to) => ({ name, from, to })
const bootHelpers = () => lines(dshStartupWriter.toString(), dshEstimateMcpOutput.toString(), dshDesktopStartup.toString())
const beforeCall = lines(
  '\t\t\t\tcall: async (args, execution) => {',
  '\t\t\t\t\ttry {',
  '\t\t\t\t\t\treturn await send(args, execution);',
  '\t\t\t\t\t} catch (error) {',
  '\t\t\t\t\t\tif (!(error instanceof McpSessionRefused)) throw error;',
  '\t\t\t\t\t\treturn await sendAgain(tool.name, error, args, execution, opts.toolCallTimeoutMs);',
  '\t\t\t\t\t}',
  '\t\t\t\t}')
const callEdit = shape('measure the tool invocation including any supervised retry', beforeCall, lines(
  '\t\t\t\tcall: async (args, execution) => {',
  "\t\t\t\t\tconst dshFinishMcpCall = process[Symbol.for('dsh-build.desktop.health')]?.mcp?.(opts.serverName);",
  '\t\t\t\t\tlet dshMcpResult;',
  '\t\t\t\t\tlet dshMcpAborted = false;',
  '\t\t\t\t\ttry {',
  '\t\t\t\t\t\ttry {',
  '\t\t\t\t\t\t\tdshMcpResult = await send(args, execution);',
  '\t\t\t\t\t\t} catch (error) {',
  '\t\t\t\t\t\t\tif (!(error instanceof McpSessionRefused)) throw error;',
  '\t\t\t\t\t\t\tdshMcpResult = await sendAgain(tool.name, error, args, execution, opts.toolCallTimeoutMs);',
  '\t\t\t\t\t\t}',
  '\t\t\t\t\t\treturn dshMcpResult;',
  '\t\t\t\t\t} catch (error) {',
  '\t\t\t\t\t\tif (dshFinishMcpCall) dshMcpAborted = (execution.signal.aborted && execution.signal.reason === error) ||',
  '\t\t\t\t\t\t  (opts.signal.aborted && opts.signal.reason === error);',
  '\t\t\t\t\t\tthrow error;',
  '\t\t\t\t\t} finally {',
  '\t\t\t\t\t\tdshFinishMcpCall?.(dshMcpResult, dshMcpAborted);',
  '\t\t\t\t\t}',
  '\t\t\t\t}'))

function upgradeStartup(text, target) {
  if (target === 'mcp' && text.includes('dshReleaseOptionalMcp') && !text.includes('dshFinishMcpCall')) {
    return applyEditsToText(text, [callEdit], 'upgrade desktop MCP diagnostics').text
  }
  if (target !== 'boot' || !text.includes('dshDesktopStartup') || text.includes('dshEstimateMcpOutput')) return text
  const start = text.indexOf('function dshStartupWriter(')
  const end = text.indexOf(boot)
  const previous = text.slice(start, end - 1)
  // Upgrade only the known helper body. Remaining startup edits are checked below.
  const managed47 = 'e9553fdd415d567212648a2a7b6ff193af1e1c09e43277d079a94c60d611f042'
  if (start < 0 || end <= start || createHash('sha256').update(previous).digest('hex') !== managed47) {
    throw new Error('desktop startup boot: unknown previous diagnostic helpers')
  }
  return applyEditsToText(text, [
    shape('upgrade diagnostic helpers', previous, bootHelpers()),
    shape('release report writer', '  dshSaveTiming(report);', '  dshSaveTiming(report); return dshSaveTiming.dispose;'),
  ], 'upgrade desktop startup diagnostics').text
}
function editsFor(target, q) {
  if (target === 'boot') {
    const start = lines(boot, tab + 'const ctx = new Context();')
    const loader = `await ctx.get(${q}loader${q})?.await();`
    const done = 'await auditStartupEntries(ctx, binName);'
    const close = 'await diagnostics.fiber.dispose();'
    return [
      shape('instrument desktop root', start, lines(bootHelpers(), start,
        'const dshTimingName = `desktop-startup-${Date.now()}-${process.pid}.json`;',
        'let dshSaveTiming;',
        'const dshTiming = dshDesktopStartup(ctx, process, ctx[Context.root], report => {',
        "  dshSaveTiming ??= dshStartupWriter(dshHomePath(dshTimingName), process.getBuiltinModule('fs'));",
        '  dshSaveTiming(report); return dshSaveTiming.dispose;',
        '});')),
      shape('measure plugin setup', lines(mount, tab + tab + loader), lines(
        "dshTiming?.mark('mount');", mount, "dshTiming?.mark('mounted');", loader, "dshTiming?.mark('settled');")),
      shape('count inactive entries', lines(
        'async function auditStartupEntries(ctx, binName, warn = (line) => void process.stderr.write(line)) {',
        '\tconst failures = await inactiveEntries(ctx);'), lines(
        'async function auditStartupEntries(ctx, binName, warn = (line) => void process.stderr.write(line)) {',
        '\tconst failures = await inactiveEntries(ctx);',
        "process[Symbol.for('dsh-build.desktop.startup')]?.get(ctx[Context.root])?.audit(failures.length);")),
      shape('measure audit', done, lines(done, "dshTiming?.mark('audited');")),
      shape('release metrics', close, lines('dshTiming?.finish();', close)),
    ]
  }
  if (target !== 'mcp') throw new Error('unknown startup module')
  const register = 'registerServerContext(ctx, config.serverName, connection);'
  const check = 'if (outcome.error !== void 0 && config.failOnStartupError)'
  const text = 'text: () => connection.instructions(),'
  return [shape('read live readiness in the server section', text,
    'text: () => dshMcpInstructions(connection, dshDeferredStatus.get(connection)),'),
    shape('bind deferred status by connection', 'function registerServerContext(ctx, server, connection) {', lines(
      'const dshDeferredStatus = new WeakMap();', dshMcpInstructions.toString(),
      'function registerServerContext(ctx, server, connection) {')),
    shape('keep connection cleanup and strict failures', lines(register, tab + ready, tab + check), lines(
    register, dshReleaseOptionalMcp.toString(),
    'if (dshReleaseOptionalMcp(process, ctx, config, ctx[Context.root], scopeOf, connection.ready, status)) { dshDeferredStatus.set(connection, status); return; }',
    tab + ready, tab + check)), callEdit]
}

export function patchStartup(source, target) {
  const text = upgradeStartup(source.replaceAll('\r\n', '\n'), target)
  const edits = editsFor(target, text.includes("ctx.get('loader')?.await();") ? "'" : '"')
  const label = `desktop startup ${target}`
  const token = target === 'boot' ? 'dshDesktopStartup' : 'dshReleaseOptionalMcp'
  let original = text
  if (text.includes(token)) {
    for (const edit of edits) {
      if (countOccurrences(text, edit.to) !== 1) throw new Error(`${label}: incomplete ${edit.name}`)
      original = original.replace(edit.to, () => edit.from)
    }
  }
  if (original.includes(token) || original.includes('dshTiming') ||
      countOccurrences(original, target === 'boot' ? boot : ready) !== 1) throw new Error(`${label}: unexpected layout`)
  const result = applyEditsToText(original, edits, label)
  if (result.applied.length !== edits.length || (original !== text && result.text !== text)) throw new Error(`${label}: partial patch`)
  return source.includes('\r\n') ? result.text.replaceAll('\n', '\r\n') : result.text
}

export function verifyStartup(source, target) {
  if (patchStartup(source, target) !== source) throw new Error(`missing desktop startup patch: ${target}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('missing upstream root')
  const changes = []
  for (const [target, dir] of [['boot', 'boot/app-boot'], ['mcp', 'mcp/mcp-client']]) {
    const path = resolve(process.argv[2], 'packages', dir, 'lib/index.js')
    const before = readFileSync(path, 'utf8')
    const after = patchStartup(before, target)
    verifyStartup(after, target)
    if (before !== after) changes.push([path, after])
  }
  for (const [path, after] of changes) writeFileSync(path, after)
}
