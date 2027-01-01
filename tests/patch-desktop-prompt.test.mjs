import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dshPrompt, patchPrompt, promptEdits, verifyPrompt } from '../portable/patch-desktop-prompt.mjs'

test('prompt patches reject partial, absent and duplicate anchors before assembly', () => {
  for (const kind of ['controller', 'jsonl']) {
    const edits = promptEdits(kind)
    const raw = edits.map(e => e.from).join('\n').replaceAll('\n', '\r\n')
    const result = patchPrompt(raw, kind)
    verifyPrompt(result, kind)
    assert.equal(result, patchPrompt(result, kind))
    assert.throws(() => verifyPrompt(raw, kind))
    for (const edit of edits) {
      const src = edit.from.replaceAll('\n', '\r\n')
      assert.throws(() => patchPrompt(raw.replace(src, ''), kind))
      assert.throws(() => patchPrompt(raw + src, kind))
      assert.throws(() => verifyPrompt(result + src, kind))
    }
  }
  const script = f => readFileSync(new URL('../portable/' + f, import.meta.url), 'utf8')
  assert.match(script('build-desktop.mjs'), /patch-desktop-prompt[.]mjs[\s\S]*refresh-client-record/)
  assert.equal(script('verify-desktop.mjs').match(/verifyPrompt[(]readBase[(]/g)?.length, 2)
})

function trial(count = 0) {
  const spans = [], rows = [], log = [], abort = new AbortController()
  let cursor = 0, writes = 0
  const session = { id: 's', get seq() { return count + log.length } }
  const agent = { id: session.id, session }
  const writer = { state: { cursor: count } }
  const store = { dshPromptWriter: () => writer, tracker: { async settleWriter() { writes++; writer.state.cursor = session.seq } } }
  const proc = { uptime: () => 2.1, [Symbol.for('dsh-build.desktop.health')]: { prompt: r => rows.push(r) } }
  const commands = {
    ctx: { get: () => store, agents: new Map([[session.id, agent]]) },
    resolveAgent: async () => agent, promptReceipts: new WeakMap(),
    hasPromptRequest(key, id, to = key.seq) {
      spans.push(to - cursor)
      cursor = to
      this.promptReceipts.set(key, { offset: to })
      return log.includes(id)
    },
    async dshAdmitPrompt(request, source, target, signal, check) {
      check()
      if (!log.includes(request.requestId)) log.push(request.requestId)
      return { accepted: true }
    },
  }
  const send = () => dshPrompt(commands, { sessionId: session.id, requestId: 'hidden' }, {}, abort.signal, proc, () => Error('unconfirmed'))
  return { commands, rows, log, spans, abort, store, writer, send, writes: () => writes }
}

test('receipt scan yields, shares progress, checks cancellation and never admits stale writers', async () => {
  const t = trial(46545)
  let yielded = false
  setImmediate(() => { yielded = true })
  await Promise.all([t.send(), t.send()])
  assert(yielded)
  assert.equal(t.log.length, 1)
  assert(Math.max(...t.spans) <= 256)
  assert.equal(t.spans.reduce((a, b) => a + b, 0), 46546)
  assert.equal(t.writer.state.cursor, 46546)
  assert(t.rows.every(r => r.outcome === 'stored'))
  assert(!JSON.stringify(t.rows).includes('hidden'))
  const cancelled = trial(1000)
  setImmediate(() => cancelled.abort.abort())
  await assert.rejects(cancelled.send(), { name: 'AbortError' })
  assert.equal(cancelled.log.length, 0)
  assert.equal(cancelled.writes(), 0)
  for (const broken of [t => { t.commands.ctx.get = () => undefined }, t => { t.commands.ctx.agents.clear() }, t => { t.store.dshPromptWriter = () => undefined }]) {
    const lost = trial()
    broken(lost)
    await assert.rejects(lost.send(), /unconfirmed/)
    assert.equal(lost.log.length, 0)
  }
})

test('a write failure, stale handle or lagging cursor cannot acknowledge a message', async () => {
  for (const fail of [
    () => { throw Error('disk full') },
    () => {},
    t => { t.writer.state.cursor = 1; t.store.dshPromptWriter = () => ({ state: { cursor: 1 } }) },
  ]) {
    const t = trial()
    const flush = t.store.tracker.settleWriter
    t.store.tracker.settleWriter = () => fail(t)
    await assert.rejects(t.send(), /unconfirmed/)
    assert.equal(t.rows[0].outcome, 'unconfirmed')
    t.store.dshPromptWriter = () => t.writer
    t.store.tracker.settleWriter = flush
    assert((await t.send()).accepted)
    assert.equal(t.log.length, 1)
    assert.equal(t.writes(), 1)
  }
})

test('a 15 s writer deadline reports uncertainty and a late flush can be retried', async ctx => {
  const t = trial()
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  const commit = t.store.tracker.settleWriter
  t.store.tracker.settleWriter = async () => { started.resolve(); await gate.promise; await commit() }
  const pending = assert.rejects(t.send(), /unconfirmed/)
  await started.promise
  ctx.mock.timers.tick(14999)
  await Promise.resolve()
  assert.equal(t.rows.length, 0)
  ctx.mock.timers.tick(1)
  await pending
  assert.equal(t.rows[0].outcome, 'unconfirmed')
  gate.resolve()
  await Promise.resolve()
  assert.equal(t.writer.state.cursor, 1)
  assert((await t.send()).accepted)
  assert.equal(t.log.length, 1)
})

test('a change of writer during async admission stops the enqueue and custom storage stays native', async () => {
  const t = trial()
  const admit = t.commands.dshAdmitPrompt
  t.commands.dshAdmitPrompt = async (...args) => {
    await Promise.resolve()
    t.store.dshPromptWriter = () => ({ state: { cursor: 0 } })
    return admit(...args)
  }
  await assert.rejects(t.send(), /unconfirmed/)
  assert.equal(t.log.length, 0)
  assert.equal(t.writes(), 0)
  const provider = trial()
  delete provider.store.dshPromptWriter
  assert((await provider.send()).accepted)
  assert.equal(provider.rows[0].outcome, 'native')
  assert.equal(provider.writes(), 0)
})
