import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clientEdits, patchClientText } from '../portable/patch-lazy-client.mjs'
import { patchLazyModule, verifyLazyHistory } from '../portable/patch-lazy-history.mjs'
import { browseHistory, decodeHistoryRow, readStoredWindow, verifyHistoryWindow } from '../portable/lib/history-window.mjs'

const revision = 'a'.repeat(64)
const signal = new AbortController().signal
const address = { kind: 'session', sessionId: 'example' }
const spec = { address, maxMessages: 100, activate: true, assistantStream: true, dshTail: 'tail-v1' }
const header = { id: 'example', version: 4, cwd: 'project', isSeeded: false, delegationDepth: 0 }
const events = [{ seq: 50, type: 'plugin:extension' }, { seq: 51, type: 'turn/end' }]
const page = { events, hasMore: true, throughSeq: 51, revision, header }
const paginate = (rows, before, max, through, window) => {
  assert.equal(rows.length, 52)
  assert.equal(rows[50], events[0])
  assert.equal(through, 51)
  assert.equal(window, undefined)
  assert.equal(max, 12)
  return { events: rows.slice(50, 52), hasMore: true }
}
const api = { enabled: true, verify: verifyHistoryWindow, paginate, validate: (a, p) => { assert.deepEqual(a, address); assert.equal(p.header, header) }, records: rows => rows.map(event => ({ event })) }
function fixture() {
  const ctx = { sessions: new Map(), sessionQuery: { async dshBrowseHistory(id, req) {
    assert.equal(id, header.id)
    return req.beforeSeq && req.dshTail !== revision ? null : page
  } }, sessionProjections: { getProjectionsFromCache: () => undefined } }
  return ctx
}

test('native address and record mapping are authoritative for both page directions', async () => {
  const ctx = fixture()
  const preview = await browseHistory(ctx, spec, signal, api)
  assert.equal(preview.type, 'history-preview')
  assert.equal(preview.records[0].event, events[0])
  assert.equal(preview.dshTail, revision)
  assert.equal('projections' in preview, false)
  const earlier = { address, throughSeq: 51, beforeSeq: 52, maxMessages: 50, dshTail: preview.dshTail }
  const older = await browseHistory(ctx, earlier, signal, api)
  assert.deepEqual(older.records, preview.records)
  assert.equal('header' in older, false)
  assert.equal(await browseHistory(ctx, { ...earlier, dshTail: 'b'.repeat(64) }, signal, api), null)
  await assert.rejects(browseHistory(ctx, spec, signal, { ...api, validate() { throw Error('denied') } }), /denied/)
})

test('a changed native page boundary or unavailable source cannot publish a partial window', async () => {
  for (const paginate of [rows => ({ events: rows.slice(49, 52), hasMore: true }), rows => rows[49], rows => ({ events: rows.slice(50, 52), hasMore: false })]) {
    assert.equal(await browseHistory(fixture(), spec, signal, { ...api, paginate }), null)
  }
})

test('only a complete projection cache at this cursor is eligible', async () => {
  const ctx = fixture()
  const state = { asOfSeq: 51, meta: { extension: { seq: 51, error: false } }, values: { extension: 1 } }
  ctx.sessionProjections.getProjectionsFromCache = () => state
  const open = async () => (await browseHistory(ctx, spec, signal, api)).projections
  assert.deepEqual(await open(), { asOfSeq: 51, values: state.values })
  state.meta.extension.error = true
  assert.equal(await open(), undefined)
  state.meta.extension.error = false
  state.meta.extension.seq--
  assert.equal(await open(), undefined)
  state.meta.extension.seq++
  state.asOfSeq--
  assert.equal(await open(), undefined)
})

test('unsupported clients, subagents, inactive negotiation, and live sessions never probe the disk', async () => {
  const ctx = fixture()
  let calls = 0
  ctx.sessionQuery.dshBrowseHistory = () => { calls++; return page }
  for (const patch of [{ dshTail: undefined }, { dshTail: 'new-protocol' }, { activate: false }, { assistantStream: false }, { address: { kind: 'subagent' } }, { throughSeq: 51 }]) {
    assert.equal(await browseHistory(ctx, { ...spec, ...patch }, signal, api), null)
  }
  assert.equal(await browseHistory(ctx, spec, signal, { ...api, enabled: false }), null)
  ctx.sessions.set(header.id, {})
  assert.equal(await browseHistory(ctx, spec, signal, api), null)
  assert.equal(calls, 0)
  ctx.sessions.clear()
  ctx.sessionQuery.dshBrowseHistory = () => { ctx.sessions.set(header.id, {}); return page }
  assert.equal(await browseHistory(ctx, spec, signal, api), null)
})

test('cancellation propagates through slow reads and never falls through to full recovery', async () => {
  const ctx = fixture()
  const controller = new AbortController()
  ctx.sessionQuery.dshBrowseHistory = () => { controller.abort(); return page }
  await assert.rejects(browseHistory(ctx, spec, controller.signal, api), { name: 'AbortError' })
  await assert.rejects(browseHistory(ctx, spec, controller.signal, api), { name: 'AbortError' })
})

test('row decoder delegates to native admission and range validation without stripping plugin fields', () => {
  const calls = []
  const decode = obj => decodeHistoryRow(JSON.stringify(obj), new Set(['user/message']), row => calls.push(row.type), x => x, row => Object.freeze(row))
  const base = { seq: 8, time: 1, type: 'plugin:extension', data: { custom: 'kept' }, ignorable: true }
  assert.deepEqual(decode(base), base)
  assert.ok(Object.isFrozen(decode({ ...base, type: 'user/message', sourceEventSeqs: [3, 5] })))
  assert.deepEqual(calls, ['plugin:extension', 'user/message'])
  for (const patch of [{ seq: -1 }, { ignorable: false }, { unrecognized: 1 }, { data: undefined }, { sourceEventSeqs: [8] }, { sourceEventSeqs: [3, 3] }]) {
    assert.throws(() => decode({ ...base, ...patch }))
  }
})

function disk() {
  const info = { isFile: () => true, revision: 'first' }
  const source = { header, formatStatus: 'current', location: { kind: 'jsonl', path: 'log' }, sizeBytes: 18 * 1024 * 1024, revision: 'first' }
  const stats = { opens: 0, closes: 0 }
  const store = { tracker: { writers: new Map(), pending: new Map(), reservations: new Map() }, compression: 'zstd', stat: () => source, locate: () => source.location }
  const io = { token: () => revision, fileRevision: i => i.revision, lstat: () => info, open() {
    stats.opens++
    return { stat: () => info, close() { stats.closes++ } }
  }, readHeader: () => header, sameHeader: (a, b) => a === b, readTail: () => page }
  return { info, source, store, stats, io, read: (request = spec) => readStoredWindow(store, header.id, request, signal, io) }
}

test('only idle, unseeded, current V4 compressed logs qualify', async () => {
  const ok = disk()
  assert.equal((await ok.read()).revision, revision)
  assert.deepEqual(ok.stats, { opens: 1, closes: 1 })
  for (const change of [{ version: 5 }, { delegationDepth: 1 }, { parentSession: 'parent' }, { origin: 'side' }, { isSeeded: true }, { id: 'other' }]) {
    const d = disk()
    d.source.header = { ...header, ...change }
    assert.equal(await d.read(), null)
    assert.equal(d.stats.opens, 0)
  }
  for (const key of ['writers', 'pending', 'reservations']) {
    const d = disk()
    d.store.tracker[key].set(header.id, null)
    assert.equal(await d.read(), null)
    assert.equal(d.stats.opens, 0)
  }
})

test('revision changes, new writers, identity changes and unbalanced logs discard the whole page and close the handle', async () => {
  for (const change of [d => { d.info.revision = 'second' }, d => d.store.tracker.writers.set(header.id, {}), d => { d.io.readHeader = () => ({}) }, d => { d.io.readTail = () => ({ ...page, events: [{ seq: 51, type: 'turn/start' }] }) }, d => { d.io.readTail = () => ({ ...page, events: [{ seq: 52, type: 'turn/end' }] }) }]) {
    const d = disk()
    const read = d.io.readTail
    d.io.readTail = () => { change(d); return read() }
    const wrapped = d.io.readTail
    change(d)
    if (d.io.readTail === wrapped) { d.info.revision = 'first'; d.store.tracker.writers.clear() }
    assert.equal(await d.read(), null)
    assert.deepEqual(d.stats, { opens: 1, closes: 1 })
  }
  const d = disk()
  d.io.readTail = () => { throw Error('disk') }
  await assert.rejects(d.read(), /disk/)
  assert.equal(d.stats.closes, 1)
})

test('all client edits require unique anchors and complete, repeatable installation', () => {
  for (const file of new Set(clientEdits.map(e => e.file))) {
    const anchors = clientEdits.filter(e => e.file === file).map(e => e.from)
    const raw = anchors.join('\n// separator\n')
    const patched = patchClientText(file, raw)
    assert.equal(patchClientText(file, patched), patched)
    for (const anchor of anchors) {
      assert.throws(() => patchClientText(file, raw.replace(anchor, 'drift')))
      assert.throws(() => patchClientText(file, raw + '\n' + anchor))
      const edit = clientEdits.find(e => e.file === file && e.from === anchor)
      assert.throws(() => patchClientText(file, patched.replace(edit.to, 'drift')))
    }
  }
})

test('skill warmup waits for readiness without caching a preview as an empty catalog', async () => {
  const file = 'packages/client/ui-skill/src/client/index.ts'
  const warm = clientEdits.find(e => e.file === file && e.name === 'skip automatic skill reads in history previews').to
  const source = [
    'export function warm(sessions, fetches, fetchCatalog, session) {', warm, '}',
  ].join('\n')
  const runtime = await import('data:text/javascript,' + encodeURIComponent(source))
  for (const mode of ['preview', 'open', 'error', 'child', 'cached', 'rejected']) {
    const ready = Promise.withResolvers()
    const calls = [], fetches = new Map()
    if (mode === 'cached') fetches.set('id', {})
    const state = { openState: 'loading' }
    const sessions = {
      subagentAddress: () => mode === 'child' ? {} : undefined,
      async using(id, options, run) {
        calls.push([id, options.source])
        await ready.promise
        if (mode === 'rejected') throw Error('released')
        await run({ binding: { session: { getSnapshot: () => state } } })
      },
    }
    const fetch = id => { calls.push(id); return { promise: Promise.resolve() } }
    runtime.warm(sessions, fetches, fetch, { sessionId: 'id' })
    const early = mode === 'child' || mode === 'cached' ? [] : [['id', 'skillCatalog']]
    assert.deepEqual(calls, early)
    state.openState = mode === 'error' ? 'error' : 'open'
    if (mode === 'preview') state.dshOpenHistory = () => assert.fail('activated preview')
    ready.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, mode === 'open' ? [...early, 'id'] : early)
    if (mode === 'preview') assert.equal(fetches.size, 0)
  }
})

test('history preview translates both labels through the active conversation locale', async () => {
  const dir = 'packages/client/ui-conversation/src/client/'
  const view = patchClientText(dir + 'skeleton/ConversationContent.tsx', '      {inputBar}')
  assert.doesNotMatch(view, /document[.]documentElement|navigator[.]language/)
  const keys = [...view.matchAll(/t[(]'([^']+)'[)]/g)].map(match => match[1])
  assert.deepEqual(keys, ['historyPreview.notice', 'historyPreview.open'])
  const locales = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
  const file = dir + 'locales.ts'
  const raw = locales.map(lang => `export const ${lang} = {}`).join('\n')
  for (const key of keys) {
    const collision = raw.replace('zh = {', `zh = { '${key}': 'other' `)
    assert.throws(() => patchClientText(file, collision), /conflicting history preview labels/)
  }
  const source = patchClientText(file, raw)
  const dict = await import('data:text/javascript,' + encodeURIComponent(source))
  for (const lang of locales) {
    const [notice, action] = keys.map(key => dict[lang][key])
    assert.match(notice, lang === 'zh' ? /只读浏览/u : /read.only/i)
    assert.equal(action, lang === 'zh' ? '完整打开' : 'Open fully')
  }
})

test('history preview resolves the card width inside the composer side clearance', () => {
  const root = 'packages/client/ui-conversation/src/client/skeleton/'
  const view = patchClientText(root + 'ConversationContent.tsx', '      {inputBar}')
  assert.match(view, /className=\{css\.historyPreviewFrame\}>\s*<div className=\{css\.historyPreview\} data-dsh-history="tail-v1"/)
  const css = patchClientText(root + 'ConversationRoot.module.css', '.composerStack {')
  assert.match(css, /\.historyPreviewFrame \{[^}]*padding-inline: var\(--dsh-composer-side-clearance\);/)
  const preview = css.match(/\.historyPreview \{([^}]*)\}/)[1]
  assert.ok(preview.includes('box-sizing: border-box;'))
  assert.ok(preview.includes('width: 100%;'))
  assert.ok(preview.includes('max-width: var(--dsh-composer-card-max-width);'))
  assert.ok(preview.includes('margin-inline: auto;'))
  assert.match(css, /\.historyPreview span \{[^}]*overflow-wrap: anywhere;/)
  assert.match(css, /\.historyPreview button \{[^}]*flex: none;/)
})

test('stale preview markup and styles cannot receive a second banner', () => {
  const root = 'packages/client/ui-conversation/src/client/skeleton/'
  const view = '<div className={css.historyPreview} />\n      {inputBar}'
  const styles = '.historyPreview { display: flex; }\n.composerStack {'
  assert.throws(() => patchClientText(root + 'ConversationContent.tsx', view), /stale history preview/)
  assert.throws(() => patchClientText(root + 'ConversationRoot.module.css', styles), /stale history preview/)
})

test('only a separate negotiated frame can omit the projection baseline', () => {
  const contract = clientEdits.find(e => e.file.endsWith('/src/types.ts')).file
  const source = clientEdits.filter(e => e.file === contract).map(e => e.from).join('\n')
    + "\n  | {\n    readonly type: 'snapshot'\n    readonly projections: SessionProjectionBaseline\n  }"
  const patched = patchClientText(contract, source)
  assert.ok(patched.endsWith(source.slice(source.indexOf('\n  | {'))))
  assert.match(patched, /type: 'history-preview'[\s\S]*?dshTail: string[\s\S]*?projections\?: SessionProjectionBaseline/)
  assert.equal(patchClientText(contract, patched), patched)
})

test('preview journal omits missing state and preserves native projection baselines', async () => {
  const edits = clientEdits.filter(e => e.file.endsWith('/transport.ts'))
  const output = patchClientText(edits[0].file, edits.map(e => e.from).join('\n'))
  const mapping = edits.find(e => e.from.trim() === 'projections: frame.projections,')
  assert.ok(output.includes(mapping.to))
  assert.ok(!output.includes(mapping.from))
  const code = `export default frame => ({ ${mapping.to} })`
  const { default: journal } = await import('data:text/javascript,' + encodeURIComponent(code))
  assert.deepEqual(journal({}), {})
  const projections = { asOfSeq: 51, values: {} }
  assert.equal(journal({ projections }).projections, projections)
})

async function useEdit(name, wrap) {
  const { to } = clientEdits.find(e => e.name === name)
  const code = wrap(to)
  return (await import('data:text/javascript,' + encodeURIComponent(code))).default
}

async function catalogReader(kind) {
  const retain = clientEdits.find(e => e.name === `keep ${kind}Catalog independent of preview reconnects`).to
  const command = clientEdits.find(e => e.name === 'defer agent-backed command catalog').to
  const source = [
    'export default async (sessions, sessionId, ctx, demand, abort) => {',
    retain,
    "throw state.openError ?? Error('not open')", '}',
    kind === 'command' ? command : 'const result = await ctx.remote.skills.list({ sessionId }, abort.signal)',
    'if (!result.ok) throw Error(result.error.message)',
    'return result.value', '})', '}',
  ].join('\n')
  return (await import('data:text/javascript,' + encodeURIComponent(source))).default
}

test('preview catalogs can settle before the replacement journal, with no passive activation', async () => {
  const command = await catalogReader('command')
  const skill = await catalogReader('skill')
  const finish = await useEdit('leave unrequested commands cold', code => [
    'export default async function (entry, demand) {',
    'const epoch = entry.epoch, sessionId = 1', code,
    'entry.commands = commands', "entry.state = 'ready'", '}',
  ].join('\n'))
  const calls = [], history = Promise.withResolvers()
  const states = new Map([
    [1, { openState: 'open', dshOpenHistory() { calls.push('restore'); return history.promise } }],
    [2, { openState: 'open' }],
  ])
  const sessions = {
    binding: id => ({ session: { getSnapshot: () => states.get(id) } }),
    async using(id, options, run) {
      assert.equal(options.connection, id === 2)
      if (options.connection && id === 1) await history.promise
      return run({ binding: this.binding(id) })
    },
  }
  let denied = true
  const ctx = { remote: {
    commands: { list(id) {
      calls.push(`commands ${id}`)
      if (denied) return { ok: false, error: { message: 'denied' } }
      return { ok: true, value: [`compact ${id}`] }
    } },
    skills: { list({ sessionId }, signal) {
      signal.throwIfAborted()
      calls.push(`skills ${sessionId}`)
      return { ok: true, value: [`sample ${sessionId}`] }
    } },
  } }
  const directory = { fetchCommands: (id, demand) => command(sessions, id, ctx, demand), finish }
  const entry = { epoch: 1, commands: ['stale'], state: 'pending' }
  await directory.finish(entry, false)
  assert.equal(entry.state, 'cold')
  assert.deepEqual(entry.commands, [])
  assert.deepEqual(calls, [])
  await assert.rejects(directory.finish(entry, true), /denied/)
  assert.deepEqual(calls, ['commands 1'])
  denied = false
  await directory.finish(entry, true)
  assert.equal(entry.state, 'ready')
  assert.deepEqual(entry.commands, ['compact 1'])
  assert.deepEqual(calls, ['commands 1', 'commands 1', 'restore'])
  states.get(1).openState = 'loading'
  const abort = new AbortController()
  assert.deepEqual(await Promise.all([
    command(sessions, 1, ctx, true), skill(sessions, 1, ctx, true, abort), command(sessions, 2, ctx, true),
  ]), [['compact 1'], ['sample 1'], ['compact 2']])
  abort.abort()
  await assert.rejects(skill(sessions, 1, ctx, true, abort), { name: 'AbortError' })
  states.set(1, { ...states.get(1), openState: 'error', openError: Error('open failed') })
  await assert.rejects(command(sessions, 1, ctx, true), /open failed/)
  await assert.rejects(skill(sessions, 1, ctx, true, new AbortController()), /open failed/)
  assert.deepEqual(calls.slice(3), ['commands 1', 'skills 1', 'commands 2'])
  history.resolve()
})

test('a late command response cannot reopen a replaced preview', async () => {
  const command = await catalogReader('command')
  const listing = Promise.withResolvers()
  let refreshes = 0
  const preview = () => ({ openState: 'open', dshOpenHistory: async () => { refreshes++ } })
  let state = preview()
  const binding = { session: { getSnapshot: () => state } }
  const sessions = { binding: () => binding, using: (id, options, fn) => fn({ binding }) }
  const pending = command(sessions, 1, { remote: { commands: { list: () => listing.promise } } }, true)
  state = preview()
  listing.resolve({ ok: true, value: ['compact'] })
  assert.deepEqual(await pending, ['compact'])
  assert.equal(refreshes, 0)
})

test('unrecorded presets refresh once on native open and stop with the binding', async () => {
  const start = clientEdits.find(e => e.name === 'bind composition to the active generation').to
  const stop = clientEdits.find(e => e.name === 'release composition listener').to
  const bind = await useEdit('refresh preset after native open', code => [
    'export default (binding, seat) => {', start.slice(0, start.indexOf('const seat =')),
    code.slice(0, code.indexOf('const stop =')),
    'return () => {', stop.slice(0, stop.indexOf('stop()')), '}', '}',
  ].join('\n'))
  let state, listener, requests = 0
  state = { openState: 'loading' }
  const session = { getSnapshot: () => state, subscribe(fn) { listener = fn; return () => { listener = undefined } } }
  const unbind = bind({ session }, { load() { requests++ } })
  state = { openState: 'open', dshOpenHistory() {} }
  listener()
  state = { openState: 'loading' }
  listener()
  assert.equal(requests, 0)
  state = { openState: 'open' }
  listener()
  listener()
  assert.equal(requests, 1)
  unbind()
  assert.equal(listener, undefined)
})

test('host adapter fails closed on a partial patch and missing or duplicate symbols', () => {
  const raw = ['var SessionQueryEngine = class extends Service {', 'this._observations = new SessionObservationReader(ctx, preparedSessionCacheSize);', 'async loadSource(sessionId, signal) {}', 'observeSession(sessionId, options = {}) {', 'return this._observations.read(sessionId, options);', '}', '}'].join('\n')
  const patched = patchLazyModule(raw, 'query')
  assert.equal(patchLazyModule(patched, 'query'), patched)
  assert.throws(() => patchLazyModule(raw.replace('loadSource', 'loadElsewhere'), 'query'))
  assert.throws(() => patchLazyModule(raw + raw, 'query'))
  assert.throws(() => patchLazyModule(patched.replace('dshBrowseHistory', 'drift'), 'query'))
  assert.throws(() => verifyLazyHistory(() => ''), /compiled preview client/)
})

test('reject compiled clients that only defer warmup but still wait for history', () => {
  const read = path => path.includes('ui-commands') ? 'dshOpenHistory {source:`commandCatalog`,connection:!preview} [ui-commands] history refresh failed'
    : path.includes('ui-skill') ? 'dshOpenHistory {source:`skillCatalog`} {connection:true}' : 'dshOpenHistory data-dsh-history tail-v1 historyPreview.notice historyPreview.open'
  assert.throws(() => verifyLazyHistory(path => read(path).replace('historyPreview.notice', '')), /compiled preview client/)
  assert.throws(() => verifyLazyHistory(read), /skill catalog still depends/)
  assert.throws(() => verifyLazyHistory(path => read(path).replace('commandCatalog', 'other')), /commands catalog still depends/)
  assert.throws(() => verifyLazyHistory(path => read(path).repeat(2)), /commands catalog still depends/)
  assert.throws(() => verifyLazyHistory(path => read(path).replace('[ui-commands]', '')), /missing background history refresh/)
})

test('both build pipelines patch before packaging and check the final product', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  const desktop = read('portable/build-desktop.mjs')
  assert.match(desktop, /patch-lazy-client.*patch-ptc-history.*patch-lazy-history/s)
  assert.match(read('portable/verify-desktop.mjs'), /verifyLazyHistory[(]path/)
  assert.match(read('ci/portable/apply-fixes.ps1'), /patch-ptc-history', 'patch-lazy-history/)
  assert.match(read('ci/portable/smoke-boot.ps1'), /patch-lazy-history.*--verify/)
  assert.match(read('.github/workflows/build-harness.yml'), /patch-lazy-client.mjs/)
})
