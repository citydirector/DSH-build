import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { EDITS, patchPerformance, performanceLaunchers, verifyPerformance } from '../portable/patch-desktop-performance.mjs'
import { applyFlags, groups, launchChoice, options, parsePreference, preset, relaunchArgs, resolveFlags, samePreference }
  from '../portable/desktop-files/dsh-performance-policy.ts'
import { openPerformanceSettings, performanceActions } from '../portable/desktop-files/dsh-performance-settings.ts'
import { performanceController } from '../portable/desktop-files/dsh-performance-controller.ts'
import { perfEn, perfZh } from '../portable/desktop-files/dsh-performance-locale.ts'

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-performance-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function put(path, body) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const settingsPath = root => join(root, 'desktop', 'dsh-performance.json')
const open = (dir, args = [], write = writeFile, confirm = async () => false) => openPerformanceSettings(dir, args, write, confirm)
const fast = preset('fast')
const custom = overrides => ({ ...fast, mode: 'custom', overrides })
const enabled = pref => [...resolveFlags(pref)].filter(([, on]) => on).map(([key]) => key)

test('original mode clears inherited options only, including Windows case variants', () => {
  assert.equal(options.length, 20)
  assert.equal(new Set(options.map(o => o.key)).size, 20)
  assert.equal(groups.length, 5)
  assert.deepEqual(enabled(preset()), [])
  const keep = { DSH_HOME: 'data', DSH_DESKTOP_REQUIRE_PERSISTENCE: '1', DSH_HISTORY_BUDGET_MIB: '128' }
  const env = { ...keep, ...Object.fromEntries(options.map(o => [o.key.toLowerCase(), '1'])) }
  applyFlags(env, preset())
  assert.deepEqual(env, { ...keep, DSH_LAZY_HISTORY: '0' })
  applyFlags(env, fast)
  assert.equal(enabled(fast).length, 17)
  for (const { key, group } of options) {
    assert.equal(env[key], group === 'diagnostics' ? undefined : '1')
    for (const dict of [perfEn, perfZh]) {
      assert.ok(dict[`performance.${key}`])
      assert.ok(dict[`performance.${key}.help`])
    }
  }
  applyFlags(env, preset())
  assert.deepEqual(env, { ...keep, DSH_LAZY_HISTORY: '0' })
})

test('read-only browsing overrides inherited values independently of managed history', () => {
  for (const base of ['official', 'fast']) {
    for (const override of [undefined, true, false]) {
      const overrides = override === undefined ? {} : { DSH_LAZY_HISTORY: override }
      const pref = parsePreference({ mode: 'custom', base, overrides })
      const expected = override ?? (base === 'fast')
      assert.equal(resolveFlags(pref).get('DSH_LAZY_HISTORY'), expected)
      for (const inherited of [undefined, '0', '1', 'invalid']) {
        const env = { DSH_LAZY_HISTORY: inherited, dsh_lazy_history: '1' }
        applyFlags(env, pref)
        assert.equal(env.DSH_LAZY_HISTORY, expected ? '1' : '0')
        assert.ok(!Object.hasOwn(env, 'dsh_lazy_history'))
        assert.equal(env.DSH_HISTORY_MANAGED, base === 'fast' ? '1' : undefined)
      }
    }
  }
})

test('old preferences follow their base, recovery and forced launches leave disk intact', async t => {
  const dir = scratch(t)
  const current = async args => {
    const env = { DSH_LAZY_HISTORY: '1' }
    applyFlags(env, (await open(dir, args)).current)
    return env.DSH_LAZY_HISTORY
  }
  for (const preference of [preset(), fast, custom({ DSH_HISTORY_MANAGED: false }),
    { ...preset(), mode: 'custom', overrides: { DSH_HISTORY_IO: true } }]) {
    const old = JSON.stringify({ version: 1, preference })
    put(settingsPath(dir), old)
    assert.equal(await current([]), preference.base === 'fast' ? '1' : '0')
    assert.equal(await current(['--dsh-fast']), '1')
    assert.equal(await current(relaunchArgs(['--dsh-fast'], true)), '0')
    assert.equal(readFileSync(settingsPath(dir), 'utf8'), old)
  }
  await (await open(dir)).save(custom({ DSH_LAZY_HISTORY: false }))
  assert.equal(await current([]), '0')
  await (await open(dir)).save({ ...preset(), mode: 'custom', overrides: { DSH_LAZY_HISTORY: true } })
  assert.equal(await current([]), '1')
})

test('both desktop dictionaries cover the same controls and keep the saved fast id', () => {
  assert.deepEqual(Object.keys(perfZh).sort(), Object.keys(perfEn).sort())
  assert.equal(perfZh['performance.fast'], '优化')
  assert.equal(perfEn['performance.fast'], 'Optimized')
  assert.match(perfZh['performance.DSH_LAZY_HISTORY'], /只读浏览/u)
  assert.match(perfEn['performance.DSH_LAZY_HISTORY'], /read.only/i)
  assert.equal(options.find(row => row.group === 'history').key, 'DSH_LAZY_HISTORY')
})

test('overrides respect dependencies and remain editable when inactive', () => {
  const seen = new Set()
  for (const { key, requires } of options) {
    for (const dep of requires) {
      assert.ok(seen.has(dep))
      assert.equal(resolveFlags(custom({ [dep]: false, [key]: true })).get(key), false)
    }
    seen.add(key)
  }
  const flags = resolveFlags(custom({ DSH_HISTORY_PAGE_BATCH: false, DSH_HISTORY_LOCALITY: true,
    DSH_STALL_REPORT: true, DSH_DESKTOP_DURABLE_PROMPTS: false }))
  assert.equal(flags.get('DSH_HISTORY_LOCALITY'), false)
  assert.equal(flags.get('DSH_PROMPT_HANDOFF'), false)
  assert.equal(flags.get('DSH_HISTORY_RECEIPTS'), false)
  assert.equal(flags.get('DSH_STALL_REPORT'), true)
  assert.equal(flags.get('DSH_DESKTOP_DIAGNOSTICS'), false)
  assert.deepEqual(enabled({ ...preset(), mode: 'custom', overrides: { DSH_HISTORY_SLICE: true } }), ['DSH_HISTORY_SLICE'])
  assert.equal(resolveFlags(custom({ DSH_HISTORY_RECEIPTS: false })).get('DSH_PROMPT_HANDOFF'), true)
  assert.ok(!samePreference(custom({ DSH_STALL_REPORT: false }), custom({})))
})

test('disk and renderer input cannot assign arbitrary environment keys or weaken storage', () => {
  for (const value of [null, [], {}, { ...fast, base: 'official' }, { ...fast, extra: 1 }, { ...fast, mode: 'other' },
    { ...fast, overrides: { DSH_HISTORY_MANAGED: true } }, custom(null), custom([]), custom({ PATH: true }),
    custom({ DSH_DESKTOP_REQUIRE_PERSISTENCE: false }), custom({ DSH_HISTORY_IO: '1' }), custom({ constructor: true }),
    custom(JSON.parse('{"__proto__":true}'))]) assert.throws(() => parsePreference(value), /Invalid/)
  const value = custom({ DSH_HISTORY_IO: false })
  const parsed = parsePreference(value)
  value.overrides.DSH_HISTORY_IO = true
  assert.equal(parsed.overrides.DSH_HISTORY_IO, false)
})

test('forced original wins, restart consumes one-shot flags and keeps document arguments', () => {
  const args = ['--updated', '--dsh-fast', '--dsh-reset-performance', '--dsh-normal', '--', '--dsh-fast']
  assert.deepEqual(launchChoice(args), { force: 'official', reset: false })
  assert.deepEqual(launchChoice(['--', '--dsh-fast']), { reset: false })
  assert.deepEqual(relaunchArgs(args), ['--updated', '--', '--dsh-fast'])
  assert.deepEqual(relaunchArgs(args, true), ['--dsh-normal', '--updated', '--', '--dsh-fast'])
})

test('first use is read-only, saves affect the next launch and a forced launch does not replace them', async t => {
  const dir = scratch(t)
  const a = await open(dir)
  assert.deepEqual(a.get(), { current: preset(), saved: preset(), temporary: false, warning: false })
  assert.ok(!existsSync(join(dir, 'desktop')))
  const once = await open(dir, ['--dsh-fast'])
  assert.deepEqual(once.current, fast)
  assert.ok(!existsSync(settingsPath(dir)))
  assert.deepEqual((await a.save(fast)).current, preset())
  const b = await open(dir, ['--dsh-normal'])
  assert.deepEqual(b.get(), { current: preset(), saved: fast, temporary: true, warning: false })
  assert.deepEqual((await open(dir)).current, fast)
  assert.deepEqual(JSON.parse(readFileSync(settingsPath(dir), 'utf8')), { version: 1, preference: fast })
})

test('damaged files fall back without rewriting and explicit reset requires confirmation', async t => {
  const dir = scratch(t)
  const other = join(dir, 'desktop', 'settings.json')
  put(other, 'untouched')
  for (const raw of ['{', 'null', JSON.stringify({ version: 2, preference: fast }),
    JSON.stringify({ version: 1, preference: custom({ DSH_HOME: false }) })]) {
    put(settingsPath(dir), raw)
    const a = await open(dir)
    assert.equal(a.get().warning, true)
    assert.deepEqual(a.current, preset())
    assert.equal(readFileSync(settingsPath(dir), 'utf8'), raw)
  }
  await (await open(dir)).save(fast)
  let confirmations = 0
  const reset = (ok, write) => open(dir, ['--dsh-reset-performance'], write, async () => { confirmations++; return ok })
  assert.deepEqual((await reset(false)).current, fast)
  const failed = await reset(true, async () => { throw new Error('write denied') })
  assert.deepEqual(failed.get(), { current: preset(), saved: fast, temporary: true, warning: true })
  assert.deepEqual((await open(dir)).current, fast)
  assert.deepEqual((await reset(true)).get(), { current: preset(), saved: preset(), temporary: false, warning: false })
  assert.equal(confirmations, 3)
  assert.deepEqual((await open(dir)).current, preset())
  assert.equal(readFileSync(other, 'utf8'), 'untouched')
})

test('reset uses the startup locale, preferring the desktop cache to ordered system languages', async () => {
  const { from, to } = EDITS.find(edit => edit.name === 'load before Host initialization')
  const body = [
    'export async function boot({ app, dialog, windowsLanguage, resolveDesktopLocale, resolveDesktopStartupLocale }) {',
    '  const process = { argv: [], env: {} }',
    '  const openPerformanceSettings = async (dir, args, save, confirm) => ({ current: await confirm() })',
    '  const applyFlags = (env, confirmed) => { env.confirmed = confirmed }',
    to.slice(from.length),
    '  return process.env.confirmed',
    '}',
  ].join('\n')
  const { boot } = await import('data:text/javascript,' + encodeURIComponent(body))
  for (const [cache, system, zh] of [[undefined, 'zh-TW', true], [undefined, 'en-US', false],
    ['zh-CN', 'en-US', true], ['en', 'zh-CN', false]]) {
    let reads = 0, prompt
    const confirmed = await boot({
      windowsLanguage: cache,
      app: { getPath: () => '', getPreferredSystemLanguages: () => { reads++; return ['xx', system] } },
      resolveDesktopLocale: id => ({ id }),
      resolveDesktopStartupLocale: (preference, languages) => {
        assert.equal(preference, null)
        assert.deepEqual(languages, ['xx', system])
        return { id: languages[1] }
      },
      dialog: { showMessageBox: options => { prompt = options; return { response: 0 } } },
    })
    assert.equal(reads, cache === undefined ? 1 : 0)
    assert.deepEqual(prompt.buttons, zh ? ['取消', '重置'] : ['Cancel', 'Reset'])
    assert.match(prompt.message, zh ? /官方原版/u : /original mode/i)
    assert.match(prompt.detail, zh ? /会话/u : /sessions/i)
    assert.equal(confirmed, false)
  }
})

test('an unavailable reset dialog starts in original mode without touching saved preferences', async t => {
  const dir = scratch(t)
  await (await open(dir)).save(fast)
  let writes = 0
  const fallback = await open(dir, ['--dsh-reset-performance'], async () => { writes++ }, async () => {
    throw new Error('dialog unavailable')
  })
  assert.equal(writes, 0)
  assert.deepEqual(fallback.get(), { current: preset(), saved: fast, temporary: true, warning: true })
  assert.deepEqual((await open(dir)).current, fast)
})

test('a pending write blocks duplicates and restart, cancellation or installation stops relaunch', async t => {
  const dir = scratch(t)
  const gate = Promise.withResolvers()
  const confirmation = Promise.withResolvers()
  let writes = 0, restarts = 0, blocked = false
  const settings = await open(dir, [], async () => { writes++; await gate.promise })
  const api = performanceActions(settings, { blocked: () => blocked, confirm: () => confirmation.promise, restart: () => { restarts++ } })
  const save = api.save(fast)
  await assert.rejects(api.save(preset()), /busy/)
  await assert.rejects(api.restart(), /busy/)
  assert.deepEqual(settings.get().saved, preset())
  gate.resolve()
  await save
  assert.equal(writes, 1)
  const attempt = api.restart()
  await assert.rejects(api.restart(), /busy/)
  await assert.rejects(api.save(fast), /busy/)
  blocked = true
  confirmation.resolve(true)
  await assert.rejects(attempt, /shutdown/)
  assert.equal(restarts, 0)
  blocked = false
  assert.equal(await api.restart(), true)
  assert.equal(restarts, 1)
  assert.deepEqual(settings.get().saved, fast)
})

test('editing auto-selects Custom, keeps unsaved changes on failure and never restarts after a failed save', async t => {
  const dir = scratch(t)
  let refuse = true, confirms = 0, restarts = 0, reads = 0, state
  const settings = await open(dir, [], async (...args) => { if (refuse) throw new Error('denied'); await writeFile(...args) })
  const actions = performanceActions(settings, { blocked: () => false, confirm: async () => { confirms++; return false },
    restart: () => { restarts++ } })
  const controller = performanceController({ ...actions, get: async () => {
    if (++reads === 1) throw new Error('disconnected')
    return settings.get()
  } }, next => { state = next })
  const stop = controller.start()
  const ui = controller.actions
  await Promise.resolve()
  assert.equal(state.status, 'loadFailed')
  ui.retry()
  await Promise.resolve()
  assert.deepEqual(state.draft, preset())
  ui.choose('fast')
  ui.setOption('DSH_HISTORY_LOCALITY', false)
  assert.deepEqual(state.draft, custom({ DSH_HISTORY_LOCALITY: false }))
  ui.setOption('DSH_HISTORY_LOCALITY', undefined)
  assert.deepEqual(state.draft, custom({}))
  ui.base('official')
  ui.setOption('DSH_STALL_REPORT', true)
  await ui.commit(true)
  assert.equal(state.status, 'saveFailed')
  assert.equal(confirms, 0)
  assert.deepEqual(enabled(state.draft), ['DSH_STALL_REPORT'])
  refuse = false
  await ui.commit(true)
  assert.equal(state.status, 'cancelled')
  assert.equal(confirms, 1)
  assert.equal(restarts, 0)
  assert.deepEqual(enabled((await open(dir)).current), ['DSH_STALL_REPORT'])
  ui.choose('official')
  await ui.commit(false)
  assert.deepEqual((await open(dir)).current, preset())
  stop()
  ui.choose('fast')
  assert.deepEqual(state.draft, preset())
})

function fixture(t, alter = value => value) {
  const root = scratch(t)
  for (const file of new Set(EDITS.map(edit => edit.file))) {
    put(join(root, file), EDITS.filter(e => e.file === file).map(e => alter(e.from, e)).join('\n'))
  }
  return root
}

test('patch is idempotent, desktop-only and guards all three methods with the existing main-frame check', t => {
  const dir = fixture(t)
  assert.equal(patchPerformance(dir), 11)
  assert.equal(patchPerformance(dir), 0)
  const main = readFileSync(join(dir, 'apps/desktop/src/main.ts'), 'utf8')
  for (const method of ['get', 'save', 'restart']) {
    const block = main.split(`ipcMain.handle('dsh-desktop:performance-${method}',`)[1]
    assert.match(block, /^ [^\n]+\n    assertMainApplication\(event\)\n    return/)
  }
  assert.match(main, /withFileLock.*writeFileAtomic/)
  assert.match(main, /applyFlags\(process.env, performanceSettings.current\)/)
  assert.match(main, /await loginShell[^]*applyFlags\(hostEnvironment, performanceSettings.current\)/)
  const client = readFileSync(join(dir, 'packages/client/ui-settings-general/src/client/index.ts'), 'utf8')
  assert.match(client, /carrier[?]\.protocolVersion === 1 && carrier.performanceSettings !== undefined[^]*id: 'dsh-performance', order: 1/)
  assert.match(source('portable/build-desktop.mjs'), /patch-desktop-performance.mjs[^]*'run', 'build:official'/)
  assert.match(source('portable/verify-desktop.mjs'), /verifyPerformance\(stage/)
  assert.match(source('ci/desktop/smoke-presets.ps1'), /--performance official[^]*--performance fast/)
})

test('missing or duplicate anchors and conflicting injected files fail before modifying the tree', t => {
  for (const failure of ['', 'twice']) {
    const root = fixture(t, (text, edit) => edit !== EDITS.at(-1) ? text : failure ? text + text : '')
    assert.throws(() => patchPerformance(root), /expected exactly 1/)
    assert.ok(!readFileSync(join(root, EDITS[0].file), 'utf8').includes(EDITS[0].to))
  }
  const dir = fixture(t)
  const conflict = join(dir, 'apps/desktop/src/dsh-performance-policy.ts')
  put(conflict, 'foreign')
  assert.throws(() => patchPerformance(dir), /conflicting/)
  assert.equal(readFileSync(conflict, 'utf8'), 'foreign')
  assert.ok(!readFileSync(join(dir, EDITS[0].file), 'utf8').includes(EDITS[0].to))
})

test('packaged launchers validate the build, carry only a switch and reject stale or missing components', t => {
  const root = scratch(t)
  for (const path of ['portable.flag', 'DeepSeek Harness.exe', 'resources/app.asar']) put(join(root, path), '')
  put(join(root, 'VERSION'), 'abc123\n')
  put(join(root, 'GLUE'), 'def456\n')
  const methods = ['get', 'save', 'restart'].map(method => 'dsh-desktop:performance-' + method).join(' ')
  const read = path => path === 'lib/main.js' ? `${methods} dsh-performance.json --dsh-fast --dsh-normal --dsh-reset-performance DSH_DESKTOP_FAST_BOOT DSH_LAZY_HISTORY`
    : path === 'lib/preload-app.cjs' ? methods : 'dsh-performance performance.nav performanceSettings DSH_DESKTOP_FAST_BOOT performance.DSH_LAZY_HISTORY.help'
  for (const [name, text] of performanceLaunchers('abc123', 'def456')) {
    assert.doesNotMatch(text, /set .?DSH_/i)
    assert.ok(text.includes(name === 'DSH-Fast.cmd' ? '--dsh-fast' : '--dsh-normal'))
    put(join(root, name), text)
  }
  assert.throws(() => performanceLaunchers('bad&exit', ''), /Invalid/)
  verifyPerformance(root, read)
  assert.throws(() => verifyPerformance(root, path => path.includes('preload') ? '' : read(path)), /performance-get/)
  assert.throws(() => verifyPerformance(root, path => path.includes('client') ? '' : read(path)), /settings section/)
  for (const part of ['lib/main.js', 'dsh-client-ui-settings-general']) {
    assert.throws(() => verifyPerformance(root, path => path.includes(part) ? read(path).replace('DSH_LAZY_HISTORY', '') : read(path)),
      /DSH_LAZY_HISTORY/)
  }
  if (process.platform === 'win32') {
    const check = (name, expected) => {
      const run = spawnSync('cmd.exe', ['/d', '/c', name, '--check'], { cwd: root, stdio: 'ignore', timeout: 5000 })
      assert.ifError(run.error)
      assert.equal(run.status, expected)
    }
    check('DSH-Normal.cmd', 0)
    check('DSH-Fast.cmd', 0)
    put(join(root, 'GLUE'), 'stale\n')
    check('DSH-Fast.cmd', 1)
  }
  put(join(root, 'VERSION'), 'stale\n')
  assert.throws(() => verifyPerformance(root, read), /Unexpected launcher/)
})
