/** Desktop launch policy shared by the settings preview and the main process. */
export type Preset = 'official' | 'fast'
export type Mode = Preset | 'custom'
export const groups = ['startup', 'history', 'resources', 'sending', 'diagnostics'] as const
type Group = typeof groups[number]

const lazy = 'DSH_LAZY_HISTORY'
const managed = 'DSH_HISTORY_MANAGED'
const pages = 'DSH_HISTORY_PAGE_BATCH'
const durable = 'DSH_DESKTOP_DURABLE_PROMPTS'

/** A fixed list prevents preferences from becoming arbitrary process environment assignments. */
const definitions = [
  ['DSH_DESKTOP_ASYNC_MCP', 'startup'],
  ['DSH_DESKTOP_FAST_BOOT', 'startup'],
  [lazy, 'history'],
  [managed, 'history'],
  ['DSH_HISTORY_COOPERATIVE', 'history'],
  ['DSH_HISTORY_SLICE', 'history'],
  [pages, 'history', managed],
  ['DSH_HISTORY_LOCALITY', 'history', managed, pages],
  ['DSH_HISTORY_IO', 'history'],
  ['DSH_STATE_SLICES', 'history', managed],
  ['DSH_TOKEN_PREFIX', 'history'],
  ['DSH_JOBS_RELEASE', 'resources'],
  ['DSH_MCP_SHARE_TEXT', 'resources'],
  ['DSH_PTC_REUSE', 'resources'],
  [durable, 'sending'],
  ['DSH_HISTORY_RECEIPTS', 'sending', managed, durable],
  ['DSH_PROMPT_HANDOFF', 'sending', managed, durable],
  ['DSH_DESKTOP_STARTUP_TRACE', 'diagnostics'],
  ['DSH_DESKTOP_DIAGNOSTICS', 'diagnostics'],
  ['DSH_STALL_REPORT', 'diagnostics'],
] as const satisfies ReadonlyArray<readonly [string, Group, ...string[]]>

export type Key = typeof definitions[number][0]
export interface Preference { mode: Mode; base: Preset; overrides: Partial<Record<Key, boolean>> }
export interface Snapshot { current: Preference; saved: Preference; temporary: boolean; warning: boolean }
export interface PerformanceBridge {
  get(): Promise<Snapshot>
  save(value: Preference): Promise<Snapshot>
  restart(): Promise<boolean>
}

/** Prerequisites precede their dependent entries. Diagnostics always require opt-in. */
export const options = definitions.map(([key, group, ...requires]) => ({
  key, group, requires: [...requires] as Key[], fast: group !== 'diagnostics',
}))
const known = new Set<string>(options.map(option => option.key))

/** Create a clean preset without retaining old per-option overrides. */
export function preset(base: Preset = 'official'): Preference { return { mode: base, base, overrides: {} } }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate both disk and IPC input before copying any key. */
export function parsePreference(value: unknown): Preference {
  if (!record(value) || Object.keys(value).length !== 3 || !Object.hasOwn(value, 'mode') ||
    !Object.hasOwn(value, 'base') || !Object.hasOwn(value, 'overrides')) throw new Error('Invalid desktop performance preferences')
  const { mode, base, overrides } = value
  if ((base !== 'official' && base !== 'fast') || (mode !== 'custom' && mode !== base) || !record(overrides)) {
    throw new Error('Invalid desktop performance mode')
  }
  const clean: Preference = { mode: mode === 'custom' ? mode : base, base, overrides: {} }
  for (const [key, enabled] of Object.entries(overrides)) {
    if (mode !== 'custom' || !known.has(key) || typeof enabled !== 'boolean') throw new Error('Invalid desktop performance option')
    clean.overrides[key as Key] = enabled
  }
  return clean
}

/** Resolve dependencies in declaration order, preserving dormant overrides for editing. */
export function resolveFlags(value: Preference): ReadonlyMap<Key, boolean> {
  const flags = new Map<Key, boolean>()
  for (const { key, requires, fast } of options) {
    const enabled = value.overrides[key] ?? (value.base === 'fast' && fast)
    flags.set(key, enabled && requires.every(dep => flags.get(dep)))
  }
  return flags
}

export function samePreference(a: Preference, b: Preference): boolean {
  return a.mode === b.mode && a.base === b.base && options.every(({ key }) => a.overrides[key] === b.overrides[key])
}

const switches = ['--dsh-fast', '--dsh-normal', '--dsh-reset-performance']

/** Strip only launcher switches, leaving document arguments after the delimiter intact. */
export function relaunchArgs(args: readonly string[], recovery = false): string[] {
  const end = args.indexOf('--')
  const rest = args.filter((arg, i) => (end >= 0 && i >= end) || !switches.includes(arg))
  return recovery ? ['--dsh-normal', ...rest] : rest
}

/** A forced normal launch wins over conflicting flags and never edits the saved preset. */
export function launchChoice(args: readonly string[]): { force?: Preset; reset: boolean } {
  const end = args.indexOf('--')
  const switches = args.slice(0, end < 0 ? args.length : end)
  if (switches.includes('--dsh-normal')) return { force: 'official', reset: false }
  if (switches.includes('--dsh-reset-performance')) return { reset: true }
  if (switches.includes('--dsh-fast')) return { force: 'fast', reset: false }
  return { reset: false }
}

/** Limit changes to the launch process and its Host. Never touch persistence or unrelated settings. */
export function applyFlags(env: Record<string, string | undefined>, value: Preference): void {
  for (const name of Object.keys(env)) if (known.has(name.toUpperCase())) delete env[name]
  for (const [key, on] of resolveFlags(value)) {
    if (on) env[key] = '1'
    // The standalone Host enables read-only browsing when the variable is absent.
    else if (key === lazy) env[key] = '0'
  }
}
