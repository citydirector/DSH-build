import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  FIXTURE_NAME, MISSING_DEP_NAME, MISSING_DEP_ROW_ID, ROW_ID,
  createFixturePackages, createIsolatedProfile, evaluateProbe, parseProbeArgs, runProbe,
} from '../tools/desktop-plugin-probe.mjs'

const tempRoot = fileURLToPath(new URL('../../_skadi_temp/opt44-plugin', import.meta.url))

function withTemp(fn) {
  mkdirSync(tempRoot, { recursive: true })
  const dir = mkdtempSync(join(tempRoot, 'test-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

async function withTempAsync(fn) {
  mkdirSync(tempRoot, { recursive: true })
  const dir = mkdtempSync(join(tempRoot, 'test-'))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

function reportFor(phase, pid) {
  const base = [{ id: 'include', name: 'cordis:include', state: 2, disabled: false }]
  const fixtureRow = (state) => ({ id: ROW_ID, name: FIXTURE_NAME, state, disabled: false })
  const common = (steps) => ({ phase, pid, steps })
  if (phase === 'boot1' || phase === 'boot2') return common([
    { name: 'discover-before', value: [{ name: FIXTURE_NAME, version: '0.0.1', bundle: true, enabled: phase === 'boot2' }], ms: 1 },
    { name: 'reconcile', value: [{ name: FIXTURE_NAME, version: '0.0.1', bundle: true, enabled: true }], ms: 2 },
    { name: 'layers', value: [{ packageName: FIXTURE_NAME, patchPaths: ['cordis.patch.yml'] }], ms: 3 },
    { name: 'skipped', value: [], ms: 4 },
    { name: 'composed', value: [{ id: ROW_ID, name: FIXTURE_NAME }], ms: 5 },
    { name: 'loader', value: [...base, fixtureRow(2)], ms: 6 },
    { name: 'registered', value: true, ms: 7 },
    { name: 'first-use', value: { ok: true, uses: 1, mode: 'normal' }, ms: 8 },
    { name: 'disposed', value: true, ms: 9 },
  ])
  if (phase === 'missing-plugin') return common([
    { name: 'discover-before', value: [], ms: 1 },
    { name: 'reconcile', value: [], ms: 2 },
    { name: 'layers', value: [], ms: 3 },
    { name: 'skipped', value: [], ms: 4 },
    { name: 'composed', value: [], ms: 5 },
    { name: 'loader', value: [...base], ms: 6 },
    { name: 'registered', value: false, ms: 7 },
    { name: 'disposed', value: true, ms: 8 },
  ])
  if (phase === 'missing-dependency') return common([
    { name: 'discover-before', value: [{ name: MISSING_DEP_NAME, version: '0.0.1', bundle: true, enabled: false }], ms: 1 },
    { name: 'reconcile', value: [{ name: MISSING_DEP_NAME, version: '0.0.1', bundle: true, enabled: true }], ms: 2 },
    { name: 'layers', value: [{ packageName: MISSING_DEP_NAME, patchPaths: ['cordis.patch.yml'] }], ms: 3 },
    { name: 'skipped', value: [], ms: 4 },
    { name: 'composed', value: [{ id: MISSING_DEP_ROW_ID, name: MISSING_DEP_NAME }], ms: 5 },
    { name: 'loader', value: [...base, { id: MISSING_DEP_ROW_ID, name: MISSING_DEP_NAME, state: null, disabled: false }], ms: 6 },
    { name: 'registered', value: false, ms: 7 },
    { name: 'disposed', value: true, ms: 8 },
  ])
  if (phase === 'apply-failure') return common([
    { name: 'discover-before', value: [{ name: FIXTURE_NAME, version: '0.0.1', bundle: true, enabled: false }], ms: 1 },
    { name: 'reconcile', value: [{ name: FIXTURE_NAME, version: '0.0.1', bundle: true, enabled: true }], ms: 2 },
    { name: 'layers', value: [{ packageName: FIXTURE_NAME, patchPaths: ['cordis.patch.yml'] }], ms: 3 },
    { name: 'skipped', value: [], ms: 4 },
    { name: 'composed', value: [{ id: ROW_ID, name: FIXTURE_NAME }], ms: 5 },
    { name: 'loader', value: [...base, fixtureRow(3)], ms: 6 },
    { name: 'registered', value: false, ms: 7 },
    { name: 'disposed', value: true, ms: 8 },
  ])
  if (phase === 'missing-service') return common([
    { name: 'discover-before', value: [{ name: FIXTURE_NAME, version: '0.0.1', bundle: true, enabled: false }], ms: 1 },
    { name: 'reconcile', value: [{ name: FIXTURE_NAME, version: '0.0.1', bundle: true, enabled: true }], ms: 2 },
    { name: 'layers', value: [{ packageName: FIXTURE_NAME, patchPaths: ['cordis.patch.yml'] }], ms: 3 },
    { name: 'skipped', value: [], ms: 4 },
    { name: 'composed', value: [{ id: ROW_ID, name: FIXTURE_NAME }], ms: 5 },
    { name: 'loader', value: [...base, fixtureRow(0)], ms: 6 },
    { name: 'registered', value: false, ms: 7 },
    { name: 'disposed', value: true, ms: 8 },
  ])
  throw new Error(`unknown phase ${phase}`)
}

function syntheticEvents(pidFor = { boot1: 101, boot2: 202, 'apply-failure': 505 }) {
  const events = []
  for (const phase of ['boot1', 'boot2']) {
    const pid = pidFor[phase]
    events.push({ event: 'apply', pid, mode: 'normal' }, { event: 'first-use', pid, uses: 1, mode: 'normal' }, { event: 'dispose', pid })
  }
  events.push({ event: 'apply', pid: pidFor['apply-failure'], mode: 'apply-throw' })
  return events
}

function syntheticScenarios() {
  return {
    normal: { status: 0, report: reportFor('boot1', 101), stderr: '' },
    reopen: { status: 0, report: reportFor('boot2', 202), stderr: '' },
    'missing-plugin': { status: 0, report: reportFor('missing-plugin', 303), stderr: '' },
    'missing-dependency': {
      status: 0, report: reportFor('missing-dependency', 404),
      stderr: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package dsh-plugin-probe-absent-dependency',
    },
    'apply-failure': { status: 0, report: reportFor('apply-failure', 505), stderr: 'Error: probe fixture apply failed' },
    'missing-service': {
      status: 0, report: reportFor('missing-service', 606),
      stderr: 'probe-fixture (dsh-plugin-probe-fixture): pending (waiting for service: probeMissingService)',
    },
  }
}

test('fixture packages are local, offline, isolated and declare the bundle patch', () => withTemp((root) => {
  const { normal, missingDependency } = createFixturePackages(root)
  const manifest = JSON.parse(readFileSync(join(normal, 'package.json'), 'utf8'))
  assert.equal(manifest.name, FIXTURE_NAME)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.deepEqual(manifest.dependencies, undefined)
  assert.match(readFileSync(join(normal, 'cordis.patch.yml'), 'utf8'), /id: probe-fixture/)
  const source = readFileSync(join(normal, 'lib', 'index.js'), 'utf8')
  assert.match(source, /ctx\.provide\('probeFixture'/)
  assert.match(source, /apply-throw/)
  assert.doesNotMatch(source, /https?:|fetch\(|node:net|node:http|child_process/)
  const broken = JSON.parse(readFileSync(join(missingDependency, 'package.json'), 'utf8'))
  assert.equal(broken.dependencies['dsh-plugin-probe-absent-dependency'], '1.0.0')
  assert.match(readFileSync(join(missingDependency, 'lib', 'index.js'), 'utf8'), /import 'dsh-plugin-probe-absent-dependency'/)
  assert.match(readFileSync(join(missingDependency, 'cordis.patch.yml'), 'utf8'), /id: probe-missing-dep/)
}))

test('createIsolatedProfile builds a disabled-by-default profile and copies the local package', () => withTemp((root) => {
  const { normal } = createFixturePackages(root)
  const home = join(root, 'home')
  const profileDir = createIsolatedProfile({ home, profileDir: join(home, 'profiles', 'probe'), fixtureDir: normal, packageName: FIXTURE_NAME })
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, [])
  assert.equal(manifest.dependencies[FIXTURE_NAME], 'file:./fixture')
  assert.equal(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'), '[]\n')
  assert.ok(existsSync(join(profileDir, 'node_modules', FIXTURE_NAME, 'lib', 'index.js')))
  const emptyHome = join(root, 'empty-home')
  const emptyDir = createIsolatedProfile({ home: emptyHome })
  const emptyManifest = JSON.parse(readFileSync(join(emptyDir, 'package.json'), 'utf8'))
  assert.deepEqual(emptyManifest.dependencies, {})
  assert.deepEqual(emptyManifest.dsh.profile.bundles, [])
}))

test('evaluateProbe accepts the full normal/reopen/failure evidence set', () => {
  const result = evaluateProbe({ scenarios: syntheticScenarios(), events: syntheticEvents() })
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter((check) => !check.ok)))
  assert.equal(result.checks.length, 39)
})

test('evaluateProbe rejects each confusing regression', () => {
  const cases = [
    ['normal first use repeated', (scenarios) => { scenarios.normal.report.steps.find((s) => s.name === 'first-use').value.uses = 2 }, 'normal.first-use'],
    ['normal service not registered', (scenarios) => { scenarios.normal.report.steps.find((s) => s.name === 'registered').value = false }, 'normal.registered'],
    ['reopen reuses the first process', (scenarios) => { scenarios.reopen.report.pid = scenarios.normal.report.pid }, 'reopen.new-process'],
    ['missing plugin still composed', (scenarios) => { scenarios['missing-plugin'].report.steps.find((s) => s.name === 'composed').value = [{ id: ROW_ID, name: FIXTURE_NAME }] }, 'missing-plugin.absent'],
    ['missing dependency hides the error', (scenarios) => { scenarios['missing-dependency'].stderr = '' }, 'missing-dependency.error-reported'],
    ['apply failure reports active', (scenarios) => { scenarios['apply-failure'].report.steps.find((s) => s.name === 'loader').value[1].state = 2 }, 'apply-failure.failed-state'],
    ['missing service reports failed', (scenarios) => { scenarios['missing-service'].report.steps.find((s) => s.name === 'loader').value[1].state = 3 }, 'missing-service.pending-state'],
    ['worker timed out', (scenarios) => { scenarios.normal.timedOut = true }, 'normal.worker'],
  ]
  for (const [label, mutate, expectedCheck] of cases) {
    const scenarios = syntheticScenarios()
    mutate(scenarios)
    const result = evaluateProbe({ scenarios, events: syntheticEvents() })
    assert.equal(result.ok, false, label)
    assert.equal(result.checks.find((check) => check.name === expectedCheck)?.ok, false, `${label} -> ${expectedCheck}`)
  }
})

test('parseProbeArgs validates timeout and defaults', () => {
  const parsed = parseProbeArgs(['--runtime', 'x', '--keep'])
  assert.equal(parsed.runtimeDir, 'x')
  assert.equal(parsed.timeoutMs, 60000)
  assert.equal(parsed.keep, true)
  assert.throws(() => parseProbeArgs(['--runtime', 'x', '--timeout', '0']), /positive integer/)
  assert.throws(() => parseProbeArgs(['--timeout', 'abc']), /positive integer/)
})

test('runProbe isolates env, runs every scenario through the worker seam and removes its run dir', async () => withTempAsync(async (root) => {
  const calls = []
  const previousHome = process.env.DSH_HOME
  const previousLeak = process.env.DSH_SHOULD_NOT_LEAK
  process.env.DSH_HOME = 'C:\\real-user-home'
  process.env.DSH_SHOULD_NOT_LEAK = 'secret'
  const fakeWorker = async ({ config, env, outPath, errPath }) => {
    calls.push({ phase: config.phase, mode: config.mode, home: config.home })
    assert.equal(env.DSH_HOME, config.home)
    assert.equal(env.DSH_PROBE_EVENT_LOG, config.eventLog)
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(env.DSH_TELEMETRY_DISABLED, '1')
    assert.equal(env.DSH_SHOULD_NOT_LEAK, undefined)
    assert.ok(!config.home.includes('real-user-home'))
    const pidMap = { boot1: 101, boot2: 202, 'missing-plugin': 303, 'missing-dependency': 404, 'apply-failure': 505, 'missing-service': 606 }
    const pid = pidMap[config.phase]
    writeFileSync(outPath, JSON.stringify(reportFor(config.phase, pid)) + '\n')
    const stderr = config.phase === 'missing-dependency' ? 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package dsh-plugin-probe-absent-dependency'
      : config.phase === 'apply-failure' ? 'Error: probe fixture apply failed'
      : config.phase === 'missing-service' ? 'probe-fixture: pending (waiting for service: probeMissingService)' : ''
    writeFileSync(errPath, stderr)
    const events = []
    if (config.phase === 'boot1' || config.phase === 'boot2') events.push({ event: 'apply', pid, mode: 'normal' }, { event: 'first-use', pid, uses: 1, mode: 'normal' }, { event: 'dispose', pid })
    if (config.phase === 'apply-failure') events.push({ event: 'apply', pid, mode: 'apply-throw' })
    for (const event of events) appendFileSync(config.eventLog, JSON.stringify(event) + '\n')
    return { status: 0, signal: null, timedOut: false }
  }
  try {
    const result = await runProbe({
      runtimeDir: 'X:\\fake\\resources\\app.asar\\dsh', nodePath: 'node.exe',
      workDir: join(root, 'base'), timeoutMs: 1000, keep: false, runWorker: fakeWorker,
    })
    assert.equal(result.ok, true, JSON.stringify(result.checks.filter((check) => !check.ok)))
    assert.equal(result.exitCode, 0)
    assert.equal(calls.length, 6)
    assert.deepEqual(calls.map((call) => call.phase), ['boot1', 'boot2', 'missing-plugin', 'missing-dependency', 'apply-failure', 'missing-service'])
    assert.equal(new Set(calls.slice(0, 2).map((call) => call.home)).size, 1, 'reopen must reuse the same isolated home')
    assert.equal(new Set(calls.slice(2).map((call) => call.home)).size, 4, 'other scenarios must use fresh homes')
    assert.equal(existsSync(result.runDir), false, 'run dir must be removed by default')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome
    if (previousLeak === undefined) delete process.env.DSH_SHOULD_NOT_LEAK; else process.env.DSH_SHOULD_NOT_LEAK = previousLeak
  }
}))

test('runProbe keeps evidence when requested and rejects a missing runtime option', async () => withTempAsync(async (root) => {
  const fakeWorker = async ({ config, outPath, errPath }) => {
    const pidMap = { boot1: 101, boot2: 202, 'missing-plugin': 303, 'missing-dependency': 404, 'apply-failure': 505, 'missing-service': 606 }
    writeFileSync(outPath, JSON.stringify(reportFor(config.phase, pidMap[config.phase])) + '\n')
    writeFileSync(errPath, config.phase === 'missing-dependency' ? 'ERR_MODULE_NOT_FOUND' : config.phase === 'apply-failure' ? 'probe fixture apply failed' : config.phase === 'missing-service' ? 'probeMissingService' : '')
    if (config.phase === 'boot1' || config.phase === 'boot2') appendFileSync(config.eventLog, [{ event: 'apply', pid: pidMap[config.phase], mode: 'normal' }, { event: 'first-use', pid: pidMap[config.phase], uses: 1, mode: 'normal' }, { event: 'dispose', pid: pidMap[config.phase] }].map((event) => JSON.stringify(event)).join('\n') + '\n')
    if (config.phase === 'apply-failure') appendFileSync(config.eventLog, JSON.stringify({ event: 'apply', pid: 505, mode: 'apply-throw' }) + '\n')
    return { status: 0, signal: null, timedOut: false }
  }
  const result = await runProbe({
    runtimeDir: 'X:\\fake\\resources\\app.asar\\dsh', nodePath: 'node.exe',
    workDir: join(root, 'base'), timeoutMs: 1000, keep: true, runWorker: fakeWorker,
  })
  try {
    assert.equal(result.ok, true, JSON.stringify(result.checks.filter((check) => !check.ok)))
    assert.equal(result.kept, true)
    assert.ok(existsSync(join(result.runDir, 'normal', 'worker-config.json')))
  } finally {
    rmSync(result.runDir, { recursive: true, force: true, maxRetries: 3 })
  }
  await assert.rejects(() => runProbe({ nodePath: 'node.exe', workDir: join(root, 'base') }), /runtimeDir is required/)
}))