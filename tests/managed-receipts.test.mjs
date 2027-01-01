import assert from 'node:assert/strict'
import { closeSync, openSync, readSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { parseAsarHeader } from '../portable/asar-format.mjs'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/managed-receipts.mjs'
import { dshPrompt } from '../portable/patch-desktop-prompt.mjs'

const countKey = Symbol.for('dsh-build.desktop.health')
const sourceKey = Symbol.for('dsh-build.desktop.receipt-source')
const takeKey = Symbol.for('dsh-build.desktop.take-receipt')
const originalKey = Symbol.for('cordis.original')
const asarPath = process.env.DSH_MANAGED48_ASAR

function readBaseline(path) {
  const fd = openSync(path, 'r')
  try {
    const read = (size, offset) => {
      const bytes = Buffer.alloc(size)
      assert.equal(readSync(fd, bytes, 0, size, offset), size)
      return bytes
    }
    const prefix = read(8, 0)
    const { header, dataOffset } = parseAsarHeader(prefix, read(prefix.readUInt32LE(4), 8))
    const packages = header.files.dsh.files.node_modules.files['@deepseek-ai'].files
    return new Map(targets.map(target => {
      const entry = packages[`dsh-${target}`].files.lib.files['index.js']
      return [target, read(entry.size, dataOffset + Number(entry.offset)).toString('utf8')]
    }))
  } finally { closeSync(fd) }
}

function section(source, start, end) {
  const first = source.indexOf(start)
  const last = source.indexOf(end, first + start.length)
  assert.ok(first >= 0 && last > first, start)
  return source.slice(first, last)
}

for (const q of ['"', "'"]) {
  for (const target of targets) test(`${target} exact edits (${q})`, () => {
    const table = edits(target, q)
    const source = table.map(entry => entry.from).join('\n\n')
    const patched = applyManagedEdits(source, table, target)
    assert.equal(applyManagedEdits(patched, table, target), patched)
    assert.equal(applyManagedEdits(patched, table, target, true), source)
    assert.throws(() => applyManagedEdits(source.replace(table[0].from, ''), table, target))
    assert.throws(() => applyManagedEdits(`${source}\n${table[0].from}`, table, target))
    if (table.length > 1) {
      assert.throws(() => applyManagedEdits(source.replace(table[0].from, table[0].to), table, target))
    }
  })
}

const fixtureLookup = [
  'hasPromptRequest(session, requestId, end = session.seq) {',
  '  let receipts = this.promptReceipts.get(session);',
  '  if (!receipts) {',
  '    receipts = { offset: 0, messages: new Set(), requests: new Set() };',
  '    this.promptReceipts.set(session, receipts);',
  '  }',
  '  if (receipts.offset < end) {',
  '    for (const event of session.snapshotEvents(receipts.offset, end)) {',
  '      if (event.type !== "agent/inbox/spliced" && event.type !== "user/message") continue;',
  '      const messages = event.type === "agent/inbox/spliced" ? event.data.inserted : [event.data];',
  '      for (const message of messages) {',
  '        if (receipts.messages.has(message.id)) continue;',
  '        receipts.messages.add(message.id);',
  '        if (event.seq < session.inheritedEventCount) continue;',
  '        const source = message.source;',
  '        if ((source.kind === "user" || source.kind === "retry") && "rpcId" in source) receipts.requests.add(source.rpcId);',
  '      }',
  '    }',
  '    receipts.offset = end;',
  '  }',
  '  return receipts.requests.has(requestId);',
  '}'
].join('\n')

function buildRuntime(baseline) {
  const [jsonl, store, controller] = targets
  const prefix = ['class JsonlSessionHandle {', '  get inheritedEventCount() { return this.state.inheritedEventCount }',
    '}', 'class JsonlSessionPersistence { open() {} readStoredLog() {}', edits(jsonl)[0].from, '}',
    'const dshNativeHistory = JsonlSessionPersistence.prototype;', 'const SESSION_FORMAT_VERSION = 4;'].join('\n')
  const [helper, replay, step, publish] = edits(store).map(entry => entry.from)
  const storeFixture = [replay, '\tfor (const [index, event] of events.entries()) {', '\t\tyield;', step, '\t}', '}',
    'async function dshDrive(steps, verify) { for (const _ of steps) verify() }', helper,
    '  const owner = ctx.sessions;', '  const prepare = () => owner.prepare(data);', '  const events = data.snapshotEvents();',
    '  const log = []; const surface = {}; const verify = check;', publish, '}',
    'function replaySurfaceEvent(event) { if (event.reject) throw new Error("invalid replay") }'].join('\n')
  const patch = (target, source) => applyManagedEdits(source, edits(target), target)
  let jsonlCode, storeCode, promptCode, lookup
  if (baseline) {
    const sources = new Map(targets.map(target => [target, patch(target, baseline.get(target))]))
    const backend = section(sources.get(jsonl), '\tdshPromptWriter(id) {', 'async list(options) {')
    jsonlCode = prefix.replace(edits(jsonl)[0].from, backend) + '\n'
    storeCode = section(sources.get(store), 'function replaySurfaceEvent(', 'function validateSessionLog(')
    promptCode = section(sources.get(controller), 'async function dshPrompt(', '})(this, request, source, signal, process,') + '}'
    lookup = section(sources.get(controller), 'hasPromptRequest(session, requestId, end = session.seq) {', 'async requireModel(')
  } else {
    jsonlCode = patch(jsonl, prefix)
    storeCode = patch(store, storeFixture)
    promptCode = patch(controller, String(dshPrompt))
    lookup = fixtureLookup
  }
  const counts = {}
  const proc = { env: { DSH_HISTORY_RECEIPTS: '1' }, uptime: () => 1, [countKey]: {
    count(name, delta) { counts[name] = (counts[name] ?? 0) + delta },
  } }
  const timers = new Set()
  const sandbox = vm.createContext({
    process: proc, performance, setImmediate,
    setTimeout(callback, delay, ...args) {
      const timer = { delay, expire: () => callback(...args), unref() {} }
      timers.add(timer)
      return timer
    },
    clearTimeout(timer) { timers.delete(timer) },
    SessionLogOffset: n => n,
    SurfaceManager: class {
      constructor(_log, _offset, projections) { this.projections = projections }
      validateNext(event) { if (event.reject) throw new Error('invalid replay') }
    },
    validateSessionLog() {},
  })
  const seam = baseline ? [
    'class SessionStore {', '  store = new Map(); projections = [];',
    '  prepare(data) { return makeSession(data) }', '}',
    'dshNativePrepare = SessionStore.prototype.prepare;',
    'const mark = data => dshWriters.add(data);',
  ].join('\n') : [
    'class SessionStore { prepare(data) { return makeSession(data) } }', 'const mark = () => {};',
    'const dshPrepared = new WeakMap();',
  ].join('\n')
  const api = vm.runInContext([jsonlCode, storeCode, seam, promptCode,
    'const makeSession = data => ({ data, id: data.header.id, inheritedEventCount: data.inheritedEventCount,',
    '  firstLiveSeq: data.snapshotEvents().length });',
    `({ JsonlSessionPersistence, JsonlSessionHandle, SessionStore, mark, dshResume, dshPrompt, ${lookup} })`,
  ].join('\n'), sandbox)
  return { ...api, proc, counts, timers }
}

function history() {
  const message = (id, rpcId, kind = 'user') => ({ id, source: { kind, rpcId } })
  const user = (seq, ...args) => ({ seq, type: 'user/message', data: message(...args) })
  const marker = { seq: 2, type: 'session/end-seed', data: { inherited: true } }
  const rows = [
    user(0, 'inherited', 'parent-rpc'), user(1, 'parent2', 'parent2-rpc'), marker,
    user(3, 'inherited', 'duplicated-parent-rpc'), user(4, 'normal', 'first-rpc'),
    { seq: 5, type: 'agent/inbox/spliced', data: { inserted: [message('normal', 'duplicated-rpc'),
      message('inserted', 'retry-rpc', 'retry'), message('agent-note', 'internal-rpc', 'agent')] } },
  ]
  while (rows.length < 600) rows.push({ seq: rows.length, type: 'plugin/ignored' })
  return { rows, user }
}

function fixture(runtime, { rows = history().rows, cut = 2, seeded = true, clean = true } = {}) {
  const { JsonlSessionPersistence, JsonlSessionHandle, SessionStore } = runtime
  const id = 'restored'
  const header = { id, version: 4, isSeeded: seeded }
  const storage = new JsonlSessionPersistence()
  const storageProxy = Object.assign(Object.create(storage), { [originalKey]: storage })
  const writer = Object.assign(new JsonlSessionHandle(), { id, header, storage: storageProxy, access: 'write', state: {
    cursor: rows.length, inheritedEventCount: cut, primed: {
      status: 'current', revision: 'validated', meta: header, eventState: 'shared-frozen', events: rows,
      inheritedEventCount: cut, tornTruncateTo: clean ? undefined : 123, recoveredTail: [],
    },
  } })
  const agents = new Map()
  const store = new SessionStore()
  const storageBox = { current: storage }
  let flushed = 0
  storage.tracker = { writers: new Map([[id, writer]]), settleWriter: async () => { flushed++ } }
  const ctx = { agents, sessions: Object.assign(store, { [originalKey]: store }), get(name) { return name === 'sessionPersistence' && storageBox.current } }
  const data = { header, inheritedEventCount: cut, snapshotEvents: () => rows, writable: true, handle: writer }
  const scans = []
  const commands = { ctx, promptReceipts: new WeakMap(), hasPromptRequest: runtime.hasPromptRequest,
    resolveAgent: async () => agents.get(id),
    async dshAdmitPrompt(request, source, agent, signal, check) {
      if (this.hasPromptRequest(agent.session, request.requestId)) return { accepted: true }
      signal.throwIfAborted()
      check()
      rows.push(history().user(rows.length, `new-${rows.length}`, request.requestId))
      writer.state.cursor = rows.length
      return { accepted: true }
    },
  }
  return { ctx, data, storage, writer, storageBox, scans, commands, flushed: () => flushed,
    async restore(check = () => {}) {
      runtime.mark(data)
      const session = await runtime.dshResume(ctx, data, check)
      Object.defineProperty(session, 'seq', { get: () => rows.length })
      session.snapshotEvents = (a, b) => { scans.push([a, b]); return rows.slice(a, b) }
      agents.set(id, { id, session })
      return session
    },
    prompt(requestId, signal = new AbortController().signal) {
      return runtime.dshPrompt(commands, { sessionId: id, requestId, content: [{}] }, {}, signal, runtime.proc,
        () => new Error('Message storage unconfirmed'))
    },
  }
}

async function verifyHappyPath(baseline, t) {
  const rt = buildRuntime(baseline)
  const f = fixture(rt)
  const session = await f.restore()
  assert.deepEqual(rt.counts, { receiptSeeds: 1 })
  assert.equal(f.scans.length, 0)
  // Emulate live appends and the writer dropping its primed recovery source.
  f.writer.state.primed = undefined
  f.data.snapshotEvents().push(history().user(600, 'late', 'late-rpc'))
  f.writer.state.cursor++
  await f.prompt('retry-rpc')
  assert.equal(f.data.snapshotEvents().length, 601, 'a recovered retry is already accepted')
  assert.deepEqual(f.scans, [[600, 601]])
  assert.equal(f.commands.hasPromptRequest(session, 'late-rpc'), true)
  assert.equal(f.commands.hasPromptRequest(session, 'first-rpc'), true)
  for (const id of ['parent-rpc', 'duplicated-parent-rpc', 'duplicated-rpc', 'internal-rpc']) {
    assert.equal(f.commands.hasPromptRequest(session, id), false, id)
  }
  await f.prompt('fresh-rpc')
  assert.equal(f.data.snapshotEvents().length, 602)
  assert.equal(f.flushed(), 2)
  assert.deepEqual(f.scans, [[600, 601], [601, 602]])
  assert.deepEqual(rt.counts, { receiptSeeds: 1, receiptHits: 1 })
  assert.equal(rt.timers.size, 0)
  t.diagnostic(`counts=${JSON.stringify(rt.counts)} scan=${JSON.stringify(f.scans)}`)
}

test('restored fork receipts transfer once and scan only the appended suffix', t => verifyHappyPath(undefined, t))

test('disabled, expired, foreign writer and torn recovery use the original scan', async () => {
  for (const mode of ['disabled', 'expired', 'foreign', 'torn', 'custom']) {
    const rt = buildRuntime()
    if (mode === 'disabled') rt.proc.env.DSH_HISTORY_RECEIPTS = 'true'
    const f = fixture(rt, { clean: mode !== 'torn' })
    if (mode === 'custom') f.storageBox.current = {}
    await f.restore()
    if (mode === 'expired') [...rt.timers].forEach(timer => timer.expire())
    if (mode === 'foreign') f.storage.tracker.writers.set(f.data.header.id, { ...f.writer })
    await f.prompt('retry-rpc')
    assert.deepEqual(f.scans, [[0, 256], [256, 512], [512, 600]], mode)
    assert.equal(f.data.snapshotEvents().length, 600, mode)
    assert.equal(rt.counts.receiptHits, undefined, mode)
    assert.equal(rt.counts.receiptFallbacks, mode === 'disabled' ? undefined : 1, mode)
  }
})

test('failed, cancelled, over-budget and inconsistent restore candidates are discarded', async () => {
  const rt = buildRuntime()
  await assert.rejects(fixture(rt).restore(() => { throw new Error('cancelled restore') }), /cancelled restore/)
  const corrupt = history().rows
  corrupt[20] = { ...corrupt[20], reject: true }
  await assert.rejects(fixture(rt, { rows: corrupt }).restore(), /invalid replay/)
  const { rows, user } = history()
  rows[4] = user(4, 'x'.repeat(1024 * 1024), 'oversize')
  await fixture(rt, { rows }).restore()
  await fixture(rt, { cut: 3 }).restore()
  assert.deepEqual(rt.counts, {})
  assert.equal(rt.proc[takeKey], undefined)
  assert.equal(rt.timers.size, 0)
  await fixture(rt).restore()
  assert.deepEqual(rt.counts, { receiptSeeds: 1 })
})

test('health hook failures do not change admission or cancellation', async () => {
  const rt = buildRuntime()
  rt.proc[countKey].count = () => { throw new Error('metric unavailable') }
  const f = fixture(rt)
  await f.restore()
  await assert.rejects(f.prompt('retry-rpc', AbortSignal.abort(new Error('cancelled send'))), /cancelled send/)
  assert.equal(f.flushed(), 0)
  await f.prompt('retry-rpc')
  assert.equal(f.flushed(), 1)
  assert.deepEqual(f.scans, [])
})

test('managed48 archive anchors and restored send path', { skip: !asarPath }, async t => {
  const baseline = readBaseline(asarPath)
  for (const [target, source] of baseline) {
    const table = edits(target)
    const patched = applyManagedEdits(source, table, target)
    assert.equal(applyManagedEdits(patched, table, target), patched)
    assert.equal(applyManagedEdits(patched, table, target, true), source)
  }
  await verifyHappyPath(baseline, t)
})
