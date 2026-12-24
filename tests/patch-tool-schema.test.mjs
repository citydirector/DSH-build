import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dshBuildRouteSchemas as project, patchRoute } from '../portable/patch-tool-schema.mjs'

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(freeze)
  return value
}
const source = `
const deepFreeze = Object.freeze
export function run(projectedOptions, adapter, dispatch) {
  let iterator
  iterator = dispatch(this.forAdapter(projectedOptions, adapter))[Symbol.asyncIterator]();
  return iterator
}`
const schema = {
  type: 'object',
  properties: {
    exists: { type: 'boolean', enum: [true] },
    enum: { type: 'string', enum: ['a', 'b'] },
    array: { items: { anyOf: [{ enum: [1, 'yes'] }, { type: 'null' }] } },
  },
  $defs: { x: { enum: [null] } },
  examples: [{ enum: [1, 2] }], default: { enum: [4] },
}
function request(model) {
  return freeze({ model, provider: 'gateway', tools: [{ name: 'verify', parameters: schema, deferLoading: true }] })
}

test('non-Gemini model requests, absent tools and string enums pass through unchanged', () => {
  for (const input of [request('other'), request('notgemini-3'), { model: 'gemini-3' },
    { model: 'gemini-3', tools: [{ parameters: { enum: ['a'] } }] }]) assert.equal(project(input, freeze), input)
})

test('the stream variable in newer adapters keeps its own iterator handling', () => {
  const input = 'const stream = dispatch(this.forAdapter(projectedOptions, adapter));'
  const patched = patchRoute(input)
  assert.ok(patched.startsWith('const stream = dispatch(dshBuildRouteSchemas('))
  assert.equal(patchRoute(patched), patched)
})

test('Gemini projection changes schema nodes only and preserves frozen session data', () => {
  for (const model of ['gemini-3-pro', 'google/gemini-2.5', 'models/Gemini-flash']) {
    const input = request(model)
    const result = project(input, freeze)
    const output = result.tools[0].parameters
    assert.deepEqual(output.properties.exists, { type: 'boolean' })
    assert.equal(output.properties.enum, schema.properties.enum)
    assert.deepEqual(output.properties.array.items.anyOf[0], {})
    assert.deepEqual(output.$defs.x, {})
    assert.equal(output.examples, schema.examples)
    assert.equal(output.default, schema.default)
    assert.ok(result.tools[0].deferLoading && Object.isFrozen(output.properties.exists))
    assert.deepEqual(input.tools[0].parameters.properties.exists.enum, [true])
  }
})

test('proxy aliases use exact matches and never affect another route', t => {
  const old = process.env.DSH_GEMINI_SCHEMA_MODELS
  t.after(() => {
    if (old === undefined) delete process.env.DSH_GEMINI_SCHEMA_MODELS
    else process.env.DSH_GEMINI_SCHEMA_MODELS = old
  })
  process.env.DSH_GEMINI_SCHEMA_MODELS = 'flash-alias, other-alias'
  assert.equal(project(request('other-alias'), freeze).tools[0].parameters.properties.exists.enum, undefined)
  const other = request('other-alias-2')
  assert.equal(project(other, freeze), other)
})

test('patched adapter receives a projected copy only on its selected model', async () => {
  const patched = patchRoute(source)
  const { run } = await import('data:text/javascript;base64,' + Buffer.from(patched).toString('base64'))
  const input = request('other')
  let sent
  run.call({ forAdapter: options => ({ ...options, model: 'gemini-flash' }) }, input, {}, options => {
    sent = options
    return (async function * () {})()
  })
  assert.equal(sent.tools[0].parameters.properties.exists.enum, undefined)
  assert.equal(input.tools[0].parameters, schema)
})

test('patch and recheck are idempotent and reject missing, partial or double matches', () => {
  for (const text of [source, source.replaceAll('\n', '\r\n')]) {
    const out = patchRoute(text)
    assert.equal(patchRoute(out), out)
    assert.throws(() => patchRoute(text + text), /found 2/)
    assert.throws(() => patchRoute(text.replace('dispatch(', 'different(')), /found 0/)
    assert.throws(() => patchRoute(out.replace('function dshBuildRouteSchemas', 'function changed')), /partial/)
    assert.throws(() => patchRoute(out + text), /duplicate/)
  }
})
