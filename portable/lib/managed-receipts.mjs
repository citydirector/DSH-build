// Usage: apply edits(target, q) to the built modules after the managed48 patches.
// dshResume already validates and walks the durable prefix. Collect only message
// IDs there so the first dshPrompt can skip replaying that prefix for deduplication.
// DSH_HISTORY_RECEIPTS=1 enables this handoff. The normal index remains the fallback.

export const targets = ['session-persistence-jsonl', 'session-store', 'api-session-controller']

function dshCountReceipt(proc, name) {
  try { proc[Symbol.for('dsh-build.desktop.health')]?.count?.(name, 1) } catch {}
}

function dshReceiptSource(store, data) {
  if (Object.getPrototypeOf(store) !== JsonlSessionPersistence.prototype ||
      store.open !== dshNativeHistory.open || store.readStoredLog !== dshNativeHistory.readStoredLog) return
  const id = data.header.id
  const writer = store.dshPromptWriter(id)
  if (!(writer instanceof JsonlSessionHandle) || writer !== data.handle ||
      writer.id !== id || data.writable !== true || data.closing) return
  const owner = writer.storage[Symbol.for('cordis.original')] ?? writer.storage
  if (owner !== store) return
  const source = writer.state.primed
  if (source?.status !== 'current' || source.meta !== writer.header || source.meta.id !== id ||
      source.meta.version !== SESSION_FORMAT_VERSION || typeof source.revision !== 'string' ||
      source.eventState !== 'shared-frozen' || source.tornTruncateTo !== undefined || source.recoveredTail?.length) return
  const offset = source.events.length
  const cut = source.inheritedEventCount
  if (!Number.isSafeInteger(offset) || offset <= 0 || !Number.isSafeInteger(cut) ||
      cut < 0 || cut > offset || (!source.meta.isSeeded && cut !== 0) ||
      cut !== data.inheritedEventCount || cut !== writer.inheritedEventCount || writer.state.cursor < offset) return
  return { writer, offset, cut, seeded: source.meta.isSeeded }
}

function dshDropReceipt(entry) {
  if (!entry.receipts) return
  entry.receipts = undefined
  clearTimeout(entry.timer)
  dshReceiptSlots--
}

function dshTakeRestoredReceipt(session, writer) {
  const entry = dshReceiptHandoffs.get(session)
  if (!entry) return
  dshReceiptHandoffs.delete(session)
  const receipts = entry.receipts
  dshDropReceipt(entry)
  if (!receipts || entry.writer.deref() !== writer || session.data?.handle !== writer ||
      session.id !== writer.id || session.inheritedEventCount !== entry.cut ||
      !Number.isSafeInteger(session.firstLiveSeq) || session.firstLiveSeq < receipts.offset ||
      !Number.isSafeInteger(session.seq) || session.seq < session.firstLiveSeq) return
  return receipts
}

function dshStartReceiptBuild(ctx, data) {
  if (process.env.DSH_HISTORY_RECEIPTS !== '1' || dshReceiptSlots >= 4) return
  const owner = service => service?.[Symbol.for('cordis.original')] ?? service
  const current = () => owner(ctx.get('sessionPersistence'))
  const sourceKey = Symbol.for('dsh-build.desktop.receipt-source')
  let store, source
  try {
    store = current()
    source = store?.[sourceKey]?.(data)
  } catch { return }
  if (!source) return
  const { writer, offset, cut, seeded } = source
  const receipts = { offset, messages: new Set(), requests: new Set() }
  dshReceiptSlots++
  let next = 0
  let bytes = 0
  let valid = true
  let published = false
  const remember = (keys, key) => {
    if (typeof key !== 'string') throw new TypeError('Receipt identifiers must be strings')
    if (keys.has(key)) return false
    bytes += 64 + key.length * 2
    if (bytes > 2 * 1024 * 1024) throw new RangeError('Temporary receipt index exceeds its budget')
    keys.add(key)
    return true
  }
  return {
    record(event) {
      if (!valid || next >= offset) return
      try {
        if (event.seq !== next++) throw new Error('Receipt replay must be contiguous')
        if (seeded && cut < offset && event.seq === cut && (event.type !== 'session/end-seed' || event.data.inherited !== true)) {
          throw new Error('Receipt replay did not reach the inherited marker')
        }
        if (event.type !== 'agent/inbox/spliced' && event.type !== 'user/message') return
        const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted : [event.data]
        // Inherited IDs still suppress later duplicates. Only owned sources supply RPC IDs.
        for (const message of messages) {
          if (!remember(receipts.messages, message.id) || event.seq < cut) continue
          const source = message.source
          if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) remember(receipts.requests, source.rpcId)
        }
      } catch {
        valid = false
        receipts.messages.clear()
        receipts.requests.clear()
      }
    },
    publish(session) {
      if (!valid || next !== offset) return
      try {
       if (session.data !== data || session.id !== writer.id || session.inheritedEventCount !== cut ||
           !Number.isSafeInteger(session.firstLiveSeq) || session.firstLiveSeq < offset ||
           current() !== store || store[sourceKey](data)?.writer !== writer) return
        const key = Symbol.for('dsh-build.desktop.take-receipt')
        if ((process[key] ??= dshTakeRestoredReceipt) !== dshTakeRestoredReceipt) return
        const entry = { receipts, cut, writer: new WeakRef(writer), timer: undefined }
        // Only the primitive index stays alive briefly. The timer owns no Session or writer.
        entry.timer = setTimeout(dshDropReceipt, 60_000, entry)
        entry.timer.unref()
        dshReceiptHandoffs.set(session, entry)
        published = true
        dshCountReceipt(process, 'receiptSeeds')
      } catch { /* Native recovery remains usable without a handoff. */ }
    },
    dispose() {
      if (!published) dshReceiptSlots--
    },
  }
}

function dshSeedPromptReceipts(proc, commands, agent, request, signal) {
  if (proc.env.DSH_HISTORY_RECEIPTS !== '1' || signal.aborted) return
  try {
    const { session } = agent
    if (commands.promptReceipts.has(session)) return
    const { ctx } = commands
    const service = ctx.get('sessionPersistence')
    const store = service?.[Symbol.for('cordis.original')] ?? service
    if (ctx.agents.get(request.sessionId) === agent && session.id === request.sessionId) {
      const writer = store?.dshPromptWriter?.(session.id)
      if (writer) {
        const receipts = proc[Symbol.for('dsh-build.desktop.take-receipt')]?.(session, writer)
        if (receipts) {
          commands.promptReceipts.set(session, receipts)
          dshCountReceipt(proc, 'receiptHits')
          return
        }
      }
    }
  } catch { /* Fall back to the original index. */ }
  dshCountReceipt(proc, 'receiptFallbacks')
}

const edit = (name, from, ...to) => ({ name, from, to: to.join('\n') })

export function edits(target, q = '"') {
  if (target === 'session-persistence-jsonl') {
    const writer = [
      '\tdshPromptWriter(id) {',
      '  const writer = this.tracker.writers.get(id);',
      `  return writer?.access === ${q}write${q} && !writer.closeCompletion ? writer : undefined;`,
      '}',
    ].join('\n')
    return [edit('identify the restored JSONL prefix', writer, writer,
      `\t[Symbol.for('dsh-build.desktop.receipt-source')](data) {`,
      `  return (${dshReceiptSource})(this, data);`,
      '}')]
  }
  if (target === 'session-store') {
    const resume = 'async function dshResume(ctx, data, check) {'
    const replay = 'function* dshReplay(events, log, surface) {'
    const tail = '  await dshDrive(dshReplay(events, log, surface), verify)\n' +
      "  verify()\n  if (data.snapshotEvents() !== events) throw new Error('Session changed during restore')\n" +
      '  dshPrepared.set(data, { log, surface })\n  try { return prepare() } finally { dshPrepared.delete(data) }'
    return [
      edit('add bounded receipt handoff', resume,
        'const dshReceiptHandoffs = new WeakMap();', 'let dshReceiptSlots = 0;',
        String(dshCountReceipt), String(dshDropReceipt), String(dshTakeRestoredReceipt), String(dshStartReceiptBuild), resume),
      edit('thread optional receipt collector through replay', replay, 'function* dshReplay(events, log, surface, receipts) {'),
      edit('accumulate after each replayed event', '\t\treplaySurfaceEvent(event, index, surface);\n\t\tlog.push(event);',
        '\t\treplaySurfaceEvent(event, index, surface);', '\t\treceipts?.record(event);', '\t\tlog.push(event);'),
      edit('publish receipts only after writable restore', tail,
        '  const receipts = dshStartReceiptBuild(ctx, data)',
        '  try {',
        '    await dshDrive(dshReplay(events, log, surface, receipts), verify)',
        '    verify()',
        "    if (data.snapshotEvents() !== events) throw new Error('Session changed during restore')",
        '    dshPrepared.set(data, { log, surface })',
        '    try {',
        '      const session = prepare()',
        '      receipts?.publish(session)',
        '      return session',
        '    } finally { dshPrepared.delete(data) }',
        '  } finally { receipts?.dispose() }'),
    ]
  }
  if (target === 'api-session-controller') {
    const scan = '    const end = session.seq\n    let offset = commands.promptReceipts.get(session)?.offset ?? 0'
    return [edit('adopt the restored prefix before scanning appended events', scan,
      `    if (proc.env.DSH_HISTORY_RECEIPTS === '1') {`,
      `      ${dshCountReceipt}`,
      `      ${dshSeedPromptReceipts}`,
      '      dshSeedPromptReceipts(proc, commands, agent, request, signal)',
      '    }', scan)]
  }
  throw new Error(`Unknown receipt target: ${target}`)
}
