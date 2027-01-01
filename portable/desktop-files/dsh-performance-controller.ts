/** Draft state survives navigation. Only the shell commits data and schedules restarts. */
import { preset, samePreference, type Key, type Mode, type PerformanceBridge, type Preference, type Preset, type Snapshot } from './dsh-performance-policy.ts'

type Status = 'loading' | 'loadFailed' | 'ready' | 'saving' | 'saved' | 'saveFailed' | 'restarting' | 'cancelled' | 'restartFailed'
export interface Panel { status: Status; data?: Snapshot; draft?: Preference }

/** Bind one live settings source to a desktop bridge. */
export function performanceController(bridge: PerformanceBridge, publish: (value: Panel) => void) {
  let panel: Panel = { status: 'loading' }
  let live = false
  function update(next: Panel) {
    if (!live) return
    panel = next
    publish(next)
  }
  const busy = () => !live || panel.status === 'saving' || panel.status === 'restarting' || panel.status === 'loading'
  async function load() {
    update({ status: 'loading' })
    try {
      const data = await bridge.get()
      update({ data, draft: data.saved, status: 'ready' })
    } catch { update({ status: 'loadFailed' }) }
  }
  function edit(change: (draft: Preference) => Preference) {
    if (!busy() && panel.draft) update({ ...panel, draft: change(panel.draft), status: 'ready' })
  }
  async function commit(restart: boolean) {
    const { data, draft } = panel
    if (busy() || !draft || !data) return
    if (data.warning || !samePreference(draft, data.saved)) {
      update({ ...panel, status: 'saving' })
      try {
        const saved = await bridge.save(draft)
        update({ data: saved, draft: saved.saved, status: 'saved' })
      } catch {
        update({ ...panel, status: 'saveFailed' })
        return
      }
    }
    if (!live || !restart) return
    update({ ...panel, status: 'restarting' })
    try {
      if (!await bridge.restart()) update({ ...panel, status: 'cancelled' })
    } catch { update({ ...panel, status: 'restartFailed' }) }
  }
  return {
    start() {
      live = true
      void load()
      return () => { live = false }
    },
    actions: {
      retry() { if (live && panel.status === 'loadFailed') void load() },
      choose(mode: Mode) { edit(draft => mode === 'custom' ? { ...draft, mode } : preset(mode)) },
      base(base: Preset) { edit(draft => ({ ...draft, base, mode: 'custom' })) },
      setOption(key: Key, enabled: boolean | undefined) {
        edit(draft => {
          const overrides = { ...draft.overrides }
          if (enabled === undefined) delete overrides[key]
          else overrides[key] = enabled
          return { ...draft, mode: 'custom', overrides }
        })
      },
      commit,
    },
  }
}
