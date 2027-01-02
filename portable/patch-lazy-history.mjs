// Usage: node portable/patch-lazy-history.mjs <checkout | @deepseek-ai directory> [--verify]
// A browse-only follow must not promote an agent or insert a partial SessionData into caches.
// Patch the shipped Host after patch-ptc-history. Set DSH_LAZY_HISTORY=0 for the native path.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'
import { readHistoryTail } from './lib/history-tail.mjs'
import { decodeHistoryRow, readHistoryHeader, readStoredWindow, browseHistory, verifyHistoryWindow } from './lib/history-window.mjs'

const label = 'patch-lazy-history'
const modules = {
  jsonl: ['session', 'session-persistence-jsonl'],
  persisted: ['session', 'session-data-persisted'],
  query: ['session-query', 'session-query'],
  controller: ['api', 'session-controller'],
}

// The query engine may inherit the native observation reader while adding search. A provider override,
// decorator or new binding must get the same opportunity to restrict reads as before.
function guard(name, methods) {
  return `Object.getPrototypeOf(this) !== ${name}.prototype || ${methods.map(m => `dshOwner(this)?.${m} !== dshNativeHistory.${m}`).join(' || ')}`
}
function capture(name, methods) {
  return `const dshOwner = service => service?.[Symbol.for("cordis.original")];
const dshNativeHistory = { ${methods.map(m => `${m}: ${name}.prototype.${m}`).join(', ')} };`
}
const backend = ['open', 'stat', 'locate', 'findLog', 'readStoredLog']
const data = ['open', 'openHandle', 'openRead', 'assertLive']
const query = ['observeSession']
const snippets = {
  jsonl: [
    'import { decodeSeqRanges as dshRanges, adoptSessionEvent as dshAdopt } from "@deepseek-ai/dsh-session";',
    readHistoryTail, decodeHistoryRow, readStoredWindow, readHistoryHeader,
    'const dshHistoryPositions = new Map();',
    capture('JsonlSessionPersistence', backend),
  ],
  persisted: [capture('PersistedSessionDataService', data)],
  query: [capture('SessionQueryEngine', query),
    'const dshReaders = new WeakMap();',
    'const dshReadMethods = { read: SessionObservationReader.prototype.read, loadSource: SessionObservationReader.prototype.loadSource, statSource: SessionObservationReader.prototype.statSource };'],
  controller: [browseHistory, verifyHistoryWindow,
    'const dshHistoryApi = { enabled: globalThis.process?.env?.DSH_LAZY_HISTORY !== "0", verify: verifyHistoryWindow, paginate, validate: validateObservationAddress, records: pageRecords };'],
}
const insert = (name, from, lines) => ({ name, from, to: lines.join('\n') + '\n' + from })
const edits = {
  persisted: [insert('match persistence', 'async openRead(id, signal) {', [
    'async dshBrowseHistory(id, spec, signal, store) {',
    `  if (${guard('PersistedSessionDataService', data)} || !store || dshOwner(this.ctx.get("sessionPersistence")) !== dshOwner(store)) return null;`,
    '  this.assertLive(id);',
    '  const page = await store.dshBrowseHistory?.(id, spec, signal);',
    '  this.assertLive(id);',
    '  return dshOwner(this.ctx.get("sessionPersistence")) === dshOwner(store) ? page : null;',
    '}',
  ])],
  query: [{ name: 'bind observation reader', from: 'this._observations = new SessionObservationReader(ctx, preparedSessionCacheSize);',
    to: 'this._observations = new SessionObservationReader(ctx, preparedSessionCacheSize);\n\t\tdshReaders.set(this, this._observations);' },
  insert('match data service', 'observeSession(sessionId, options = {}) {', [
    'async dshBrowseHistory(id, spec, signal) {',
    '  const owner = dshOwner(this), reader = dshReaders.get(owner);',
    '  if (!reader || owner.observeSession !== dshNativeHistory.observeSession || this.ctx.sessions.get(id)) return null;',
    '  const observer = owner._observations;',
    '  if (reader !== observer || Object.getPrototypeOf(observer) !== SessionObservationReader.prototype ||',
    '      Object.keys(dshReadMethods).some(key => observer[key] !== dshReadMethods[key])) return null;',
    '  const data = this.ctx.get("sessionData"), store = this.ctx.get("sessionPersistence");',
    '  const page = await data?.dshBrowseHistory?.(id, spec, signal, store);',
    '  return reader === owner._observations && owner.observeSession === dshNativeHistory.observeSession && !this.ctx.sessions.get(id) && dshOwner(data) === dshOwner(this.ctx.get("sessionData")) && dshOwner(store) === dshOwner(this.ctx.get("sessionPersistence")) ? page : null;',
    '}',
  ])],
  controller: [
    insert('negotiate older pages', 'return await this.usingObservation({\n\t\t\t\tsessionId: addressId(request.address),', [
      'if (spec.dshTail && spec.beforeSeq !== void 0) {',
      '  const page = await browseHistory(this.ctx, spec, signal, dshHistoryApi);',
      '  if (page) return page;',
      '}',
    ]),
    insert('keep native queue before opening', 'const observation = __addDisposableResource$2(env_1, await this.historyController.usingObservation({', [
      'if (spec.dshTail === "tail-v1" && spec.beforeSeq === void 0) {',
      '  const preview = await browseHistory(this.ctx, spec, signal, dshHistoryApi);',
      '  if (preview && !this.ctx.sessions.get(sessionId)) {',
      '    signal.throwIfAborted();',
      '    listener.setCursor(preview.cursor);',
      '    if (assistantListener) {',
      '      const {baseline, ordinal} = assistantListener.snapshot();',
      '      preview.assistantStream = baseline;',
      '      assistantListener.setOrdinalCut(ordinal);',
      '    }',
      '    yield preview;',
      '    yield* queue.items();',
      '    return;',
      '  }',
      '}',
    ]),
  ],
}
edits.jsonl = [insert('bounded JSONL access', 'async stat(id, options) {', [
  'async dshBrowseHistory(id, spec, signal) {',
  `  if (${guard('JsonlSessionPersistence', backend)} || SESSION_FORMAT_VERSION !== 4) return null;`,
  '  return readStoredWindow(this, id, spec, signal, {',
  '    lstat, open, fileRevision, scanZstdFrames, positions: dshHistoryPositions, readTail: readHistoryTail, decompress: zstdDecompressSync,',
  '    disk: this.dshDisk, pool: typeof dshPool === \'undefined\' ? undefined : dshPool,',
  '    token: (key, rev) => createHash("sha256").update(JSON.stringify([key, rev])).digest("hex"),',
  '    sameHeader: (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k] === b[k]),',
  '    readHeader: (fd, sig) => readHistoryHeader(fd, sig, scanZstdFrames, zstdDecompressSync, parseHeaderRecord),',
  '    decode: line => decodeHistoryRow(line, KNOWN_SESSION_EVENT_TYPES, assertV4RowAdmission, dshRanges, dshAdopt),',
  '  });',
  '}',
])]
const invariants = {
  jsonl: ['function scanZstdFrames(', 'function parseHeaderRecord(', 'function fileRevision(', 'var JsonlSessionPersistence = class extends SessionPersistence {', 'this.tracker.pendingOf(id)', 'assertV4RowAdmission(decoded, KNOWN_SESSION_EVENT_TYPES)', 'async readStoredLog(', 'function dshBuildZstd('],
  persisted: ['var PersistedSessionDataService = class extends SessionDataService {', 'this.openHandle(id, "read", signal)'],
  query: ['var SessionQueryEngine = class extends Service {', 'return this._observations.read(sessionId, options)', 'async loadSource(sessionId, signal)'],
  controller: ['function validateObservationAddress(', 'function paginate(events, beforeSeq, maxMessages, throughSeq, turnWindow)', 'function pageRecords(events)', 'const spec = resolveHistoryRequest(request);', 'listener.setCursor(opening.cursor)', 'yield* queue.items();'],
}
export function patchLazyModule(source, kind) {
  const text = source.replaceAll('\r\n', '\n')
  const suffix = ['','// dsh-lazy-history-v1', ...snippets[kind], ''].join('\n')
  const applied = text.endsWith(suffix)
  let base = applied ? text.slice(0, -suffix.length) : text
  for (const e of edits[kind]) {
    if (applied && countOccurrences(base, e.to) !== 1) throw new Error(`${label}: missing ${e.name}`)
    if (applied) base = base.replace(e.to, () => e.from)
  }
  if (/dsh-lazy-history-v1|dshBrowseHistory|dshHistoryApi/.test(base)) throw new Error(`${label}: partial ${kind} patch`)
  for (const anchor of invariants[kind]) {
    if (!base.includes(anchor)) throw new Error(`${label}: ${kind} upstream changed at ${anchor}`)
  }
  const result = applyEditsToText(base, edits[kind], label, kind)
  if (result.applied.length !== edits[kind].length) throw new Error(`${label}: incomplete ${kind} patch`)
  const out = result.text + suffix
  if (applied && out !== text) throw new Error(`${label}: inconsistent ${kind} patch`)
  return source.includes('\r\n') ? out.replaceAll('\n', '\r\n') : out
}

export function verifyLazyHistory(read) {
  const controller = read('dsh-api-session-controller/lib/client.js')
  const view = read('dsh-client-ui-conversation/lib/client.js')
  if (!controller.includes('tail-v1') || !controller.includes('dshOpenHistory') ||
    !['data-dsh-history', 'historyPreview.notice', 'historyPreview.open'].every(marker => view.includes(marker))) {
    throw new Error(`${label}: missing compiled preview client`)
  }
  // An eager catalog lookup can force full observation before the first interaction.
  for (const name of ['commands', 'agent-preset', 'skill']) {
    const client = read(`dsh-client-ui-${name}/lib/client.js`)
    if (!client.includes('dshOpenHistory')) throw new Error(`${label}: missing deferred ${name} lookup`)
    if (name === 'agent-preset') continue
    const source = name === 'commands' ? 'commandCatalog' : 'skillCatalog'
    const options = client.match(/\bsource\s*:\s*['"`](?:command|skill)Catalog['"`][^{}]*\bconnection\s*:/gu) ?? []
    if (options.length !== 1 || !options[0].includes(source)) {
      throw new Error(`${label}: ${name} catalog still depends on the preview journal`)
    }
    if (name === 'commands' && !client.includes('[ui-commands] history refresh failed')) {
      throw new Error(`${label}: missing background history refresh`)
    }
  }
  for (const target of ['host', 'remote-client']) {
    const schema = read(`dsh-api-session-controller/lib/typert.${target}.js`)
    if (!schema.includes('history-preview') || countOccurrences(schema, 'dshTail') < 4) throw new Error(`${label}: missing ${target} history schema`)
  }
  for (const [kind, [group, name]] of Object.entries(modules)) {
    const text = read(`dsh-${group === 'api' ? 'api-' : ''}${name}/lib/index.js`)
    if (patchLazyModule(text, kind) !== text) throw new Error(`${label}: ${kind} not installed`)
  }
}

export function patchLazyHistory(root, verify = false) {
  const checkout = existsSync(join(root, 'packages', 'core', 'session'))
  const changed = []
  for (const [kind, [group, name]] of Object.entries(modules)) {
    const file = join(root, ...(checkout ? ['packages', group, name] : [`dsh-${group === 'api' ? 'api-' : ''}${name}`]), 'lib', 'index.js')
    const text = readFileSync(file, 'utf8')
    const after = patchLazyModule(text, kind)
    if (after !== text) changed.push({ file, after })
  }
  if (verify && changed.length) throw new Error(`${label}: missing ${changed.length} modules`)
  if (verify && !checkout) verifyLazyHistory(path => readFileSync(join(root, path), 'utf8'))
  for (const { file, after } of changed) writeFileSync(file, after)
  return changed.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error(`${label}: missing target root`)
  console.log(`${label}: ${patchLazyHistory(resolve(process.argv[2]), process.argv.includes('--verify'))} modules changed`)
}
