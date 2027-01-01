import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dshDesktopStartup } from '../portable/patch-desktop-startup.mjs'
import { edits as managedDiagnostics } from '../portable/lib/managed-diagnostics.mjs'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/trial-stalls.mjs'

const inputs = {
  'app-boot': () => dshDesktopStartup.toString(),
  'desktop-main': quote => [
    'function start(child, process, desktopNodeEnvironment, environment) {',
    '  const launch = { env: desktopNodeEnvironment(this.node, void 0, environment), };',
    `  child.on(${quote}message${quote}, (message) => { });`,
    '  return launch.env;',
    '}',
  ].join('\n'),
}
const baseline = (target, quote) => applyManagedEdits(inputs[target](quote), managedDiagnostics(target, quote), target)
const patch = (target, quote, source = baseline(target, quote)) => applyManagedEdits(source, edits(target, quote), target)

for (const target of targets) {
  for (const quote of ['"', "'"]) {
    test(`${target} ${quote} rejects incomplete or ambiguous edits and precisely reverses CRLF`, () => {
      const stock = baseline(target, quote).replaceAll('\n', '\r\n')
      const table = edits(target, quote)
      const after = patch(target, quote, stock)
      assert.notEqual(after, stock)
      assert.equal(patch(target, quote, after), after)
      assert.equal(applyManagedEdits(after, table, target, true), stock)
      const base = stock.replaceAll('\r\n', '\n')
      const final = after.replaceAll('\r\n', '\n')
      for (const edit of table) {
        assert.throws(() => patch(target, quote, base.replace(edit.from, '')), /found 0/)
        assert.throws(() => patch(target, quote, `${base}\n${edit.from}`), /found 2/)
        assert.throws(() => patch(target, quote, `${final}\n${edit.to}`), /duplicate replacement/)
      }
    })
  }
}

function boot(env, { memoryFailure = false, nonDesktop = false, saveFailure = false, extraCounters = false } = {}) {
  const health = Symbol.for('dsh-build.desktop.health')
  const reports = [], attempts = []
  let at = 0, tick, dispose, timers = 0, sends = 0
  const proc = {
    env: { DSH_HOME: 'fixture', ...env }, versions: nonDesktop ? {} : { electron: 'fixture' }, connected: true,
    argv: ['node', '/dsh-desktop-host/lib/index.js'], ppid: 42, uptime: () => at / 1000,
    send(message, done) { sends++; assert.equal(message.type, 'dsh-build/heartbeat'); done() },
    getBuiltinModule(name) {
      if (name === 'v8') return { getHeapStatistics: () => ({
        used_heap_size: at * 2, total_heap_size: at * 3, external_memory: 100_000 - at % 100_000,
        heap_size_limit: 10_000_000,
      }) }
      if (name === 'perf_hooks') return { monitorEventLoopDelay: () => ({ enable() {}, disable() {}, reset() {} }) }
      throw Error(`unexpected builtin ${name}`)
    },
    memoryUsage() {
      if (memoryFailure && at === 6000) throw Error('invalid memory query')
      return { rss: at * 5, arrayBuffers: at }
    },
  }
  const src = baseline('app-boot', '"')
  const input = extraCounters ? src.replace("'frameBytes',", "'admittedFrames', 'frameBytes',") : src
  const setup = runInNewContext(`${patch('app-boot', '"', input)}\ndshDesktopStartup`, {
    setInterval(callback, ms) { assert.equal(ms, 1000); timers++; tick = callback; return { unref() {} } },
    clearInterval() { tick = undefined },
  })({ on() { return () => {} }, effect(fn) { dispose = fn() } }, proc, {}, report => {
    attempts.push(at)
    if (saveFailure && attempts.length === 2) throw Error('synthetic report failure')
    reports.push(JSON.parse(JSON.stringify(report)))
  })
  setup?.mark('audited')
  setup?.finish()
  return {
    reports, attempts, get timers() { return timers }, get sends() { return sends }, health: proc[health],
    sample(ms) { at = ms; tick?.() }, close() { dispose?.(); assert.equal(proc[health], undefined) },
  }
}

test('desktop-main opts in the host only when the desktop switch is exactly 1', () => {
  const target = 'desktop-main'
  const launch = runInNewContext(`${patch(target, '"')}\nstart`, {
    setInterval() { assert.fail('stall-only desktop launch must not create a heartbeat timer') }, clearInterval() {},
  })
  const child = { on() {} }
  for (const [flag, inherited] of [[undefined, '1'], ['0', '1'], ['1', '0']]) {
    const proc = { env: { DSH_STALL_REPORT: flag } }
    const env = launch(child, proc, (_node, _bin, vars) => vars, { DSH_STALL_REPORT: inherited })
    assert.equal(env.DSH_STALL_REPORT, flag === '1' ? '1' : '')
  }
})

test('stall endpoints survive two publications and the 60-sample rolling window', () => {
  const host = boot({ DSH_STALL_REPORT: '1', DSH_DESKTOP_DIAGNOSTICS: '1' })
  assert.equal(host.timers, 1)
  host.health.count('pageDecodes', 10)
  host.sample(1000)
  host.health.count('pageDecodes', 3)
  host.health.count('pageBytes', 200)
  host.health.count('unknown-secret-key', 99)
  host.sample(6000)
  assert.deepEqual(host.attempts, [0])
  for (let ms = 7000; ms <= 80_000; ms += 1000) host.sample(ms)
  assert.deepEqual(host.attempts, [0, 10000, 20000, 30000, 40000, 50000, 60000, 70000, 80000])
  const expected = {
    gapMs: 5000,
    before: { at: 1000, rss: 5000, heapUsed: 2000, heapTotal: 3000, external: 99000, arrayBuffers: 1000, counts: { pageDecodes: 10 } },
    after: { at: 6000, rss: 30000, heapUsed: 12000, heapTotal: 18000, external: 94000, arrayBuffers: 6000, counts: { pageDecodes: 13, pageBytes: 200 } },
    delta: { rss: 25000, heapUsed: 10000, heapTotal: 15000, external: -5000, arrayBuffers: 5000, counts: { pageDecodes: 3, pageBytes: 200 } },
  }
  for (const report of host.reports.slice(-2)) {
    assert.equal(report.samples.length, 60)
    assert.ok(report.samples[0].at > expected.after.at)
    assert.deepEqual(report.stalls, [expected])
  }
  assert.equal(host.sends, 0)
  host.close()
})

test('only verified adjacent host ticks can create stalls without heartbeat', () => {
  const host = boot({ DSH_STALL_REPORT: '1', DSH_DESKTOP_BEAT_PARENT: '42' })
  assert.deepEqual(Object.keys(host.health), ['count'])
  for (let ms = 1000; ms <= 12000; ms += 1000) host.sample(ms)
  host.sample(16999)
  assert.equal(host.sends, 0)
  assert.deepEqual(host.reports, [{ updated: 0, stalls: [] }])
  host.sample(21999)
  assert.equal(host.reports.length, 2)
  assert.deepEqual(Object.keys(host.reports[1]), ['updated', 'stalls'])
  assert.equal(host.reports[1].stalls[0].gapMs, 5000)
  host.close()
})

test('the ring is capped and can recover after publication failure', () => {
  const host = boot({ DSH_STALL_REPORT: '1' }, { saveFailure: true })
  host.sample(1000)
  for (let i = 1; i <= 36; i++) host.sample(1000 + i * 6000)
  const { stalls } = host.reports.at(-1)
  assert.equal(stalls.length, 32)
  assert.equal(stalls[0].before.at, 25000)
  assert.equal(stalls.at(-1).after.at, 217000)
  assert.equal(host.attempts.length, host.reports.length + 1)
})

test('stall counts reuse the managed diagnostics whitelist', () => {
  const host = boot({ DSH_STALL_REPORT: '1' }, { extraCounters: true })
  host.sample(1000)
  host.health.count('admittedFrames', 2)
  host.health.count('anotherKey', 17)
  host.sample(11000)
  assert.deepEqual(host.reports.at(-1).stalls[0].delta.counts, { admittedFrames: 2 })
  host.close()
})

test('invalid memory and counter fields do not interrupt sampling or invent a delta', () => {
  const host = boot({ DSH_STALL_REPORT: '1' }, { memoryFailure: true })
  host.health.count('pageDecodes', 3)
  host.sample(1000)
  host.health.count('pageDecodes', Infinity)
  host.sample(6000)
  host.sample(10000)
  const stall = host.reports.at(-1).stalls[0]
  assert.equal(stall.before.rss, 5000)
  assert.equal(stall.after.rss, undefined)
  assert.equal(stall.delta.rss, undefined)
  assert.equal(stall.delta.counts.pageDecodes, 0)
  host.sample(9000)
  host.sample(16000)
  host.sample(20000)
  assert.equal(host.reports.at(-1).stalls.length, 1)
})

test('the switch is opt-in and existing diagnostics retain their heartbeat', () => {
  for (const env of [{}, { DSH_STALL_REPORT: 'true' }]) {
    const host = boot(env)
    assert.equal(host.timers, 0)
    assert.deepEqual(host.reports, [])
  }
  assert.equal(boot({ DSH_STALL_REPORT: '1' }, { nonDesktop: true }).timers, 0)
  const host = boot({ DSH_DESKTOP_DIAGNOSTICS: '1', DSH_DESKTOP_BEAT_PARENT: '42' })
  host.sample(1000)
  host.sample(11000)
  assert.equal(host.sends, 2)
  assert.equal(host.timers, 1)
  assert.equal(host.reports.at(-1).stalls, undefined)
})
