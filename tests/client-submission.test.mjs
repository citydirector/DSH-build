import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripTypeScriptTypes } from 'node:module'
import { runInNewContext } from 'node:vm'
import { clientEdits, desktopSubmissionEdits } from '../portable/patch-lazy-client.mjs'

const injected = name => [...clientEdits, ...desktopSubmissionEdits].find(edit => edit.name === name).to
const refresh = injected('refresh only the accepted preview').split('\n  }\n')[0]
const ClientSession = runInNewContext(stripTypeScriptTypes([
  '(() => {',
  'let serial = 0',
  'const randomUUID = () => String(++serial)',
  'return class {',
  injected('one unresolved plain submission'),
  '  submissionCallbacks = new Map()',
  '  address = undefined',
  '  openState = "open"',
  '  events = {}',
  '  openGeneration = 0',
  '  dshPreview = true',
  '  restores = 0',
  '  firstPromptPendingTurn = false',
  '  dshOpenHistory() { this.restores++; return Promise.resolve() }',
  '  beginSubmission(input) {',
  injected('retry the same plain draft once'),
  '    this.submissionCallbacks.set(requestId, { onRetire: input.onRetire })',
  injected('preserve an already admitted echo on retry'),
  '        requestId, text: input.text, attachments: input.attachments,',
  '      },',
  '      accepted: false,',
  '    })',
  injected('ignore abandon from an earlier submission handle'),
  '  }',
  '  async prompt(content, mode, signal, requestId) {',
  injected('remember the view that submitted the prompt'),
  '    const firstPrompt = !this.firstPromptPendingTurn',
  '    const result = await this.rpc({ content, mode, signal, requestId })',
  '    if (!result.ok) {',
  injected('keep the unresolved request identity'),
  '      this.promptError = result.error',
  '      this.failSubmission(requestId)',
  '      return result',
  '    }',
  '    const record = this.localSubmissions.get(requestId)',
  '    if (record) this.localSubmissions.set(requestId, { ...record, accepted: true })',
  refresh,
  '  }',
  '  failSubmission(id) {',
  '    const record = this.localSubmissions.get(id)',
  '    if (!record || record.accepted) return',
  '    this.retire(id, { reason: "failed" })',
  '  }',
  '  retire(id, settlement) {',
  '    this.localSubmissions.delete(id)',
  '    const callbacks = this.submissionCallbacks.get(id)',
  '    this.submissionCallbacks.delete(id)',
  '    callbacks?.onRetire?.(settlement)',
  '  }',
  '}',
  '})()',
].join('\n')))

const send = runInNewContext(stripTypeScriptTypes([
  '(async function(session, text, attachments, mode, signal, accept) {',
  '    const pendingAttachments = attachments',
  injected('hold attachments until the prompt receipt'),
  '    let content',
  '    try {',
  '      content = await this.serialize(text, attachments)',
  '    } catch (error) {',
  '      submission.abandon()',
  '      throw error',
  '    }',
  injected('clear the draft only after the prompt RPC'),
  '})',
].join('\n')))

const ok = { ok: true, value: { accepted: true } }
const failed = { ok: false, error: new Error('receipt lost') }
const plain = { text: '同一条消息', mode: 'queue', attachments: [] }
const content = [{ type: 'text', text: plain.text }]

test('cold preview sends first and reloads only after a successful receipt for its opening', async () => {
  for (const [transition, response, restores] of [
    ['none', ok, 1], ['none', failed, 0], ['close', ok, 0], ['reopen', ok, 0],
  ]) {
    const session = new ClientSession()
    const receipt = Promise.withResolvers()
    let sent
    session.rpc = request => { sent = request; return receipt.promise }
    const { requestId } = session.beginSubmission(plain)
    const pending = session.prompt(content, plain.mode, undefined, requestId)
    assert.equal(sent.requestId, requestId)
    assert.equal(session.restores, 0)
    if (transition !== 'none') session.openGeneration++
    if (transition === 'close') session.openState = 'cold'
    receipt.resolve(response)
    assert.equal(await pending, response)
    assert.equal(session.restores, restores, transition)
  }
})

test('a plain retry uses the same host receipt and preserves an echo already accepted by the Inbox', async () => {
  for (const observed of [false, true]) {
    const session = new ClientSession()
    const calls = []
    const settlements = []
    session.rpc = async ({ requestId }) => { calls.push(requestId); return calls.length === 1 ? failed : ok }
    const original = session.beginSubmission({ ...plain, onRetire: value => settlements.push(value.reason) })
    const record = session.localSubmissions.get(original.requestId)
    if (observed) {
      record.accepted = true
      record.seen = { seq: 3, attachments: [] }
    }
    assert.equal(await session.prompt(content, plain.mode, undefined, original.requestId), failed)
    assert.deepEqual(settlements, observed ? [] : ['failed'])
    const retry = session.beginSubmission(plain)
    assert.equal(retry.requestId, original.requestId)
    if (observed) assert.equal(session.localSubmissions.get(retry.requestId), record)
    original.abandon()
    assert.equal(session.localSubmissions.has(retry.requestId), true)
    assert.equal(await session.prompt(content, plain.mode, undefined, retry.requestId), ok)
    assert.deepEqual(calls, [original.requestId, original.requestId])
    assert.notEqual(session.beginSubmission(plain).requestId, original.requestId)
  }
})

test('edits, attachments, and a newer draft prevent reuse of a failed request id', async () => {
  for (const next of [{ text: '改稿' }, { mode: 'steer' }, { attachments: [{}] }]) {
    const session = new ClientSession()
    session.rpc = async () => failed
    const { requestId } = session.beginSubmission(plain)
    await session.prompt(content, plain.mode, undefined, requestId)
    assert.notEqual(session.beginSubmission({ ...plain, ...next }).requestId, requestId)
    assert.notEqual(session.beginSubmission(plain).requestId, requestId)
  }
  const session = new ClientSession()
  const receipt = Promise.withResolvers()
  session.rpc = () => receipt.promise
  const { requestId } = session.beginSubmission(plain)
  const pending = session.prompt(content, plain.mode, undefined, requestId)
  session.beginSubmission(plain)
  receipt.resolve(failed)
  await pending
  assert.notEqual(session.beginSubmission(plain).requestId, requestId)
})

test('attachments stay with the draft until the receipt, then retire once using their original refs', async () => {
  const attachments = [{ id: 'image' }, { id: 'file' }]
  const wire = [{ type: 'image' }, { type: 'file' }]
  const observed = { reason: 'observed', attachments: [{ hash: 'image' }, { hash: 'file' }] }
  const unobserved = { reason: 'failed' }
  for (const [response, retirement, before] of [
    [ok, observed, true], [ok, observed, false], [ok, unobserved, true],
    [ok, unobserved, false], [failed, observed, true], [failed, observed, false], [failed, unobserved, true],
  ]) {
    const actions = []
    const receipt = Promise.withResolvers()
    const inFlight = Promise.withResolvers()
    const session = new ClientSession()
    session.sessionId = 's1'
    const signal = new AbortController().signal
    const owner = {
      serialize: async () => wire,
      settleSubmittedAttachments: (...args) => actions.push(['observed', ...args]),
      releaseDraftAttachments: (...args) => actions.push(['release', ...args]),
    }
    session.rpc = args => { inFlight.resolve(args); return receipt.promise }
    const pending = send.call(owner, session, '', attachments, 'queue', signal, () => actions.push(['accept']))
    const request = await inFlight.promise
    assert.equal(request.content, wire)
    assert.equal(request.signal, signal)
    if (retirement === observed) session.localSubmissions.get(request.requestId).accepted = true
    if (before) session.retire(request.requestId, retirement)
    assert.deepEqual(actions, [])
    receipt.resolve(response)
    assert.equal((await pending).kind, response.ok ? 'success' : 'error')
    if (!before) {
      assert.deepEqual(actions, response.ok ? [['accept']] : [])
      session.retire(request.requestId, retirement)
    }
    const expected = retirement === observed ? ['observed', 's1', attachments, retirement] : ['release', attachments]
    assert.deepEqual(actions, response.ok ? [['accept'], expected] : [])
    assert.equal(session.dshRetry, undefined)
  }
})

test('serialization failure abandons the echo and leaves uploaded drafts available', async () => {
  const session = new ClientSession()
  session.rpc = () => assert.fail('preparation must finish before RPC')
  const error = new Error('could not encode the image')
  const owner = {
    serialize: async () => { throw error },
    releaseDraftAttachments: () => assert.fail('the composer still owns the drafts'),
  }
  await assert.rejects(send.call(owner, session, '', [{}], 'queue', undefined, undefined), error)
  assert.equal(session.localSubmissions.size, 0)
  assert.equal(session.submissionCallbacks.size, 0)
})
