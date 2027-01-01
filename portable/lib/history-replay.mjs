// Build-time edits for patch-ptc-history. Split the native loops at event
// boundaries. Public synchronous callers drive the same steps without pauses.
// Only persisted, shared-frozen histories can yield before publication.
const src = fn => fn.toString().replaceAll('\r\n', '\n')

export async function dshDrive(steps, check) {
  let deadline = performance.now() + 4
  try {
    check()
    for (;;) {
      const item = steps.next()
      if (item.done) {
        check()
        return item.value
      }
      if (performance.now() < deadline) continue
      await new Promise(resolve => setImmediate(resolve))
      check()
      deadline = performance.now() + 4
    }
  } finally {
    steps.return()
  }
}

function dshSync(steps) {
  let item
  do item = steps.next()
  while (!item.done)
  return item.value
}

function iterator(name, args, generator, expose = true) {
  const from = `function ${name}(${args}) {`
  const to = [from, `\treturn ${name === 'replaySurfaceEvents' ? 'dshSyncSurface' : 'dshSync'}(${generator}(${args}));`, '}']
  if (expose) to.push(`Object.defineProperty(${name}, 'dshSteps', { value: ${generator} });`)
  to.push(`function* ${generator}(${args}) {`)
  return { name: `preserve ${name}`, from, to: to.join('\n') }
}

export const seedEdits = [
  { name: 'ordered seed loop', from: 'function acceptSeedEvents(seed, mode, log) {',
    to: `${src(dshSync)}\nfunction* acceptSeedEvents(seed, mode, log) {` },
  { name: 'seed checkpoints', from: 'const snapshot = validateSeedEvent(source, index, mode);',
    to: 'yield;\n\t\tconst snapshot = validateSeedEvent(source, index, mode);' },
  iterator('checkSessionLog', 'id, header, seed, inheritedEventCount, mode', 'dshCheckSeed'),
  { name: 'one inherited cut', from: 'if (seed !== void 0) acceptSeedEvents(seed, mode, events);',
    to: 'if (seed !== void 0) yield* acceptSeedEvents(seed, mode, events);' },
  iterator('openTurnClosers', 'events, cause', 'dshOpenTurn', false),
  { name: 'interrupted tool checkpoints', from: 'for (const event of events) {\n\t\trecovery.observe(event);',
    to: 'for (const event of events) {\n\t\tyield;\n\t\trecovery.observe(event);' },
  { name: 'reuse interrupted recovery', from: 'return openTurnClosers(events, { kind: "interrupted" });',
    to: ['return openTurnClosers(events, { kind: "interrupted" });', '}',
      `Object.defineProperty(interruptedTurnClosers, 'dshSteps', { value: dshInterrupted });`,
      'function dshInterrupted(events) {', '\treturn dshOpenTurn(events, { kind: "interrupted" });',
    ].join('\n') },
]

// Only seed an exact synchronous prepare call. No observer can acquire a
// partially folded session, even if a plugin unloads during a yield.
async function dshResume(ctx, data, check) {
  const store = ctx.sessions
  const owner = store[Symbol.for('cordis.original')]
  const prepare = () => store.prepare(data, { mode: 'restore' })
  if (!dshWriters.delete(data) || !owner || Object.getPrototypeOf(owner) !== SessionStore.prototype ||
      owner.prepare !== dshNativePrepare || owner.store.has(data.header.id)) return prepare()
  const events = data.snapshotEvents()
  const projections = owner.projections
  const definitions = projections.slice()
  const log = []
  const surface = new SurfaceManager(log, SessionLogOffset(0), projections)
  const verify = () => {
    check()
    if (ctx.sessions[Symbol.for('cordis.original')] !== owner || owner.prepare !== dshNativePrepare ||
        owner.projections !== projections || definitions.length !== projections.length ||
        definitions.some((p, i) => projections[i] !== p)) {
      throw new Error('Session provider or message projections changed during restore')
    }
  }
  await dshDrive(dshReplay(events, log, surface), verify)
  verify()
  if (data.snapshotEvents() !== events) throw new Error('Session changed during restore')
  dshPrepared.set(data, { log, surface })
  try { return prepare() } finally { dshPrepared.delete(data) }
}

export const surfaceEdits = [
  iterator('replaySurfaceEvents', 'events, log, surface', 'dshReplay', false),
  { name: 'surface checkpoints', from: 'replaySurfaceEvent(event, index, surface);',
    to: 'yield;\n\t\treplaySurfaceEvent(event, index, surface);' },
  { name: 'reuse checked read log', from: 'function validateSessionLog(header, events, inheritedEventCount, eventState, projections = []) {',
    to: [src(dshSync).replace('dshSync', 'dshSyncSurface'), src(dshDrive), src(dshResume),
      'const dshPrepared = new WeakMap(), dshWriters = new WeakSet();',
      'let dshNativePrepare;',
      `Object.defineProperty(validateSessionLog, 'dshWriters', { value: dshWriters });`,
      `Object.defineProperty(validateSessionLog, 'dshSurface', { value: (events, projections = []) => {`,
      '\tconst log = [];', '\treturn dshReplay(events, log, new SurfaceManager(log, SessionLogOffset(0), projections));',
      '} });',
      'function validateSessionLog(header, events, inheritedEventCount, eventState, projections = []) {',
    ].join('\n') },
  { name: 'stage native restore', from: 'var SessionStore = class extends Service {',
    to: ['var SessionStore = class extends Service {', '\tstatic {',
      '\t\tdshNativePrepare = this.prototype.prepare;',
      `\t\tif (dshPool) Object.defineProperty(SessionPreparation, 'dshResume', { value: dshResume });`,
      '\t}',
    ].join('\n') },
  { name: 'adopt completed native surface', from: [
    'this.surfaceManager = new SurfaceManager(this.log, SessionLogOffset(0), projections);',
    'replaySurfaceEvents(data.snapshotEvents(), this.log, this.surfaceManager);',
  ].join('\n\t\t'), to: [
    'const staged = dshPrepared.get(data);', 'if (staged && staged.surface.projections === projections) {',
    '\tthis.log = staged.log;', '\tthis.surfaceManager = staged.surface;', '} else {',
    '\tthis.surfaceManager = new SurfaceManager(this.log, SessionLogOffset(0), projections);',
    '\treplaySurfaceEvents(data.snapshotEvents(), this.log, this.surfaceManager);', '}',
  ].join('\n\t\t') },
]

const prepare = 'ctx.sessions.prepare(data, { mode: resume ? "restore" : "create" })'
export const loopEdits = [
  { name: 'agent restore before publication', from: `SessionPreparation.create(${prepare})`,
    to: ['SessionPreparation.create(resume && SessionPreparation.dshResume',
      '? await SessionPreparation.dshResume(ctx, data, () => {',
      '\townerCtx.fiber.assertActive();',
      '\tif (signal?.aborted) throw creationAborted(data.header.id, signal.reason);',
      '\tthis.ownership.signal.throwIfAborted();',
      '})', `: ${prepare})`,
    ].join('\n\t\t\t\t\t') },
]

const writeSeed = 'checkSessionLog(id, structuredClone(handle.header), [...read.events, ...closers], handle.inheritedEventCount, read.eventState)'
const readSeed = 'checkSessionLog(id, structuredClone(handle.header), events, handle.inheritedEventCount, read.eventState)'
const readSurface = 'validateSessionLog(log.header, log.events, log.inheritedEventCount, read.eventState, this.ctx.get("sessions")?.messageProjections);'
const cooperative = `read.eventState === 'shared-frozen' && globalThis.process?.env?.DSH_HISTORY_MANAGED === '1'`
const drive = expr => `await dshDrive(${expr}, () => signal?.throwIfAborted())`
const seed = expr => `dshManaged ? ${drive(expr.replace('checkSessionLog(', 'checkSessionLog.dshSteps('))} : ${expr}`

export const restoreEdits = [
  { name: 'interruptible writer recovery', from: 'const closers = interruptedTurnClosers(read.events);',
    to: [`const dshManaged = ${cooperative};`,
      `const closers = dshManaged ? ${drive('interruptedTurnClosers.dshSteps(read.events)')} : interruptedTurnClosers(read.events);`,
    ].join('\n\t\t\t') },
  { name: 'interruptible writer validation', from: `const log = ${writeSeed};`,
    to: `const log = ${seed(writeSeed)};\n\t\t\tsignal?.throwIfAborted();` },
  { name: 'mark checked writers only', from: [
    'return new PersistedSessionData(log, this, {', '\thandle,', '\tstoredCount: log.events.length', '});',
  ].join('\n\t\t\t'), to: [
    'const data = new PersistedSessionData(log, this, { handle, storedCount: log.events.length });',
    'if (dshManaged) validateSessionLog.dshWriters.add(data);', 'return data;',
  ].join('\n\t\t\t') },
  { name: 'interruptible read recovery', from: 'const events = [...stored, ...interruptedTurnClosers(stored)];',
    to: [`const dshManaged = ${cooperative};`,
      `const closers = dshManaged ? ${drive('interruptedTurnClosers.dshSteps(stored)')} : interruptedTurnClosers(stored);`,
      'const events = [...stored, ...closers];',
    ].join('\n\t\t') },
  { name: 'interruptible read validation', from: `log = ${readSeed};`, to: `log = ${seed(readSeed)};` },
  // The header, events and inherited cut just passed checkSessionLog. Only
  // the native surface pass remains for this immutable snapshot.
  { name: 'interruptible read projection', from: readSurface,
    to: ['if (dshManaged) {', '\tconst defs = this.ctx.get("sessions")?.messageProjections;',
      '\tconst before = defs?.slice();',
      '\tawait dshDrive(validateSessionLog.dshSurface(log.events, defs), () => {',
      '\t\tsignal?.throwIfAborted();',
      '\t\tif (this.ctx.get("sessions")?.messageProjections !== defs || before?.length !== defs?.length || before?.some((p, i) => defs[i] !== p)) {',
      `\t\t\tthrow new DshProjectionChange('Message projections changed during validation');`,
      '\t\t}', '\t});', `} else ${readSurface}`,
    ].join('\n\t\t\t') },
  { name: 'do not report cancellation as corruption', from: 'throw new HarnessError(error instanceof Error ? error.message : "unknown error", SESSION_DATA_CORRUPT, { cause: error });',
    to: 'signal?.throwIfAborted();\n\t\t\tif (error instanceof DshProjectionChange) throw error;\n\t\t\tthrow new HarnessError(error instanceof Error ? error.message : "unknown error", SESSION_DATA_CORRUPT, { cause: error });' },
]
