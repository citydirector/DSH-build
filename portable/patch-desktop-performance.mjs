// 用法: node portable/patch-desktop-performance.mjs <repo-root>
// Why: main snapshots the login environment before a settings plugin can select Host flags.
// Keep one policy in both bundles. A shell wrapper would miss taskbar launches and relaunches.
// Default and --dsh-normal disable all managed flags. The portable Node build skips this patch.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = 'apps/desktop/src/'
const client = 'packages/client/ui-settings-general/src/client/'
const main = desktop + 'main.ts'
const preload = desktop + 'preload-app.ts'
const entry = client + 'index.ts'
const copies = [
  desktop + 'dsh-performance-policy.ts', desktop + 'dsh-performance-settings.ts',
  client + 'dsh-performance-policy.ts', client + 'dsh-performance-ui.tsx',
  client + 'dsh-performance-ui.module.css', client + 'dsh-performance-locale.ts',
  client + 'dsh-performance-controller.ts',
]

function insert(file, name, from, lines, before = false) {
  return { file, name, from, to: (before ? [...lines, from] : [from, ...lines]).join('\n') }
}

export const EDITS = [
  insert(main, 'desktop imports', "import { readDesktopSettings } from './settings.ts'", [
    "import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'",
    "import { openPerformanceSettings, performanceActions } from './dsh-performance-settings.ts'",
    "import { applyFlags, relaunchArgs } from './dsh-performance-policy.ts'",
  ]),
  insert(main, 'load before Host initialization',
    "  const desktopSettings = await readDesktopSettings(app.getPath('userData'), defaultChannel)", [
      "  const performanceSettings = await openPerformanceSettings(app.getPath('userData'), process.argv.slice(1),",
      '    (path, text) => withFileLock(path, async () => { await writeFileAtomic(path, text, { mode: 0o600 }) }),',
      '    async () => {',
      '      const resetLocale = windowsLanguage === undefined',
      '        ? resolveDesktopStartupLocale(null, app.getPreferredSystemLanguages())',
      '        : resolveDesktopLocale(windowsLanguage)',
      "      const zh = resetLocale.id.startsWith('zh')",
      '      const answer = await dialog.showMessageBox({',
      "        type: 'question', defaultId: 0, cancelId: 0, noLink: true,",
      "        buttons: zh ? ['取消', '重置'] : ['Cancel', 'Reset'],",
      "        message: zh ? '将启动与性能恢复为官方原版？' : 'Reset startup and performance to original mode?',",
      "        detail: zh ? '会话、插件和其他设置保持不变。' : 'Sessions, plugins and other settings will stay unchanged.',",
      '      })',
      '      return answer.response === 1',
      '    })',
      '  applyFlags(process.env, performanceSettings.current)',
    ]),
  { file: main, name: 'apply after login shell',
    from: '  const prepareHostEnvironment = async (): Promise<void> => { hostEnvironment = await loginShell }',
    to: ['  const prepareHostEnvironment = async (): Promise<void> => {',
      '    hostEnvironment = { ...await loginShell }',
      '    applyFlags(hostEnvironment, performanceSettings.current)', '  }'].join('\n') },
  { file: main, name: 'recover in original mode',
    from: '    app.relaunch({ args: relaunchArguments(process.argv, notice) })',
    to: '    app.relaunch({ args: relaunchArgs(relaunchArguments(process.argv, notice), true) })' },
  { file: main, name: 'consume temporary options on development restart',
    from: '        app.relaunch({ args: relaunchArguments(process.argv) })',
    to: '        app.relaunch({ args: relaunchArgs(relaunchArguments(process.argv)) })' },
  insert(main, 'restrict settings to the main frame', "  app.on('before-quit', (event) => {", [
    '  const performanceIPC = performanceActions(performanceSettings, {',
    '    blocked: () => quitting || sessionEnding || shellInstallerOwnsQuit || recovery.active || isMandatory()',
    "      || updateStoppedHost || updateState.phase === 'installing',",
    '    confirm: () => quitConfirmation.confirm(),',
    '    restart: () => {',
    '      app.relaunch({ args: relaunchArgs(relaunchArguments(process.argv)) })',
    '      finishQuit()',
    '    },',
    '  })',
    "  ipcMain.handle('dsh-desktop:performance-get', (event) => {",
    '    assertMainApplication(event)',
    '    return performanceSettings.get()',
    '  })',
    "  ipcMain.handle('dsh-desktop:performance-save', (event, value: unknown) => {",
    '    assertMainApplication(event)',
    '    return performanceIPC.save(value)',
    '  })',
    "  ipcMain.handle('dsh-desktop:performance-restart', (event) => {",
    '    assertMainApplication(event)',
    '    return performanceIPC.restart()',
    '  })',
  ], true),
  { file: preload, name: 'typed product bridge', from: 'function createProductApi(): DshDesktopProductApi {',
    to: "function createProductApi(): DshDesktopProductApi & { performanceSettings: import('./dsh-performance-policy.ts').PerformanceBridge } {" },
  insert(preload, 'fixed performance IPC methods', '    protocolVersion: 1,', [
    '    performanceSettings: {',
    "      get: () => ipcRenderer.invoke('dsh-desktop:performance-get'),",
    "      save: value => ipcRenderer.invoke('dsh-desktop:performance-save', value),",
    "      restart: () => ipcRenderer.invoke('dsh-desktop:performance-restart'),",
    '    },',
  ]),
  insert(entry, 'settings imports', "import { GeneralSection, type GeneralSectionInjected } from './GeneralSection.tsx'", [
    "import { PerformanceSection, createPerformanceSource } from './dsh-performance-ui.tsx'",
    "import type { PerformanceBridge } from './dsh-performance-policy.ts'",
  ]),
  { file: entry, name: 'optional desktop capability',
    from: 'protocolVersion: number; updates?: DesktopUpdateBridge',
    to: 'protocolVersion: number; updates?: DesktopUpdateBridge; performanceSettings?: PerformanceBridge' },
  insert(entry, 'sibling section on Desktop only', "  ctx.slots.inject('settings.section', () => ctx.slots.register({", [
    '  if (carrier?.protocolVersion === 1 && carrier.performanceSettings !== undefined) {',
    '    const source = createPerformanceSource(carrier.performanceSettings)',
    "    ctx.effect(() => source.start(), 'ui-settings-general: desktop performance')",
    "    ctx.slots.inject('settings.section', () => ctx.slots.register({",
    "      name: 'settings.section', id: 'dsh-performance', order: 1, locale: NS,",
    "      label: () => t('performance.nav'), inject: () => source.injected,",
    '    }, PerformanceSection))',
    '  }',
  ], true),
  ...['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'].map(lang => {
    const from = `export const ${lang} = {`
    const imports = lang === 'zh' ? "import { perfZh, perfEn } from './dsh-performance-locale.ts'\n\n" : ''
    return { file: client + 'locales.ts', name: `performance labels (${lang})`, from,
      to: `${imports}${from}\n  ...${lang === 'zh' ? 'perfZh' : 'perfEn'},` }
  }),
]

/** Validate the entire source tree before writing any edited file. */
export function patchPerformance(root) {
  const changes = new Map()
  for (const file of new Set(EDITS.map(edit => edit.file))) {
    const path = join(root, file)
    const raw = readFileSync(path, 'utf8')
    const edits = EDITS.filter(edit => edit.file === file)
    for (const { from, to, name } of edits) {
      if (countOccurrences(raw, to) > 1 || (raw.includes(to) && raw.replace(to, '').includes(from))) {
        throw new Error(`desktop performance: duplicate ${name} in ${file}`)
      }
    }
    const result = applyEditsToText(raw, edits, 'desktop performance', file)
    if (result.applied.length) changes.set(path, result.text)
  }
  for (const file of copies) {
    const target = join(root, file)
    const source = readFileSync(join(here, 'desktop-files', file.split('/').at(-1)), 'utf8')
    if (!existsSync(target)) changes.set(target, source)
    else if (readFileSync(target, 'utf8') !== source) throw new Error(`desktop performance: conflicting file ${file}`)
  }
  for (const [path, text] of changes) writeFileSync(path, text)
  return changes.size
}

/** Keep legacy shortcuts useful without a second copy of the flag list. */
export function performanceLaunchers(version, glue = '') {
  if (!/^[a-zA-Z0-9._-]+$/.test(version) || !/^[a-zA-Z0-9._-]*$/.test(glue)) throw new Error('Invalid launcher version or glue')
  const launcher = flag => [
    '@echo off', 'setlocal EnableExtensions DisableDelayedExpansion',
    'pushd "%~dp0" || exit /b 1',
    'if not exist "portable.flag" goto mismatch',
    'if not exist "resources\\app.asar" goto mismatch',
    'if not exist "DeepSeek Harness.exe" goto mismatch',
    'set "versionStamp="', 'set "glueStamp="',
    'set /p "versionStamp=" <"VERSION"',
    ...(glue ? ['set /p "glueStamp=" <"GLUE"'] : []),
    'setlocal EnableDelayedExpansion',
    `if not "!versionStamp!"=="${version}" goto mismatch`,
    ...(glue ? [`if not "!glueStamp!"=="${glue}" goto mismatch`] : []),
    'endlocal',
    'if /i "%~1"=="--check" goto done',
    `start "" "%~dp0DeepSeek Harness.exe" ${flag} || goto mismatch`,
    ':done', 'popd', 'exit /b 0',
    ':mismatch', 'echo Desktop package mismatch or launch failed. 1>&2', 'popd', 'exit /b 1', '',
  ].join('\r\n')
  return new Map([['DSH-Fast.cmd', launcher('--dsh-fast')], ['DSH-Normal.cmd', launcher('--dsh-normal')]])
}

/** Check every handoff in the packaged desktop archive, including the renderer registration. */
export function verifyPerformance(stage, read) {
  const mainCode = read('lib/main.js')
  const preloadCode = read('lib/preload-app.cjs')
  const clientCode = read('dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-general/lib/client.js')
  for (const method of ['get', 'save', 'restart']) {
    const channel = `dsh-desktop:performance-${method}`
    if (!mainCode.includes(channel) || !preloadCode.includes(channel)) throw new Error(`Missing ${channel}`)
  }
  for (const marker of ['dsh-performance.json', '--dsh-fast', '--dsh-normal', '--dsh-reset-performance', 'DSH_DESKTOP_FAST_BOOT', 'DSH_LAZY_HISTORY']) {
    if (!mainCode.includes(marker)) throw new Error(`Missing startup policy ${marker}`)
  }
  for (const marker of ['dsh-performance', 'performance.nav', 'performanceSettings', 'DSH_DESKTOP_FAST_BOOT', 'performance.DSH_LAZY_HISTORY.help']) {
    if (!clientCode.includes(marker)) throw new Error(`Missing settings section ${marker}`)
  }
  const version = readFileSync(join(stage, 'VERSION'), 'utf8').trim()
  const glue = existsSync(join(stage, 'GLUE')) ? readFileSync(join(stage, 'GLUE'), 'utf8').trim() : ''
  for (const [name, script] of performanceLaunchers(version, glue)) {
    if (readFileSync(join(stage, name), 'utf8') !== script) throw new Error(`Unexpected launcher ${name}`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Expected upstream repository root')
  console.log(`desktop performance: ${patchPerformance(resolve(process.argv[2]))} files changed`)
}
