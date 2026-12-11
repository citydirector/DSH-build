// portable/cua-helper.mjs 的单元测试（node:test，零依赖）。
// 运行: node --test tests/cua-helper.test.mjs
//
// 测的是**契约**，不是 .NET 编译：真实的 win-x64 publish 由上游 workflow 的步骤在 Windows CI 上跑
// （cua-helper.mjs build），本机没有 SDK。fake payload 用假 exe/dll，只要清单与整树自洽，校验逻辑就是同一套。
// UI_LOCATE_UPSTREAM 指向上游 checkout 时，额外核对「从真实上游 workflow 里取出的步骤」。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'

import {
  HELPER_EXECUTABLE,
  MANIFEST_NAME,
  UPSTREAM_STEPS,
  UPSTREAM_WORKFLOW,
  extractRunSteps,
  extractTarGz,
  installPayload,
  installedExecutablePath,
  main,
  readManifest,
  sourceHelperDirectory,
  stagePayload,
  upstreamBuildSteps,
  upstreamBuildsDesktopHelper,
  upstreamVersion,
  verifyDesktopHelper,
  verifyInstalled,
  verifyPayload,
  writeUpstreamManifest,
} from '../portable/cua-helper.mjs'

const COMMIT = '741a7ae1a55f760398cf93ae3fd9dbd97cb07e90'
const OTHER_COMMIT = '0'.repeat(40)
const SDK = '10.0.100'
const UPSTREAM = process.env.UI_LOCATE_UPSTREAM

function workspace() {
  return mkdtempSync(join(tmpdir(), 'cua-helper-test-'))
}

/** 造一份 net48 形状的 publish 目录，并按上游算法写下清单。 */
function makePayload(directory, { exe = 'MZ-fake-helper', architecture = 'x64', commit = COMMIT } = {}) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, HELPER_EXECUTABLE), exe)
  writeFileSync(join(directory, 'dsh-cua-windows.exe.config'), '<configuration/>')
  writeFileSync(join(directory, 'CuaProtocol.dll'), 'fake protocol dll')
  return writeUpstreamManifest(directory, { commit, version: '0.3.0-alpha.1', sdk: SDK, architecture })
}

/** 与上游 workflow「Add helper metadata」同一行 workflow 文本的最小可解析片段。 */
const FAKE_WORKFLOW = `jobs:
  package:
    steps:
      - uses: actions/checkout@v7.0.1
        with:
          persist-credentials: false
      - name: Restore locked Windows helper and run protocol checks
        run: |
          dotnet restore a.slnx --locked-mode
          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
      - name: Publish Windows CUA helper
        run: >-
          dotnet publish a.csproj
          --output dist/cua-helper-win-x64
      - name: Add helper metadata
        id: metadata
        env:
          GITHUB_SHA: \${{ github.sha }}
        run: |
          $commit = $env:GITHUB_SHA

          Write-Output $commit
      - name: Archive publish output
        run: |
          Compress-Archive -Path dist/cua-helper-win-x64/* -DestinationPath dist/cua-helper-win-x64.zip
      - uses: actions/upload-artifact@v7.0.1
        with:
          path: dist/cua-helper-win-x64.zip
`

test('extractRunSteps：| 保留换行（含空行），>- 折叠成一行，uses 步骤不算，env 读出来', () => {
  const steps = extractRunSteps(FAKE_WORKFLOW)
  assert.deepEqual(steps.map((step) => step.name), UPSTREAM_STEPS)
  assert.equal(steps[0].run, 'dotnet restore a.slnx --locked-mode\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n')
  assert.equal(steps[1].run, 'dotnet publish a.csproj --output dist/cua-helper-win-x64')
  assert.equal(steps[2].run, '$commit = $env:GITHUB_SHA\n\nWrite-Output $commit\n')
  assert.deepEqual(steps[2].env, { GITHUB_SHA: '${{ github.sha }}' })
  assert.deepEqual(upstreamBuildSteps(FAKE_WORKFLOW).length, 4)
})

test('upstreamBuildSteps：步骤改名 / run 里有 ${{ }} / 需要别的 env → 大声失败', () => {
  assert.throws(() => upstreamBuildSteps(FAKE_WORKFLOW.replace('Publish Windows CUA helper', 'Publish helper')), /run 步骤变了/u)
  assert.throws(() => upstreamBuildSteps(FAKE_WORKFLOW.replace('dotnet publish a.csproj', 'dotnet publish ${{ inputs.project }}')), /GitHub 表达式/u)
  assert.throws(() => upstreamBuildSteps(FAKE_WORKFLOW.replace('GITHUB_SHA: ${{ github.sha }}', 'SIGNING_KEY: ${{ secrets.KEY }}')), /无法照样提供/u)
})

test('真实上游 cua-helper-package-windows.yml：四个 run 步骤原样取出', { skip: UPSTREAM === undefined || !existsSync(join(UPSTREAM, UPSTREAM_WORKFLOW)) ? '设 UI_LOCATE_UPSTREAM 指向上游 checkout 再跑' : false }, () => {
  const steps = upstreamBuildSteps(readFileSync(join(UPSTREAM, UPSTREAM_WORKFLOW), 'utf8'))
  assert.match(steps[0].run, /dotnet restore .*--locked-mode/u)
  assert.match(steps[0].run, /Protocol\.Tests\.csproj/u)
  assert.match(steps[1].run, /^dotnet publish \S+CuaWindows\.csproj .*--runtime win-x64 .*--output dist\/cua-helper-win-x64$/u)
  assert.match(steps[2].run, /cua-helper\.json/u)
  assert.match(steps[2].run, /\$commit`n\$sdk`nwin-x64/u, '上游 buildKey 算法变了 —— writeUpstreamManifest 也得跟着改')
  assert.match(steps[3].run, /cua-helper-win-x64\.zip/u)
})

test('writeUpstreamManifest：字段与上游「Add helper metadata」一致，buildKey = sha256(commit\\nsdk\\nwin-x64)', () => {
  const dir = workspace()
  try {
    const manifest = makePayload(join(dir, 'payload'))
    assert.deepEqual(Object.keys(manifest), ['schemaVersion', 'platform', 'buildKey', 'version', 'commit', 'architecture', 'executable', 'sha256', 'signing', 'files'])
    assert.equal(manifest.buildKey, createHash('sha256').update(`${COMMIT}\n${SDK}\nwin-x64`).digest('hex'))
    assert.equal(manifest.files[MANIFEST_NAME], undefined, '清单自身不入 files')
    assert.equal(manifest.sha256, manifest.files[HELPER_EXECUTABLE])
    assert.equal(manifest.signing, 'unsigned')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('verifyPayload：通过；改一个字节 / 删登记文件 / 多出未登记文件 → 失败', () => {
  const dir = workspace()
  try {
    const payload = join(dir, 'payload')
    makePayload(payload)
    assert.equal(Object.keys(verifyPayload(payload, { commit: COMMIT, architecture: 'x64' }).files).length, 3)
    writeFileSync(join(payload, 'CuaProtocol.dll'), 'tampered')
    assert.throws(() => verifyPayload(payload), /摘要不符/u)
    makePayload(payload)
    rmSync(join(payload, 'CuaProtocol.dll'))
    assert.throws(() => verifyPayload(payload), /payload 里没有/u)
    makePayload(payload)
    writeFileSync(join(payload, 'extra.dll'), 'x')
    assert.throws(() => verifyPayload(payload), /未登记的文件/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('verifyPayload：别的提交 / 别的架构 / sha256 与 files 不一致 / 非法 signing → 拒绝；带 BOM 的清单照读', () => {
  const dir = workspace()
  try {
    const payload = join(dir, 'payload')
    makePayload(payload)
    assert.throws(() => verifyPayload(payload, { commit: OTHER_COMMIT }), /不允许混入别的提交/u)
    assert.throws(() => verifyPayload(payload, { architecture: 'arm64' }), /架构是 x64/u)
    const path = join(payload, MANIFEST_NAME)
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...manifest, sha256: 'f'.repeat(64) }))
    assert.throws(() => verifyPayload(payload), /sha256 与 files/u)
    writeFileSync(path, JSON.stringify({ ...manifest, signing: 'signed' }))
    assert.throws(() => readManifest(payload), /signing 取值非法/u)
    writeFileSync(path, '\uFEFF' + JSON.stringify(manifest))
    assert.equal(verifyPayload(payload).commit, COMMIT)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('stagePayload：上游语义 —— 目标必须原本不存在，只写到 cua-windows/native/bin/win-x64', () => {
  const dir = workspace()
  try {
    const payload = join(dir, 'payload')
    const root = join(dir, 'upstream')
    makePayload(payload)
    const result = stagePayload(payload, root, { commit: COMMIT })
    assert.equal(result.directory, sourceHelperDirectory(root, 'x64'))
    assert.ok(existsSync(join(root, 'packages/experimental/cua-windows/native/bin/win-x64', HELPER_EXECUTABLE)))
    assert.throws(() => stagePayload(payload, root, { commit: COMMIT }), /已存在/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('installPayload：幂等；目标被篡改时覆盖；来源在目标之内 → 拒绝', () => {
  const dir = workspace()
  try {
    const payload = join(dir, 'payload')
    const packageRoot = join(dir, 'app/node_modules/@deepseek-ai/dsh-cua-windows')
    makePayload(payload)
    assert.equal(installPayload(payload, packageRoot, { commit: COMMIT }).changed, true)
    assert.equal(installPayload(payload, packageRoot, { commit: COMMIT }).changed, false)
    writeFileSync(join(packageRoot, 'native/bin/win-x64', HELPER_EXECUTABLE), 'broken')
    assert.equal(installPayload(payload, packageRoot, { commit: COMMIT }).changed, true)
    assert.equal(verifyInstalled(packageRoot, { commit: COMMIT }).commit, COMMIT)
    assert.throws(() => installPayload(join(packageRoot, 'native/bin/win-x64'), packageRoot), /来源位于目标目录之内/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('安装态路径按上游语义把 app.asar 换成 app.asar.unpacked；缺 exe 给出 ENOENT 语义的失败', () => {
  const root = 'C:/stage/resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-windows'
  assert.equal(installedExecutablePath(root), join(root, 'native', 'bin', 'win-x64', HELPER_EXECUTABLE))
  const inAsar = installedExecutablePath('C:/stage/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-cua-windows')
  assert.match(inAsar.replaceAll('\\', '/'), /app\.asar\.unpacked\/dsh\/node_modules\/@deepseek-ai\/dsh-cua-windows\/native\/bin\/win-x64\/dsh-cua-windows\.exe$/u)
  const dir = workspace()
  try {
    assert.throws(() => verifyInstalled(dir), /安装态缺 .*dsh-cua-windows\.exe/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/** 进程内造一个 npm pack 同形的 .tgz（不 spawn 系统 tar）。 */
function tarHeader(name, size, type = '0') {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\u0000' + '00', 257, 8, 'ascii')
  header.fill(' ', 148, 156)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function makeTarGz(entries) {
  const parts = []
  for (const [name, content, type] of entries) {
    const data = Buffer.from(content)
    parts.push(tarHeader(name, data.length, type), data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts))
}

test('extractTarGz：只写普通文件与目录，拒绝 .. 穿越与符号链接', () => {
  const dir = workspace()
  try {
    const good = join(dir, 'good.tgz')
    writeFileSync(good, makeTarGz([['package/a.txt', 'a'], ['package/b/c.txt', 'c']]))
    assert.equal(extractTarGz(good, join(dir, 'out')), 2)
    const evil = join(dir, 'evil.tgz')
    writeFileSync(evil, makeTarGz([['package/../../x.txt', 'x']]))
    assert.throws(() => extractTarGz(evil, join(dir, 'out2')), /越界路径/u)
    const link = join(dir, 'link.tgz')
    writeFileSync(link, makeTarGz([['package/l', '', '2']]))
    assert.throws(() => extractTarGz(link, join(dir, 'out3')), /不支持的条目类型/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('CLI verify-tarball：进程内解包后按 package/native/bin/win-x64 校验，错提交则失败', () => {
  const dir = workspace()
  try {
    const payload = join(dir, 'payload')
    makePayload(payload)
    const entries = [['package/package.json', '{"name":"@deepseek-ai/dsh-cua-windows"}']]
    for (const name of [HELPER_EXECUTABLE, 'dsh-cua-windows.exe.config', 'CuaProtocol.dll', MANIFEST_NAME]) {
      entries.push([`package/native/bin/win-x64/${name}`, readFileSync(join(payload, name))])
    }
    const tarball = join(dir, 'deepseek-ai-dsh-cua-windows-0.3.0.tgz')
    writeFileSync(tarball, makeTarGz(entries))
    assert.equal(main(['verify-tarball', '--tarball', tarball, '--commit', COMMIT]), 0)
    assert.throws(() => main(['verify-tarball', '--tarball', tarball, '--commit', OTHER_COMMIT]), /不允许混入别的提交/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('verifyDesktopHelper：上游打包自编 helper（无清单）→ 按上游格式补写并全量校验；不自编又缺清单 → 失败', () => {
  const dir = workspace()
  try {
    const root = join(dir, 'upstream')
    mkdirSync(join(root, 'apps/desktop/scripts'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.3.0-alpha.1' }))
    const packageRoot = join(dir, 'resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-windows')
    const helperDir = join(packageRoot, 'native/bin/win-x64')
    mkdirSync(helperDir, { recursive: true })
    writeFileSync(join(helperDir, HELPER_EXECUTABLE), 'MZ upstream built')
    writeFileSync(join(root, 'apps/desktop/scripts/package-target.ts'), "await packagingStep(dir, 'other', run)\n")
    assert.equal(upstreamBuildsDesktopHelper(root), false)
    assert.throws(() => verifyDesktopHelper(packageRoot, { root, commit: COMMIT, sdk: SDK }), /缺少 cua-helper\.json/u)
    writeFileSync(join(root, 'apps/desktop/scripts/package-target.ts'), "await packagingStep(dir, 'windows:cua-helper', run)\n")
    const { manifest, adopted } = verifyDesktopHelper(packageRoot, { root, commit: COMMIT, sdk: SDK })
    assert.equal(adopted, true)
    assert.equal(manifest.version, '0.3.0-alpha.1')
    assert.equal(manifest.buildKey, createHash('sha256').update(`${COMMIT}\n${SDK}\nwin-x64`).digest('hex'))
    // 第二次：清单已在，走普通全量校验
    assert.equal(verifyDesktopHelper(packageRoot, { root, commit: COMMIT, sdk: SDK }).adopted, false)
    rmSync(join(helperDir, HELPER_EXECUTABLE))
    rmSync(join(helperDir, MANIFEST_NAME))
    assert.throws(() => verifyDesktopHelper(packageRoot, { root, commit: COMMIT, sdk: SDK }), /仍缺/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('upstreamVersion：读根 package.json；缺 version 失败', () => {
  const dir = workspace()
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.3.0-alpha.1' }))
    assert.equal(upstreamVersion(dir), '0.3.0-alpha.1')
    writeFileSync(join(dir, 'package.json'), '{}')
    assert.throws(() => upstreamVersion(dir), /没有 version/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('CLI：认不出的模式 / 参数直接失败', () => {
  assert.throws(() => main(['publish', '--root', '.']), /用法/u)
  assert.throws(() => main(['verify', 'stray']), /认不出的参数/u)
})
