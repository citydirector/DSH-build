import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dshDesktopStartup, dshEstimateMcpOutput, dshStartupWriter } from '../portable/patch-desktop-startup.mjs'

const healthKey = Symbol.for('dsh-build.desktop.health')

function desktop(trace) {
  let age = 0, lag = 0, tick, release, pending, reportStops = 0, monitorStops = 0
  const rows = [], renames = []
  const fs = {
    writeFileSync(file, value, options) {
      assert.equal(file, 'trace.json.tmp')
      assert.equal(options.flag, 'wx')
      assert.equal(pending, undefined)
      pending = value
    },
    renameSync(from, to) {
      assert.deepEqual([from, to], ['trace.json.tmp', 'trace.json'])
      renames.push(age)
      rows.push(JSON.parse(pending))
      pending = undefined
    },
  }
  const context = { on() { return () => {} }, effect(fn) { release = fn() } }
  const v8 = { getHeapStatistics: () => ({ used_heap_size: 100 + age / 1000, total_heap_size: 400,
    external_memory: 5 + age / 1000, heap_size_limit: 1000, total_available_size: 900 }) }
  const monitor = { count: 1, get max() { return (100 + lag) * 1e6 }, percentile() { return this.max },
    enable() {}, reset() { lag = 0 }, disable() { monitorStops++ } }
  const proc = { connected: true, versions: { electron: 'fixture' }, uptime: () => age / 1000,
    env: { DSH_HOME: 'isolated', ...(trace ? { DSH_DESKTOP_STARTUP_TRACE: '1' } : {}) },
    argv: ['node', 'runtime/dsh-desktop-host/lib/index.js'],
    getBuiltinModule(name) { return name === 'v8' ? v8 : { monitorEventLoopDelay: () => monitor } } }
  const start = runInNewContext([dshEstimateMcpOutput, dshDesktopStartup].map(fn => fn.toString()).join('\n') +
    '\ndshDesktopStartup', { Buffer, setInterval(fn, ms) {
      assert.equal(ms, 1000)
      tick = fn
      return { unref() {} }
    }, clearInterval() { tick = undefined } })
  const write = dshStartupWriter('trace.json', fs)
  const startup = start(context, proc, {}, row => {
    write(row)
    return () => { reportStops++; write.dispose() }
  })
  startup?.mark('audited')
  startup?.finish()
  return { proc, rows, renames, tick(ms, blocked = 0) { age += ms; lag = blocked; tick?.() },
    advance(ms) { age += ms }, release: () => release?.(), reportStops: () => reportStops, monitorStops: () => monitorStops }
}

test('continuous samples roll over and healthy updates share a low-rate atomic report', () => {
  const s = desktop(true)
  for (let i = 1; i <= 70; i++) {
    s.tick(1000, i === 66 ? 650 : 3)
    s.proc[healthKey].writer('created')
  }
  assert.deepEqual(s.renames, [0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
  const samples = s.rows.at(-1).samples
  assert.equal(samples.length, 60)
  assert.deepEqual([samples[0].at, samples.at(-1).at], [11_000, 70_000])
  assert.deepEqual([samples[0].heapUsed, samples.at(-1).heapUsed], [111, 170])
  assert.deepEqual([samples[0].external, samples.at(-1).external], [16, 75])
  assert.deepEqual(samples.filter(sample => sample.eventLoopMaxMs === 650).map(sample => sample.at), [66_000])
  assert.equal(s.rows.at(-1).writers.created, 69)
  s.release()
  assert.equal(s.rows.at(-1).writers.created, 70)
  assert.equal(s.proc[healthKey], undefined)
  assert.equal(s.monitorStops(), 1)
  assert.equal(s.reportStops(), 1)
  s.tick(10_000)
  assert.equal(s.renames.length, 9)
  const off = desktop(false)
  off.tick(10_000)
  assert.equal(off.proc[healthKey], undefined)
  assert.deepEqual(off.rows, [])
})

test('MCP call records are bounded, anonymous, and observe duration and memory before and after', () => {
  const s = desktop(true)
  const health = s.proc[healthKey]
  for (let i = 0; i < 40; i++) health.mcp('private server')({ content: [] }, false)
  const finish = health.mcp('FoxMCP')
  s.advance(1200)
  finish({ content: [{ type: 'text', text: '口令' }, { type: 'image', data: 'private' },
    { type: 'resource', resource: { uri: 'https://private.invalid', text: 'x' } }],
  structuredContent: { token: 'private' } }, false)
  health.mcp('not-foxmcp')(undefined, true)
  health.mcp('FoxMCP')(undefined, false)
  health.mcp('FoxMCP')({ isError: true, content: [] }, false)
  assert.equal(s.rows.length, 1)
  s.release()
  const { counts, recent } = s.rows.at(-1).mcpCalls
  assert.deepEqual(counts, { ok: 41, cancelled: 1, error: 1, toolError: 1 })
  assert.equal(recent.length, 32)
  assert.equal(recent[0].kind, 'other')
  assert.deepEqual(recent.at(-4), { kind: 'foxmcp', outcome: 'ok', ms: 1200,
    before: { heapUsed: 100, external: 5 }, after: { heapUsed: 101.2, external: 6.2 },
    outputBytesApprox: 14, outputPartial: true })
  assert.doesNotMatch(JSON.stringify(s.rows), /private|口令|https:|token/)
})

test('output estimate has byte and item caps and skips arbitrary structured material', () => {
  const unknown = { toJSON() { throw new Error('must not serialize') } }
  const content = [{ type: 'text', text: '漢'.repeat(65_536) }]
  assert.deepEqual(dshEstimateMcpOutput({ content, structuredContent: unknown }),
    { outputBytesApprox: 65_536, outputPartial: true })
  const items = Array.from({ length: 32 }, () => ({ type: 'text', text: 'x' }))
  Object.defineProperty(items, 32, { get() { assert.fail('must not scan additional blocks') } })
  assert.deepEqual(dshEstimateMcpOutput({ content: items }), { outputBytesApprox: 32, outputPartial: true })
})

test('prompt timing shares the coalesced report and drops arbitrary values', () => {
  const s = desktop(true)
  for (let at = 0; at < 40; at++) {
    const outcomes = ['stored', 'native', 'unconfirmed', 'private']
    s.proc[healthKey].prompt({ at, indexMs: 12, admitMs: -1, flushMs: Infinity,
      resolveMs: 'private', totalMs: 19, outcome: outcomes[at % 4], payload: 'private' })
  }
  assert.equal(s.rows.length, 1)
  s.tick(10_000)
  const prompts = s.rows.at(-1).prompts
  assert.equal(prompts.length, 32)
  assert.equal(prompts[0].at, 8)
  assert.deepEqual(prompts.slice(-4).map(row => row.outcome), ['stored', 'native', 'unconfirmed', 'unknown'])
  assert.deepEqual(prompts.at(-1), { at: 39, indexMs: 12, totalMs: 19, outcome: 'unknown' })
  assert.doesNotMatch(JSON.stringify(prompts), /private/)
  s.release()
})

test('writer disposal cancels its retry, flushes once, and closes the writer', () => {
  const timer = { unref() {} }
  let renamed = 0, cancelled
  const write = dshStartupWriter('trace.json', {
    writeFileSync() {},
    renameSync() { if (++renamed === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' }) },
  }, () => timer, handle => { cancelled = handle })
  write({})
  write.dispose()
  write({})
  write.dispose()
  assert.equal(cancelled, timer)
  assert.equal(renamed, 2)
})
