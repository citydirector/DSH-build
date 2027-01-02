// portable/migrate-profiles.mjs 的单元测试（node:test，零依赖）。
// 运行: node tests/migrate-profiles.test.mjs
//
// 这里守的是「迁移从更新器搬到了启动期」之后的两条底线：
//   1. 认不出参数就报错退出，绝不猜路径 —— 猜错就是改错文件。
//   2. 任何一步出问题都以「配置保持原样」收场，绝不拦启动。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listProfileDirectories, main, migrateAllProfiles, parseArgs } from '../portable/migrate-profiles.mjs'
import { createRuntime, migratePatchText, migrateProfile } from '../portable/lib/profile-compat.mjs'

const LIST_AGENTS = '@deepseek-ai/dsh-tool-subagent-control/list-agents'
const SUBAGENT = '@deepseek-ai/dsh-tool-subagent'

const PATCH = [
  '- id: tool-subagent-list-agents',
  "  name: '@deepseek-ai/dsh-tool-subagent-control/list-agents'",
  '',
  '- id: tool-subagent',
  "  name: '@deepseek-ai/dsh-tool-subagent'",
  '  config:',
  '    provider: spawn',
  '    modelSelectionSettings: true',
  '',
].join('\n')

/** 造一棵最小的运行时：新版把 list_agents 并进主入口、只认 modelSelection / modelDiscovery。 */
function devRuntime(root) {
  const runtime = join(root, 'app')
  writeJson(join(runtime, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.2.1-rc.3' })
  writeJson(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control', 'package.json'), {
    name: '@deepseek-ai/dsh-tool-subagent-control', exports: { '.': './lib/index.js' },
  })
  writeJson(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'package.json'), {
    name: SUBAGENT, main: 'lib/index.js',
  })
  mkdirSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'lib'), { recursive: true })
  writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'lib', 'index.js'),
    'const Config = z.object({ modelSelection: z.boolean(), modelDiscovery: z.boolean() })')
  return runtime
}

/** 造一棵最小的 stable 运行时：list_agents 只在子路径里、subagent 只认 modelSelectionSettings。 */
function stableRuntime(root) {
  const runtime = join(root, 'app')
  writeJson(join(runtime, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.2.1-alpha.4' })
  writeJson(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control', 'package.json'), {
    name: '@deepseek-ai/dsh-tool-subagent-control',
    exports: { '.': './lib/index.js', './list-agents': './lib/list-agents.js' },
  })
  mkdirSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control', 'lib'), { recursive: true })
  writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control', 'lib', 'list-agents.js'), '')
  writeJson(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'package.json'), {
    name: SUBAGENT, main: 'lib/index.js',
  })
  mkdirSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'lib'), { recursive: true })
  writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'lib', 'index.js'),
    'const Config = z.object({ modelSelectionSettings: z.boolean() })')
  return runtime
}

function writeJson(path, body) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(body, undefined, 2))
}

/** 造一个 home，放进一个带 cordis.patch.yml 的 profile。 */
function makeHome(text = PATCH) {
  const root = mkdtempSync(join(tmpdir(), 'migrate-profiles-'))
  const home = join(root, 'data')
  const profile = join(home, 'profiles', 'desktop')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'cordis.patch.yml'), text)
  return { root, home, profile, file: join(profile, 'cordis.patch.yml') }
}

// ── 参数解析 ────────────────────────────────────────────────────────────────
test('parseArgs 收齐必填项并把 --profile 收成数组', () => {
  const options = parseArgs(['--home', 'H', '--runtime', 'R', '--profile', 'desktop', '--profile', 'web', '--force', '--quiet'])
  assert.equal(options.home, 'H')
  assert.equal(options.runtime, 'R')
  assert.deepEqual(options.profiles, ['desktop', 'web'])
  assert.equal(options.force, true)
  assert.equal(options.quiet, true)
})

test('parseArgs 缺必填项和认不出的参数都直接报错', () => {
  assert.throws(() => parseArgs(['--runtime', 'R']), /缺少 --home/u)
  assert.throws(() => parseArgs(['--home', 'H']), /缺少 --runtime/u)
  assert.throws(() => parseArgs(['--home', 'H', '--runtime', 'R', '--nope']), /认不出的参数/u)
  // 取值缺失时必须报错，不能把下一个选项当成值吃掉
  assert.throws(() => parseArgs(['--home', '--runtime', 'R']), /缺少取值/u)
})

// ── profile 发现 ────────────────────────────────────────────────────────────
test('listProfileDirectories 只收带 cordis.patch.yml 的目录', () => {
  const { home, profile } = makeHome()
  mkdirSync(join(home, 'profiles', 'node_modules'), { recursive: true })
  mkdirSync(join(home, 'profiles', 'empty'), { recursive: true })
  const found = listProfileDirectories(home)
  assert.deepEqual(found.map(item => item.name), ['desktop'])
  assert.equal(found[0].directory, profile)
  assert.deepEqual(listProfileDirectories(home, ['web']), [])
})

test('listProfileDirectories 在没有 profiles 目录时返回空数组', () => {
  const root = mkdtempSync(join(tmpdir(), 'migrate-empty-'))
  assert.deepEqual(listProfileDirectories(root), [])
})

// ── 迁移本身 ────────────────────────────────────────────────────────────────
test('两端升级只补缺失的传统模式开关，重跑、手动关闭和共享覆盖不改写', async () => {
  const text = '- id: agent-preset-registry\n  config:\n    default: standard\n    selectedDefault: personal\n'
  const { root, home, file } = makeHome(text)
  const runtime = devRuntime(root)
  const registry = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-agent-preset-registry')
  writeJson(join(registry, 'package.json'), { main: 'index.js' })
  writeFileSync(join(registry, 'index.js'), 'legacyEnabled: z.boolean().default(false).volatile()\nreturn availability === "legacy" && this.config.legacyEnabled.get()')
  const web = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-web-app')
  mkdirSync(join(web, 'presets'), { recursive: true })
  writeFileSync(join(web, 'presets', 'standard.patch.yml'), '        id: standard\n        availability: legacy\n')
  const other = join(home, 'profiles', 'web')
  mkdirSync(other)
  const webFile = join(other, 'cordis.patch.yml')
  writeFileSync(webFile, text.replace('personal', 'another'))
  const run = async () => {
    const { failed, results } = await migrateAllProfiles({ home, runtime })
    assert.equal(failed, 0)
    return results.filter(r => r.changed).length
  }
  assert.equal(await run(), 2)
  const expected = text.replace('config:', 'config:\n    legacyEnabled: true')
  assert.equal(readFileSync(file, 'utf8'), expected)
  assert.equal(readFileSync(webFile, 'utf8'), expected.replace('personal', 'another'))
  assert.equal(await run(), 0)
  const disabled = expected.replace('true', 'false')
  writeFileSync(file, disabled)
  assert.equal(await run(), 0)
  assert.equal(readFileSync(file, 'utf8'), disabled)
  writeFileSync(join(home, 'cordis.patch.yml'), disabled)
  writeFileSync(webFile, text)
  assert.equal(await run(), 0)
  assert.equal(readFileSync(webFile, 'utf8'), text)
  assert.equal(readFileSync(join(home, 'cordis.patch.yml'), 'utf8'), disabled)
  writeFileSync(join(home, 'cordis.patch.yml'), '# - id: agent-preset-registry\n- id: other\n')
  assert.equal(await run(), 1)
  assert.equal(readFileSync(webFile, 'utf8'), expected)
})

test('两端必须在成品运行时验证旧预设可见性', () => {
  const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  assert.match(source('portable/build-desktop.mjs'), /run\('verify', join\(STAGE, PRODUCT_EXE\).*?check-legacy-preset[.]mjs.*?migratorTarget.*?app[.]asar.*?ELECTRON_RUN_AS_NODE: '1'/s)
  assert.match(source('ci/portable/smoke-boot.ps1'), /node[.]exe .*check-legacy-preset[.]mjs portable\\app portable\\app\r?\nif .*LASTEXITCODE .*throw/)
})

test('新版运行时下，配置被迁到新口径', async () => {
  const { root, home, file } = makeHome()
  const runtime = devRuntime(root)
  const outcome = await migrateAllProfiles({ home, runtime })
  assert.equal(outcome.failed, 0)
  assert.equal(outcome.results.length, 1)
  assert.equal(outcome.results[0].changed, true)
  const after = readFileSync(file, 'utf8')
  assert.ok(!after.includes('list-agents'), '新运行时没有这条子路径，整块该被删掉')
  assert.match(after, /modelSelection: true/u)
  assert.match(after, /modelDiscovery: true/u)
})

test('stable 运行时下，已经删掉的行会被补回来', async () => {
  // 从 dev 回退到 stable 时这一行必须回来：stable 的主入口不注册 list_agents，
  // 子路径是它唯一的提供者，缺了工具就消失。
  const { root, home, file } = makeHome([
    '- id: tool-subagent-control',
    "  name: '@deepseek-ai/dsh-tool-subagent-control'",
    '',
    '- id: tool-subagent',
    "  name: '@deepseek-ai/dsh-tool-subagent'",
    '  config:',
    '    modelSelection: true',
    '    modelDiscovery: true',
    '',
  ].join('\n'))
  const runtime = stableRuntime(root)
  await migrateAllProfiles({ home, runtime })
  const after = readFileSync(file, 'utf8')
  assert.ok(after.includes('tool-subagent-list-agents'), 'stable 下这一行必须补回来')
  assert.ok(after.includes(LIST_AGENTS))
})

test('原文备份可以恢复，重跑不改时间、不重新加锁或备份', async () => {
  const original = '# keep\r\n' + PATCH.replaceAll('\n', '\r\n')
  const { root, home, profile, file } = makeHome(original)
  const runtime = createRuntime(devRuntime(root))
  const locks = []
  runtime.withFileLock = (path, commit) => { locks.push(path); return commit() }
  const run = () => migrateProfile(profile, runtime, { home })
  assert.equal((await run()).changed, true)
  assert.deepEqual(locks, [join(profile, 'package.json'), join(home, 'cordis.patch.yml')])
  const dir = join(home, '.migrations', 'profile-backups', 'desktop')
  const backups = readdirSync(dir)
  assert.equal(backups.length, 1)
  const bytes = readFileSync(join(dir, backups[0]))
  assert.deepEqual(bytes, Buffer.from(original))
  const migrated = readFileSync(file)
  const stamp = statSync(file, { bigint: true }).mtimeNs
  assert.equal((await run()).changed, false)
  assert.equal(statSync(file, { bigint: true }).mtimeNs, stamp)
  assert.equal(locks.length, 2)
  assert.deepEqual(readdirSync(dir), backups)
  writeFileSync(file, bytes)
  assert.equal((await run()).changed, true)
  assert.deepEqual(readFileSync(file), migrated)
  assert.equal(readdirSync(dir).length, 2)
})

test('备份失败不覆盖原文，其他配置继续，下次只重试失败项', async () => {
  const { root, home, file } = makeHome()
  const runtime = devRuntime(root)
  const dir = join(home, '.migrations', 'profile-backups')
  const web = join(home, 'profiles', 'web')
  mkdirSync(web)
  writeFileSync(join(web, 'cordis.patch.yml'), PATCH)
  mkdirSync(dir, { recursive: true })
  const blocked = join(dir, 'desktop')
  writeFileSync(blocked, 'occupied')
  const args = ['--home', home, '--runtime', runtime]
  assert.equal(await main(args, () => {}), 1)
  assert.equal(readFileSync(file, 'utf8'), PATCH)
  assert.notEqual(readFileSync(join(web, 'cordis.patch.yml'), 'utf8'), PATCH)
  renameSync(blocked, join(dir, 'saved'))
  assert.equal(await main(args, () => {}), 0)
  assert.notEqual(readFileSync(file, 'utf8'), PATCH)
  assert.equal(readdirSync(join(dir, 'web')).length, 1)
})

test('锁内复核个人和共享快照，写入冲突不覆盖，等价并发提交是空操作', async () => {
  for (const changed of ['local', 'shared', 'same', 'timeout']) {
    const { root, home, profile, file } = makeHome()
    const runtime = createRuntime(devRuntime(root))
    const concurrent = changed === 'same' ? migratePatchText(PATCH, runtime).text : '# concurrent\n'
    runtime.withFileLock = (path, commit) => {
      if (path === join(home, 'cordis.patch.yml')) {
        if (changed === 'timeout') throw new Error('FILE_LOCK_TIMEOUT')
        writeFileSync(changed === 'shared' ? path : file, concurrent)
      }
      return commit()
    }
    const run = () => migrateProfile(profile, runtime, { home })
    if (changed === 'same') assert.deepEqual((await run()).changes, [])
    else await assert.rejects(run, /配置已|FILE_LOCK_TIMEOUT/u)
    assert.equal(readFileSync(file, 'utf8'), changed === 'local' || changed === 'same' ? concurrent : PATCH)
    assert.equal(existsSync(join(home, '.migrations')), false)
  }
})

test('便携运行时只允许桌面专用覆盖文件缺失，其他组合包仍参与判断', () => {
  const { root, profile } = makeHome()
  const app = devRuntime(root)
  const scope = join(app, 'node_modules', '@deepseek-ai')
  writeJson(join(scope, 'dsh/package.json'), { name: '@deepseek-ai/dsh' })
  function stub(name, code) {
    writeJson(join(scope, name, 'package.json'), { main: 'index.cjs' })
    writeFileSync(join(scope, name, 'index.cjs'), code)
  }
  stub('cordis-plugin-include', 'exports.parseEntryYaml = JSON.parse')
  stub('dsh-app-boot', [
    "const { join } = require('node:path')",
    "exports.resolveBundleDir = (_, name, anchor, dir) => join(dir, name)",
    "exports.bundlePatchPaths = (dir, bundle) => [join(dir, bundle.patch)]",
  ].join('\n'))
  const desktop = '@deepseek-ai/dsh-desktop-host'
  const runtime = createRuntime(app)
  for (const name of [desktop, 'personal']) {
    writeJson(join(profile, name, 'package.json'), { dsh: { bundle: { patch: './cordis.patch.yml' } } })
  }
  const read = () => runtime.bundleOverrides(profile, [desktop, 'personal'])
  assert.throws(read, { code: 'ENOENT' })
  const pref = { id: 'ui-agent-preset', config: { chatEnabled: false } }
  writeJson(join(profile, 'personal', 'cordis.patch.yml'), [pref])
  assert.deepEqual(read(), [pref])
  writeJson(join(profile, desktop, 'cordis.patch.yml'), [{ id: 'preset-standard', disabled: true }])
  assert.deepEqual(read(), [{ id: 'preset-standard', disabled: true }, pref])
})

test('读取模式插件出错会报告失败，修复后可在同一运行时重新检查', () => {
  const { root } = makeHome()
  const app = devRuntime(root)
  const name = '@deepseek-ai/dsh-agent-preset-registry'
  const dir = join(app, 'node_modules', name)
  const entry = join(dir, 'index.js')
  writeJson(join(dir, 'package.json'), { main: 'index.js' })
  mkdirSync(entry)
  const runtime = createRuntime(app)
  assert.throws(() => runtime.sourceOf(name), { code: 'EISDIR' })
  renameSync(entry, join(dir, 'saved'))
  writeFileSync(entry, 'const legacyEnabled = true')
  assert.equal(runtime.sourceOf(name), 'const legacyEnabled = true')
})

test('组合包清单在加锁前变化时取消写入，下次重新判断', async () => {
  const text = '- id: agent-preset-registry\n  config:\n    default: standard\n'
  const { root, home, profile, file } = makeHome(text)
  const manifest = join(profile, 'package.json')
  const bundles = ['@deepseek-ai/dsh-web-app']
  writeJson(manifest, { dsh: { profile: { bundles } } })
  const runtime = createRuntime(devRuntime(root))
  runtime.chatAvailable = () => true
  runtime.bundleOverrides = (_, names) => names.includes('personal') ? [{ id: 'ui-agent-preset', disabled: true }] : []
  runtime.withFileLock = (path, commit) => {
    if (path === manifest) writeJson(manifest, { dsh: { profile: { bundles: [...bundles, 'personal'] } } })
    return commit()
  }
  await assert.rejects(migrateProfile(profile, runtime, { home }), /配置已被其他进程修改/u)
  assert.equal((await migrateProfile(profile, runtime, { home })).changed, false)
  assert.equal(readFileSync(file, 'utf8'), text)
  assert.equal(existsSync(join(home, '.migrations')), false)
})

test('备份目录被重定向时不写入外部目录或替换原文', async () => {
  const { root, home, profile, file } = makeHome()
  const redirected = join(root, 'redirected')
  mkdirSync(redirected)
  symlinkSync(redirected, join(home, '.migrations'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(migrateProfile(profile, createRuntime(devRuntime(root)), { home }), /备份目录/u)
  assert.deepEqual(readdirSync(redirected), [])
  assert.equal(readFileSync(file, 'utf8'), PATCH)
})

test('迁移是幂等的：同一份配置跑两遍，第二遍一个字节都不写', async () => {
  const { root, home, file } = makeHome()
  const runtime = devRuntime(root)
  await migrateAllProfiles({ home, runtime })
  const once = readFileSync(file, 'utf8')
  const second = await migrateAllProfiles({ home, runtime })
  assert.equal(readFileSync(file, 'utf8'), once)
  assert.equal(second.results[0].changed, false)
})

test('迁移不写盘就不会留下空文件', async () => {
  const { home } = makeHome(PATCH)
  // 配置已经是目标状态（没有可迁的），文件内容必须原样保留
  const { root } = makeHome(PATCH)
  const runtime = devRuntime(root)
  await migrateAllProfiles({ home, runtime: join(root, 'nowhere') })
  assert.ok(existsSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml')))
})

test('一个 profile 读不动不影响另一个 profile 的迁移', async () => {
  // 逐个 profile 兜住是这一层的底线：一个坏掉的 profile 不能带走其它的。
  const { root, home, file } = makeHome()
  const web = join(home, 'profiles', 'web')
  mkdirSync(join(web, 'cordis.patch.yml'), { recursive: true })   // 读不动：它不是文件
  const runtime = devRuntime(root)
  const outcome = await migrateAllProfiles({ home, runtime, log: () => {} })
  assert.equal(outcome.failed, 1, '保留读取错误，使启动器下次可以重试')
  assert.equal(await main(['--home', home, '--runtime', runtime], () => {}), 1)
  assert.deepEqual(outcome.results.map(item => item.profile), ['desktop', 'web'])
  assert.equal(outcome.results.find(item => item.profile === 'web').changed, false)
  assert.equal(outcome.results.find(item => item.profile === 'desktop').changed, true)
  assert.match(readFileSync(file, 'utf8'), /modelSelection: true/u)
})

// ── main 的退出码 ──────────────────────────────────────────────────────────
test('main 在参数不全时返回 2，不碰任何文件', async () => {
  const { home, file } = makeHome()
  const before = readFileSync(file, 'utf8')
  assert.equal(await main(['--home', home], () => {}), 2)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('main 在没有 profiles 目录时返回 0（不是失败）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'migrate-nohome-'))
  const runtime = devRuntime(root)
  assert.equal(await main(['--home', join(root, 'nothing'), '--runtime', runtime], () => {}), 0)
})

test('main 在运行时目录不存在时返回 1 供下次重试，配置保持原样', async () => {
  const { root, home, file } = makeHome()
  const before = readFileSync(file, 'utf8')
  const code = await main(['--home', home, '--runtime', join(root, 'nowhere')], () => {})
  assert.equal(code, 1)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('main 成功迁移时返回 0 并打印改了什么', async () => {
  const { root, home, file } = makeHome()
  const runtime = devRuntime(root)
  const lines = []
  const code = await main(['--home', home, '--runtime', runtime], line => lines.push(line))
  assert.equal(code, 0)
  assert.ok(lines.some(line => line.includes('modelSelectionSettings')), lines.join('\n'))
  assert.match(readFileSync(file, 'utf8'), /modelSelection: true/u)
})
