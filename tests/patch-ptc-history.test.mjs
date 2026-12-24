import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { serialize } from 'node:v8'
import { dshBuildPtcHistory, patchHistory, patchText, verifyHistory } from '../portable/patch-ptc-history.mjs'

const live = `
function deepFreeze(value) {
  if (value && typeof value === 'object') Object.values(Object.freeze(value)).forEach(deepFreeze)
  return value
}
const SessionSeq = n => n
function createAppendEvent(snapshot, seq) {
  const event = deepFreeze({ ...snapshot, seq })
  return event
}
var Session = class Session {
  log = []
  append(snapshot) {
    const event = createAppendEvent(snapshot, SessionSeq(this.log.length));
    this.log.push(event)
    return event
  }
  batch(snapshots) {
    const startSeq = this.log.length
    const events = snapshots.map((snapshot, index) => createAppendEvent(snapshot, SessionSeq(startSeq + index)));
    this.log.push(...events)
    return events
  }
}
export { Session }`
const cold = `
function freezeStoredEvent(event) {
  if (event && typeof event === 'object') Object.values(Object.freeze(event)).forEach(freezeStoredEvent)
}
function freezeStoredEvents(events) {
\tfor (const event of events) freezeStoredEvent(event);
  Object.freeze(events)
  return { events }
}
export { freezeStoredEvents }`
const load = text => import('data:text/javascript;base64,' + Buffer.from(text).toString('base64'))
const start = 'tool/ptc-dispatch-start'
const end = 'tool/ptc-dispatch'
const big = '汉语🌊'.repeat(2500)
const event = (type, subCallId, arg = big) => ({ type, data: { name: 'read', subCallId, arguments: { arg } } })
const getter = (ev, key = 'arguments') => Object.getOwnPropertyDescriptor(ev.data, key)?.get

for (const [kind, code, anchors] of [
  ['live', live, ['var Session = class', 'const event = createAppend', '=> createAppendEvent']],
  ['cold', cold, ['for (const event of events) freezeStoredEvent']],
]) {
  test(`${kind} applies once and rejects missing, repeated and partial anchors`, () => {
    const extra = code.slice(code.indexOf(kind === 'live' ? 'var Session' : 'function freezeStoredEvents'))
    for (const input of [code, code.replaceAll('\n', '\r\n')]) {
      const patched = patchText(input, kind)
      assert.notEqual(patched, input)
      assert.equal(patchText(patched, kind), patched)
      assert.throws(() => patchText(patched.replace('const pending = new Map()', ''), kind), /partial/)
      assert.throws(() => patchText(patched + extra, kind), /duplicate/)
    }
    for (const anchor of anchors) {
      const missing = code.replace(anchor, 'changed')
      assert.throws(() => patchText(missing, kind), /expected exactly 1 occurrence.*found 0/)
    }
    assert.throws(() => patchText(code + extra, kind), /expected exactly 1 occurrence.*found 2/)
    assert.throws(() => patchText(code.replaceAll(/deepFreeze|freezeStoredEvent/g, 'renamed'), kind), /freeze function/)
  })
}

test('both built layouts are checked before writes and the smoke detects lost edits', t => {
  const root = mkdtempSync(join(tmpdir(), 'ptc-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const mode of ['source', 'portable', 'legacy']) {
    const base = join(root, mode)
    const path = (group, name) => mode === 'source' ? join(base, 'packages', group, name, 'lib') : join(base, 'dsh-' + name, 'lib')
    const a = path('core', mode === 'legacy' ? 'session' : 'session-store')
    const b = path('session', 'session-persistence-jsonl')
    mkdirSync(path('core', 'session'), { recursive: true })
    for (const dir of [a, b]) mkdirSync(dir, { recursive: true })
    const file = dir => join(dir, 'index.js')
    writeFileSync(file(a), live)
    writeFileSync(file(b), cold.replace('for (const event of events)', 'changed'))
    assert.throws(() => patchHistory(base), /expected exactly 1 occurrence.*found 0/)
    assert.equal(readFileSync(file(a), 'utf8'), live)
    writeFileSync(file(b), cold)
    assert.equal(patchHistory(base), 2)
    assert.equal(patchHistory(base), 0)
    const access = { exists: () => mode !== 'legacy', read: p => readFileSync(file(p.includes('jsonl') ? b : a), 'utf8') }
    verifyHistory(access)
    writeFileSync(file(a), live)
    assert.throws(() => verifyHistory(access), /missing live/)
  }
})

test('live and restored payloads remain lossless, share paired getters and retain frozen snapshots', async () => {
  const { Session } = await load(patchText(live, 'live'))
  const { freezeStoredEvents } = await load(patchText(cold, 'cold'))
  const session = new Session()
  const first = event(start, 'a')
  const last = event(end, 'a')
  last.data.content = [{ type: 'text', text: big + '\ud800' }]
  last.data.meta = { lines: Array.from({ length: 600 }, (_, i) => ({ i, line: 'path' })) }
  const source = [first, event(start, 'b'), event(end, 'b'), last]
  const expected = source.map((v, seq) => ({ ...v, seq }))
  session.append(first)
  session.batch(source.slice(1))
  const original = JSON.stringify(expected)
  const { events } = freezeStoredEvents(JSON.parse(original))
  assert.ok(Object.isFrozen(events))
  for (const rows of [session.log, events]) {
    assert.equal(typeof getter(rows[0]), 'function')
    assert.equal(getter(rows[0]), getter(rows[3]))
    assert.equal(getter(rows[1]), getter(rows[2]))
    assert.notEqual(getter(rows[0]), getter(rows[1]))
    for (const key of ['content', 'meta']) assert.equal(typeof getter(rows[3], key), 'function')
    assert.equal(JSON.stringify(rows), original)
    assert.deepEqual(structuredClone(rows), expected)
    assert.throws(() => { rows[3].data.meta.lines[0].i++ }, TypeError)
    assert.throws(() => { rows[0].data.arguments.arg = 'x' }, TypeError)
    assert.ok(Object.isFrozen(rows[3].data) && Object.isFrozen(rows[3]))
  }
})

test('different arguments, owners and interrupted calls never substitute another payload', () => {
  const a = dshBuildPtcHistory(Object.freeze)
  const b = dshBuildPtcHistory(Object.freeze)
  const first = a(event(start, 'a'))
  assert.notEqual(getter(first), getter(b(event(end, 'a'))))
  const different = a(event(end, 'a', big + '!'))
  assert.notEqual(getter(first), getter(different))
  assert.equal(different.data.arguments.arg, big + '!')
  const pending = a(event(start, 'b'))
  a({ type: 'turn/end' })
  assert.notEqual(getter(pending), getter(a(event(end, 'b'))))
  const normal = event('tool/result', 'x')
  assert.equal(a(normal), normal)
})

test('the serialized byte threshold includes exactly 4096 bytes', () => {
  const pack = dshBuildPtcHistory(Object.freeze)
  const build = size => event(end, 'a', 'a'.repeat(size - serialize({ arg: 'a'.repeat(4000) }).length + 4000))
  const below = build(4095)
  assert.equal(serialize(below.data.arguments).length, 4095)
  assert.equal(pack(below), below)
  const at = build(4096)
  assert.equal(serialize(at.data.arguments).length, 4096)
  assert.ok(getter(pack(at)))
})

test('deep payloads keep their original readable data even when V8 decoding would overflow', () => {
  const pack = dshBuildPtcHistory(Object.freeze)
  function nested(n) {
    let data = big
    while (n--) data = Object.freeze({ child: data })
    return { type: end, data: { arguments: data, subCallId: 'deep' } }
  }
  assert.ok(getter(pack(nested(128))))
  for (const n of [129, 1800, 5000]) {
    const input = nested(n)
    assert.equal(pack(input), input)
  }
})
