import assert from 'node:assert/strict'
import { closeSync, openSync, readSync } from 'node:fs'
import test from 'node:test'
import { serialize } from 'node:v8'
import * as zlib from 'node:zlib'
import { parseAsarHeader } from '../portable/asar-format.mjs'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/trial-ptc.mjs'
import { dshBuildPtcHistory, dshBuildScanner } from '../portable/patch-ptc-history.mjs'

const configuredBaseline = process.env.DSH_PTC_TEST_BASELINE
const health = Symbol.for('dsh-build.desktop.health')

function readBaseline(target) {
  const fd = openSync(configuredBaseline, 'r')
  function readAt(size, position) {
    const bytes = Buffer.alloc(size)
    assert.equal(readSync(fd, bytes, 0, size, position), size)
    return bytes
  }
  try {
    const size = readAt(8, 0)
    const { header, dataOffset } = parseAsarHeader(size, readAt(size.readUInt32LE(4), 8))
    const path = `dsh/node_modules/@deepseek-ai/dsh-${target}/lib/index.js`
    const entry = path.split('/').reduce((node, part) => node.files[part], header)
    return readAt(entry.size, dataOffset + Number(entry.offset)).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function validateEdits(source, changes) {
  const patched = applyManagedEdits(source, changes, 'PTC')
  assert.notEqual(patched, source)
  assert.equal(applyManagedEdits(patched, changes, 'PTC'), patched)
  assert.equal(applyManagedEdits(patched, changes, 'PTC', true), source)
  for (const { from, to } of changes) {
    assert.throws(() => applyManagedEdits(source.replace(from, ''), changes, 'PTC'))
    assert.throws(() => applyManagedEdits(`${source}\n${from}`, changes, 'PTC'))
    assert.throws(() => applyManagedEdits(patched.replace(to, ''), changes, 'PTC'))
    assert.throws(() => applyManagedEdits(`${patched}\n${to}`, changes, 'PTC'))
  }
  return patched
}

function freeze(value) {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') freeze(child)
  }
  return Object.freeze(value)
}

function syntheticBaseline(target) {
  const close = target === 'session-store'
    ? 'attachments.set(entry.session, null);'
    : 'this.storage.releaseHandle(this, this.state.materialized);'
  return [
    dshBuildPtcHistory,
    target === 'session-persistence-jsonl' ? dshBuildScanner : '',
    'function closeForTest(finish) {',
    '  const attachments = { set: finish }, entry = {}',
    `  ${close}`,
    '}',
    'function dshBuildBudget() {}',
    'function dshPageCount(key, amount = 1) {',
    '  process[Symbol.for("dsh-build.desktop.health")]?.count(key, amount)',
    '}',
  ].join('\n')
}

function createReaders(source, gate, inflate = zlib.zstdDecompressSync, deflate = zlib.zstdCompressSync) {
  const factory = source.indexOf('function dshBuildPtcHistory(')
  const start = source.lastIndexOf('\n', factory) + 1
  const prelude = source.lastIndexOf('const dshPtcStrings = new Map()\n', start)
  const end = source.indexOf('\nfunction dshBuildBudget(', start)
  const counter = source.match(/^function dshPageCount[^]*?^}/m)?.[0]
  assert.ok(factory >= 0 && end > start && counter)
  const calls = []
  const counts = {}
  const proc = {
    versions: { node: process.versions.node },
    env: gate === undefined ? {} : { DSH_PTC_REUSE: gate },
    getBuiltinModule(name) {
      if (name !== 'zlib') return process.getBuiltinModule(name)
      return {
        ...zlib,
        zstdCompressSync: deflate,
        zstdDecompressSync(...args) {
          calls.push(args[1]?.maxOutputLength)
          return inflate(...args)
        },
      }
    },
    [health]: { count(key, amount) { counts[key] = (counts[key] ?? 0) + amount } },
  }
  const runtime = Function('globalThis', 'process', [
    source.slice(prelude === -1 ? start : prelude, end),
    counter,
    'return { build: dshBuildPtcHistory, scanner: typeof dshBuildScanner === "function" ? dshBuildScanner : undefined,',
    '  close: typeof closeForTest === "function" ? closeForTest : undefined }',
  ].join('\n'))({ process: proc }, proc)
  return { ...runtime, calls, counts }
}

const text = 'Synthetic PTC data 演示 '.repeat(4096)
const rawLength = serialize(text).length
const field = (type, data) => ({ type: `tool/ptc-dispatch${type}`, data })

for (const target of targets) {
  for (const q of ["'", '"']) {
    test(`${target} validates edits and their inverse with ${q}`, () => {
      validateEdits(syntheticBaseline(target), edits(target, q))
    })
  }

  test(`${target} managed archive matches the trial anchors`, { skip: !configuredBaseline }, () => {
    const source = readBaseline(target)
    validateEdits(source, edits(target, '"'))
  })

  test(`${target} default-off preserves decode behavior`, () => {
    const source = syntheticBaseline(target)
    const patched = applyManagedEdits(source, edits(target, '"'), 'PTC')
    const old = createReaders(source)
    const content = text + ' result', meta = text + ' meta'
    for (const runtime of [old, createReaders(patched), createReaders(patched, '0')]) {
      const pack = runtime.build(freeze)
      const start = pack(field('-start', { subCallId: 'a', arguments: text }))
      const result = pack(field('', { subCallId: 'a', arguments: text, content, meta }))
      for (let index = 0; index < 20; index++) {
        assert.equal(result.data.arguments, text)
        assert.equal(result.data.content, content)
        assert.equal(start.data.arguments, text)
        assert.equal(result.data.meta, meta)
      }
      assert.deepEqual(runtime.calls, Array(80).fill(undefined))
      const totalBytes = 20 * (rawLength * 2 + serialize(content).length + serialize(meta).length)
      assert.deepEqual(runtime.counts, runtime === old ? {} : { ptcDecodes: 80, ptcBytes: totalBytes })
    }
  })

  test(`${target} reuses interleaved fields until the checkpoint in both replay modes`, async () => {
    const source = syntheticBaseline(target)
    for (const checking of [false, true]) {
      const runtime = createReaders(applyManagedEdits(source, edits(target), 'PTC'), '1')
      const replay = { checking }
      const pack = runtime.build(freeze, replay)
      const content = { nested: [text] }
      const strings = { content: text + ' result', meta: text + ' meta' }
      const start = pack(field('-start', { subCallId: 'a', arguments: text }))
      const result = pack(field('', { subCallId: 'a', arguments: text, ...strings }))
      const objectResult = pack(field('', { subCallId: 'b', content }))
      assert.equal(Object.getOwnPropertyDescriptor(start.data, 'arguments').get,
        Object.getOwnPropertyDescriptor(result.data, 'arguments').get)
      assert.ok(Object.isFrozen(start) && Object.isFrozen(result.data))
      for (let index = 0; index < 20; index++) {
        assert.equal(result.data.arguments, text)
        assert.equal(result.data.content, strings.content)
        assert.equal(start.data.arguments, text)
        assert.equal(result.data.meta, strings.meta)
      }
      const lengths = [rawLength, serialize(strings.content).length, serialize(strings.meta).length]
      assert.deepEqual(runtime.calls, lengths)
      assert.deepEqual(runtime.counts, { ptcDecodes: 3, ptcBytes: lengths.reduce((sum, size) => sum + size, 0) })
      const object = objectResult.data.content
      assert.equal(objectResult.data.content, object)
      assert.ok(Object.isFrozen(object) && Object.isFrozen(object.nested))
      await Promise.resolve()
      assert.equal(start.data.arguments, text)
      assert.deepEqual(runtime.calls, [...lengths, serialize(content).length, rawLength])
      if (checking) {
        assert.equal(objectResult.data.content, object)
        replay.last = undefined
      }
      assert.notEqual(objectResult.data.content, object)
    }
  })

  test(`${target} caps retained entries and serialized bytes`, () => {
    const patched = applyManagedEdits(syntheticBaseline(target), edits(target), 'PTC')
    const runtime = createReaders(patched, '1')
    const pack = runtime.build(freeze)
    const get = value => pack(field('', { content: value })).data
    const values = Array.from({ length: 9 }, (_, index) => String(index).repeat(8192))
    const fields = values.map(get)
    for (let index = 0; index < 8; index++) assert.equal(fields[index].content, values[index])
    assert.equal(fields[0].content, values[0])
    assert.equal(fields[8].content, values[8])
    assert.equal(fields[0].content, values[0])
    assert.equal(runtime.calls.length, 9)
    assert.equal(fields[1].content, values[1])
    assert.equal(runtime.calls.length, 10)

    const a = 'a'.repeat(600 * 1024)
    const b = 'b'.repeat(600 * 1024)
    const first = get(a), second = get(b)
    assert.equal(first.content, a)
    assert.equal(second.content, b)
    assert.equal(first.content, a)
    assert.deepEqual(runtime.calls.slice(10), [serialize(a).length, serialize(b).length, serialize(a).length])

    const byteLimit = 1024 * 1024
    const sample = 'z'.repeat(byteLimit)
    const exactly = sample.slice(0, byteLimit - (serialize(sample).length - sample.length))
    assert.equal(serialize(exactly).length, byteLimit)
    const boundary = get(exactly)
    assert.equal(boundary.content, exactly)
    assert.equal(boundary.content, exactly)
    assert.equal(first.content, a)
    assert.deepEqual(runtime.calls.slice(13), [byteLimit, serialize(a).length])
  })

  test(`${target} releases strings at replay switch, turn end and close`, async () => {
    const patched = applyManagedEdits(syntheticBaseline(target), edits(target), 'PTC')
    const runtime = createReaders(patched, '1')
    const replay = { checking: true }
    const pack = runtime.build(freeze, replay)
    const data = pack(field('', { content: text })).data
    assert.equal(data.content, text)
    replay.checking = false
    assert.equal(data.content, text)
    pack({ type: 'turn/end' })
    assert.equal(data.content, text)
    const failure = Error('fixture close failure')
    const storage = { releaseHandle() { throw failure } }
    assert.throws(() => runtime.close.call({ storage, state: {} }, () => { throw failure }), error => error === failure)
    assert.equal(data.content, text)
    runtime.close.call({ storage: { releaseHandle() {} }, state: {} }, () => {})
    assert.equal(data.content, text)
    await Promise.resolve()
    assert.equal(data.content, text)
    assert.deepEqual(runtime.calls, Array(6).fill(rawLength))
  })

  test(`${target} bounds reuse across owners and rejects oversized inflation`, () => {
    const source = syntheticBaseline(target)
    const patched = applyManagedEdits(source, edits(target), 'PTC')
    const runtime = createReaders(patched, '1')
    const first = runtime.build(freeze)(field('', { content: text }))
    const second = runtime.build(freeze)(field('', { content: text + ' second' }))
    assert.equal(first.data.content, text)
    assert.equal(second.data.content, text + ' second')
    assert.equal(first.data.content, text)
    const oversized = 'x'.repeat(1024 * 1024)
    const oversizedField = runtime.build(freeze)(field('', { content: oversized }))
    assert.equal(oversizedField.data.content, oversized)
    assert.equal(oversizedField.data.content, oversized)
    assert.deepEqual(runtime.calls, [rawLength, serialize(text + ' second').length, rawLength,
      serialize(oversized).length, serialize(oversized).length])

    const raw = createReaders(patched, '1', undefined, bytes => bytes)
    const rawField = raw.build(freeze)(field('', { content: text }))
    assert.equal(rawField.data.content, text)
    assert.deepEqual(raw.counts, {})

    let useOversizedFrame = true
    const invalid = createReaders(patched, '1', (bytes, options) => zlib.zstdDecompressSync(
      useOversizedFrame ? zlib.zstdCompressSync(serialize(oversized)) : bytes, options))
    const invalidField = invalid.build(freeze)(field('', { content: text }))
    assert.throws(() => invalidField.data.content, { code: 'ERR_BUFFER_TOO_LARGE' })
    assert.deepEqual(invalid.counts, { ptcDecodes: 1 })
    useOversizedFrame = false
    assert.equal(invalidField.data.content, text)
    assert.deepEqual(invalid.counts, { ptcDecodes: 2, ptcBytes: rawLength })
  })

  test(`${target} propagates field errors and retries without stale strings`, () => {
    const patched = applyManagedEdits(syntheticBaseline(target), edits(target), 'PTC')
    let frame
    const runtime = createReaders(patched, '1', (bytes, options) => zlib.zstdDecompressSync(frame ?? bytes, options))
    const pack = runtime.build(freeze)
    const result = pack(field('', { arguments: text, content: text + ' result' })).data
    assert.equal(result.arguments, text)
    frame = zlib.zstdCompressSync(serialize('short'))
    assert.throws(() => result.content, /PTC field size mismatch/)
    frame = undefined
    assert.equal(result.arguments, text)
    frame = zlib.zstdCompressSync(Buffer.alloc(serialize(text + ' result').length))
    assert.throws(() => result.content, /deserialize/)
    frame = undefined
    assert.equal(result.arguments, text)
    assert.equal(result.content, text + ' result')
    assert.equal(runtime.counts.ptcDecodes, 6)
  })
}

test('JSONL scanner drops replay strings on successful and failing validation', () => {
  const target = 'session-persistence-jsonl'
  const runtime = createReaders(applyManagedEdits(syntheticBaseline(target), edits(target), 'PTC'), '1')
  for (const fail of [false, true]) {
    const values = [field('', { content: text })]
    const scanned = new Map()
    const scanner = runtime.scanner({ values }, freeze, runtime.build, scanned)
    const failure = Error('fixture validation failure')
    const validate = () => {
      assert.equal(values[0].data.content, text)
      assert.equal(values[0].data.content, text)
      if (fail) throw failure
    }
    const check = () => scanner.check(values, 10, validate)
    if (fail) assert.throws(check, error => error === failure)
    else check()
    assert.equal(scanned.get(values), fail ? undefined : 10)
    assert.equal(values[0].data.content, text)
  }
  assert.deepEqual(runtime.calls, Array(4).fill(rawLength))
})

test('JSONL scanner releases replay strings across rejected asynchronous validation', async () => {
  const target = 'session-persistence-jsonl'
  const runtime = createReaders(applyManagedEdits(syntheticBaseline(target), edits(target), 'PTC'), '1')
  const values = [field('', { content: text })]
  const scanned = new Map()
  const controller = new AbortController()
  const failure = Error('fixture abort')
  let now = 0
  const scheduler = { async yield() { controller.abort(failure) } }
  const scanner = runtime.scanner({ values }, freeze, runtime.build, scanned, scheduler, { now() { return now += 16 } })
  function* steps() {
    assert.equal(values[0].data.content, text)
    yield
    assert.fail('validation continued after abort')
  }
  await assert.rejects(scanner.checkAsync(values, 10, steps(), controller.signal), error => error === failure)
  assert.equal(scanned.has(values), false)
  assert.equal(values[0].data.content, text)
  assert.deepEqual(runtime.calls, [rawLength, rawLength])
})
