// Apply through applyManagedEdits to the managed desktop ASAR modules.
// readPtcField can alternate between arguments, content and meta. Reuse a
// bounded set of decoded strings for one owner until the microtask checkpoint.
// Enable string reuse and output caps with DSH_PTC_REUSE=1.
export const targets = ['session-persistence-jsonl', 'session-store']

export function edits(target, q = "'") {
  if (!targets.includes(target)) throw Error(`unknown PTC target ${target}`)
  const lines = (...parts) => parts.join('\n')
  const factory = lines(
    'function dshBuildPtcHistory(freeze, replay) {',
    '  if (!globalThis.process?.versions?.node) return event => event',
  )
  const inflate = '      const value = deserialize(compressed ? zstdDecompressSync(bytes) : bytes)'
  const reader = lines('  function reader(bytes, compressed) {', '    return function readPtcField() {')
  const encoded = '    const encoded = { bytes, compressed, get: reader(bytes, compressed) }'
  const close = target === 'session-store'
    ? 'attachments.set(entry.session, null);'
    : 'this.storage.releaseHandle(this, this.state.materialized);'

  const changes = [
    { name: 'bound decoded string retention per module', from: factory, to: lines(
      'const dshPtcStrings = new Map()',
      'const dshPtcStringBudget = 1024 * 1024',
      'let dshPtcOwner, dshPtcChecking, dshPtcStringBytes = 0, dshPtcClearQueued = false',
      'function dshClearPtcStrings() {',
      '  dshPtcStrings.clear()',
      '  dshPtcStringBytes = 0',
      '  dshPtcOwner = dshPtcChecking = undefined',
      '}',
      'function dshKeepPtcString(owner, checking, bytes, rawLength, value) {',
      '  while (dshPtcStrings.size >= 8 || dshPtcStringBytes + rawLength > dshPtcStringBudget) {',
      '    const oldest = dshPtcStrings.keys().next().value',
      '    dshPtcStringBytes -= dshPtcStrings.get(oldest).rawLength',
      '    dshPtcStrings.delete(oldest)',
      '  }',
      '  dshPtcOwner = owner',
      '  dshPtcChecking = checking',
      '  dshPtcStrings.set(bytes, { rawLength, value })',
      '  dshPtcStringBytes += rawLength',
      '  if (!dshPtcClearQueued) {',
      '    dshPtcClearQueued = true',
      '    queueMicrotask(() => {',
      '      dshPtcClearQueued = false',
      '      dshClearPtcStrings()',
      '    })',
      '  }',
      '}',
      factory,
      `  const reuse = globalThis.process.env.DSH_PTC_REUSE === ${q}1${q}`,
      '  const owner = reuse ? { replay } : undefined',
    ) },
    { name: 'reuse interleaved strings for the current owner', from: reader, to: lines(
      '  function reader(bytes, compressed, rawLength) {',
      '    return function readPtcField() {',
      '      let checking',
      '      if (reuse) {',
      '        checking = Boolean(replay?.checking)',
      '        if (dshPtcOwner && (dshPtcOwner !== owner || dshPtcChecking !== checking)) {',
      '          dshClearPtcStrings()',
      '        }',
      '        const cached = dshPtcStrings.get(bytes)',
      '        if (cached) {',
      '          dshPtcStrings.delete(bytes)',
      '          dshPtcStrings.set(bytes, cached)',
      '          return cached.value',
      '        }',
      '      }',
    ) },
    { name: 'bound and count field inflation', from: inflate, to: lines(
      '      let value',
      '      try {',
      '        let raw = bytes',
      '        if (compressed) {',
      `          dshPageCount(${q}ptcDecodes${q})`,
      '          raw = reuse ? zstdDecompressSync(bytes, { maxOutputLength: rawLength }) : zstdDecompressSync(bytes)',
      `          dshPageCount(${q}ptcBytes${q}, raw.length)`,
      `          if (reuse && raw.length !== rawLength) throw Error(${q}PTC field size mismatch${q})`,
      '        }',
      '        value = deserialize(raw)',
      '      } catch (error) {',
      '        if (reuse && dshPtcOwner === owner) dshClearPtcStrings()',
      '        throw error',
      '      }',
      `      if (reuse && compressed && rawLength <= dshPtcStringBudget && typeof value === ${q}string${q}) {`,
      '        dshKeepPtcString(owner, checking, bytes, rawLength, value)',
      '      }',
    ) },
    { name: 'pass the original serialized length', from: encoded, to:
      '    const encoded = { bytes, compressed, get: reader(bytes, compressed, reuse ? raw.length : undefined) }' },
    { name: 'release decoded strings at turn end', from: '      pending.clear()', to: lines(
      '      pending.clear()',
      '      if (reuse && dshPtcOwner === owner) dshClearPtcStrings()',
    ) },
    { name: 'release decoded strings on close', from: close, to: lines(
      'if (dshPtcStrings.size) dshClearPtcStrings();',
      `\t\t${close}`,
    ) },
  ]
  if (target === 'session-persistence-jsonl') changes.push({
    name: 'release replay strings on success or failure',
    from: '    replay.checking = false',
    to: lines('    replay.checking = false', '    if (dshPtcOwner?.replay === replay) dshClearPtcStrings()'),
  })
  return changes
}
