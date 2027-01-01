import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { dshStartupWriter, dshMcpInstructions, dshDesktopStartup, dshReleaseOptionalMcp, patchStartup, verifyStartup } from '../portable/patch-desktop-startup.mjs'

const boot = [
  'async function boot(binName, absoluteConfigPath, patches, prepare, bareModuleBaseUrl) {',
  '\tconst ctx = new Context();',
  '\t\tawait mountRootInclude(ctx, absoluteConfigPath, patches, bareModuleBaseUrl, binName);',
  '\t\tawait ctx.get("loader")?.await();',
  'async function auditStartupEntries(ctx, binName, warn = (line) => void process.stderr.write(line)) {',
  '\tconst failures = await inactiveEntries(ctx);',
  '}',
  'await auditStartupEntries(ctx, binName);',
  'await diagnostics.fiber.dispose();',
  '}',
].join('\n')
const mcp = [
  'function registerServerContext(ctx, server, connection) {',
  'text: () => connection.instructions(),',
  '}',
  'registerServerContext(ctx, config.serverName, connection);',
  '\tconst outcome = await connection.ready;',
  '\tif (outcome.error !== void 0 && config.failOnStartupError) throw outcome.error;',
  '\t\t\t\tcall: async (args, execution) => {',
  '\t\t\t\t\ttry {',
  '\t\t\t\t\t\treturn await send(args, execution);',
  '\t\t\t\t\t} catch (error) {',
  '\t\t\t\t\t\tif (!(error instanceof McpSessionRefused)) throw error;',
  '\t\t\t\t\t\treturn await sendAgain(tool.name, error, args, execution, opts.toolCallTimeoutMs);',
  '\t\t\t\t\t}',
  '\t\t\t\t}',
].join('\n')

test('desktop startup checks every anchor before repacking and tolerates CRLF and quote changes', () => {
  for (const [target, raw] of [['boot', boot], ['boot', boot.replaceAll('"', "'")], ['mcp', mcp]]) {
    const original = raw.replaceAll('\n', '\r\n')
    const output = patchStartup(original, target)
    assert.notEqual(output, original)
    assert.equal(patchStartup(output, target), output)
    verifyStartup(output, target)
    assert.throws(() => verifyStartup(original, target))
    assert.throws(() => patchStartup(original + original, target))
    assert.throws(() => patchStartup(output + original, target))
    for (const needle of target === 'boot' ? ['new Context()', 'inactiveEntries', 'mountRootInclude', 'loader', 'auditStartupEntries', 'diagnostics.fiber.dispose'] : ['registerServerContext', 'connection.instructions', 'connection.ready', 'config.failOnStartupError', 'sendAgain']) {
      assert.throws(() => patchStartup(original.replace(needle, 'changed'), target))
      assert.throws(() => verifyStartup(output.replace(needle, 'changed'), target))
    }
  }
  const read = name => readFileSync(new URL('../portable/' + name, import.meta.url), 'utf8')
  assert.match(read('build-desktop.mjs'), /patch-desktop-startup.mjs[\s\S]*refresh-client-record/)
  assert.match(read('verify-desktop.mjs'), /verifyStartup.*dsh-mcp-client/)
})

function simulate(env = {}, save, overrides = {}) {
  const root = {}, rows = [], warnings = []
  let callback, now = 0, detached = 0
  const proc = { env: { DSH_HOME: 'isolated', ...env }, connected: true, versions: { electron: 'test' },
    argv: ['node', 'runtime/dsh-desktop-host/lib/index.js'], uptime: () => now / 1000, ...overrides }
  const ctx = { logger: { warn: msg => warnings.push(msg) }, on(name, fn) {
    assert.equal(name, 'internal/status')
    callback = fn
    return () => { callback = undefined; detached++ }
  } }
  const timer = dshDesktopStartup(ctx, proc, root, save ?? (row => rows.push(row)))
  return { proc, root, ctx, timer, rows, warnings, detached: () => detached,
    transition(fiber, state, time) { now = time; fiber.state = state; callback?.(fiber) },
    release(config = {}, scope, key = root, ready = Promise.resolve({})) {
      return dshReleaseOptionalMcp(proc, ctx, { transport: 'stdio', failOnStartupError: false, ...config }, key, () => scope, ready)
    } }
}
const fast = { DSH_DESKTOP_ASYNC_MCP: '1' }
const trace = { DSH_DESKTOP_STARTUP_TRACE: '1' }

test('injected MCP boundary retains retry, return identity and cancellation reason', async () => {
  class McpSessionRefused extends Error {}
  const patched = patchStartup(mcp, 'mcp')
  const call = patched.slice(patched.indexOf('call: async (args, execution) =>'))
  const hub = {}, observations = []
  const execution = new AbortController()
  const connection = new AbortController()
  const privateResult = { content: [{ type: 'text', text: 'private' }] }
  const privateError = Error('private')
  let fail, retries = 0
  const send = async () => { if (fail) throw fail; return privateResult }
  const sendAgain = async () => { retries++; return privateResult }
  const tool = { name: 'private' }
  const opts = { serverName: 'foxmcp', signal: connection.signal }
  const invoke = runInNewContext('({' + call + '}).call', { process: hub, McpSessionRefused, send, sendAgain, tool, opts })
  assert.equal(await invoke({}, execution), privateResult)
  assert.deepEqual(observations, [])
  hub[Symbol.for('dsh-build.desktop.health')] = {
    mcp(server) { assert.equal(server, 'foxmcp'); return (...args) => observations.push(args) },
  }
  fail = new McpSessionRefused()
  assert.equal(await invoke({}, execution), privateResult)
  assert.equal(retries, 1)
  fail = privateError
  connection.abort(Error('discarded generation'))
  await assert.rejects(invoke({}, execution), error => error === privateError)
  execution.abort(privateError)
  await assert.rejects(invoke({}, execution), error => error === privateError)
  assert.deepEqual(observations, [[privateResult, false], [undefined, false], [undefined, true]])
})

test('native boot, CLI, different tree, scoped, OAuth, explicit deadlines and strict failure all keep their wait', () => {
  for (const opts of [{ connected: false }, { versions: {} }, { argv: ['cli', 'cli/lib/index.js'] }]) {
    assert.equal(simulate(fast, undefined, opts).release(), false)
  }
  assert.equal(simulate().release(), false)
  assert.equal(simulate(trace).release(), false)
  const s = simulate(fast)
  for (const config of [{ transport: 'unknown' }, { failOnStartupError: true }, { failOnStartupError: undefined }, { startupTimeoutMs: 1 }, { oauth: {} }]) {
    assert.equal(s.release(config), false)
  }
  assert.equal(s.release({}, {}), false)
  assert.equal(s.release({}, undefined, {}), false)
  assert.equal(s.release(), true)
  assert.equal(s.release({ transport: 'streamable-http' }), true)
  s.timer.finish()
  assert.equal(s.release(), false)
  assert.deepEqual(s.rows, [])
})

test('optional work stays supervised after boot and does not expose rejection details', async () => {
  const s = simulate(fast)
  const gate = Promise.withResolvers()
  assert.equal(s.release({}, undefined, s.root, gate.promise), true)
  s.timer.finish()
  gate.reject(Error('private detail'))
  await Promise.resolve()
  assert.deepEqual(s.warnings, ['MCP startup promise rejected'])
})

test('startup measurements are bounded, isolated and detached even when writing fails', () => {
  const s = simulate({ ...fast, ...trace })
  s.timer.mark('mount')
  for (let i = 1; i <= 16; i++) {
    const fiber = { name: 'private name' }
    s.transition(fiber, 1, i * 20)
    s.transition(fiber, 2, i * 20 + i)
  }
  s.transition({ name: 'mcp-client' }, 1, 350)
  s.transition({ name: 'other' }, 0, 450)
  s.release()
  s.timer.finish()
  s.timer.finish()
  assert.equal(s.detached(), 1)
  assert.equal(s.rows.length, 1)
  assert.equal(s.rows[0].deferred, 1)
  assert.equal(s.rows[0].longest.length, 12)
  assert.equal(s.rows[0].longest[0].ms, 100)
  assert.equal(s.rows[0].longest[0].kind, 'mcp')
  assert.equal(s.rows[0].phases.end, 450)
  assert.ok(!JSON.stringify(s.rows).includes('private'))
  const failed = simulate(trace, () => { throw new Error('read-only') })
  failed.timer.finish()
  assert.equal(failed.detached(), 1)
})

test('late tools stay scoped to one server and reflect live retries without retaining stale text', () => {
  const s = simulate({ ...fast, ...trace })
  let state = 'connecting', update, dispose
  const cell = { current: () => ({ state }), onChange(fn) { update = fn; return () => { update = undefined } } }
  const ctx = { effect: f => { dispose = f() } }
  const connection = { instructions: () => 'current instructions' }
  const show = () => dshMcpInstructions(connection, cell)
  assert.equal(dshMcpInstructions(connection), 'current instructions')
  assert.equal(dshReleaseOptionalMcp(s.proc, ctx, { transport: 'stdio', failOnStartupError: false }, s.root, () => undefined, Promise.resolve({}), cell), true)
  assert.match(show(), /connecting/)
  s.timer.mark('audited')
  s.timer.finish()
  const health = s.proc[Symbol.for('dsh-build.desktop.health')]
  assert.equal(s.rows[0].connections[0].state, 'connecting')
  for (state of ['failed', 'reconnecting', 'connected']) {
    update({ state, error: 'do not copy' })
    assert.equal(s.rows.at(-1).connections[0].state, state)
    assert.match(show(), state === 'connected' ? /^current instructions$/ : state === 'failed' ? /unavailable/ : /connecting/)
  }
  health.writer('missing')
  health.writer('created')
  assert.equal(s.rows.at(-1).writers.missing, 1)
  assert.equal(s.rows.at(-1).writers.created, 1)
  assert.equal(s.rows.at(-1).connections[0].failures, 1)
  assert.doesNotMatch(JSON.stringify(s.rows), /do not copy|instructions/)
  dispose()
  assert.equal(update, undefined)
})

test('heap pressure trims once per episode and does not trim ordinary startup', () => {
  for (const enabled of [true, false]) {
    const s = simulate({ ...trace, ...(enabled ? fast : {}) })
    const api = s.proc[Symbol.for('dsh-build.desktop.health')]
    s.timer.mark('audited')
    s.timer.finish()
    let trims = 0
    const sample = used => api.sample({ used_heap_size: used, heap_size_limit: 400 }, { trim() { trims++; return 10 } })
    sample(299)
    assert.equal(trims, 0)
    sample(300); sample(320); sample(298); sample(350)
    assert.equal(trims, enabled ? 1 : 0)
    sample(260); sample(308)
    assert.equal(trims, enabled ? 2 : 0)
    assert.equal(s.rows.at(-1).memory.released, trims * 10)
  }
})

test('diagnostics preserve bounded anonymous memory observations before pressure', () => {
  const s = simulate(trace)
  const api = s.proc[Symbol.for('dsh-build.desktop.health')]
  s.timer.mark('audited')
  s.timer.finish()
  const pool = { stats: () => ({ cache: 9, io: 3 }) }
  for (const used of [50, 90, 60, 100, 105]) api.sample({ used_heap_size: used, heap_size_limit: 400 }, pool)
  assert.equal(s.rows.length, 3)
  assert.equal(s.rows.at(-1).memory.peak, 100)
  assert.equal(s.rows.at(-1).memory.history.cache, 9)
  api.sample({ used_heap_size: 280, heap_size_limit: 400, total_available_size: 79 }, pool)
  api.sample({ used_heap_size: 210, heap_size_limit: 400 }, pool)
  assert.equal(s.rows.at(-1).memory.after, 210)
  assert.equal(s.rows.at(-1).memory.pressure, 280)
})

test('a busy diagnostics destination retries the rename then publishes only the latest update', () => {
  const queue = [], saved = [], attempts = []
  let pending, busy = true
  const fs = {
    writeFileSync(path, text, options) {
      assert.equal(path, 'report.tmp')
      assert.equal(options.flag, 'wx')
      assert.equal(pending, undefined)
      pending = JSON.parse(text)
    },
    renameSync() {
      if (busy) throw Object.assign(new Error('busy'), { code: 'EPERM' })
      saved.push(pending.state)
      pending = undefined
    },
  }
  const write = dshStartupWriter('report', fs, (fn, ms) => { queue.push(fn); attempts.push(ms); return {} })
  write({ state: 'connecting' })
  write({ state: 'reconnecting' })
  write({ state: 'failed' })
  assert.equal(queue.length, 1)
  busy = false
  queue.shift()()
  assert.deepEqual(saved, ['connecting', 'failed'])
  busy = true
  write({ state: 'connecting' })
  for (let i = 0; i < 5; i++) queue.shift()()
  assert.equal(queue.length, 0)
  assert.deepEqual(attempts, [25, 25, 50, 100, 200, 400])
  busy = false
  write({ state: 'connected' })
  assert.equal(saved.at(-1), 'connected')
  assert.equal(pending, undefined)
})

test('diagnostics never overwrite an unrelated file or retry permanent write errors', () => {
  let writes = 0, retries = 0
  const fs = { writeFileSync() { writes++; throw Object.assign(Error('occupied'), { code: 'EEXIST' }) } }
  const write = dshStartupWriter('report', fs, () => { retries++ })
  write({})
  assert.equal(writes, 1)
  assert.equal(retries, 0)
})
