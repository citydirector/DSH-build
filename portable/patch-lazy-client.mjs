// Usage: node portable/patch-lazy-client.mjs <upstream root>
// Only the Web journal opts into read-only cold windows. It owns cancellation, version
// pinning and resubscription. Other consumers retain the ordinary activation contract.
// DSH_LAZY_HISTORY=0 on the Host keeps every opening on the native path.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

const base = 'packages/api/session-controller/src/client/'
const ui = 'packages/client/ui-conversation/src/client/skeleton/'
const contract = 'packages/api/session-controller/src/types.ts'
const transport = base + 'transport.ts'
const snapshot = base + 'contract/snapshot.ts'
const session = base + 'sessions/session.ts'
const edit = (file, name, from, ...lines) => ({ file, name, from, to: lines.join('\n') })
export const clientEdits = [
  edit(contract, 'pin older page requests', 'export interface SessionPageRequest {',
    'export interface SessionPageRequest {',
    '  readonly dshTail?: string'),
  edit(contract, 'optional preview negotiation', "export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {",
    "export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {",
    '  readonly dshTail?: string'),
  edit(contract, 'pin older page responses', 'export interface SessionEventsPage extends SessionPage {',
    'export interface SessionEventsPage extends SessionPage {',
    '  readonly dshTail?: string'),
  edit(contract, 'keep the native snapshot complete', 'export type SessionFollowFrame =',
    'export type SessionFollowFrame =',
    '  | {',
    "    readonly type: 'history-preview'",
    '    readonly dshTail: string',
    '    readonly header: SessionWireHeader',
    '    readonly cursor: number',
    '    readonly records: readonly SessionHistoryRecord[]',
    '    readonly hasMore: boolean',
    '    readonly projections?: SessionProjectionBaseline',
    '    readonly assistantStream: SessionAssistantStreamBaseline',
    '  }'),
  edit(transport, 'accept only negotiated history previews', "      if (frame.type === 'snapshot') {",
    "      if (frame.type === 'history-preview' && (!this.dshBrowse || !/^[a-f0-9]{64}$/.test(frame.dshTail))) {",
    "        throw new RemoteStreamCarrierError('Unexpected history preview')",
    '      }',
    "      if (frame.type === 'snapshot' || frame.type === 'history-preview') {"),
  edit(transport, 'journal token', 'interface SessionJournalPage extends SessionPage {',
    'interface SessionJournalPage extends SessionPage {',
    '  readonly dshTail?: string'),
  edit(transport, 'negotiate only from the Session view', '    options: SessionEventStreamOptions,',
    '    options: SessionEventStreamOptions,',
    '    private readonly dshBrowse = false,',
    '    private readonly dshReload?: () => void,'),
  edit(transport, 'remember revision', '  private readonly buffered: BufferedRecords',
    '  private readonly buffered: BufferedRecords',
    '  private dshRevision: string | undefined'),
  edit(transport, 'offer preview', '      ...this.repairRequest(request),',
    '      ...this.repairRequest(request),',
    "      ...(this.dshBrowse ? { dshTail: 'tail-v1' } : {}),"),
  edit(transport, 'bind revision', '        assistantRevision = frame.assistantStream.revision',
    '        assistantRevision = frame.assistantStream.revision',
    "        this.dshRevision = frame.type === 'history-preview' ? frame.dshTail : undefined"),
  edit(transport, 'publish revision', '            header: frame.header,',
    '            header: frame.header,',
    '            ...(this.dshRevision === undefined ? {} : { dshTail: this.dshRevision }),'),
  edit(transport, 'omit an unavailable projection baseline', '            projections: frame.projections,',
    '            ...(frame.projections === undefined ? {} : { projections: frame.projections }),'),
  edit(transport, 'pin pages', '      { address: this.address, throughSeq, ...request },',
    '      { address: this.address, throughSeq, ...request,',
    '        ...(this.dshRevision === undefined ? {} : { dshTail: this.dshRevision }) },'),
  edit(transport, 'reject a stale contiguous page', '    for (const record of result.value.records) assertSessionWireEvent(record.event)',
    '    if (this.dshRevision !== undefined && this.dshRevision !== result.value.dshTail) {',
    '      if (!signal.aborted) this.dshReload?.()',
    "      throw new RemoteStreamCarrierError('Session history changed during browsing')",
    '    }',
    '    for (const record of result.value.records) assertSessionWireEvent(record.event)'),
  edit(snapshot, 'optional restore action', 'export interface SessionSnapshot {',
    'export interface SessionSnapshot {',
    '  /** Restore all projection state and reconnect with ordinary activation. */',
    '  readonly dshOpenHistory?: () => Promise<void>'),
  edit(session, 'coalesce explicit activation', '  private running = false',
    '  private running = false',
    '  private dshPreview = false',
    '  private dshFull = false',
    '  private dshRestore: Promise<void> | undefined',
    '  private readonly dshOpenHistory = (): Promise<void> => {',
    '    if (this.dshRestore !== undefined) return this.dshRestore',
    '    if (!this.dshPreview) return Promise.resolve()',
    '    this.dshFull = true',
    '    this.dshRestore = this.resync().finally(() => { this.dshRestore = undefined })',
    '    return this.dshRestore',
    '  }'),
  edit(session, 'enter native mode before sending', '    this.promptError = null\n    this.lastAgentError = null',
    '    if (this.dshPreview || this.dshRestore !== undefined) {',
    '      await this.dshOpenHistory()',
    '      if (this.openError !== null) {',
    '        if (requestId !== undefined) this.retireFailedSubmission(requestId)',
    "        this.promptError = { op: 'send', error: this.openError }",
    '        this.notifier.markDirty()',
    '        return { ok: false, error: this.openError }',
    '      }',
    '    }',
    '    this.promptError = null',
    '    this.lastAgentError = null'),
  edit(session, 'opt into the passive view', '    })\n    this.events = events\n    try {',
    '    }, !this.dshFull && !this.running && this.address === undefined, () => {',
    '      if (this.events === events && generation === this.openGeneration) void this.dshOpenHistory()',
    '    })',
    '    this.events = events',
    '    try {'),
  edit(session, 'keep cached states non-authoritative', '        this.handleDirectory(change.page.header?.cwd)',
    '        this.dshPreview = change.page.dshTail !== undefined',
    '        this.handleDirectory(change.page.header?.cwd)',
    '        if (this.dshPreview && change.page.projections !== undefined) {',
    '          this.projections.applyCached(change.page.projections.values)',
    '        }'),
  edit(session, 'only seed complete projections', '          change.page.projections === undefined ? undefined : projectionsBaseline(change.page.projections),',
    '          this.dshPreview || change.page.projections === undefined ? undefined : projectionsBaseline(change.page.projections),'),
  edit(session, 'return to the active feed', '    this.running = running\n    this.notifier.markDirty()',
    '    this.running = running',
    '    if (running && this.dshPreview) void this.dshOpenHistory()',
    '    this.notifier.markDirty()'),
  edit(session, 'reset on disconnect', '    this.eventSource.replace([], false)',
    '    this.dshPreview = false',
    '    this.dshFull = false',
    '    this.eventSource.replace([], false)'),
  edit(session, 'publish restore action', '      openState: this.openState,',
    '      openState: this.openState,',
    '      ...(this.dshPreview ? { dshOpenHistory: this.dshOpenHistory } : {}),'),
  // Both eager lookups take an Agent parameter. Defer them before the RPC so the
  // gateway can retain its original access checks and normal activation behavior.
  edit('packages/client/ui-commands/src/client/directory.ts', 'separate warmup from demand',
    'export type FetchCommands = (sessionId: SessionId) => Promise<readonly CommandDescriptor[]>',
    'export type FetchCommands = (sessionId: SessionId, demand?: boolean) => Promise<readonly CommandDescriptor[] | undefined>'),
  edit('packages/client/ui-commands/src/client/directory.ts', 'carry command intent',
    '  async refresh(sessionId: SessionId): Promise<void> {',
    '  async refresh(sessionId: SessionId, demand = false): Promise<void> {'),
  edit('packages/client/ui-commands/src/client/directory.ts', 'leave unrequested commands cold',
    '      const commands = await this.fetchCommands(sessionId)\n      if (epoch !== entry.epoch) return',
    '      const commands = await this.fetchCommands(sessionId, demand)',
    '      if (epoch !== entry.epoch) return',
    '      if (commands === undefined) {',
    "        entry.state = 'cold'",
    '        entry.commands = []',
    '        entry.lastError = undefined',
    '        return',
    '      }'),
  edit('packages/client/ui-commands/src/client/directory.ts', 'pull on explicit command use',
    "      if (entry.state !== 'pending') void this.refresh(sessionId)",
    '      signal.throwIfAborted()',
    "      if (entry.state !== 'pending') void this.refresh(sessionId, true)"),
  edit('packages/client/ui-commands/src/client/service.ts', 'track command intent',
    '    this.directory = new CommandDirectory(async (sessionId) => {',
    '    this.directory = new CommandDirectory(async (sessionId, demand) => {'),
  edit('packages/client/ui-commands/src/client/service.ts', 'defer agent-backed command catalog',
    '        const result = await ctx.remote.commands.list(sessionId)',
    '        if (state.dshOpenHistory !== undefined) {',
    '          if (!demand) return undefined',
    '          await state.dshOpenHistory()',
    '          const opened = reference.binding.session.getSnapshot()',
    "          if (opened.openState !== 'open' || opened.dshOpenHistory !== undefined) {",
    "            throw opened.openError ?? new Error('Command catalog requires an open session')",
    '          }',
    '        }',
    '        const result = await ctx.remote.commands.list(sessionId)'),
  edit('packages/client/ui-agent-preset/src/client/seat-store.ts', 'defer unrecorded composition',
    '    private readonly staged: AgentPresetStage = { id: undefined, introduce: false },',
    '    private readonly staged: AgentPresetStage = { id: undefined, introduce: false },',
    '    private readonly canReadComposition: () => boolean = () => true,'),
  edit('packages/client/ui-agent-preset/src/client/seat-store.ts', 'read composition on a native session only',
    '    if (session !== undefined && presetOf(session) === undefined) {',
    '    if (session !== undefined && presetOf(session) === undefined && this.canReadComposition()) {'),
  edit('packages/client/ui-agent-preset/src/client/index.ts', 'bind composition to the active generation',
    '    const seat = new AgentPresetSeatController(ctx, () => {',
    '    const canReadComposition = () => {',
    '      const state = binding.session.getSnapshot()',
    "      return state.openState === 'open' && state.dshOpenHistory === undefined",
    '    }',
    '    const seat = new AgentPresetSeatController(ctx, () => {'),
  edit('packages/client/ui-agent-preset/src/client/index.ts', 'pass composition readiness',
    '    }, staged)\n    seats.set(binding, seat)',
    '    }, staged, canReadComposition)',
    '    seats.set(binding, seat)'),
  edit('packages/client/ui-agent-preset/src/client/index.ts', 'refresh preset after native open',
    '      const stop = ctx.sessions.list.subscribe(() => { void seat.apply() })',
    '      let ready = canReadComposition()',
    '      const stopOpening = binding.session.subscribe(() => {',
    '        const previous = ready',
    '        ready = canReadComposition()',
    '        if (!previous && ready) void seat.load()',
    '      })',
    '      const stop = ctx.sessions.list.subscribe(() => { void seat.apply() })'),
  edit('packages/client/ui-agent-preset/src/client/index.ts', 'release composition listener',
    '        stop()\n        seats.delete(binding)',
    '        stopOpening()',
    '        stop()',
    '        seats.delete(binding)'),
  edit(ui + 'ConversationContent.tsx', 'native history action', '      {inputBar}',
    '      {session?.dshOpenHistory !== undefined && (',
    '        <div className={css.historyPreviewFrame}>',
    '          <div className={css.historyPreview} data-dsh-history="tail-v1">',
    "            <span>{document.documentElement.lang.startsWith('zh') ? '只读浏览 · 发送消息或使用斜杠命令将恢复会话' : 'Browsing history · Sending or using slash commands restores the session'}</span>",
    '            <button type="button" onClick={() => { void session.dshOpenHistory?.() }}>',
    "              {document.documentElement.lang.startsWith('zh') ? '完整打开' : 'Open fully'}",
    '            </button>',
    '          </div>',
    '        </div>',
    '      )}',
    '      {inputBar}'),
  edit(ui + 'ConversationRoot.module.css', 'use the Composer theme', '.composerStack {',
    // Match InputBar.root before resolving the percentage cap used in embedded views.
    '.historyPreviewFrame {',
    '  padding-inline: var(--dsh-composer-side-clearance);',
    '}',
    '.historyPreview {',
    '  box-sizing: border-box;',
    '  width: 100%;',
    '  max-width: var(--dsh-composer-card-max-width);',
    '  margin-inline: auto;',
    '  display: flex;',
    '  align-items: center;',
    '  justify-content: space-between;',
    '  gap: 8px;',
    '  padding: 4px 8px;',
    '  font-size: 12px;',
    '  color: var(--dsw-alias-label-secondary);',
    '}',
    '.historyPreview span {',
    '  min-width: 0;',
    '  overflow-wrap: anywhere;',
    '}',
    '.historyPreview button {',
    '  flex: none;',
    '  padding: 5px 8px;',
    '  background: none;',
    '  border: 0;',
    '  color: var(--dsw-alias-state-business-primary);',
    '  font: inherit;',
    '  cursor: pointer;',
    '}',
    '.historyPreview button:hover { text-decoration: underline; }',
    '.composerStack {'),
]

export function patchClientText(file, raw) {
  const edits = clientEdits.filter(e => e.file === file)
  const text = raw.replaceAll('\r\n', '\n')
  const marked = edits.some(e => text.includes(e.to))
  let original = text
  if (marked) {
    for (const edit of edits) {
      if (countOccurrences(text, edit.to) !== 1) throw new Error(`partial lazy client patch: ${edit.name}`)
      original = original.replace(edit.to, () => edit.from)
    }
  }
  // Earlier preview markup keeps both upstream anchors. Never insert a second banner over it.
  if (file.startsWith(ui) && original.includes('.historyPreview')) {
    throw new Error(`partial lazy client patch: stale history preview in ${file}`)
  }
  const result = applyEditsToText(original, edits, 'lazy client', file)
  if (!edits.length || result.applied.length !== edits.length || (marked && result.text !== text)) throw new Error(`partial lazy client: ${file}`)
  return raw.includes('\r\n') ? result.text.replaceAll('\n', '\r\n') : result.text
}

export function patchClient(root) {
  const changes = []
  for (const file of new Set(clientEdits.map(edit => edit.file))) {
    const path = join(root, file)
    if (!existsSync(path)) throw new Error(`missing upstream client: ${file}`)
    const raw = readFileSync(path, 'utf8')
    const after = patchClientText(file, raw)
    if (raw !== after) changes.push([path, after])
  }
  for (const [path, after] of changes) writeFileSync(path, after)
  return changes.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('missing target root')
  console.log(`patch-lazy-client: ${patchClient(resolve(process.argv[2]))} files changed`)
}
