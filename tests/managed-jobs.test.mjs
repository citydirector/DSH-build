import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { applyManagedEdits } from '../portable/lib/managed-edits.mjs'
import { edits, targets } from '../portable/lib/managed-jobs.mjs'

// The consuming method uses the emitted upstream format. The other methods
// model the public authorization and offset-read boundaries.
const upstream = [
  '(class {',
  '\tsettledRetainBytes = 4096;',
  '\tstore = new Map();',
  '\texpect(id, caller) {',
  '\t\tconst job = this.store.get(id);',
  '\t\tif (!job) throw Error("JOB_NOT_FOUND");',
  '\t\tif (job.owner !== undefined && job.owner.id !== caller) throw Error("JOB_FOREIGN_SESSION");',
  '\t\treturn job;',
  '\t}',
  '\tread(id, caller) { return this.readJob(this.expect(id, caller)); }',
  '\treadAt(id, from, caller) { return this.expect(id, caller).ring.readFrom(from); }',
  '\tview(job) { return { status: job.status }; }',
  '\treadJob(job) {',
  '\t\tconst read = job.ring.readFrom(job.modelCursor);',
  '\t\tjob.modelCursor = job.ring.total;',
  '\t\tconst result = isTerminal(job.status) && !job.resultDelivered ? job.result : void 0;',
  '\t\tif (result !== void 0) job.resultDelivered = true;',
  '\t\tif (isTerminal(job.status)) job.ring.trim(this.settledRetainBytes);',
  '\t\treturn {',
  '\t\t\tchunks: read.chunks,',
  '\t\t\tlossy: read.lossy,',
  '\t\t\t...result !== void 0 ? { result } : {},',
  '\t\t\tjob: this.view(job)',
  '\t\t};',
  '\t}',
  '})',
].join('\n')

const label = 'managed-jobs'
const editTable = edits('jobs-local')
const patched = applyManagedEdits(upstream, editTable, label)
const healthKey = Symbol.for('dsh-build.desktop.health')

function registryFor({ flag = '1', health, source = patched } = {}) {
  const Registry = runInNewContext(source, {
    process: { env: flag === null ? {} : { DSH_JOBS_RELEASE: flag }, [healthKey]: health },
    isTerminal: status => ['completed', 'failed', 'killed'].includes(status),
  })
  return new Registry()
}

function createJob(result, status = 'completed', owner = { id: 'owner' }) {
  const chunks = [{ at: 0, text: 'hello' }, { at: 5, text: 'world' }]
  const ring = {
    total: 10,
    readFrom: from => ({ chunks: chunks.filter(chunk => chunk.at >= from), next: 10, lossy: false }),
    trim: () => {},
  }
  return { owner, status, modelCursor: 0, ring, result, resultDelivered: false }
}

test('exact managed edits support both quote styles and strict reversal', () => {
  assert.deepEqual(targets, ['jobs-local'])
  assert.deepEqual(edits('tool-jobs'), [])
  for (const q of ['"', "'"]) {
    const table = edits('jobs-local', q)
    const result = applyManagedEdits(upstream, table, label)
    assert.ok(result.includes(`DSH_JOBS_RELEASE === ${q}1${q}`))
    assert.equal(applyManagedEdits(result, table, label), result)
    assert.equal(applyManagedEdits(result, table, label, true), upstream)
    assert.throws(() => applyManagedEdits(upstream, table, label, true), /missing patch/)
    assert.throws(() => applyManagedEdits(upstream + upstream, table, label), /found 2/)
    assert.throws(() => applyManagedEdits(upstream.replace('this.view(job)', 'this.project(job)'), table, label), /found 0/)
    assert.throws(() => applyManagedEdits(result.replace('job.result = void 0;', ''), table, label), /found 0/)
    assert.throws(() => applyManagedEdits(result + upstream, table, label), /found 2/)
    assert.throws(() => applyManagedEdits(result + result, table, label), /duplicate replacement/)
  }
})

test('the first authorized terminal read owns the unchanged result and releases one reference', () => {
  const metrics = []
  const registry = registryFor({ health: { count: (...args) => metrics.push(args) } })
  const payload = Buffer.alloc(1024 * 1024, 'J')
  const job = createJob(payload, 'running')
  const other = createJob('other payload', 'completed', { id: 'other' })
  registry.store.set('job', job).set('other', other)
  assert.throws(() => registry.read('missing', 'owner'), /JOB_NOT_FOUND/)
  assert.throws(() => registry.read('job', 'other'), /JOB_FOREIGN_SESSION/)
  assert.throws(() => registry.read('job'), /JOB_FOREIGN_SESSION/)
  assert.ok(!Object.hasOwn(registry.read('job', 'owner'), 'result'))
  assert.equal(job.result, payload)
  job.status = 'completed'

  const frame = registry.readAt('job', 0, 'owner')
  assert.equal(registry.readAt('job', 5, 'owner').chunks[0].text, 'world')
  assert.equal(job.result, payload)
  assert.deepEqual(metrics, [])
  const received = registry.read('job', 'owner')
  assert.equal(received.result, payload)
  assert.equal(job.result, undefined)
  assert.equal(job.resultDelivered, true)
  assert.deepEqual(metrics, [['jobsReleased', 1]])
  assert.equal(received.result.at(-1), 'J'.charCodeAt(0))
  assert.ok(!Object.hasOwn(registry.read('job', 'owner'), 'result'))
  assert.deepEqual(registry.readAt('job', 0, 'owner'), frame)
  assert.equal(other.result, 'other payload')
})

test('a failed read leaves the result available for retry; optional metrics cannot interrupt delivery', () => {
  let counted = 0
  const registry = registryFor({ health: { count() { counted++; throw Error('metric failure') } } })
  const job = createJob('producer error', 'failed')
  registry.store.set('job', job)
  registry.view = () => { throw Error('projection failure') }
  assert.throws(() => registry.read('job', 'owner'), /projection failure/)
  assert.equal(job.result, 'producer error')
  assert.equal(job.resultDelivered, false)
  assert.equal(counted, 0)
  delete registry.view
  assert.equal(registry.read('job', 'owner').result, 'producer error')
  assert.equal(job.result, undefined)
  assert.equal(counted, 1)

  const noHealthRegistry = registryFor()
  const killed = createJob('', 'killed')
  killed.owner = undefined
  noHealthRegistry.store.set('empty', killed).set('absent', createJob(undefined))
  assert.equal(noHealthRegistry.read('empty', 'first').result, '')
  assert.ok(!Object.hasOwn(noHealthRegistry.read('empty', 'second'), 'result'))
  assert.ok(!Object.hasOwn(noHealthRegistry.read('absent', 'owner'), 'result'))
  assert.equal(noHealthRegistry.store.get('absent').resultDelivered, false)
})

test('disabled mode matches upstream one-shot delivery and failure semantics', () => {
  const assertDisabled = registry => {
    const delivered = createJob('complete')
    const failed = createJob('retained')
    registry.store.set('delivered', delivered).set('failed', failed)
    assert.equal(registry.read('delivered', 'owner').result, 'complete')
    assert.ok(!Object.hasOwn(registry.read('delivered', 'owner'), 'result'))
    assert.equal(delivered.result, 'complete')
    registry.view = () => { throw Error('projection failure') }
    assert.throws(() => registry.read('failed', 'owner'), /projection failure/)
    assert.equal(failed.result, 'retained')
    assert.equal(failed.resultDelivered, true)
    delete registry.view
    assert.ok(!Object.hasOwn(registry.read('failed', 'owner'), 'result'))
  }
  assertDisabled(registryFor({ source: upstream }))
  for (const flag of [null, '0', 'true', '01', '']) {
    let counted = 0
    assertDisabled(registryFor({ flag, health: { count: () => counted++ } }))
    assert.equal(counted, 0)
  }
})
