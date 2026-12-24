// 桌面便携引导的启动期迁移：超时、非零退出都不写成功标记，也不动已有数据。
// 直接执行 dsh-portable-bootstrap.ts，electron 与环境刷新换成替身；迁移器是真实子进程，
// 超时走真实的 spawnSync。子进程输出经文件句柄回收，受限环境里开不了管道也能跑。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const BOOTSTRAP = new URL('../portable/desktop-files/dsh-portable-bootstrap.ts', import.meta.url).href
const NODE = process.execPath
const STUB_KEY = Symbol.for('dsh-build.migration-test')
// 替身模块只求值一次，所以每次调用时再去取当前用例的实现。
const STUB = `globalThis[Symbol.for('dsh-build.migration-test')]`
const STUBS = {
  electron: "export const app = { getVersion: () => '0.0.0', setPath() {} }",
  'node:child_process': `export const spawnSync = (...args) => ${STUB}.spawnSync(...args)`,
  './dsh-user-environment.ts': 'export const refreshUserEnvironment = () => 0',
}
const ENVIRONMENT = [
  'DSH_HOME', 'BILLION_CONTEXT_NODE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'DSH_SESSION_MIGRATION_TIMEOUT_MS', 'DSH_PROFILE_MIGRATION_TIMEOUT_MS',
]

const OK = "process.stdout.write('done')"
const FAIL = "process.stderr.write('boom'); process.exitCode = 3"
const HANG = 'setInterval(() => {}, 1000)'

/** 用替身子进程模块跑一次真实迁移器，并记下引导传给 spawnSync 的原始选项。 */
function runMigrator(root, calls, command, args, options) {
  calls.push({ name: args[0].endsWith('migrate-profiles.mjs') ? 'profile' : 'session', command, options })
  const piped = options.stdio === 'pipe'
  const files = ['stdout', 'stderr'].map(name => join(root, `${name}.log`))
  const handles = piped ? files.map(file => openSync(file, 'w')) : []
  try {
    const result = spawnSync(NODE, args, { ...options, stdio: piped ? ['ignore', ...handles] : options.stdio })
    if (!piped) return result
    const [stdout, stderr] = files.map(file => readFileSync(file, 'utf8'))
    return { ...result, stdout, stderr }
  } finally {
    for (const handle of handles) closeSync(handle)
  }
}

let imports = 0

/** 搭一个带 portable.flag 的最小安装目录；launch() 等于启动一次应用。 */
async function withPackage(t, body) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-migration-'))
  const exe = join(root, 'app')
  const resources = join(root, 'resources')
  const data = join(exe, 'data')
  const calls = []
  const logs = []
  const saved = { execPath: process.execPath, resourcesPath: process.resourcesPath }
  const environment = Object.fromEntries(ENVIRONMENT.map(name => [name, process.env[name]]))
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(BOOTSTRAP) && Object.hasOwn(STUBS, specifier)) {
        return { url: `dsh-stub:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (!url.startsWith('dsh-stub:')) return nextLoad(url, context)
      return { format: 'module', source: STUBS[url.slice('dsh-stub:'.length)], shortCircuit: true }
    },
  })
  for (const method of ['info', 'log', 'warn', 'error']) t.mock.method(console, method, line => logs.push(String(line)))
  try {
    put(join(exe, 'portable.flag'), '')
    put(join(exe, 'VERSION'), 'v1\n')
    put(join(exe, 'GLUE'), 'g1\n')
    mkdirSync(join(resources, 'app.asar', 'dsh'), { recursive: true })
    // 全部指到临时目录：引导不得读写本机用户目录。
    for (const name of ENVIRONMENT) delete process.env[name]
    for (const name of ENVIRONMENT.filter(name => name.startsWith('XDG_'))) process.env[name] = join(root, name)
    process.execPath = join(exe, 'DSH.exe')
    process.resourcesPath = resources
    globalThis[STUB_KEY] = { spawnSync: (...args) => runMigrator(root, calls, ...args) }
    await body({
      data,
      calls,
      logs,
      put,
      sessionMarker: join(data, '.migrations', 'session-v4-v1.done'),
      profileMarker: join(data, '.migrations', 'profile-compat.done'),
      migrators({ session, profile }) {
        put(join(resources, 'dsh-build', 'migrate-sessions-v4.mjs'), session)
        put(join(resources, 'dsh-build', 'migrate-profiles.mjs'), profile)
      },
      async launch() {
        calls.length = 0
        logs.length = 0
        return (await import(`${BOOTSTRAP}?launch=${++imports}`)).portableBootstrap
      },
    })
  } finally {
    hooks.deregister()
    delete globalThis[STUB_KEY]
    process.execPath = saved.execPath
    process.resourcesPath = saved.resourcesPath
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
}

test('成功：带默认超时运行，写标记，下次启动不再运行', { timeout: 60_000 }, async t => {
  await withPackage(t, async pkg => {
    pkg.migrators({ session: OK, profile: OK })
    const first = await pkg.launch()
    assert.equal(first.migrationRan, true)
    assert.equal(first.profilesMigrated, true)
    assert.deepEqual(pkg.calls.map(call => [call.name, call.options.timeout, call.options.killSignal]), [
      ['session', 900_000, 'SIGKILL'],
      ['profile', 300_000, 'SIGKILL'],
    ])
    assert.equal(existsSync(pkg.sessionMarker), true)
    assert.equal(readFileSync(pkg.profileMarker, 'utf8'), 'v1 g1\n')
    const second = await pkg.launch()
    assert.equal(second.migrationRan, false)
    assert.equal(second.profilesMigrated, false)
    assert.deepEqual(pkg.calls, [])
  })
})

test('非零退出：不写标记、保留历史数据，下次启动重试', { timeout: 60_000 }, async t => {
  await withPackage(t, async pkg => {
    const history = join(pkg.data, 'sessions', 'p', 's', 'session.v3.jsonl.zstd')
    const stale = 'v0 g0\n'
    pkg.put(history, 'history')
    pkg.put(pkg.profileMarker, stale)
    pkg.migrators({ session: FAIL, profile: FAIL })
    const first = await pkg.launch()
    assert.equal(first.migrationRan, false)
    assert.equal(first.profilesMigrated, false)
    assert.equal(existsSync(pkg.sessionMarker), false)
    assert.equal(readFileSync(pkg.profileMarker, 'utf8'), stale)
    assert.equal(readFileSync(history, 'utf8'), 'history')
    assert.ok(pkg.logs.some(line => line.includes('session migration exited with status 3')))
    assert.ok(pkg.logs.some(line => line.includes('profile migration exited with status 3: boom')))
    pkg.migrators({ session: OK, profile: OK })
    const second = await pkg.launch()
    assert.equal(second.migrationRan, true)
    assert.equal(second.profilesMigrated, true)
  })
})

test('超时：按环境变量终止迁移器，不写标记，启动继续', { timeout: 60_000 }, async t => {
  await withPackage(t, async pkg => {
    process.env.DSH_SESSION_MIGRATION_TIMEOUT_MS = '1500'
    process.env.DSH_PROFILE_MIGRATION_TIMEOUT_MS = '1600'
    pkg.migrators({ session: HANG, profile: HANG })
    const result = await pkg.launch()
    assert.equal(result.portable, true)
    assert.equal(result.migrationRan, false)
    assert.equal(result.profilesMigrated, false)
    assert.equal(existsSync(pkg.sessionMarker), false)
    assert.equal(existsSync(pkg.profileMarker), false)
    assert.ok(pkg.logs.some(line => line.includes('session migration timed out after 1500 ms')))
    assert.ok(pkg.logs.some(line => line.includes('profile migration timed out after 1600 ms')))
  })
})

test('无效的超时取值回落到默认值，不会变成无限等待', { timeout: 60_000 }, async t => {
  await withPackage(t, async pkg => {
    pkg.migrators({ session: FAIL, profile: FAIL })
    for (const value of ['0', '-1', '1.5', '1e3', 'abc', '2147483648']) {
      process.env.DSH_SESSION_MIGRATION_TIMEOUT_MS = value
      process.env.DSH_PROFILE_MIGRATION_TIMEOUT_MS = value
      await pkg.launch()
      assert.deepEqual(pkg.calls.map(call => call.options.timeout), [900_000, 300_000], value)
      assert.equal(pkg.logs.filter(line => line.includes('ignoring DSH_')).length, 2, value)
    }
  })
})

test('迁移器起不来：按失败处理，不写标记', { timeout: 60_000 }, async t => {
  await withPackage(t, async pkg => {
    pkg.migrators({ session: OK, profile: OK })
    globalThis[STUB_KEY].spawnSync = () => ({ error: Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }), status: null, signal: null })
    const result = await pkg.launch()
    assert.equal(result.migrationRan, false)
    assert.equal(result.profilesMigrated, false)
    assert.equal(existsSync(pkg.sessionMarker), false)
    assert.equal(existsSync(pkg.profileMarker), false)
    assert.ok(pkg.logs.some(line => line.includes('session migration could not run: spawn EPERM')))
  })
})
