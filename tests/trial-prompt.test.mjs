import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/trial-prompt.mjs'

test('managed prompt edits apply, fail loudly and reverse exactly', () => {
  for (const target of targets) {
    for (const quote of ["'", '"']) {
      const changes = edits(target, quote)
      const source = changes.map(change => change.from).join('\n// next anchor\n')
      const patched = applyManagedEdits(source, changes, target)
      assert.equal(applyManagedEdits(patched, changes, target), patched)
      assert.equal(applyManagedEdits(patched, changes, target, true), source)
      assert.throws(() => applyManagedEdits(source + changes[0].from, changes, target), /expected exactly 1 occurrence/)
      assert.throws(() => applyManagedEdits(source.replace(changes[0].from, ""), changes, target), /expected exactly 1 occurrence/)
      assert.throws(() => applyManagedEdits(patched + changes[0].to, changes, target), /duplicate/)
    }
  }
})

const readKey = Symbol.for('dsh-build.desktop.prompt-prefix')
const takeKey = Symbol.for('dsh-build.desktop.take-prompt-receipt')
const healthKey = Symbol.for('dsh-build.desktop.health')
const line = (seq, id, rpcId, kind = 'user') => Object.freeze({ seq, type: 'user/message', data: { id, source: { kind, rpcId } } })

function runtime() {
  let now = 0
  const counts = Object.create(null)
  const proc = { env: { DSH_PROMPT_HANDOFF: '1' }, [healthKey]: { count: key => { counts[key] = (counts[key] ?? 0) + 1 } } }
  const timers = new Set()
  const scope = {
    process: proc, performance: { now: () => now }, setImmediate,
    setTimeout(callback, delay, arg) {
      const timer = { callback, arg, due: now + delay, unref() {} }
      timers.add(timer)
      return timer
    },
    clearTimeout: timer => timers.delete(timer),
  }
  const [persist, store, api] = targets.map(target => edits(target))
  const persistence = persist[0].to.slice(0, -persist[0].from.length)
  const sessionStore = store[0].to.slice(0, -store[0].from.length)
  const indexing = api.find(edit => edit.name === 'adopt the writer-bound prefix and time cancellable slices').to
  const controller = indexing.slice(indexing.indexOf('function dshPromptCount'), indexing.indexOf('      const activeStore'))
  const helpers = runInNewContext([persistence, sessionStore, controller,
    'const SESSION_FORMAT_VERSION = 4;',
    'class JsonlSessionHandle {}',
    'class JsonlSessionPersistence {',
    '  open() {} readStoredLog() {}',
    '  [Symbol.for("dsh-build.desktop.prompt-prefix")](data) { return dshClaimPromptPrefix(this, data) }',
    '  dshPromptWriter() { return this.writer }',
    '}',
    'const dshNativeHistory = JsonlSessionPersistence.prototype;',
    '({ JsonlSessionHandle, JsonlSessionPersistence, capture: dshCapturePromptPrefix, start: dshStartPromptHandoff,',
    '  adopt: dshAdoptPromptHandoff, scan: dshSlicePromptIndex })',
  ].join('\n'), scope)
  const setClock = value => { now = value }
  const expireTimers = () => {
    for (const timer of timers) if (timer.due <= now) {
      timers.delete(timer)
      timer.callback(timer.arg)
    }
  }
  return { ...helpers, proc, scope, counts, setClock, expireTimers }
}

function restore(runtime, events, options = {}) {
  const provider = new runtime.JsonlSessionPersistence()
  const writer = new runtime.JsonlSessionHandle()
  const header = { id: options.id ?? 's', version: 4, isSeeded: options.cut !== undefined }
  const cut = options.cut ?? 0
  const source = {
    status: 'current', meta: header, revision: 'r', eventState: 'shared-frozen', events, inheritedEventCount: cut,
  }
  Object.assign(writer, {
    id: header.id, header, storage: provider, access: 'write', inheritedEventCount: cut,
    state: { cursor: events.length, primed: source },
  })
  provider.writer = writer
  runtime.capture(writer, source, 0, Infinity, [...events])
  if (options.append) {
    writer.state.primed = undefined
    writer.state.cursor++
  }
  const data = { handle: writer, header, writable: true, inheritedEventCount: cut, events: [...events] }
  const session = { data, id: header.id, firstLiveSeq: writer.state.cursor, seq: writer.state.cursor, inheritedEventCount: cut }
  const ctx = { provider, get: () => ctx.provider }
  const collector = runtime.start(ctx, data)
  return { writer, provider, ctx, data, session, collector }
}

function publish(restored, events = restored.data.events) {
  try {
    for (const event of events) restored.collector?.record(event)
    restored.collector?.publish(restored.session)
  } finally { restored.collector?.dispose() }
}

test('the writer read survives repair append and preserves inherited first-insertion semantics', () => {
  const rt = runtime()
  const events = [
    line(0, 'duplicate', 'inherited'),
    Object.freeze({ seq: 1, type: 'session/end-seed', data: { inherited: true } }),
    line(2, 'duplicate', 'new-rpc'), line(3, 'owned', 'accepted', 'retry'),
    Object.freeze({ seq: 4, type: 'agent/inbox/spliced', data: { inserted: [line(4, 'splice', 'spliced').data] } }),
  ]
  const restored = restore(rt, events, { cut: 1, append: true })
  publish(restored, [...events, Object.freeze({ seq: 5, type: 'agent/turn-ended' })])
  const commands = { promptReceipts: new WeakMap() }
  const receipt = rt.adopt(rt.proc, commands, restored.session, restored.writer, restored.provider)
  assert.equal(receipt.offset, 5)
  assert.deepEqual([...receipt.messages], ['duplicate', 'owned', 'splice'])
  assert.deepEqual([...receipt.requests], ['accepted', 'spliced'])
  assert.equal(rt.counts.receiptSeeds, 1)
  assert.equal(rt.counts.receiptHits, 1)
  assert.equal(rt.proc[takeKey](restored.session, restored.writer, restored.provider), undefined)
})

test('a forged equal row, provider switch, or writer switch forces fallback', () => {
  const rt = runtime()
  const events = [line(0, 'm', 'r')]
  const forged = restore(rt, events, { append: true })
  publish(forged, [Object.freeze({ ...events[0] })])
  assert.equal(rt.proc[takeKey], undefined)
  const switched = restore(rt, events)
  switched.ctx.provider = new rt.JsonlSessionPersistence()
  publish(switched)
  assert.equal(rt.proc[takeKey], undefined)
  const replaced = restore(rt, events)
  publish(replaced)
  const candidate = new rt.JsonlSessionHandle()
  replaced.provider.writer = candidate
  assert.equal(rt.adopt(rt.proc, { promptReceipts: new WeakMap() }, replaced.session, candidate, replaced.provider), undefined)
  assert.equal(rt.counts.promptReceiptRejected, 3)
  assert.equal(rt.counts.receiptFallbacks, 1)
})

test('idle sessions survive one minute and expire or yield space only when bounded', () => {
  const rt = runtime()
  const events = [line(0, 'm', 'r')]
  const sessions = Array.from({ length: 17 }, (_, id) => restoreAndPublish(id))
  function restoreAndPublish(id) {
    const session = restore(rt, events, { id })
    publish(session)
    return session
  }
  rt.setClock(132_000)
  const take = ({ session, writer, provider }) => rt.proc[takeKey](session, writer, provider)
  assert.equal(take(sessions[0]), undefined)
  assert.equal(take(sessions[1]).offset, 1)
  assert.equal(rt.counts.promptReceiptEvictions, 1)
  rt.setClock(600_000)
  assert.equal(take(sessions[2]), undefined)
  assert.equal(rt.counts.promptReceiptExpired, 1)
  rt.expireTimers()
  assert.equal(rt.counts.promptReceiptExpired, 15)
  assert.equal(take(sessions[3]), undefined)
})

test('default-off capture, capacity and cancellation leave the normal index usable', async () => {
  const rt = runtime()
  const events = [line(0, 'm', 'r')]
  delete rt.proc.env.DSH_PROMPT_HANDOFF
  assert.equal(restore(rt, events).collector, undefined)
  rt.proc.env.DSH_PROMPT_HANDOFF = '1'
  publish(restore(rt, [line(0, 'x'.repeat(2 * 1024 * 1024), 'r')]))
  assert.equal(rt.counts.promptReceiptOversize, 1)
  const makeIndex = () => ({
    promptReceipts: new WeakMap(),
    hasPromptRequest(session, request, end) { this.promptReceipts.set(session, { offset: end }); return false },
  })
  const session = { seq: 129 }
  const row = { indexYields: 0 }
  const ac = new AbortController()
  const commands = makeIndex()
  let ticks = 0
  rt.scope.performance.now = () => ticks += 5
  rt.scope.setImmediate = resume => { ac.abort(new Error('cancelled')); resume() }
  await assert.rejects(rt.scan(commands, session, 'r', ac.signal, () => {}, row), /cancelled/)
  assert.equal(row.indexYields, 1)
  assert.equal(commands.promptReceipts.get(session).offset, 64)
  const stable = new AbortController()
  let current = true
  rt.scope.setImmediate = resume => { current = false; resume() }
  const check = () => { if (!current) throw Error('writer switched') }
  await assert.rejects(rt.scan(commands, session, 'r', stable.signal, check, row), /writer switched/)
  assert.equal(commands.promptReceipts.get(session).offset, 128)
  rt.scope.setImmediate = setImmediate
  await rt.scan(commands, session, 'r', stable.signal, () => {}, row)
  assert.equal(commands.promptReceipts.get(session).offset, 129)
})
