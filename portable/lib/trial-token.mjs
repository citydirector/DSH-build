// Use after managed49 in patch-desktop-trial.mjs. TokenMeter._foldEvent
// copies the growing pre-assistant array even when no one prices it. Appends
// leave its prefix intact. Save that length until a read or destructive edit.
// DSH_TOKEN_PREFIX=1 enables deferred copies. Pricing and validation stay native.
export const targets = ['token-meter']

export function dshPriceAnchor(state) {
  if (state.dshAnchorEnd !== undefined) {
    state.anchorNodes = state.surface.slice(0, state.dshAnchorEnd)
    state.dshAnchorEnd = undefined
  }
  return state.anchorNodes
}

export function edits(target, q = '"') {
  if (!targets.includes(target)) return []
  const meter = 'var TokenMeter = class extends Service {'
  const snapshot = 'state.anchorNodes = [...state.surface];'
  const price = 'priceSurface(state.anchorNodes, pricing, fileText).surfaceTokens'
  const offload = 'const offloaded = new Map(event.data.targets.map((target) => [target.seq, new Set(target.imageIndexes)]));'
  const commit = 'if (plan !== void 0) commitSurfaceTokens(state.surface, plan);'
  return [
    { name: 'remember the current price anchor as a prefix', from: meter,
      to: `${dshPriceAnchor}\nconst dshTokenPrefix = globalThis.process?.env?.DSH_TOKEN_PREFIX === '1';\n${meter}` },
    { name: 'defer snapshots for append-only folds', from: snapshot,
      to: `if (dshTokenPrefix) {\n\t\t\t\tstate.dshAnchorEnd = state.surface.length;\n\t\t\t\tstate.anchorNodes = void 0;\n\t\t\t} else ${snapshot}` },
    { name: 'materialize before pricing the assistant baseline', from: price,
      to: price.replace('state.anchorNodes', 'dshPriceAnchor(state)') },
    { name: 'preserve original images before offload', from: offload,
      to: `if (dshTokenPrefix) dshPriceAnchor(state);\n\t\t\t${offload}` },
    { name: 'detach an anchor before a replacement inside its prefix', from: commit,
      to: `if (dshTokenPrefix && plan !== void 0 && plan.target !== ${q}append${q} && plan.target.startIdx < state.dshAnchorEnd) dshPriceAnchor(state);\n\t\t${commit}` },
  ]
}
