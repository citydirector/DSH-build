/** Startup preferences are independent of update settings and never change a running Host. */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { launchChoice, parsePreference, preset, type Snapshot } from './dsh-performance-policy.ts'

type Write = (path: string, text: string) => Promise<void>

/** Read once before taking a shell environment snapshot. Writes publish only after commit. */
export async function openPerformanceSettings(userData: string, args: readonly string[], write: Write,
  confirmReset: () => Promise<boolean>) {
  const file = join(userData, 'desktop', 'dsh-performance.json')
  let saved = preset()
  let warning = false
  let writing = false
  try {
    const document: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (typeof document !== 'object' || document === null || !('version' in document) ||
      document.version !== 1 || !('preference' in document)) throw new Error('Unsupported desktop performance settings')
    saved = parsePreference(document.preference)
  } catch (error) {
    warning = (error as NodeJS.ErrnoException).code !== 'ENOENT'
    if (warning) console.warn('Desktop performance settings unavailable. Using original mode.')
  }

  async function persist(value: unknown): Promise<void> {
    const preference = parsePreference(value)
    if (writing) throw new Error('Desktop performance settings are already being saved')
    writing = true
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await write(file, JSON.stringify({ version: 1, preference }) + '\n')
      saved = preference
      warning = false
    } finally { writing = false }
  }

  const choice = launchChoice(args)
  let force = choice.force
  if (choice.reset) {
    try {
      if (await confirmReset()) await persist(preset())
    } catch {
      force = 'official'
      warning = true
      console.warn('Desktop performance reset failed. Using original mode for this launch.')
    }
  }
  const current = force === undefined ? saved : preset(force)
  const get = (): Snapshot => ({ current, saved, temporary: force !== undefined, warning })
  return { current, get, busy: () => writing, save: async (value: unknown): Promise<Snapshot> => {
    await persist(value)
    return get()
  } }
}

/** Serialize settings actions across renderer reloads and recheck shutdown after confirmation. */
export function performanceActions(settings: Awaited<ReturnType<typeof openPerformanceSettings>>, lifecycle: {
  blocked(): boolean
  confirm(): Promise<boolean>
  restart(): void
}) {
  let confirming = false
  function check(): void {
    if (confirming || settings.busy() || lifecycle.blocked()) throw new Error('Desktop is busy')
  }
  return {
    async save(value: unknown) {
      check()
      return settings.save(value)
    },
    async restart() {
      check()
      confirming = true
      try {
        if (!await lifecycle.confirm()) return false
        if (lifecycle.blocked()) throw new Error('Desktop shutdown already in progress')
        lifecycle.restart()
        return true
      } finally { confirming = false }
    },
  }
}
