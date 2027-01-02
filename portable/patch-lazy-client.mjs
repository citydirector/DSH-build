// Usage: node portable/patch-lazy-client.mjs <upstream root> [--desktop]
// Only the Web journal opts into read-only cold windows. It owns cancellation, version
// pinning and resubscription. Other consumers retain the ordinary activation contract.
// DSH_LAZY_HISTORY=0 on the Host keeps every opening on the native path.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

const base = 'packages/api/session-controller/src/client/'
const conversation = 'packages/client/ui-conversation/src/client/'
const ui = conversation + 'skeleton/'
const contract = 'packages/api/session-controller/src/types.ts'
const transport = base + 'transport.ts'
const snapshot = base + 'contract/snapshot.ts'
const session = base + 'sessions/session.ts'
const edit = (file, name, from, ...lines) => ({ file, name, from, to: lines.join('\n') })

// Retain the selected scope without waiting for a preview's replacement journal.
// The gateway resolves the Agent for commands.list. Skills use a separate session read.
function catalogBinding(file, source, signal = false) {
  const args = `source: '${source}'${signal ? ', signal: abort.signal' : ''}`
  const body = [
    ...(signal ? ['        abort.signal.throwIfAborted()'] : []),
    '        const state = reference.binding.session.getSnapshot()',
  ]
  return edit(file, `keep ${source} independent of preview reconnects`, [
    `      return sessions.using(sessionId, { ${args} }, async (reference) => {`,
    ...body,
    "        if (state.openState !== 'open') {",
  ].join('\n'),
    '      const preview = sessions.binding(sessionId)?.session.getSnapshot().dshOpenHistory !== undefined',
    `      return sessions.using(sessionId, { ${args}, connection: !preview }, async (reference) => {`,
    ...body,
    "        if (state.openState !== 'open' && !(state.openState === 'loading' && state.dshOpenHistory !== undefined)) {")
}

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
  // Host prompt owns cold activation. Reopening the journal first forces a second observation.
  edit(session, 'remember the view that submitted the prompt', '    this.promptError = null\n    this.lastAgentError = null',
    '    const dshPromptGeneration = this.openGeneration',
    '    this.promptError = null',
    '    this.lastAgentError = null'),
  edit(session, 'refresh only the accepted preview', '    return result\n  }\n\n  /**\n   * Apply the Host\'s acceptance of one prompt: move a blank Session to engaging',
    "    if (dshPromptGeneration === this.openGeneration && this.dshPreview && this.openState === 'open' && this.events !== undefined) {",
    '      void this.dshOpenHistory()',
    '    }',
    '    return result',
    '  }',
    '',
    '  /**',
    "   * Apply the Host's acceptance of one prompt: move a blank Session to engaging"),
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
  // A passive warmup must not request a cold Agent or seed an empty catalog.
  edit('packages/client/ui-commands/src/client/directory.ts', 'separate warmup from demand',
    'export type FetchCommands = (sessionId: SessionId) => Promise<readonly CommandDescriptor[]>',
    'export type FetchCommands = (sessionId: SessionId, demand?: boolean) => Promise<readonly CommandDescriptor[] | undefined>'),
  // Wait for the opening snapshot before populating the cache shared with slash requests.
  edit('packages/client/ui-skill/src/client/index.ts', 'skip automatic skill reads in history previews',
    "      if (sessions.subagentAddress(session.sessionId) !== undefined) return\n      fetchCatalog(session.sessionId).promise.catch(() => {})",
    "      if (sessions.subagentAddress(session.sessionId) !== undefined) return",
    "      if (fetches.has(session.sessionId)) return",
    "      void sessions.using(session.sessionId, { source: 'skillCatalog' }, async (reference) => {",
    "        const state = reference.binding.session.getSnapshot()",
    "        if (state.openState !== 'open' || state.dshOpenHistory !== undefined) return",
    "        await fetchCatalog(session.sessionId).promise",
    "      }).catch(() => {})"),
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
  catalogBinding('packages/client/ui-commands/src/client/service.ts', 'commandCatalog'),
  catalogBinding('packages/client/ui-skill/src/client/index.ts', 'skillCatalog', true),
  edit('packages/client/ui-commands/src/client/service.ts', 'defer agent-backed command catalog',
    '        const result = await ctx.remote.commands.list(sessionId)',
    '        if (state.dshOpenHistory !== undefined && !demand) return undefined',
    '        const result = await ctx.remote.commands.list(sessionId)',
    '        if (result.ok && state.dshOpenHistory !== undefined) {',
    '          const current = reference.binding.session.getSnapshot()',
    "          if (current.openState === 'open' && current.dshOpenHistory === state.dshOpenHistory) {",
    "            void current.dshOpenHistory().catch(error => console.error('[ui-commands] history refresh failed', error))",
    '          }',
    '        }'),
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
  ...['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'].map(lang => {
    const from = `export const ${lang} = {`
    const notice = lang === 'zh'
      ? '只读浏览 · 发送消息或使用斜杠命令将恢复会话'
      : 'Read-only preview · Sending a message or using a slash command restores the session'
    return edit(conversation + 'locales.ts', `history preview labels (${lang})`, from, from,
      `  'historyPreview.notice': '${notice}',`,
      `  'historyPreview.open': '${lang === 'zh' ? '完整打开' : 'Open fully'}',`)
  }),
  edit(ui + 'ConversationContent.tsx', 'native history action', '      {inputBar}',
    '      {session?.dshOpenHistory !== undefined && (',
    '        <div className={css.historyPreviewFrame}>',
    '          <div className={css.historyPreview} data-dsh-history="tail-v1">',
    "            <span>{t('historyPreview.notice')}</span>",
    '            <button type="button" onClick={() => { void session.dshOpenHistory?.() }}>',
    "              {t('historyPreview.open')}",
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

// Desktop can withhold its RPC receipt until the JSONL writer confirms the admission.
export const desktopSubmissionEdits = [
  edit(session, 'retry the same plain draft once', '    const requestId = randomUUID() as SessionRequestId',
    '    const retry = this.dshRetry',
    '    this.dshRetry = undefined',
    '    const requestId = retry && this.address === undefined && input.attachments.length === 0',
    '      && retry.text === input.text && retry.mode === input.mode',
    '      ? retry.id : randomUUID() as SessionRequestId',
    '    this.dshLatestSubmission = requestId'),
  edit(session, 'one unresolved plain submission', '  private localSubmissions = new Map<SessionRequestId, LocalSubmissionRecord>()',
    '  private localSubmissions = new Map<SessionRequestId, LocalSubmissionRecord>()',
    '  private dshLatestSubmission: SessionRequestId | undefined',
    "  private dshRetry: { id: SessionRequestId, text: string, mode: 'queue' | 'steer' } | undefined"),
  edit(session, 'preserve an already admitted echo on retry', '    this.localSubmissions.set(requestId, {\n      echo: {',
    '    const existing = this.localSubmissions.get(requestId)',
    '    this.localSubmissions.set(requestId, existing ?? {',
    '      echo: {'),
  edit(session, 'ignore abandon from an earlier submission handle', '    return { requestId, abandon: () => { this.failSubmission(requestId) } }',
    '    const echo = this.localSubmissions.get(requestId)?.echo',
    '    return { requestId, abandon: () => {',
    '      if (this.localSubmissions.get(requestId)?.echo === echo) {',
    '        this.failSubmission(requestId)',
    '      }',
    '    } }'),
  edit(session, 'keep the unresolved request identity', '      if (firstPrompt) this.firstPromptPendingTurn = false',
    '      if (firstPrompt) this.firstPromptPendingTurn = false',
    "      if (this.address === undefined && requestId !== undefined && requestId === this.dshLatestSubmission",
    "        && content.length === 1 && content[0]?.type === 'text') {",
     '        this.dshRetry = { id: requestId, text: content[0].text, mode }',
     '      }'),
  edit('packages/client/ui-conversation/src/client/service.ts', 'document the durable receipt boundary',
    "   * outcome is success as soon as the Host accepts the prompt, which an Inbox\n   * row carrying the request id can show before the receipt. The echo's\n   * observed retirement seeds admitted image previews into the durable cache\n   * and removes every attachment from the draft registry; an accepted prompt\n   * whose echo retires unobserved also releases them. Until the Host accepts\n   * the prompt, every attachment remains registered for the composer.",
    '   * outcome is success when the prompt RPC returns a successful receipt.',
    '   * Only then does observed retirement transfer image previews to the durable',
    '   * cache and release the corresponding drafts. Unobserved retirement after',
    '   * a successful receipt releases the drafts without seeding the cache.'),
  edit('packages/client/ui-conversation/src/client/service.ts', 'hold attachments until the prompt receipt',
    "    const ownership = { accepted: false, retiredUnobserved: false }\n    const acceptance = Promise.withResolvers<undefined>()\n    const submission = session.beginSubmission({\n      mode,\n      text,\n      attachments: pendingAttachments,\n      onAccept: () => {\n        ownership.accepted = true\n        accept?.()\n        acceptance.resolve(undefined)\n      },\n      onRetire: (settlement) => {\n        if (settlement.reason === 'observed') this.settleSubmittedAttachments(session.sessionId, attachments, settlement)\n        else if (ownership.accepted) this.releaseDraftAttachments(attachments)\n        else ownership.retiredUnobserved = true\n      },\n    })",
    "    let release: (() => void) | undefined",
    "    let confirmed = false",
    "    const submission = session.beginSubmission({",
    "      mode, text, attachments: pendingAttachments,",
    "      onRetire: (settlement) => {",
    "        release = () => {",
    "          if (settlement.reason === 'observed') this.settleSubmittedAttachments(session.sessionId, attachments, settlement)",
    "          else this.releaseDraftAttachments(attachments)",
    "        }",
    "        if (confirmed) release()",
    "      },",
    "    })"),
  edit('packages/client/ui-conversation/src/client/service.ts', 'clear the draft only after the prompt RPC',
    "    // An Inbox row can show the acceptance before the receipt; a receipt that fails afterwards changes\n    // nothing here because the Host already holds the message.\n    const result = await Promise.race([session.prompt(content, mode, signal, submission.requestId), acceptance.promise])\n    if (result !== undefined && !result.ok) return { kind: 'error' }\n    ownership.accepted = true\n    // An accepted prompt whose echo already retired unobserved, as when its queue entry was removed.\n    if (ownership.retiredUnobserved) this.releaseDraftAttachments(attachments)\n    return { kind: 'success' }",
    "    const result = await session.prompt(content, mode, signal, submission.requestId)",
    "    if (!result.ok) return { kind: 'error' }",
    "    confirmed = true",
    "    accept?.()",
    "    release?.()",
    "    return { kind: 'success' }"),
]

function selectedEdits(desktop) {
  return desktop ? [...clientEdits, ...desktopSubmissionEdits] : clientEdits
}

export function patchClientText(file, raw, { desktop = false } = {}) {
  const edits = selectedEdits(desktop).filter(e => e.file === file)
  const text = raw.replaceAll('\r\n', '\n')
  if (!desktop && desktopSubmissionEdits.some(e => e.file === file && text.includes(e.to))) {
    throw new Error(`desktop lazy client edits found in portable source: ${file}`)
  }
  const marked = edits.some(e => text.includes(e.to))
  let original = text
  if (marked) {
    for (const edit of edits) {
      if (countOccurrences(text, edit.to) !== 1) throw new Error(`partial lazy client patch: ${edit.name}`)
      original = original.replace(edit.to, () => edit.from)
    }
  }
  if (file === conversation + 'locales.ts' && /['"`]historyPreview[.](notice|open)['"`]/u.test(original)) {
    throw new Error(`conflicting history preview labels in ${file}`)
  }
  // Earlier preview markup keeps both upstream anchors. Never insert a second banner over it.
  if (file.startsWith(ui) && original.includes('.historyPreview')) {
    throw new Error(`partial lazy client patch: stale history preview in ${file}`)
  }
  const result = applyEditsToText(original, edits, 'lazy client', file)
  if (!edits.length || result.applied.length !== edits.length || (marked && result.text !== text)) throw new Error(`partial lazy client: ${file}`)
  return raw.includes('\r\n') ? result.text.replaceAll('\n', '\r\n') : result.text
}

export function patchClient(root, { desktop = false } = {}) {
  const changes = []
  for (const file of new Set(selectedEdits(desktop).map(edit => edit.file))) {
    const path = join(root, file)
    if (!existsSync(path)) throw new Error(`missing upstream client: ${file}`)
    const raw = readFileSync(path, 'utf8')
    const after = patchClientText(file, raw, { desktop })
    if (raw !== after) changes.push([path, after])
  }
  for (const [path, after] of changes) writeFileSync(path, after)
  return changes.length
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, mode, ...extra] = process.argv.slice(2)
  if (!root || (mode !== undefined && mode !== '--desktop') || extra.length > 0) {
    throw new Error('usage: patch-lazy-client.mjs <upstream root> [--desktop]')
  }
  const changed = patchClient(resolve(root), { desktop: mode === '--desktop' })
  console.log(`patch-lazy-client: ${changed} files changed`)
}
