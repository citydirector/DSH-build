// Usage: apply edits(target, quote) to the three managed49 library bundles.
// A restored writer can clear primed while appending recovery closers. Keep
// a bounded copy of the exact event references read by that writer until
// the managed replay verifies them. DSH_PROMPT_HANDOFF=1 opts in.

export const targets = ['session-persistence-jsonl', 'session-store', 'api-session-controller']

function dshPromptCount(name) {
  try { process[Symbol.for('dsh-build.desktop.health')]?.count?.(name, 1) } catch {}
}

function dshCapturePromptPrefix(writer, source, offset, length, events) {
  if (process.env.DSH_PROMPT_HANDOFF !== '1' || writer.access !== 'write' || offset !== 0 || events.length !== source.events.length) return
  dshForgetPromptPrefix(writer)
  try {
    if (source.status !== 'current' || source.meta !== writer.header || source.meta.id !== writer.id ||
        source.meta.version !== SESSION_FORMAT_VERSION || typeof source.revision !== 'string' ||
        source.eventState !== 'shared-frozen' || source.tornTruncateTo !== undefined || source.recoveredTail?.length) return
    const cut = source.inheritedEventCount
    if (events.length === 0 || !Number.isSafeInteger(cut) || cut < 0 || cut > events.length ||
        (!source.meta.isSeeded && cut !== 0) || writer.state.cursor !== events.length || length < events.length) return
    if (events.length > 131072) {
      dshPromptCount('promptReceiptOversize')
      return
    }
    if (dshPromptPrefixes.size >= 8) {
      dshForgetPromptPrefix(dshPromptPrefixes.keys().next().value)
      dshPromptCount('promptReceiptEvictions')
    }
    const timer = setTimeout(dshForgetPromptPrefix, 120_000, writer)
    timer.unref()
    dshPromptPrefixes.set(writer, { events: events.slice(), cut, seeded: source.meta.isSeeded, timer })
  } catch { /* The native read is authoritative. */ }
}

function dshForgetPromptPrefix(writer) {
  const prefix = dshPromptPrefixes.get(writer)
  if (prefix) clearTimeout(prefix.timer)
  dshPromptPrefixes.delete(writer)
}

function dshClaimPromptPrefix(store, data) {
  const writer = data?.handle
  const prefix = dshPromptPrefixes.get(writer)
  if (!prefix) return
  dshForgetPromptPrefix(writer)
  if (Object.getPrototypeOf(store) !== JsonlSessionPersistence.prototype ||
      store.open !== dshNativeHistory.open || store.readStoredLog !== dshNativeHistory.readStoredLog ||
      !(writer instanceof JsonlSessionHandle) || writer !== store.dshPromptWriter(data.header.id) ||
      writer.id !== data.header.id || data.writable !== true || data.closing ||
      (writer.storage[Symbol.for('cordis.original')] ?? writer.storage) !== store ||
      prefix.cut !== data.inheritedEventCount || prefix.cut !== writer.inheritedEventCount ||
      !Number.isSafeInteger(writer.state.cursor) || writer.state.cursor < prefix.events.length) return
  return { writer, events: prefix.events, cut: prefix.cut, seeded: prefix.seeded }
}

function dshForgetPromptReceipt(entry) {
  dshPromptReceiptOrder.delete(entry)
  clearTimeout(entry.timer)
  entry.receipts = undefined
}

function dshExpirePromptReceipt(entry) {
  dshForgetPromptReceipt(entry)
  dshPromptCount('promptReceiptExpired')
}

function dshTakePromptReceipt(session, writer, store) {
  const entry = dshPromptReceipts.get(session)
  if (!entry) return
  dshPromptReceipts.delete(session)
  const receipts = entry.receipts
  dshForgetPromptReceipt(entry)
  if (!receipts) return
  if (performance.now() >= entry.expires) {
    dshPromptCount('promptReceiptExpired')
    return
  }
  if (entry.writer.deref() !== writer || entry.store.deref() !== store || session.data?.handle !== writer ||
      session.data.events !== entry.events.deref() || session.data.writable !== true || session.data.closing ||
      session.id !== writer.id || session.inheritedEventCount !== entry.cut ||
      !Number.isSafeInteger(writer.state.cursor) || writer.state.cursor < receipts.offset ||
      !Number.isSafeInteger(session.firstLiveSeq) || session.firstLiveSeq < receipts.offset ||
      !Number.isSafeInteger(session.seq) || session.seq < session.firstLiveSeq) {
    dshPromptCount('promptReceiptRejected')
    return
  }
  return receipts
}

function dshStartPromptHandoff(ctx, data) {
  const current = () => { const service = ctx.get('sessionPersistence'); return service?.[Symbol.for('cordis.original')] ?? service }
  let store, prefix
  try {
    store = current()
    prefix = store?.[Symbol.for('dsh-build.desktop.prompt-prefix')]?.(data)
  } catch { /* The native replay remains available. */ }
  if (!prefix) {
    dshPromptCount('promptReceiptRejected')
    return
  }
  if (dshPromptReceiptBuilders >= 8) {
    dshPromptCount('promptReceiptBusy')
    return
  }
  dshPromptReceiptBuilders++
  const { writer, events, cut, seeded } = prefix
  const receipts = { offset: events.length, messages: new Set(), requests: new Set() }
  const backing = data.events
  let next = 0, bytes = 0, valid = true
  const reject = name => {
    valid = false
    receipts.messages.clear()
    receipts.requests.clear()
    dshPromptCount(name)
  }
  const remember = (keys, key) => {
    if (typeof key !== 'string') throw new TypeError('Invalid receipt identifier')
    if (keys.has(key)) return false
    bytes += 64 + key.length * 2
    if (bytes > 2 * 1024 * 1024) throw new RangeError('Receipt index exceeds its budget')
    keys.add(key)
    return true
  }
  return {
    record(event) {
      if (!valid || next >= receipts.offset) return
      try {
        if (event !== events[next] || event.seq !== next || !Object.isFrozen(event) ||
            (seeded && next === cut && (event.type !== 'session/end-seed' || event.data.inherited !== true))) {
          reject('promptReceiptRejected')
          return
        }
        next++
        if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') return
        const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : [event.data]
        for (const message of messages) {
          if (!remember(receipts.messages, message.id) || event.seq < cut) continue
          const source = message.source
          if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) remember(receipts.requests, source.rpcId)
        }
      } catch (error) {
        reject(error instanceof RangeError ? 'promptReceiptOversize' : 'promptReceiptRejected')
      }
    },
    publish(session) {
      if (!valid) return
      try {
        if (next !== receipts.offset || session.data !== data || data.events !== backing || session.id !== writer.id ||
            data.writable !== true || data.closing || session.inheritedEventCount !== cut ||
            !Number.isSafeInteger(session.firstLiveSeq) || session.firstLiveSeq < receipts.offset ||
            current() !== store || store.dshPromptWriter(session.id) !== writer) {
          reject('promptReceiptRejected')
          return
        }
        const key = Symbol.for('dsh-build.desktop.take-prompt-receipt')
        if ((process[key] ??= dshTakePromptReceipt) !== dshTakePromptReceipt) return
        const now = performance.now()
        for (const entry of dshPromptReceiptOrder) {
          if (entry.expires > now) break
          dshForgetPromptReceipt(entry)
          dshPromptCount('promptReceiptExpired')
        }
        if (dshPromptReceiptOrder.size >= 16) {
          dshForgetPromptReceipt(dshPromptReceiptOrder.values().next().value)
          dshPromptCount('promptReceiptEvictions')
        }
        const previous = dshPromptReceipts.get(session)
        if (previous) dshForgetPromptReceipt(previous)
        const entry = { receipts, cut, writer: new WeakRef(writer), store: new WeakRef(store),
          events: new WeakRef(backing), expires: now + 600_000, timer: undefined }
        entry.timer = setTimeout(dshExpirePromptReceipt, 600_000, entry)
        entry.timer.unref()
        dshPromptReceipts.set(session, entry)
        dshPromptReceiptOrder.add(entry)
        dshPromptCount('receiptSeeds')
      } catch { /* Native recovery remains usable without a handoff. */ }
    },
    dispose() { dshPromptReceiptBuilders-- },
  }
}

function dshAdoptPromptHandoff(proc, commands, session, writer, store) {
  if (commands.promptReceipts.has(session)) return
  try {
    const receipts = writer && proc[Symbol.for('dsh-build.desktop.take-prompt-receipt')]?.(session, writer, store)
    if (receipts) {
      commands.promptReceipts.set(session, receipts)
      dshPromptCount('receiptHits')
      return receipts
    }
  } catch { /* Fall back to the native index. */ }
  dshPromptCount('receiptFallbacks')
  dshPromptCount('promptReceiptMisses')
}

async function dshSlicePromptIndex(commands, session, requestId, signal, check, row) {
  const end = session.seq
  let deadline = performance.now() + 4
  for (;;) {
    signal.throwIfAborted()
    check()
    const offset = commands.promptReceipts.get(session)?.offset ?? 0
    if (offset + 64 >= end) {
      commands.hasPromptRequest(session, requestId, end)
      return
    }
    commands.hasPromptRequest(session, requestId, offset + 64)
    if (performance.now() >= deadline) {
      row.indexYields++
      await new Promise(resolve => setImmediate(resolve))
      deadline = performance.now() + 4
    }
  }
}

const edit = (name, from, ...replacement) => ({ name, from, to: replacement.join("\n") })

export function edits(target, q = '"') {
  if (target === 'session-persistence-jsonl') {
    const handle = 'var JsonlSessionHandle = class {'
    const read = '\t\tthis.observedLength = Math.max(this.observedLength, source.events.length);\n\t\treturn {\n\t\t\teventState: source.eventState,\n\t\t\tevents: source.events.slice(offset, offset + length)'
    const close = '\tclose() {\n\t\treturn this.closing ??= (async () => {\n\t\t\tlet drainFailure;'
    const source = `\t[Symbol.for('dsh-build.desktop.receipt-source')](data) {`
    return [
      edit('initialize bounded writer prefixes', handle, 'const dshPromptPrefixes = new Map();', String(dshPromptCount), String(dshCapturePromptPrefix), String(dshForgetPromptPrefix), String(dshClaimPromptPrefix), handle),
      edit('capture the native full read before interrupted-turn repair', read,
        '\t\tthis.observedLength = Math.max(this.observedLength, source.events.length);',
        '\t\tconst events = source.events.slice(offset, offset + length);',
        '\t\tdshCapturePromptPrefix(this, source, offset, length, events);',
        '\t\treturn {', '\t\t\teventState: source.eventState,', '\t\t\tevents'),
      edit('release pending writer prefix on close', close, close.replace('\n', '\n\t\tdshForgetPromptPrefix(this);\n')),
      edit('claim a prefix only from the exact native writer', source,
        `\t[Symbol.for('dsh-build.desktop.prompt-prefix')](data) {`,
        '\t\treturn dshClaimPromptPrefix(this, data);', '\t}', source),
    ]
  }
  if (target === 'session-store') {
    const anchor = 'async function dshResume(ctx, data, check) {'
    const collector = '  const receipts = dshStartReceiptBuild(ctx, data)'
    return [
      edit('define bounded session receipt handoff', anchor, 'const dshPromptReceipts = new WeakMap();',
        'const dshPromptReceiptOrder = new Set();', 'let dshPromptReceiptBuilders = 0;',
        String(dshPromptCount), String(dshForgetPromptReceipt), String(dshExpirePromptReceipt), String(dshTakePromptReceipt), String(dshStartPromptHandoff), anchor),
      edit('select the handoff experiment at managed replay', collector,
        `  const receipts = process.env.DSH_PROMPT_HANDOFF === '1' ? dshStartPromptHandoff(ctx, data) : dshStartReceiptBuild(ctx, data)`),
    ]
  }
  if (target === 'api-session-controller') return controllerEdits(q)
  throw new Error(`Unknown prompt target: ${target}`)
}

function controllerEdits(q) {
  const entry = '\t\tasync prompt(request, signal) {\n\t\t\tsignal.throwIfAborted();'
  const kind = `\t\t\tconst principal = principalOf(this.ctx.invocation);\n\t\t\tconst source = {\n\t\t\t\tkind: request.content.length === 0 ? ${q}retry${q} : ${q}user${q},`
  const delegate = '\t\t\treturn this.commands.prompt(request, source, signal);'
  const command = '\tasync prompt(request, source, signal) {'
  const invoke = 'return (async function dshPrompt(commands, request, source, signal, proc, failure) {'
  const clock = `  const row = { at: now(), resolveMs: 0, indexMs: 0, admitMs: 0, flushMs: 0, totalMs: 0, outcome: 'error' }`
  const resolve = '    const agent = await commands.resolveAgent(request.sessionId)\n    const { session } = agent\n    row.resolveMs = now() - row.at'
  const legacy = `    if (proc.env.DSH_HISTORY_RECEIPTS === '1') {`
  const scan = '    const end = session.seq\n    let offset = commands.promptReceipts.get(session)?.offset ?? 0'
  const indexEnd = '    commands.hasPromptRequest(session, request.requestId)\n    row.indexMs = now() - start'
  const current = '    if (!current()) throw failure()\n    const writer = store?.dshPromptWriter?.(session.id)'
  const call = `})(this, request, source, signal, process, () => new RemoteError(${q}session/agent-busy${q}, ${q}Message storage unconfirmed. Check the session before resending.${q}, {reason:${q}STORAGE_UNCONFIRMED${q}}));`
  const files = "\t\tconst admission = resolvePromptFileReceipts(request.content, (receiptId) => this.ctx.fileUploads.resolve(agent, receiptId));"
  const model = '\t\t\t\t\t\t\tconst model = await this.ctx.llm.resolveModelInfo(current.provider, current.model);'
  return [
    edit('start the clock on remote prompt entry', entry, entry.replace('\n',
      `\n\t\t\tconst dshTiming = process.env.DSH_PROMPT_HANDOFF === '1' && process.env.DSH_DESKTOP_DIAGNOSTICS === '1'\n\t\t\t\t? { at: Math.round(process.uptime() * 1000) } : undefined;\n`)),
    edit('isolate remote validation and source assembly', kind,
      '\t\t\tif (dshTiming) dshTiming.remoteValidateMs = Math.round(process.uptime() * 1000) - dshTiming.at;', kind),
    edit('pass the remote stage clock to admission', delegate,
      '\t\t\tif (dshTiming) dshTiming.remoteSourceMs = Math.round(process.uptime() * 1000) - dshTiming.at - dshTiming.remoteValidateMs;',
      '\t\t\treturn this.commands.prompt(request, source, signal, dshTiming);'),
    edit('accept optional remote timings', command, command.replace('signal)', 'signal, dshTiming)')),
    edit('pass optional timings into the durable handler', invoke, invoke.replace('proc, failure', 'proc, timing, failure')),
    edit('retain handler clock when entry timings are absent', clock,
      '  const handlerAt = now()',
      `  const row = { at: handlerAt, resolveMs: 0, indexMs: 0, admitMs: 0, flushMs: 0, totalMs: 0, outcome: 'error', ...timing }`),
    edit('time Agent resolution independently', resolve, resolve.replace('now() - row.at', 'now() - handlerAt')),
    edit('adopt the writer-bound prefix and time cancellable slices', legacy,
      `    const handoff = proc.env.DSH_PROMPT_HANDOFF === '1'`,
      '    let promptStore, promptWriter, promptData',
      '    if (handoff) {', `      ${dshPromptCount}`, `      ${dshAdoptPromptHandoff}`, `      ${dshSlicePromptIndex}`,
      `      const activeStore = () => { const service = ctx.get('sessionPersistence'); return service?.[Symbol.for('cordis.original')] ?? service }`,
      '      promptStore = activeStore()', '      promptWriter = promptStore?.dshPromptWriter?.(session.id)', '      promptData = session.data',
      '      let adopted', '      const check = () => {',
      '        if (promptStore && ctx.agents.get(request.sessionId) === agent && agent.session === session &&',
      '            session.id === request.sessionId && session.data === promptData && activeStore() === promptStore &&',
      '            promptStore.dshPromptWriter?.(session.id) === promptWriter && (!promptStore.dshPromptWriter || promptWriter)) return',
      '        if (adopted && commands.promptReceipts.get(session) === adopted) commands.promptReceipts.delete(session)',
      '        throw failure()', '      }',
      '      signal.throwIfAborted()', '      check()',
      '      adopted = dshAdoptPromptHandoff(proc, commands, session, promptWriter, promptStore)',
      '      row.receiptMs = now() - start', '      row.indexYields = 0',
      '      const indexStart = now()',
      '      try { await dshSlicePromptIndex(commands, session, request.requestId, signal, check, row) }',
      '      finally { row.indexMs = now() - indexStart }',
      '    } else ' + legacy.trimStart()),
    edit('keep the managed49 index when the experiment is disabled', scan, '    if (!handoff) {', scan),
    edit('retain legacy index timing', indexEnd, indexEnd, '    }'),
    edit('reject provider swaps across the scan boundary', current,
      '    if (!current() || (handoff && (store !== promptStore || agent.session !== session || session.data !== promptData))) throw failure()',
      '    const writer = store?.dshPromptWriter?.(session.id)',
      '    if (handoff && writer !== promptWriter) throw failure()'),
    edit('pass timings with the normal durable failure', call, call.replace('signal, process, ()', 'signal, process, dshTiming, ()')),
    edit('time file receipt resolution independently', files,
      `\t\tconst dshFilesStart = dshRow && process.env.DSH_PROMPT_HANDOFF === '1' ? performance.now() : undefined;`,
      '\t\tlet admission;', '\t\ttry {', files.replace('const admission', '\tadmission'),
      '\t\t} finally {', '\t\t\tif (dshFilesStart !== undefined) dshRow.fileReceiptsMs = Math.round(performance.now() - dshFilesStart);', '\t\t}'),
    edit('time image model resolution independently', model,
      `\t\t\t\t\t\t\tconst dshModelStart = dshRow && process.env.DSH_PROMPT_HANDOFF === '1' ? performance.now() : undefined;`,
      '\t\t\t\t\t\t\tlet model;', '\t\t\t\t\t\t\ttry {', model.replace('const model', '\tmodel'),
      '\t\t\t\t\t\t\t} finally {', '\t\t\t\t\t\t\t\tif (dshModelStart !== undefined) dshRow.imageModelMs = Math.round(performance.now() - dshModelStart);', '\t\t\t\t\t\t\t}'),
  ]
}
