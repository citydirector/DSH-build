import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { patchPersistence, verifyPersistence, dshDesktopPersistence } from '../portable/patch-desktop-persistence.mjs'

const fixture = [
  'var PersistedSessionData = class {',
  '\tconstructor(log, service, options = {}) { this.log = log; this.service = service; this.handle = options.handle; this.storedCount = options.storedCount ?? 0; }',
  '};',
  'class SessionDataService { constructor(ctx) { this.ctx = ctx; } }',
  'var PersistedSessionDataService = class extends SessionDataService {',
  '\tasync createData(header, options) {',
  '\t\tconst { seed, inheritedEventCount, parentSource, signal } = options;',
  '\t\tconst log = checkSessionLog(header.id, header, seed, inheritedEventCount, "snapshot");',
  '\t\tif (parentSource !== void 0) {',
  '\t\t\tappendInheritedSeedMarker(log);',
  '\t\t\tvalidateSessionLog(log.header, log.events, log.inheritedEventCount, "shared-frozen", this.ctx.get("sessions")?.messageProjections);',
  '\t\t}',
  '\t\tconst persistence = this.ctx.get("sessionPersistence");',
  '\t\tif (persistence === void 0) return new PersistedSessionData(log, this);',
  '\t\tconst handle = await persistence.create(log.header, {',
  '\t\t\tinheritedEventCount: log.inheritedEventCount,',
  '\t\t\t...parentSource === void 0 ? {} : { parentSource: {',
  '\t\t\t\t...parentSource,',
  '\t\t\t\tcontinuation: log.events.slice(parentSource.endSeq)',
  '\t\t\t} },',
  '\t\t\t...signal === void 0 ? {} : { signal }',
  '\t\t});',
  '\t\treturn new PersistedSessionData(log, this, {',
  '\t\t\thandle,',
  '\t\t\tstoredCount: parentSource === void 0 ? 0 : log.events.length',
  '\t\t});',
  '\t}',
  '\topenHandle(id, access, signal) {',
  '\t\tconst persistence = this.ctx.get("sessionPersistence");',
  '\t\tif (persistence === void 0) return Promise.reject(new Error("sessionPersistence unavailable"));',
  '\t\treturn persistence.open(id, access, signal === void 0 ? {} : { signal });',
  '\t}',
  '\tasync openWrite(id, signal) {',
  '\t\tconst handle = await this.openHandle(id, "write", signal);',
  '\t\ttry {',
  '\t\t\tsignal?.throwIfAborted();',
  '\t\t\tconst read = await handle.read(0, void 0, signal === void 0 ? {} : { signal });',
  '\t\t\tconst closers = [{ seq: 99 }];',
  '\t\t\tif (closers.length > 0) await handle.append(closers);',
  '\t\t\tconst dshManaged = false;',
  '\t\t\tconst log = { header: handle.header, events: read.events };',
  '\t\t\tconst data = new PersistedSessionData(log, this, { handle, storedCount: log.events.length });',
  '\t\t\tif (dshManaged) validateSessionLog.dshWriters.add(data);',
  '\t\t\treturn data;',
  '\t\t} catch (error) {',
  '\t\t\ttry {',
  '\t\t\t\tawait handle.close();',
  '\t\t\t} catch (closeError) {',
  '\t\t\t\tthis.ctx.logger.warn("Failed to close Session " + id + ": " + String(closeError));',
  '\t\t\t}',
  '\t\t\tthrow error;',
  '\t\t}',
  '\t}',
  '};',
  'var CustomSessionDataService = class {',
  '\tasync createData() { return { custom: true }; }',
  '};',
].join('\n')

const patched = patchPersistence(fixture)

function makeProc(env = {}) {
  const calls = []
  const proc = {
    versions: { electron: '39.0.0' },
    connected: true,
    env: { DSH_HOME: 'D:/fake-home', ...env },
    argv: ['electron.exe', 'D:\\app\\dsh-desktop-host\\lib\\index.js'],
    [Symbol.for('dsh-build.desktop.health')]: { writer(...args) { calls.push(args) } },
  }
  return { proc, calls, states: () => calls.map(args => args[0]) }
}
function makeHandle(overrides = {}) {
  const calls = { read: 0, close: 0, append: 0 }
  return {
    header: { id: 's1' },
    calls,
    read: async () => { calls.read++; return { events: [] } },
    append: async () => { calls.append++ },
    close: async () => { calls.close++ },
    ...overrides,
  }
}
function makeService(overrides = {}) {
  return { identity: Symbol('persistence'), create: async () => makeHandle(), open: async () => makeHandle(), ...overrides }
}
function makeCtx(state) {
  return { logger: { warn() {} }, get(name) { return name === 'sessionPersistence' ? state.persistence : undefined } }
}
function load(source, proc) {
  const sandbox = {
    process: proc,
    checkSessionLog: (id, header, seed, inherited) => ({ header, events: [...(seed ?? [])], inheritedEventCount: inherited ?? 0 }),
    appendInheritedSeedMarker() {},
    validateSessionLog: Object.assign(() => {}, { dshWriters: new Set() }),
  }
  vm.createContext(sandbox)
  return vm.runInContext(source + '\n;({ PersistedSessionDataService, CustomSessionDataService })', sandbox)
}
function setup(env, state = {}) {
  const host = makeProc(env)
  const { PersistedSessionDataService, CustomSessionDataService } = load(patched, host.proc)
  return { ...host, state, svc: new PersistedSessionDataService(makeCtx(state)), CustomSessionDataService }
}
const createArgs = [{ id: 's1' }, { seed: [], inheritedEventCount: 0 }]

test('patch: idempotent, verifies, and fails loudly on missing or duplicated anchors', () => {
  assert.notEqual(patched, fixture)
  assert.equal(patchPersistence(patched), patched)
  verifyPersistence(patched)
  assert.throws(() => verifyPersistence(fixture), /missing desktop persistence patch/)
  const crlf = fixture.replaceAll('\n', '\r\n')
  const out = patchPersistence(crlf)
  assert.equal(patchPersistence(out), out)
  verifyPersistence(out)
  const single = fixture.replaceAll('"', "'")
  const singleOut = patchPersistence(single)
  assert.equal(patchPersistence(singleOut), singleOut)
  verifyPersistence(singleOut)
  const createStart = '\t\tconst persistence = this.ctx.get("sessionPersistence");\n\t\tif (persistence === void 0) return new PersistedSessionData(log, this);'
  assert.throws(() => patchPersistence(fixture.replace(createStart, createStart + '\n' + createStart)), /exactly 1 occurrence/)
  assert.throws(() => patchPersistence(fixture.replace('const handle = await persistence.create(log.header, {', 'const handle = await other.create(log.header, {')), /exactly 1 occurrence/)
  assert.throws(() => patchPersistence(fixture.replace('\t\t\tthrow error;\n\t\t}\n\t}', '\t\t\treturn error;\n\t\t}\n\t}')), /exactly 1 occurrence/)
})

test('non-desktop hosts keep the in-memory fallback untouched', async () => {
  for (const mutate of [
    p => { delete p.versions.electron },
    p => { p.connected = false },
    p => { p.argv[1] = 'D:\\app\\other-host\\lib\\index.js' },
    p => { delete p.env.DSH_HOME },
  ]) {
    const host = makeProc()
    mutate(host.proc)
    const { PersistedSessionDataService } = load(patched, host.proc)
    const state = {}
    const data = await new PersistedSessionDataService(makeCtx(state)).createData(...createArgs)
    assert.equal(data.handle, undefined)
    assert.deepEqual(host.states(), [])
  }
})

test('desktop requires sessionPersistence for create and resume', async () => {
  const c = setup({})
  await assert.rejects(c.svc.createData(...createArgs), /Desktop session persistence is required: cannot create session "s1" because sessionPersistence is unavailable\. Set DSH_DESKTOP_REQUIRE_PERSISTENCE=0/)
  assert.deepEqual(c.states(), ['missing'])
  const r = setup({})
  await assert.rejects(r.svc.openWrite('s1'), /cannot resume session "s1" because sessionPersistence is unavailable/)
  assert.deepEqual(r.states(), ['missing'])
})

test('DSH_DESKTOP_REQUIRE_PERSISTENCE=0 opts out of the guard', async () => {
  const c = setup({ DSH_DESKTOP_REQUIRE_PERSISTENCE: '0' })
  const data = await c.svc.createData(...createArgs)
  assert.equal(data.handle, undefined)
  assert.deepEqual(c.states(), [])
  const r = setup({ DSH_DESKTOP_REQUIRE_PERSISTENCE: '0' }, { persistence: makeService() })
  assert.ok((await r.svc.openWrite('s1')).handle)
  assert.deepEqual(r.states(), [])
})

test('custom implementations that do not use the service still work on desktop', async () => {
  const c = setup({})
  assert.equal((await new c.CustomSessionDataService().createData()).custom, true)
  assert.deepEqual(c.states(), [])
})

test('create emits created once with only the state argument', async () => {
  const handle = makeHandle()
  const service = makeService({ create: async () => handle })
  const c = setup({}, { persistence: service })
  const data = await c.svc.createData(...createArgs)
  assert.equal(data.handle, handle)
  assert.equal(data.storedCount, 0)
  assert.deepEqual(c.calls, [['created']])
})

test('create rejects missing or closed handles before publishing', async () => {
  for (const handle of [undefined, null, {}, { append() {}, close() {}, closed: true }, { append() {}, close() {}, isClosed: () => true }]) {
    const c = setup({}, { persistence: makeService({ create: async () => handle }) })
    await assert.rejects(c.svc.createData(...createArgs), /invalid or closed handle/)
    assert.deepEqual(c.states(), ['failed'])
  }
})

test('create detects service switch or disappearance during create', async () => {
  for (const replacement of ['other', 'gone']) {
    const handle = makeHandle()
    const c = setup({})
    const other = makeService()
    c.state.persistence = makeService({
      create: async () => { c.state.persistence = replacement === 'other' ? other : undefined; return handle },
    })
    await assert.rejects(c.svc.createData(...createArgs), /changed or disappeared before publication/)
    assert.deepEqual(c.states(), ['changed'])
    assert.equal(handle.calls.close, 1)
  }
})

test('a persisted fork with a replaced service reports an uncertain result before retry', async () => {
  const c = setup({})
  const stored = [], handle = makeHandle()
  c.state.persistence = makeService({
    async create(header, options) {
      stored.push([header.id, options.parentSource.continuation])
      c.state.persistence = makeService()
      return handle
    },
  })
  const seed = [{ type: 'event' }]
  await assert.rejects(c.svc.createData({ id: 'fork' }, { seed, parentSource: { endSeq: 0 }, inheritedEventCount: 0 }),
    /cannot confirm creation.*fork.*may already be stored.*[Cc]heck.*before retrying/)
  assert.deepEqual(stored, [['fork', seed]])
  assert.equal(handle.calls.close, 1)
  assert.deepEqual(c.states(), ['changed'])
})

test('create propagates backend errors and reports failed', async () => {
  const boom = new Error('disk full')
  const c = setup({}, { persistence: makeService({ create: async () => { throw boom } }) })
  await assert.rejects(c.svc.createData(...createArgs), error => error === boom)
  assert.deepEqual(c.states(), ['failed'])
})

test('resume emits resumed and returns the handle-bound data', async () => {
  const handle = makeHandle()
  const c = setup({}, { persistence: makeService({ open: async () => handle }) })
  const data = await c.svc.openWrite('s1')
  assert.equal(data.handle, handle)
  assert.equal(handle.calls.append, 1)
  assert.deepEqual(c.states(), ['resumed'])
})

test('resume detects service switch or disappearance before publishing', async () => {
  for (const replacement of ['other', 'gone']) {
    const handle = makeHandle()
    const c = setup({})
    const other = makeService()
    handle.read = async () => { c.state.persistence = replacement === 'other' ? other : undefined; return { events: [] } }
    c.state.persistence = makeService({ open: async () => handle })
    await assert.rejects(c.svc.openWrite('s1'), /changed or disappeared before publication/)
    assert.deepEqual(c.states(), ['changed'])
    assert.equal(handle.calls.append, 0)
    assert.equal(handle.calls.close, 1)
  }
})

test('resume rejects invalid handles and propagates read errors', async () => {
  const closed = makeHandle({ closed: true })
  const c = setup({}, { persistence: makeService({ open: async () => closed }) })
  await assert.rejects(c.svc.openWrite('s1'), /invalid or closed handle/)
  assert.deepEqual(c.states(), ['failed'])
  assert.equal(closed.calls.close, 1)
  const boom = new Error('read failed')
  const handle = makeHandle()
  handle.read = async () => { throw boom }
  const r = setup({}, { persistence: makeService({ open: async () => handle }) })
  await assert.rejects(r.svc.openWrite('s1'), error => error === boom)
  assert.deepEqual(r.states(), ['failed'])
  assert.equal(handle.calls.close, 1)
})

test('a throwing or absent health hook never breaks the operation', async () => {
  const handle = makeHandle()
  const service = makeService({ create: async () => handle })
  const c = setup({}, { persistence: service })
  c.proc[Symbol.for('dsh-build.desktop.health')].writer = () => { throw new Error('hook failed') }
  const data = await c.svc.createData(...createArgs)
  assert.equal(data.handle, handle)
  const d = setup({}, { persistence: makeService({ create: async () => makeHandle() }) })
  delete d.proc[Symbol.for('dsh-build.desktop.health')]
  assert.ok((await d.svc.createData(...createArgs)).handle)
})

test('guard helper treats a non-function or missing proc as inactive', () => {
  assert.equal(dshDesktopPersistence(undefined).active, false)
  assert.equal(dshDesktopPersistence({ versions: {}, connected: true, env: { DSH_HOME: 'x' }, argv: [] }).active, false)
})

test('failed closer appends propagate the storage error and release the handle', async () => {
  const error = new Error('write failed')
  const handle = makeHandle()
  handle.append = async () => { throw error }
  const c = setup({}, { persistence: makeService({ open: async () => handle }) })
  await assert.rejects(c.svc.openWrite('s1'), caught => caught === error)
  assert.equal(handle.calls.close, 1)
  assert.deepEqual(c.states(), ['failed'])
})

test('a missing closer append must fail the build even on a previously patched module', () => {
  for (const source of [fixture, patchPersistence(fixture)]) {
    assert.throws(() => patchPersistence(source.replace('if (closers.length > 0) await handle.append(closers);', '')), /occurrence|incomplete|append/)
  }
})

test('read handles and closing JSONL writers are rejected before any append', async () => {
  for (const flags of [{ access: 'read' }, { access: 'write', closeCompletion: Promise.resolve() }]) {
    const handle = makeHandle(flags)
    const c = setup({}, { persistence: makeService({ create: async () => handle, open: async () => handle }) })
    await assert.rejects(c.svc.createData(...createArgs), /invalid or closed handle/)
    await assert.rejects(c.svc.openWrite('s1'), /invalid or closed handle/)
    assert.equal(handle.calls.read, 0)
    assert.equal(handle.calls.append, 0)
    assert.deepEqual(c.states(), ['failed', 'failed'])
  }
})
