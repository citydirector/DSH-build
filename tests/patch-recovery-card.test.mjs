import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { edits, patchRecovery, patchRecoveryText, verifyRecoveryBundle } from '../portable/patch-recovery-card.mjs'

const source = file => edits[file].map(step => step.from).join('\n')
for (const [file, steps] of Object.entries(edits)) {
  test(`${file}: require each anchor once and reject mixed or damaged results`, () => {
    for (const eol of ['\n', '\r\n']) {
      const raw = source(file).replaceAll('\n', eol)
      const patched = patchRecoveryText(file, raw)
      assert.notEqual(patched, raw)
      assert.equal(patchRecoveryText(file, patched), patched)
      assert.doesNotMatch(patched.replaceAll(eol, ''), /[\r\n]/)
    }
    const raw = source(file), patched = patchRecoveryText(file, raw)
    for (const { from, to } of steps) {
      for (const bad of [raw.replace(from, ''), raw + from, patched + from, patched + to, patched.replace(to, '')]) {
        assert.throws(() => patchRecoveryText(file, bad), /patch-recovery-card/)
      }
    }
  })
}

test('check all files before edits and verify the built client markers', t => {
  const root = mkdtempSync(join(tmpdir(), 'recovery-card-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'packages/experimental/session-auto-resume/src/client')
  mkdirSync(dir, { recursive: true })
  const put = (file, text) => writeFileSync(join(dir, file), text)
  const read = file => readFileSync(join(dir, file), 'utf8')
  const files = Object.keys(edits)
  for (const file of files) put(file, source(file))
  put('mount.ts', 'unsupported')
  assert.throws(() => patchRecovery(root), /patch-recovery-card/)
  assert.equal(read('RecoveryCard.tsx'), source('RecoveryCard.tsx'))
  put('mount.ts', source('mount.ts'))
  assert.equal(patchRecovery(root), files.length)
  assert.equal(patchRecovery(root), 0)
  assert.match(read('RecoveryCard.module.css'), /white-space: nowrap/)
  assert.equal(read('locales.ts').match(/'action.wait'/g).length, 8)
  const compiled = files.map(read).join('\n')
  verifyRecoveryBundle(compiled)
  assert.throws(() => verifyRecoveryBundle(compiled.replaceAll('data-recovery-wait', '')), /missing/)
  put('mount.ts', source('mount.ts'))
  assert.throws(() => patchRecovery(root), /partially patched/)
})

const load = ts => import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(ts)).toString('base64'))
const tracker = readFileSync(new URL('../portable/lib/recovery-actions.ts', import.meta.url), 'utf8')
const { createRecoveryActions } = await load(tracker + '\nexport { createRecoveryActions }')
const report = id => ({ resume: [], dismiss: [], acknowledge: [id] })
const ask = { resume: ['A'], dismiss: ['B'] }
const earlierRuns = [{ runId: 'one' }, { runId: 'two' }]
const items = ['A', 'B'].map(sessionId => ({ sessionId, status: 'awaiting-decision' }))

test('unrelated frames do not unlock Continue; closing a report never resumes a session', () => {
  const x = createRecoveryActions()
  const first = x.start('ask', ask)
  assert.equal(x.start('ask', ask), undefined)
  const close = x.start('report:one', report('one'))
  assert.deepEqual(close.decision.resume, [])
  assert.ok(x.start('progress', { resume: [], dismiss: ['C'] }))
  assert.equal(x.reconcile({ items: [...items, { sessionId: 'C', status: 'failed' }], earlierRuns }), false)
  x.reconcile({ items, earlierRuns: earlierRuns.slice(1) })
  assert.deepEqual([...x.snapshot().waiting], ['ask'])
  assert.equal(x.fail(close), false)
  x.reconcile({ items: [{ sessionId: 'A', status: 'queued' }], earlierRuns })
  assert.equal(x.snapshot().waiting.size, 0)
  assert.equal(x.fail(first), false)
})

test('failed close restores only that report and a late failure cannot cancel the retry', () => {
  const x = createRecoveryActions()
  const one = x.start('report:one', report('one'))
  x.start('report:two', report('two'))
  assert.equal(x.fail(one), true)
  assert.deepEqual([...x.snapshot().failed], ['report:one'])
  assert.deepEqual([...x.snapshot().waiting], ['report:two'])
  assert.ok(x.start('report:one', report('one')))
  assert.equal(x.fail(one), false)
  assert.equal(x.snapshot().failed.size, 0)
})

test('accepted decisions share one read-only refresh; a current frame or disposal cancels it', async () => {
  const step = name => edits['mount.ts'].find(e => e.name === name).to
  const { setup } = await load(`export function setup(stream, decide, setTimeout, clearTimeout) {
    const RETRY_BASE_MS = 1000, timer = undefined, card = () => {}, view = { set() {} }
    ${step('refresh owner')}
    return { frame(frame) { ${step('track latest view')} },
      async send(decision) { const result = await decide(decision)
        ${step('read-only refresh')} },
      stop() { stopped = true
        ${step('cancel pending refresh')} } }
  }`)
  let callback, restarts = 0, calls = 0
  const s = setup({ restart() { restarts++ } }, () => ({ ok: ++calls !== 4 }),
    fn => { assert.equal(callback, undefined); callback = fn; return fn }, fn => { if (fn === callback) callback = undefined })
  const tick = () => { const fn = callback; callback = undefined; fn() }
  s.frame({ value: { items, earlierRuns } })
  await s.send(report('one'))
  await s.send(ask)
  s.frame({ value: { items, earlierRuns: [] } })
  tick()
  assert.equal(restarts, 1)
  assert.equal(calls, 2)
  await s.send(ask)
  s.frame({ value: { items: [], earlierRuns: [] } })
  tick()
  assert.equal(restarts, 1)
  await s.send(ask)
  assert.equal(callback, undefined)
  await s.send(report('two'))
  s.stop()
  assert.equal(callback, undefined)
  assert.equal(calls, 5)
})

function manualTimers() {
  let next = 1
  const pending = new Map()
  return {
    schedule(callback, ms) { const id = next++; pending.set(id, { callback, ms }); return id },
    cancel(id) { pending.delete(id) },
    get size() { return pending.size },
    delays() { return [...pending.values()].map(entry => entry.ms) },
    ids() { return [...pending.keys()] },
    fire(id) { const entry = pending.get(id); assert.ok(entry, 'timer must be armed'); pending.delete(id); entry.callback() },
  }
}

test('an accepted call gets one bounded window; unrelated frames and duplicate receipts keep it', () => {
  const timers = manualTimers()
  let expired = 0
  const x = createRecoveryActions(timers.schedule, timers.cancel)
  const first = x.start('ask', ask)
  assert.equal(timers.size, 0)
  assert.equal(x.accepted(first, () => { expired++ }), true)
  assert.deepEqual(timers.delays(), [30_000])
  assert.equal(x.accepted(first, () => { expired++ }), false)
  assert.equal(timers.size, 1)
  assert.equal(x.reconcile({ items: [...items, { sessionId: 'C', status: 'failed' }], earlierRuns: earlierRuns.slice(1) }), false)
  assert.deepEqual([...x.snapshot().waiting], ['ask'])
  assert.equal(x.start('ask', ask), undefined)
  assert.deepEqual(timers.delays(), [30_000])
  timers.fire(timers.ids()[0])
  assert.equal(expired, 1)
  assert.equal(timers.size, 0)
  assert.deepEqual([...x.snapshot().waiting], [])
  assert.deepEqual([...x.snapshot().failed], ['ask'])
  const retry = x.start('ask', ask)
  assert.ok(retry)
  assert.equal(x.fail(first), false)
  assert.equal(x.accepted(first, () => { expired++ }), false)
  assert.equal(timers.size, 0)
  assert.deepEqual([...x.snapshot().waiting], ['ask'])
  assert.equal(x.snapshot().failed.size, 0)
})

test('each scope has its own timer; confirmation, failure, and disposal clear it', () => {
  const timers = manualTimers()
  let expired = 0
  const x = createRecoveryActions(timers.schedule, timers.cancel)
  const askAction = x.start('ask', ask)
  const progressAction = x.start('progress', { resume: [], dismiss: ['C'] })
  const reportAction = x.start('report:one', report('one'))
  for (const action of [askAction, progressAction, reportAction]) assert.equal(x.accepted(action, () => { expired++ }), true)
  assert.equal(timers.size, 3)
  assert.equal(x.reconcile({ items, earlierRuns }), true)
  assert.deepEqual([...x.snapshot().waiting].sort(), ['ask', 'report:one'])
  assert.equal(timers.size, 2)
  assert.equal(x.fail(reportAction), true)
  assert.equal(timers.size, 1)
  assert.deepEqual([...x.snapshot().failed], ['report:one'])
  assert.deepEqual([...x.snapshot().waiting], ['ask'])
  timers.fire(timers.ids()[0])
  assert.equal(expired, 1)
  assert.deepEqual([...x.snapshot().failed].sort(), ['ask', 'report:one'])
  assert.equal(x.snapshot().waiting.size, 0)
  const y = createRecoveryActions(timers.schedule, timers.cancel)
  const reportAgain = y.start('report:one', report('one'))
  assert.equal(y.accepted(reportAgain, () => { expired++ }), true)
  assert.equal(timers.size, 1)
  assert.equal(y.reconcile({ items: [], earlierRuns: earlierRuns.slice(1) }), true)
  assert.equal(y.snapshot().failed.size, 0)
  assert.equal(timers.size, 0)
  assert.equal(expired, 1)
})

test('disposal clears pending timers and refuses new ones until reattached', () => {
  const timers = manualTimers()
  let expired = 0
  const x = createRecoveryActions(timers.schedule, timers.cancel)
  const action = x.start('ask', ask)
  assert.equal(x.accepted(action, () => { expired++ }), true)
  assert.equal(timers.size, 1)
  x.dispose()
  assert.equal(timers.size, 0)
  assert.equal(x.accepted(action, () => { expired++ }), false)
  assert.equal(timers.size, 0)
  assert.equal(expired, 0)
  x.attach()
  assert.equal(x.accepted(action, () => { expired++ }), true)
  assert.equal(timers.size, 1)
})

test('losing the view fails unconfirmed actions; reconnect keeps failure until rows change', () => {
  const timers = manualTimers()
  let expired = 0
  const x = createRecoveryActions(timers.schedule, timers.cancel)
  const askAction = x.start('ask', ask)
  const progressAction = x.start('progress', { resume: [], dismiss: ['C'] })
  const reportAction = x.start('report:one', report('one'))
  assert.equal(x.accepted(askAction, () => { expired++ }), true)
  assert.equal(x.accepted(reportAction, () => { expired++ }), true)
  assert.equal(timers.size, 2)
  assert.equal(x.suspend(), true)
  assert.equal(timers.size, 0)
  assert.equal(x.suspend(), false)
  assert.equal(expired, 0)
  assert.deepEqual([...x.snapshot().waiting], [])
  assert.deepEqual([...x.snapshot().failed].sort(), ['ask', 'progress', 'report:one'])
  assert.equal(x.accepted(progressAction, () => { expired++ }), false)
  assert.equal(x.accepted(askAction, () => { expired++ }), false)
  assert.equal(timers.size, 0)
  assert.equal(x.reconcile({ items, earlierRuns }), true)
  assert.deepEqual([...x.snapshot().failed].sort(), ['ask', 'report:one'])
  assert.deepEqual([...x.snapshot().waiting], [])
  const retried = x.start('ask', ask)
  assert.ok(retried)
  assert.equal(x.accepted(retried, () => { expired++ }), true)
  assert.equal(timers.size, 1)
  assert.equal(x.reconcile({ items: [...items, { sessionId: 'C', status: 'failed' }], earlierRuns: earlierRuns.slice(1) }), true)
  assert.deepEqual([...x.snapshot().waiting], ['ask'])
  assert.equal(x.snapshot().failed.size, 0)
  assert.equal(timers.size, 1)
  assert.equal(x.accepted(askAction, () => { expired++ }), false)
  assert.equal(x.fail(askAction), false)
  assert.deepEqual([...x.snapshot().waiting], ['ask'])
  assert.equal(timers.size, 1)
  const late = manualTimers()
  const y = createRecoveryActions(late.schedule, late.cancel)
  const resumed = y.start('ask', ask)
  assert.equal(y.accepted(resumed, () => { expired++ }), true)
  assert.equal(y.suspend(), true)
  assert.equal(late.size, 0)
  assert.deepEqual([...y.snapshot().failed], ['ask'])
  assert.equal(y.reconcile({ items: [{ sessionId: 'A', status: 'queued' }], earlierRuns }), true)
  assert.equal(y.snapshot().failed.size, 0)
  assert.equal(y.snapshot().waiting.size, 0)
  assert.equal(expired, 0)
})
