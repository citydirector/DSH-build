#!/usr/bin/env node
// Usage: node tools/desktop-plugin-probe.mjs --runtime <...\resources\app.asar\dsh>
//          [--node <DeepSeek Harness.exe>] [--work _skadi_temp/opt44-plugin]
//          [--timeout 60000] [--keep] [--json]
// Why: validates external plugin discovery, profile synthesis, import, registration
// and first use on the delivered desktop runtime without opening a window. All
// fixtures are local, offline and isolated under the caller's temp directory.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const FIXTURE_NAME = 'dsh-plugin-probe-fixture'
export const MISSING_DEP_NAME = 'dsh-plugin-probe-missing-dep'
export const ABSENT_DEP_NAME = 'dsh-plugin-probe-absent-dependency'
export const ROW_ID = 'probe-fixture'
export const MISSING_DEP_ROW_ID = 'probe-missing-dep'

export const FIXTURE_INDEX = [
  "import { appendFileSync } from 'node:fs'",
  "const log = (event, extra = {}) => {",
  "  if (process.env.DSH_PROBE_EVENT_LOG) appendFileSync(process.env.DSH_PROBE_EVENT_LOG, JSON.stringify({ event, pid: process.pid, ...extra }) + '\\n')",
  "}",
  "const mode = process.env.DSH_PROBE_MODE || 'normal'",
  "if (mode === 'import-throw') throw new Error('probe fixture import failed')",
  "export const name = 'probe-fixture'",
  "export const inject = mode === 'missing-service' ? ['probeMissingService'] : []",
  "export function apply(ctx) {",
  "  log('apply', { mode })",
  "  if (mode === 'apply-throw') throw new Error('probe fixture apply failed')",
  "  let uses = 0",
  "  ctx.provide('probeFixture', { ping() { uses++; log('first-use', { uses, mode }); return { ok: true, uses, mode } } })",
  "  ctx.effect(() => () => log('dispose'))",
  "}",
].join('\n') + '\n'

export const MISSING_DEP_INDEX = [
  `import '${ABSENT_DEP_NAME}'`,
  "export const name = 'probe-missing-dep'",
  "export function apply() {}",
].join('\n') + '\n'

function packageJson(name, patch, extra = {}) {
  return JSON.stringify({
    name, version: '0.0.1', private: true, type: 'module', main: 'lib/index.js',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    ...extra,
  }, undefined, 2) + '\n'
}

function patchYaml(rowId, name) {
  return ['- insert:', `    - id: ${rowId}`, `      name: ${name}`, ''].join('\n')
}

export function createFixturePackages(root) {
  const normal = join(root, 'fixtures', FIXTURE_NAME)
  const missing = join(root, 'fixtures', MISSING_DEP_NAME)
  mkdirSync(join(normal, 'lib'), { recursive: true })
  mkdirSync(join(missing, 'lib'), { recursive: true })
  writeFileSync(join(normal, 'package.json'), packageJson(FIXTURE_NAME, './cordis.patch.yml'))
  writeFileSync(join(normal, 'cordis.patch.yml'), patchYaml(ROW_ID, FIXTURE_NAME))
  writeFileSync(join(normal, 'lib', 'index.js'), FIXTURE_INDEX)
  writeFileSync(join(missing, 'package.json'), packageJson(MISSING_DEP_NAME, './cordis.patch.yml', {
    dependencies: { [ABSENT_DEP_NAME]: '1.0.0' },
  }))
  writeFileSync(join(missing, 'cordis.patch.yml'), patchYaml(MISSING_DEP_ROW_ID, MISSING_DEP_NAME))
  writeFileSync(join(missing, 'lib', 'index.js'), MISSING_DEP_INDEX)
  return { normal, missingDependency: missing }
}

export function createIsolatedProfile({ home, profileDir, fixtureDir, packageName }) {
  const dir = profileDir ?? join(home, 'profiles', 'probe')
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  const dependencies = {}
  if (packageName !== undefined && fixtureDir !== undefined) {
    const target = join(dir, 'node_modules', packageName)
    cpSync(fixtureDir, target, { recursive: true })
    dependencies[packageName] = 'file:./fixture'
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-probe',
    private: true,
    dependencies,
    dsh: { profile: { bundles: [] } },
  }, undefined, 2) + '\n')
  writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
  return dir
}

export function parseProbeArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      runtime: { type: 'string' },
      node: { type: 'string' },
      work: { type: 'string' },
      timeout: { type: 'string', default: '60000' },
      keep: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  const timeoutMs = Number(values.timeout)
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout must be a positive integer (milliseconds)')
  return {
    runtimeDir: values.runtime,
    nodePath: values.node,
    workDir: values.work,
    timeoutMs,
    keep: values.keep,
    json: values.json,
    help: values.help,
  }
}

function defaultNodePath(runtimeDir) {
  const desktopDir = dirname(dirname(dirname(runtimeDir)))
  const candidate = join(desktopDir, 'DeepSeek Harness.exe')
  return existsSync(candidate) ? candidate : process.execPath
}

function makeRunDir(baseDir) {
  mkdirSync(baseDir, { recursive: true })
  const stamp = `${Date.now()}-${process.pid}`
  for (let n = 0; ; n++) {
    const candidate = join(baseDir, `run-${stamp}${n === 0 ? '' : `-${n}`}`)
    if (!existsSync(candidate)) { mkdirSync(candidate, { recursive: true }); return candidate }
  }
}

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

function readJson(file) {
  const text = readText(file)
  if (text.trim() === '') return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

export function readEvents(file) {
  return readText(file).split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
}

function workerEnv(baseEnv, { home, configPath, mode, eventLog }) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith('DSH_')) continue
    env[key] = value
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  env.DSH_HOME = home
  env.DSH_TELEMETRY_DISABLED = '1'
  env.DSH_PROBE_ROLE = 'worker'
  env.DSH_PROBE_CONFIG = configPath
  if (eventLog !== undefined) env.DSH_PROBE_EVENT_LOG = eventLog
  if (mode !== undefined) env.DSH_PROBE_MODE = mode
  return env
}

function spawnWorker({ nodePath, workerPath, env, outPath, errPath, timeoutMs }) {
  const outFd = openSync(outPath, 'w')
  const errFd = openSync(errPath, 'w')
  try {
    const result = spawnSync(nodePath, [workerPath], {
      env,
      stdio: ['ignore', outFd, errFd],
      timeout: timeoutMs,
      windowsHide: true,
    })
    return {
      status: result.status,
      signal: result.signal,
      timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
      error: result.error ? String(result.error.message ?? result.error) : undefined,
    }
  } finally {
    closeSync(outFd)
    closeSync(errFd)
  }
}

async function workerMain() {
  const config = JSON.parse(readFileSync(process.env.DSH_PROBE_CONFIG, 'utf8'))
  const report = { phase: config.phase, pid: process.pid, steps: [] }
  const started = performance.now()
  const step = (name, value) => {
    report.steps.push({ name, value, ms: Math.round(performance.now() - started) })
  }
  try {
    const apiUrl = pathToFileURL(join(config.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href
    const api = await import(apiUrl)
    const {
      boot, PluginPackages, loadProfileDirectory, readProfilePatches, createRuntimeResolution,
      readProfilePlugins, reconcileProfilePlugins, composeEntries, getDshRuntimeVersion,
    } = api
    const location = { binName: 'probe', profileDir: config.profileDir, installAnchor: config.installAnchor }
    const before = readProfilePlugins(location)
    step('discover-before', before.dependencies)
    const reconciled = reconcileProfilePlugins({ ...location, before, preserveDisabled: false })
    step('reconcile', reconciled.plugins.dependencies)
    const profile = loadProfileDirectory('probe', config.profileDir, config.installAnchor, { userLayer: true })
    step('layers', profile.layers.map((layer) => ({ packageName: layer.packageName, patchPaths: layer.patchPaths })))
    step('skipped', profile.skippedBundles)
    const rootConfig = join(config.profileDir, 'cordis.yml')
    writeFileSync(rootConfig, '[]\n')
    const profileContext = {
      name: 'probe',
      runtimeVersion: getDshRuntimeVersion(),
      dir: config.profileDir,
      patchPath: profile.patchPath,
      installAnchor: config.installAnchor,
      startedBundles: profile.layers.map((layer) => layer.packageName),
      cwd: process.cwd(),
      home: config.home,
      overlayPaths: [],
      telemetryDisabledEnv: '1',
    }
    const warnings = []
    const patches = readProfilePatches('probe', profileContext, profile, (message) => warnings.push(String(message)))
    if (warnings.length > 0) step('patch-warnings', warnings)
    const entries = composeEntries([patches])
    step('composed', entries.map((entry) => ({ id: entry.id, name: entry.name })))
    const resolution = await createRuntimeResolution({ installAnchor: config.installAnchor, profile })
    const ctx = await boot('probe', rootConfig, patches, async (hostCtx) => {
      hostCtx.provide('profileContext', profileContext)
      await hostCtx.plugin(PluginPackages, { resolution })
    })
    step('loader', [...ctx.loader.entries()].map((entry) => ({
      id: entry.options.id,
      name: entry.options.name,
      state: entry.fiber?.state ?? null,
      disabled: Boolean(entry.disabled),
    })))
    const service = ctx.get('probeFixture')
    step('registered', service !== undefined)
    if (service !== undefined) step('first-use', await service.ping())
    await ctx.fiber.dispose()
    step('disposed', true)
  } catch (error) {
    report.error = { message: String(error?.message ?? error), stack: String(error?.stack ?? '').slice(0, 4000) }
  }
  process.stdout.write(JSON.stringify(report) + '\n')
}

function stepMap(report) {
  const map = {}
  for (const step of report?.steps ?? []) map[step.name] = step.value
  return map
}

function sameSet(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every((item) => actual.includes(item))
}

export function evaluateProbe({ scenarios, events }) {
  const checks = []
  const check = (name, ok, detail) => { checks.push({ name, ok: Boolean(ok), detail: detail ?? '' }) }
  const scenario = (name) => scenarios?.[name]
  const stepOf = (name) => stepMap(scenario(name)?.report)
  const loaderRow = (name, rowId) => (stepOf(name).loader ?? []).find((row) => row.id === rowId)
  const healthy = (name) => {
    const item = scenario(name)
    return Boolean(item && item.status === 0 && !item.timedOut && !item.spawnError && item.report && !item.report.error)
  }
  const eventsForPid = (pid) => (events ?? []).filter((event) => event.pid === pid)
  const count = (list, event) => list.filter((item) => item.event === event).length

  check('normal.worker', healthy('normal'), scenario('normal')?.report?.error?.message ?? scenario('normal')?.error ?? '')
  const normal = stepOf('normal')
  const normalDep = (normal['discover-before'] ?? []).find((dep) => dep.name === FIXTURE_NAME)
  check('normal.discover', normalDep?.bundle === true && normalDep?.enabled === false, JSON.stringify(normal['discover-before'] ?? []))
  const normalReconciled = (normal.reconcile ?? []).find((dep) => dep.name === FIXTURE_NAME)
  check('normal.reconcile', normalReconciled?.enabled === true, JSON.stringify(normal.reconcile ?? []))
  check('normal.layer', (normal.layers ?? []).some((layer) => layer.packageName === FIXTURE_NAME), JSON.stringify(normal.layers ?? []))
  check('normal.composed', (normal.composed ?? []).some((entry) => entry.id === ROW_ID && entry.name === FIXTURE_NAME), JSON.stringify(normal.composed ?? []))
  check('normal.active', loaderRow('normal', ROW_ID)?.state === 2, JSON.stringify(loaderRow('normal', ROW_ID)))
  check('normal.registered', normal.registered === true)
  check('normal.first-use', normal['first-use']?.ok === true && normal['first-use']?.uses === 1, JSON.stringify(normal['first-use']))
  check('normal.disposed', normal.disposed === true)
  const normalEvents = eventsForPid(scenario('normal')?.report?.pid)
  check('normal.events', count(normalEvents, 'apply') === 1 && count(normalEvents, 'first-use') === 1 && count(normalEvents, 'dispose') === 1, JSON.stringify(normalEvents))

  check('reopen.worker', healthy('reopen'), scenario('reopen')?.report?.error?.message ?? scenario('reopen')?.error ?? '')
  const reopen = stepOf('reopen')
  const reopenDep = (reopen['discover-before'] ?? []).find((dep) => dep.name === FIXTURE_NAME)
  check('reopen.discover-enabled', reopenDep?.bundle === true && reopenDep?.enabled === true, JSON.stringify(reopen['discover-before'] ?? []))
  check('reopen.composed', (reopen.composed ?? []).some((entry) => entry.id === ROW_ID), JSON.stringify(reopen.composed ?? []))
  check('reopen.active', loaderRow('reopen', ROW_ID)?.state === 2, JSON.stringify(loaderRow('reopen', ROW_ID)))
  check('reopen.registered', reopen.registered === true)
  check('reopen.first-use', reopen['first-use']?.ok === true && reopen['first-use']?.uses === 1, JSON.stringify(reopen['first-use']))
  check('reopen.new-process', scenario('normal')?.report?.pid !== undefined && scenario('reopen')?.report?.pid !== undefined && scenario('normal').report.pid !== scenario('reopen').report.pid)
  const reopenEvents = eventsForPid(scenario('reopen')?.report?.pid)
  check('reopen.events', count(reopenEvents, 'apply') === 1 && count(reopenEvents, 'first-use') === 1 && count(reopenEvents, 'dispose') === 1, JSON.stringify(reopenEvents))
  const allFixtureEvents = (events ?? []).filter((event) => event.mode === 'normal')
  check('reopen.two-processes', count(allFixtureEvents, 'apply') === 2 && new Set(allFixtureEvents.filter((e) => e.event === 'apply').map((e) => e.pid)).size === 2, JSON.stringify(allFixtureEvents))

  check('missing-plugin.worker', healthy('missing-plugin'), scenario('missing-plugin')?.report?.error?.message ?? scenario('missing-plugin')?.error ?? '')
  const missingPlugin = stepOf('missing-plugin')
  check('missing-plugin.absent', (missingPlugin.composed ?? []).length === 0 && loaderRow('missing-plugin', ROW_ID) === undefined, JSON.stringify(missingPlugin.composed ?? []))
  check('missing-plugin.not-registered', missingPlugin.registered === false)
  check('missing-plugin.no-events', eventsForPid(scenario('missing-plugin')?.report?.pid).length === 0)

  check('missing-dependency.worker', healthy('missing-dependency'), scenario('missing-dependency')?.report?.error?.message ?? scenario('missing-dependency')?.error ?? '')
  const missingDep = stepOf('missing-dependency')
  check('missing-dependency.composed', (missingDep.composed ?? []).some((entry) => entry.id === MISSING_DEP_ROW_ID), JSON.stringify(missingDep.composed ?? []))
  const missingRow = loaderRow('missing-dependency', MISSING_DEP_ROW_ID)
  check('missing-dependency.import-failed', missingRow !== undefined && missingRow.state !== 2, JSON.stringify(missingRow))
  check('missing-dependency.not-registered', missingDep.registered === false)
  check('missing-dependency.error-reported', /ERR_MODULE_NOT_FOUND|Cannot find package|dsh-plugin-probe-absent-dependency/.test(scenario('missing-dependency')?.stderr ?? ''))
  check('missing-dependency.no-events', eventsForPid(scenario('missing-dependency')?.report?.pid).length === 0)

  check('apply-failure.worker', healthy('apply-failure'), scenario('apply-failure')?.report?.error?.message ?? scenario('apply-failure')?.error ?? '')
  const applyFailure = stepOf('apply-failure')
  check('apply-failure.failed-state', loaderRow('apply-failure', ROW_ID)?.state === 3, JSON.stringify(loaderRow('apply-failure', ROW_ID)))
  check('apply-failure.not-registered', applyFailure.registered === false)
  check('apply-failure.error-reported', /probe fixture apply failed/.test(scenario('apply-failure')?.stderr ?? ''))
  const applyEvents = eventsForPid(scenario('apply-failure')?.report?.pid)
  check('apply-failure.no-first-use', count(applyEvents, 'apply') === 1 && count(applyEvents, 'first-use') === 0, JSON.stringify(applyEvents))

  check('missing-service.worker', healthy('missing-service'), scenario('missing-service')?.report?.error?.message ?? scenario('missing-service')?.error ?? '')
  const missingService = stepOf('missing-service')
  check('missing-service.pending-state', loaderRow('missing-service', ROW_ID)?.state === 0, JSON.stringify(loaderRow('missing-service', ROW_ID)))
  check('missing-service.not-registered', missingService.registered === false)
  check('missing-service.waiting-reported', /probeMissingService/.test(scenario('missing-service')?.stderr ?? ''))
  check('missing-service.no-apply', eventsForPid(scenario('missing-service')?.report?.pid).length === 0)

  return { ok: checks.every((item) => item.ok), checks }
}

export async function runProbe(options = {}) {
  if (!options.runtimeDir) throw new Error('runtimeDir is required')
  const runtimeDir = resolve(options.runtimeDir)
  const nodePath = options.nodePath ?? defaultNodePath(runtimeDir)
  const baseDir = resolve(options.workDir ?? join(process.cwd(), '_skadi_temp', 'opt44-plugin'))
  const timeoutMs = options.timeoutMs ?? 60000
  const runDir = makeRunDir(baseDir)
  const workerPath = fileURLToPath(import.meta.url)
  const fixtures = createFixturePackages(runDir)
  const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const results = {}
  const eventFiles = new Map()
  try {
    const normalDir = join(runDir, 'normal')
    const normalHome = join(normalDir, 'home')
    const normalProfile = join(normalHome, 'profiles', 'probe')
    const normalEvents = join(normalDir, 'events.jsonl')
    createIsolatedProfile({ home: normalHome, profileDir: normalProfile, fixtureDir: fixtures.normal, packageName: FIXTURE_NAME })
    const specs = [
      { name: 'normal', phase: 'boot1', dir: normalDir, home: normalHome, profileDir: normalProfile, eventLog: normalEvents, mode: 'normal', packageName: FIXTURE_NAME, fixtureDir: fixtures.normal, reuse: true },
      { name: 'reopen', phase: 'boot2', dir: join(normalDir, 'reopen'), home: normalHome, profileDir: normalProfile, eventLog: normalEvents, mode: 'normal', packageName: FIXTURE_NAME, fixtureDir: fixtures.normal, reuse: true },
      { name: 'missing-plugin', phase: 'missing-plugin', dir: join(runDir, 'missing-plugin'), packageName: null },
      { name: 'missing-dependency', phase: 'missing-dependency', dir: join(runDir, 'missing-dependency'), packageName: MISSING_DEP_NAME, fixtureDir: fixtures.missingDependency },
      { name: 'apply-failure', phase: 'apply-failure', dir: join(runDir, 'apply-failure'), packageName: FIXTURE_NAME, fixtureDir: fixtures.normal, mode: 'apply-throw' },
      { name: 'missing-service', phase: 'missing-service', dir: join(runDir, 'missing-service'), packageName: FIXTURE_NAME, fixtureDir: fixtures.normal, mode: 'missing-service' },
    ]
    for (const spec of specs) {
      if (spec.home === undefined) {
        spec.home = join(spec.dir, 'home')
        spec.profileDir = join(spec.home, 'profiles', 'probe')
        spec.eventLog = join(spec.dir, 'events.jsonl')
        createIsolatedProfile({ home: spec.home, profileDir: spec.profileDir, fixtureDir: spec.fixtureDir, packageName: spec.packageName ?? undefined })
      }
      mkdirSync(spec.dir, { recursive: true })
      const configPath = join(spec.dir, 'worker-config.json')
      const config = {
        runtimeDir, home: spec.home, profileDir: spec.profileDir, installAnchor,
        eventLog: spec.eventLog, phase: spec.phase, mode: spec.mode,
      }
      writeFileSync(configPath, JSON.stringify(config, undefined, 2) + '\n')
      const outPath = join(spec.dir, 'worker-out.json')
      const errPath = join(spec.dir, 'worker-err.txt')
      const env = workerEnv(process.env, { home: spec.home, configPath, mode: spec.mode, eventLog: spec.eventLog })
      const run = options.runWorker
        ? await options.runWorker({ configPath, config, env, outPath, errPath, workerPath, nodePath, timeoutMs })
        : spawnWorker({ nodePath, workerPath, env, outPath, errPath, timeoutMs })
      const report = run.report ?? readJson(outPath)
      const stderr = run.stderr ?? readText(errPath)
      results[spec.name] = {
        status: run.status,
        signal: run.signal,
        timedOut: run.timedOut,
        spawnError: run.error,
        report,
        stderr,
        eventLog: spec.eventLog,
      }
      if (!eventFiles.has(spec.eventLog)) eventFiles.set(spec.eventLog, true)
    }
    const events = [...eventFiles.keys()].flatMap((file) => readEvents(file))
    const evaluation = evaluateProbe({ scenarios: results, events })
    return {
      ok: evaluation.ok,
      exitCode: evaluation.ok ? 0 : 1,
      runDir,
      runtimeDir,
      nodePath,
      scenarios: results,
      events,
      checks: evaluation.checks,
      kept: Boolean(options.keep),
    }
  } finally {
    if (!options.keep) rmSync(runDir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function formatSummary(result) {
  const lines = [
    `desktop-plugin-probe: ${result.ok ? 'PASS' : 'FAIL'} (${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks)`,
    `runtime: ${result.runtimeDir}`,
    `node: ${result.nodePath}`,
    `work: ${result.runDir}${result.kept ? ' (kept)' : ' (removed)'}`,
  ]
  for (const check of result.checks) lines.push(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}${check.ok || !check.detail ? '' : `: ${check.detail}`}`)
  const normal = result.scenarios?.normal?.report?.steps ?? []
  if (normal.length > 0) lines.push(`normal stages: ${normal.map((step) => `${step.name}@${step.ms}ms`).join(' -> ')}`)
  return lines.join('\n')
}

const isMain = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain && process.env.DSH_PROBE_ROLE === 'worker') {
  await workerMain()
} else if (isMain) {
  let code = 2
  try {
    const args = parseProbeArgs()
    if (args.help) {
      process.stdout.write('Usage: node tools/desktop-plugin-probe.mjs --runtime <...\\resources\\app.asar\\dsh> [--node <exe>] [--work <dir>] [--timeout 60000] [--keep] [--json]\n')
      code = 0
    } else if (!args.runtimeDir) {
      process.stderr.write('desktop-plugin-probe: --runtime is required\n')
    } else {
      const cwd = process.cwd()
      const allowedBase = resolve(cwd, '_skadi_temp', 'opt44-plugin')
      const workDir = args.workDir ? resolve(args.workDir) : allowedBase
      if (workDir !== allowedBase && !workDir.startsWith(allowedBase + sep)) {
        throw new Error(`--work must stay under ${allowedBase}`)
      }
      const result = await runProbe({
        runtimeDir: args.runtimeDir, nodePath: args.nodePath, workDir, timeoutMs: args.timeoutMs, keep: args.keep,
      })
      process.stdout.write((args.json ? JSON.stringify(result, undefined, 2) : formatSummary(result)) + '\n')
      code = result.exitCode
    }
  } catch (error) {
    process.stderr.write(`desktop-plugin-probe: ${error?.message ?? error}\n`)
    code = 2
  }
  process.exitCode = code
}