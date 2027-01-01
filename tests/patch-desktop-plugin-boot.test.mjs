import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { patchPluginBoot, verifyPluginBoot } from '../portable/patch-desktop-plugin-boot.mjs'

const fixture = [
  "function internalModules() {",
  "\tconst addon = createRequire(import.meta.url)(\"node-addon-require-builtin\");",
  "\tconst esmModule = addon.requireBuiltin(\"internal/modules/esm/loader\");",
  "\tconst cjsModule = addon.requireBuiltin(\"internal/modules/cjs/loader\");",
  "\tconst cjsHelpers = addon.requireBuiltin(\"internal/modules/helpers\");",
  "\tconst esmUtils = addon.requireBuiltin(\"internal/modules/esm/utils\");",
  "\tconst esmResolve = addon.requireBuiltin(\"internal/modules/esm/resolve\");",
  "\tconst esm = esmModule.getOrInitializeCascadedLoader();",
  '  return [esm, cjsModule, cjsHelpers, esmUtils, esmResolve]',
  '}',
].join('\n')

test('desktop plugin resolution requires one complete block and verifies both quote styles', () => {
  for (const src of [fixture, fixture.replaceAll('"', "'"), fixture.replaceAll('\n', '\r\n')]) {
    const out = patchPluginBoot(src)
    assert.equal(out.includes('\r\n'), src.includes('\r\n'))
    assert.notEqual(src, out)
    assert.equal(patchPluginBoot(out), out)
    verifyPluginBoot(out)
    assert.throws(() => verifyPluginBoot(src), /missing patch/)
    for (const bad of [src + src, out + src, out + out, src.replace('cjsHelpers', 'missing'),
      out.replace('esmResolve = dshDesktopBuiltin', 'esmResolve = addon.requireBuiltin')]) {
      assert.throws(() => patchPluginBoot(bad), /internalModules|partial patch/)
    }
  }
})

test('optional builtin lookup preserves IDs, permissions, order and fallback', async () => {
  const wrapped = [
    'export default function resolve(process, addon) {',
    '  const createRequire = () => () => addon',
    patchPluginBoot(fixture),
    '  return internalModules()',
    '}',
  ].join('\n')
  const resolve = (await import('data:text/javascript,' + encodeURIComponent(wrapped))).default
  const ids = ['esm/loader', 'cjs/loader', 'helpers', 'esm/utils', 'esm/resolve'].map(x => 'internal/modules/' + x)
  const map = new Map(ids.map(id => [id, { id, getOrInitializeCascadedLoader() { return this } }]))
  const native = [], fast = []
  const fallback = { requireBuiltin(id) { native.push(id); return map.get(id) } }
  const addon = { ...fallback, isAllowedInternalId: id => id !== ids[2] }
  const host = { env: { DSH_DESKTOP_FAST_BOOT: '1' }, execArgv: ['--expose-internals'],
    getBuiltinModule(id) { fast.push(id); return id === ids[1] ? undefined : map.get(id) } }
  for (const [runtime, api] of [[{ ...host, env: {} }, addon], [{ ...host, execArgv: [] }, addon],
    [{ ...host, getBuiltinModule: undefined }, addon], [host, fallback]]) {
    assert.deepEqual(resolve(runtime, api), [...map.values()])
    assert.deepEqual(native.splice(0), ids)
    assert.equal(fast.length, 0)
  }
  const resolved = resolve(host, addon)
  ids.forEach((id, i) => assert.equal(resolved[i], map.get(id)))
  assert.deepEqual(native, [ids[1], ids[2]])
  assert.deepEqual(fast, ids.filter(id => id !== ids[2]))
  assert.throws(() => resolve(host, { ...addon, requireBuiltin() { throw new Error('blocked') } }), /blocked/)
})

test('desktop builds apply and verify the fast path before preset smoke checks', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  assert.match(read('portable/build-desktop.mjs'), /patch-desktop-plugin-boot.mjs[\s\S]*dsh-build-refresh-client-record/)
  assert.match(read('portable/verify-desktop.mjs'), /verifyManaged[(][\s\S]*verifyPluginBoot[(]readBase[(]/)
  const smoke = read('ci/desktop/smoke-presets.ps1').replaceAll('\r\n', '\n')
  const flags = smoke.match(/[$]optIn = @[(]([^]*?)[)]/)
  assert.ok(flags)
  for (const key of ['DSH_DESKTOP_FAST_BOOT', 'DSH_HISTORY_MANAGED', 'DSH_HISTORY_PAGE_BATCH',
    'DSH_HISTORY_LOCALITY', 'DSH_PTC_REUSE']) assert.ok(flags[1].includes(`'${key}'`), key)
  const first = smoke.indexOf('smoke-desktop-presets.mjs --node')
  const timed = smoke.indexOf('smoke-desktop-presets.mjs --timings')
  assert.ok(first >= 0 && first < flags.index && flags.index < timed)
})

test('desktop smoke restores unset, empty and explicit options on success and failure', t => {
  const source = readFileSync(new URL('../ci/desktop/smoke-presets.ps1', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const start = source.indexOf('$optIn = @(')
  const end = source.indexOf('\n}\n', source.indexOf('} finally {', start))
  assert.ok(start >= 0 && end > start)
  const block = source.slice(start, end + 2).replace(/^  & node .*--timings.*$/m, [
    '  foreach ($key in $optIn) {',
    `    if ([Environment]::GetEnvironmentVariable($key) -cne '1') { throw 'missing opt-in' }`,
    '  }',
    '  $LASTEXITCODE = $simulatedExit',
  ].join('\n'))
  assert.doesNotMatch(block, /& node/)
  const script = [
    `$ErrorActionPreference = 'Stop'`,
    `[Environment]::SetEnvironmentVariable('DSH_HISTORY_PAGE_BATCH', [NullString]::Value)`,
    `[Environment]::SetEnvironmentVariable('DSH_PTC_REUSE', '')`,
    '$initialReuse = $env:DSH_PTC_REUSE',
    `[Environment]::SetEnvironmentVariable('DSH_HISTORY_LOCALITY', '0')`,
    'foreach ($simulatedExit in 0, 1) {',
    '  $failed = $false',
    '  try {', block, '  } catch {',
    `    if ($_.Exception.Message -ne 'Desktop opt-in smoke failed (1)') { throw }`,
    '    $failed = $true',
    '  }',
    `  if ($failed -ne ($simulatedExit -eq 1)) { throw 'exit status lost' }`,
    `  if ($null -ne $env:DSH_HISTORY_PAGE_BATCH -or $env:DSH_PTC_REUSE -cne $initialReuse -or $env:DSH_HISTORY_LOCALITY -cne '0') { throw 'environment changed' }`,
    '}',
  ].join('\n')
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 15000 })
  if (result.error?.code === 'ENOENT' && process.platform !== 'win32') return t.skip('PowerShell unavailable')
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
