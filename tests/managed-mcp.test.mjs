import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/managed-mcp.mjs'

const target = 'mcp-client'
const healthKey = Symbol.for('dsh-build.desktop.health')
const diagnostics = 'DSH_DESKTOP_DIAGNOSTICS'
const sharing = 'DSH_MCP_SHARE_TEXT'
const fixture = q => [
  `import { isDeepStrictEqual } from ${q}node:util${q};`,
  'class BufferFixture {',
  '  append(chunk) { this.chunk = chunk; return chunk }',
  '  readMessage() {',
  '    const chunk = this.chunk; this.chunk = undefined;',
  '    return chunk ? JSON.parse(chunk) : null;',
  '  }',
  '}',
  'class StdioClientTransport {',
  '  constructor(config) { this.config = config; this._readBuffer = new BufferFixture() }',
  '}',
  'class StreamableHTTPClientTransport { constructor(url, options) { this.url = url; this.options = options } }',
  'const buildChildEnv = extra => extra;',
  'function createTransport(config, fetch, authProvider) {',
  '\tswitch (config.transport) {',
  `\t\tcase ${q}stdio${q}: return new StdioClientTransport({`,
  '\t\t\tcommand: config.command,',
  '\t\t\targs: config.args,',
  '\t\t\tenv: buildChildEnv(config.env),',
  '\t\t\tcwd: config.cwd',
  '\t\t});',
  `\t\tcase ${q}streamable-http${q}: return new StreamableHTTPClientTransport(new URL(config.url), {`,
  '\t\t\trequestInit: { headers: config.headers }, fetch, authProvider',
  '\t\t});',
  '\t}',
  '}',
  'function createExecutor(_ctx, { call, taskRequired }) {',
  '  return async (args, exec) => {',
  "    if (taskRequired) throw Object.assign(new Error(), { code: 'MCP_UNSUPPORTED_TASK_EXECUTION' });",
  '    const { content, structuredContent, isError } = await call(args, exec);',
  "    if (!Array.isArray(content)) throw Object.assign(new Error(), { code: 'MCP_INVALID_RESULT' });",
  "    if (isError) throw Object.assign(new Error(), { code: 'MCP_TOOL_ERROR' });",
  '    const value = { content, structuredContent };',
  '\t\tif (!containsImage(content)) return value;',
  '    return value;',
  '  };',
  '}',
  "const containsImage = content => content.some(block => block.type === 'image');",
].join('\n')

const exports = '\nexport { createExecutor, createTransport, dshMcpShareText };'
const loadFixture = async () => {
  const text = applyManagedEdits(fixture('"'), edits(target), target) + exports
  return import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)
}

function checkedPatch(text, table) {
  const patched = applyManagedEdits(text, table, target)
  assert.notEqual(patched, text)
  assert.equal(applyManagedEdits(patched, table, target), patched)
  assert.equal(applyManagedEdits(patched, table, target, true), text)
  for (const edit of table) {
    assert.throws(() => applyManagedEdits(text.replace(edit.from, ''), table, target))
    assert.throws(() => applyManagedEdits(`${text}\n${edit.from}`, table, target))
    assert.throws(() => applyManagedEdits(text.replace(edit.from, () => edit.to), table, target))
    assert.throws(() => applyManagedEdits(`${patched}\n${edit.to}`, table, target))
  }
  return patched
}

test('MCP edits apply once, reverse exactly, and reject missing, duplicate, and partial anchors', () => {
  assert.deepEqual(targets, [target])
  assert.deepEqual(edits('app-boot'), [])
  for (const q of ['"', "'"]) checkedPatch(fixture(q), edits(target, q))
})

async function withDiagnostics(check) {
  const oldEnv = new Map([diagnostics, sharing].map(name => [name, process.env[name]]))
  const oldHealth = Object.getOwnPropertyDescriptor(process, healthKey)
  const counts = new Map()
  const count = (name, delta) => counts.set(name, (counts.get(name) ?? 0) + delta)
  try {
    process.env[diagnostics] = '1'
    process.env[sharing] = '1'
    process[healthKey] = { count }
    await check(counts)
  } finally {
    if (oldHealth) Object.defineProperty(process, healthKey, oldHealth)
    else delete process[healthKey]
    for (const [name, value] of oldEnv) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

async function checkExecutor(runtime, counts) {
  const body = '合成🧪内容'.repeat(16_384)
  const raw = { content: [{ type: 'text', text: body, annotations: { priority: 0.5 } }],
    structuredContent: { result: body, nested: { flag: true } } }
  const makeExecutor = (call, taskRequired = false) => runtime.createExecutor({}, {
    rawName: 'synthetic', call, taskRequired,
  }, new WeakMap())
  const execute = result => makeExecutor(async () => result)({}, {})
  const parsed = JSON.parse(JSON.stringify(raw))
  const value = await execute(parsed)
  assert.deepEqual(value, raw)
  assert.equal(counts.get('mcpShared'), 1)
  assert.equal(JSON.stringify(value), JSON.stringify(raw))

  process.env[sharing] = 'true'
  assert.deepEqual(await execute(parsed), raw)
  assert.equal(counts.get('mcpShared'), 1)
  process.env[sharing] = '1'
  const distinct = { ...raw, structuredContent: { result: `${body}different` } }
  assert.deepEqual(await execute(distinct), distinct)
  const multi = { ...raw, content: [raw.content[0], raw.content[0]] }
  assert.deepEqual(await execute(multi), multi)
  await assert.rejects(execute({ ...raw, isError: true }), { code: 'MCP_TOOL_ERROR' })
  await assert.rejects(execute({ content: 7 }), { code: 'MCP_INVALID_RESULT' })
  const upstream = new Error('synthetic refusal')
  await assert.rejects(makeExecutor(async () => { throw upstream })({}, {}), error => error === upstream)
  await assert.rejects(makeExecutor(async () => assert.fail('unexpected call'), true)({}, {}),
    { code: 'MCP_UNSUPPORTED_TASK_EXECUTION' })
  assert.equal(counts.get('mcpShared'), 1)

  process[healthKey] = { count() { throw new Error('broken diagnostics') } }
  assert.deepEqual(await execute(parsed), raw)
  delete process[healthKey]
  assert.deepEqual(await execute(parsed), raw)
}

test('validated MCP results keep their fields and existing rejection semantics', async () => {
  const runtime = await loadFixture()
  await withDiagnostics(counts => checkExecutor(runtime, counts))
})

test('MCP sharing copies only own data fields and preserves descriptors and metadata', async () => {
  const { dshMcpShareText } = await loadFixture()
  await withDiagnostics(counts => {
    const content = [{ type: 'text', text: '同值🧪' }]
    const tag = Symbol('metadata')
    const object = Object.create(null, {
      result: { enumerable: true, value: content[0].text },
      [tag]: { value: { retained: true } },
    })
    const result = dshMcpShareText({ content, structuredContent: object })
    assert.equal(result.content, content)
    assert.notEqual(result.structuredContent, object)
    assert.equal(Object.getPrototypeOf(result.structuredContent), null)
    assert.deepEqual(Object.getOwnPropertyDescriptors(result.structuredContent), Object.getOwnPropertyDescriptors(object))
    const accessor = { get result() { assert.fail('unexpected accessor') } }
    const proxy = new Proxy({}, { getPrototypeOf() { assert.fail('unexpected proxy trap') } })
    for (const structuredContent of [accessor, proxy, Object.freeze({ result: content[0].text })]) {
      assert.equal(dshMcpShareText({ content, structuredContent }).structuredContent, structuredContent)
    }
    assert.equal(counts.get('mcpShared'), 1)
  })
})

function checkTransport(runtime, counts, stockSdk = false) {
  const config = { transport: 'stdio', command: 'unused-synthetic-command', args: [], env: {} }
  const transport = runtime.createTransport(config)
  const buf = transport._readBuffer
  const message = { jsonrpc: '2.0', id: 1, result: { text: '合成🧪' } }
  const wire = Buffer.from(`${JSON.stringify(message)}\n`)
  const malformed = Buffer.from('not json\n')
  const invalidEnvelope = Buffer.from('{"jsonrpc":"wrong"}\n')
  if (stockSdk) {
    const split = wire.indexOf(Buffer.from('🧪')) + 1
    buf.append(wire.subarray(0, split))
    assert.equal(buf.readMessage(), null)
    buf.append(wire.subarray(split))
  } else {
    assert.equal(buf.append(wire), wire)
  }
  assert.deepEqual(buf.readMessage(), message)
  assert.equal(buf.readMessage(), null)
  buf.append(malformed)
  if (stockSdk) {
    assert.equal(buf.readMessage(), null)
    buf.append(invalidEnvelope)
    assert.throws(() => buf.readMessage())
  } else {
    assert.throws(() => buf.readMessage())
  }
  const expectedBytes = wire.length + malformed.length + (stockSdk ? invalidEnvelope.length : 0)
  assert.equal(counts.get('mcpWireBytes'), expectedBytes)
  assert.equal(counts.get('mcpFrames'), 1)
  const fetch = () => assert.fail('unexpected HTTP request')
  runtime.createTransport({ transport: 'streamable-http', url: 'https://test.invalid/' }, fetch)
  assert.equal(counts.get('mcpWirePartial'), 1)

  process.env[diagnostics] = 'true'
  const disabled = runtime.createTransport(config)._readBuffer
  assert.equal(Object.hasOwn(disabled, 'append'), false)
  disabled.append(wire)
  assert.deepEqual(disabled.readMessage(), message)
  assert.equal(counts.get('mcpWireBytes'), expectedBytes)
  assert.equal(counts.get('mcpFrames'), 1)

  process.env[diagnostics] = '1'
  process[healthKey] = { count() { throw new Error('broken diagnostics') } }
  const broken = runtime.createTransport(config)._readBuffer
  broken.append(wire)
  assert.deepEqual(broken.readMessage(), message)
}

test('MCP diagnostics count received UTF-8 bytes and successfully decoded frames independently', async () => {
  const runtime = await loadFixture()
  await withDiagnostics(counts => checkTransport(runtime, counts))
})

// Point at the shipped app.asar when running the test in isolated Electron Node mode.
const baseline = process.env.DSH_MANAGED_MCP_BASELINE
test('managed48 ASAR module and real SDK receive the exact edit and pass synthetic MCP checks', {
  skip: baseline ? false : 'set DSH_MANAGED_MCP_BASELINE to the managed48 app.asar in Electron Node mode',
}, async () => {
  assert.ok(process.versions.electron, 'the ASAR test requires Electron Node mode')
  const path = resolve(baseline, 'dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js')
  const url = pathToFileURL(path).href
  const patched = checkedPatch(readFileSync(path, 'utf8'), edits(target))
  let loads = 0
  const hook = registerHooks({
    load(loadUrl, context, next) {
      const original = next(loadUrl, context)
      if (loadUrl !== url) return original
      loads += 1
      return { ...original, source: patched + exports }
    },
  })
  const runtime = await import(url).finally(() => hook.deregister())
  assert.equal(loads, 1)
  await withDiagnostics(counts => checkExecutor(runtime, counts))
  await withDiagnostics(counts => checkTransport(runtime, counts, true))
})
