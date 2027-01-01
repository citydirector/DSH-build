// Usage: node portable/patch-desktop-prompt.mjs <upstream root>
// Why: the first hasPromptRequest scan can monopolize the Host. Yield between bounded
// slices and confirm the JSONL writer cursor before returning a successful RPC.
// The SessionData seed flush is unsafe after publication. Use the live writer only.
// DSH_DESKTOP_DURABLE_PROMPTS=1 enables the desktop path. Other providers stay native.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

export async function dshPrompt(commands, request, source, signal, proc, failure) {
  const { ctx } = commands
  const now = () => Math.round(proc.uptime() * 1000)
  const row = { at: now(), resolveMs: 0, indexMs: 0, admitMs: 0, flushMs: 0, totalMs: 0, outcome: 'error' }
  try {
    const agent = await commands.resolveAgent(request.sessionId)
    const { session } = agent
    row.resolveMs = now() - row.at
    const start = now()
    const end = session.seq
    let offset = commands.promptReceipts.get(session)?.offset ?? 0
    while (offset + 256 < end) {
      signal.throwIfAborted()
      commands.hasPromptRequest(session, request.requestId, offset + 256)
      await new Promise(resolve => setImmediate(resolve))
      offset = commands.promptReceipts.get(session).offset
    }
    signal.throwIfAborted()
    commands.hasPromptRequest(session, request.requestId)
    row.indexMs = now() - start
    const owner = service => service?.[Symbol.for('cordis.original')] ?? service
    const persistence = () => owner(ctx.get('sessionPersistence'))
    const store = persistence()
    const current = () => store != null && ctx.agents.get(request.sessionId) === agent && persistence() === store
    if (!current()) throw failure()
    const writer = store?.dshPromptWriter?.(session.id)
    if (store?.dshPromptWriter && !writer) throw failure()
    const admitted = now()
    const result = await commands.dshAdmitPrompt(request, source, agent, signal, () => {
      if (!current() || (writer && store.dshPromptWriter(session.id) !== writer)) throw failure()
    })
    row.admitMs = now() - admitted
    if (writer) {
      const through = session.seq
      const startFlush = now()
      const matches = () => current() && store.dshPromptWriter(session.id) === writer
      let timer
      try {
        if (!matches() || !commands.hasPromptRequest(session, request.requestId)) throw failure()
        await Promise.race([store.tracker.settleWriter(session.id), new Promise((_, reject) => {
          timer = setTimeout(() => reject(failure()), 15000)
          timer.unref?.()
        })])
        if (!matches() || !Number.isSafeInteger(writer.state.cursor) || writer.state.cursor < through) throw failure()
      } catch { row.outcome = 'unconfirmed'; throw failure() } finally {
        clearTimeout(timer)
        row.flushMs = now() - startFlush
      }
    }
    row.outcome = writer ? 'stored' : 'native'
    return result
  } finally {
    row.totalMs = now() - row.at
    try { proc[Symbol.for('dsh-build.desktop.health')]?.prompt?.(row) } catch { /* Recording cannot change admission. */ }
  }
}

const label = 'patch-desktop-prompt'
const edit = (name, from, ...to) => ({ name, from, to: to.join('\n') })
export function promptEdits(kind, q = '"') {
  if (kind === 'jsonl') return [edit('identify live JSONL writer', 'async list(options) {',
    'dshPromptWriter(id) {',
    '  const writer = this.tracker.writers.get(id);',
    `  return writer?.access === ${q}write${q} && !writer.closeCompletion ? writer : undefined;`,
    '}', 'async list(options) {')]
  if (kind !== 'controller') throw Error('unknown prompt target')
  return [
    edit('propagate cancellation', 'return this.commands.prompt(request, source);', 'return this.commands.prompt(request, source, signal);'),
    edit('managed admission', 'async prompt(request, source) {\n\t\tconst agent = await this.resolveAgent(request.sessionId);',
      'async prompt(request, source, signal) {',
      `  if (signal && request.content.length && process.env.DSH_DESKTOP_DURABLE_PROMPTS === ${q}1${q} && process.env.DSH_DESKTOP_REQUIRE_PERSISTENCE !== ${q}0${q}) {`,
      `    return (${dshPrompt.toString()})(this, request, source, signal, process, () => new RemoteError(${q}session/agent-busy${q}, ${q}Message storage unconfirmed. Check the session before resending.${q}, {reason:${q}STORAGE_UNCONFIRMED${q}}));`,
      '  }', '  return this.dshAdmitPrompt(request, source, await this.resolveAgent(request.sessionId));',
      '}', 'async dshAdmitPrompt(request, source, agent, signal, checkWriter) {'),
    edit('cancel before append', 'const message = createUserMessage({\n\t\t\t\t\t\tcontent,\n\t\t\t\t\t\tsource',
      'signal?.throwIfAborted();', '\t\t\t\t\tcheckWriter?.();', '\t\t\t\t\tconst message = createUserMessage({', '\t\t\t\t\t\tcontent,', '\t\t\t\t\t\tsource'),
    edit('limit receipt scan', 'hasPromptRequest(session, requestId) {', 'hasPromptRequest(session, requestId, end = session.seq) {'),
    edit('only read pending slice', 'if (receipts.offset !== session.seq) {\n\t\t\tfor (const event of session.snapshotEvents(receipts.offset)) {',
      'if (receipts.offset < end) {', '\t\t\tfor (const event of session.snapshotEvents(receipts.offset, end)) {'),
    edit('advance actual slice', 'receipts.offset = session.seq;', 'receipts.offset = end;'),
  ]
}

export function patchPrompt(raw, kind) {
  const text = raw.replaceAll('\r\n', '\n')
  const edits = promptEdits(kind, text.includes("'session/agent-busy'") || text.includes("this.access !== 'write'") ? "'" : '"')
  const marked = text.includes(kind === 'jsonl' ? 'dshPromptWriter(id)' : 'dshAdmitPrompt(')
  let base = text
  if (marked) for (const e of edits) {
    if (countOccurrences(base, e.to) !== 1) throw Error(`${label}: partial ${e.name}`)
    base = base.replace(e.to, () => e.from)
  }
  const out = applyEditsToText(base, edits, label, kind)
  if (out.applied.length !== edits.length || (marked && out.text !== text)) throw Error(`${label}: incomplete ${kind}`)
  return raw.includes('\r\n') ? out.text.replaceAll('\n', '\r\n') : out.text
}

export function verifyPrompt(raw, kind) {
  if (patchPrompt(raw, kind) !== raw) throw Error(`${label}: missing ${kind}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error('missing source root')
  const plan = [['jsonl', 'session/session-persistence-jsonl'], ['controller', 'api/session-controller']].map(([kind, dir]) => {
    const path = resolve(process.argv[2], 'packages', dir, 'lib/index.js')
    const raw = readFileSync(path, 'utf8')
    const output = patchPrompt(raw, kind)
    verifyPrompt(output, kind)
    return { path, raw, output }
  })
  for (const entry of plan) if (entry.raw !== entry.output) writeFileSync(entry.path, entry.output)
}
