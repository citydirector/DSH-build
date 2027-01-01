// Injected by patch-desktop-trial.mjs. A cold registry normally replays one full
// history per reader synchronously. DSH_STATE_SLICES=1 stages only known native
// reducers before announcement. Names and schema versions do not confer trust.
export const targets = ['session-data', 'session-store', 'agent', 'agent-loop', 'token-meter']

export function markStateReducers(proc, defs) {
  if (proc?.env?.DSH_STATE_SLICES !== '1') return
  try {
    const known = proc[Symbol.for('dsh.build.reducers')] ??= new WeakMap()
    for (const def of defs) known.set(def, [def.init, def.apply])
  } catch { /* A restricted process keeps lazy reads. */ }
}

export function* stageStateReaders(registry, view, events, identities, count) {
  const work = []
  for (const entry of registry.entries.values()) {
    const id = identities.get(entry.def)
    if (!id || entry.refs <= 0 || entry.cells.has(view)) continue
    const { registration, functions } = id
    if (registration.init !== functions[0] || registration.apply !== functions[1]) continue
    try {
      const state = entry.def.init(view.header, view.inheritedEventCount)
      work.push({ entry, registration, functions, cell: { state, observedSeq: -1 } })
    } catch { /* Native first use owns initialization errors. */ }
  }
  if (!work.length) return
  const fresh = item => item.entry.refs > 0 && registry.entries.get(item.entry.def.key) === item.entry &&
    item.registration.init === item.functions[0] && item.registration.apply === item.functions[1] &&
    !item.entry.cells.has(view)
  for (const event of events) {
    for (const item of work) {
      const { entry, cell } = item
      if (cell.failure !== undefined) continue
      if (!fresh(item)) return
      try {
        cell.state = entry.def.apply(cell.state, event)
        cell.observedSeq = event.seq
      } catch (error) { cell.failure = { error } }
    }
    yield
  }
  // The owner validates cancellation, provider identity and the immutable prefix
  // after the final await. Never replace a cell built by an intervening reader.
  return () => {
    if (!work.every(fresh) || view.snapshotEvents() !== events) return
    for (const { entry, cell } of work) entry.cells.set(view, cell)
    count('statePasses')
    count('stateReaders', work.length)
    count('stateEvents', events.length)
  }
}

export function edits(target) {
  const list = []
  const setup = (from, names) => list.push({ name: 'identify built-in state reducers', from,
    to: `(${markStateReducers})(globalThis.process, [${names.join(', ')}]);\n\t\t${from}` })
  if (target === 'agent') setup('this.turnBoundaryProjectionHandle = await this.ctx.sessionProjections.register(turnBoundaryProjectionDefinition);', ['turnBoundaryProjectionDefinition'])
  if (target === 'agent-loop') setup('this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition);', ['modelSelectionProjectionDefinition', 'inboxProjectionDefinition'])
  if (target === 'token-meter') {
    setup('this.measurementProjectionHandle = await ctx.sessionProjections.register(measurementProjectionDefinition);',
      ['measurementProjectionDefinition', 'tokenUsageProjectionDefinition', 'contextPressureProjectionDefinition', 'contextBreakdownProjectionDefinition'])
  }
  if (target === 'session-store') {
    setup('await Promise.all([\n\t\t\t\tdataCtx.sessionData.register(requestHeaderStateDefinition),',
      ['requestHeaderStateDefinition', 'requestContextStateDefinition', 'toolHistoryStateDefinition'])
    const anchor = '    dshPrepared.set(data, { log, surface })'
    list.push({ name: 'cooperatively stage native readers on a validated restore', from: anchor, to: [
      "    if (process.env.DSH_STATE_SLICES === '1') {",
      "      const stage = data[Symbol.for('dsh.build.stageStateReaders')]",
      '      if (stage) {',
      '        const finish = await dshDrive(stage.call(data, events, dshPageCount), verify)',
      '        verify()' ,
      "        if (data.snapshotEvents() !== events) throw new Error('Session changed during state restore')",
      '        finish?.()', '      }', '    }', anchor,
    ].join('\n') })
  }
  if (target === 'session-data') {
    const entry = 'var SessionStateRegistry = class {'
    const retained = 'this.entries.set(key, entry);'
    const service = 'get service() {\n\t\treturn this.#service;\n\t}'
    list.push(
      { name: 'bind live native reducer identities without retaining a session', from: entry,
        to: `const dshNativeReducers = new WeakMap();\n${stageStateReaders}\n${entry}` },
      { name: 'recognize only the owner of a new generation', from: retained, to: [
        retained,
        "\t\t\t\tif (globalThis.process?.env?.DSH_STATE_SLICES === '1') {",
        "\t\t\t\t\tconst functions = globalThis.process[Symbol.for('dsh.build.reducers')]?.get(registration);",
        '\t\t\t\t\tif (functions) dshNativeReducers.set(erased, { registration, functions });',
        '\t\t\t\t}',
      ].join('\n') },
      { name: 'expose a private restore-only staging iterator', from: service, to: [
        service,
        "\t*[Symbol.for('dsh.build.stageStateReaders')](events, count) {",
        '\t\tconst registry = this.service.states;',
        '\t\tif (!(registry instanceof SessionStateRegistry)) return;',
        '\t\treturn yield* stageStateReaders(registry, this.readonlyView(), events, dshNativeReducers, count);',
        '\t}',
      ].join('\n') },
    )
  }
  return list
}
