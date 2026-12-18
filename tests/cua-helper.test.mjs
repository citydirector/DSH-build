// portable/cua-helper.mjs 的单元测试（node:test，零依赖）。
// 运行: node --test tests/cua-helper.test.mjs
//
// 测的是**契约**，不是 .NET 编译：真实的 win-x64 publish 由上游 workflow 的步骤在 Windows CI 上跑
// （cua-helper.mjs build），本机没有 SDK。fake payload 用假 exe/dll，只要清单与整树自洽，校验逻辑就是同一套。
// UI_LOCATE_UPSTREAM 指向上游 checkout 时，额外核对「从真实上游 workflow 里取出的步骤」。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'

import {
  HELPER_EXECUTABLE,
  MANIFEST_NAME,
  UPSTREAM_STEP_SETS,
  UPSTREAM_WORKFLOW,
  buildHelper,
  extractRunSteps,
  extractTarGz,
  installPayload,
  installedExecutablePath,
  main,
  parseCommandFile,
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

/** 旧版上游 workflow（bb6cdc3 及更早）：四个 run 步骤，「Add helper metadata」只要 GITHUB_SHA。 */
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
  assert.deepEqual(steps.map((step) => step.name), UPSTREAM_STEP_SETS[1])
  assert.equal(steps[0].run, 'dotnet restore a.slnx --locked-mode\nif ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n')
  assert.equal(steps[1].run, 'dotnet publish a.csproj --output dist/cua-helper-win-x64')
  assert.equal(steps[2].run, '$commit = $env:GITHUB_SHA\n\nWrite-Output $commit\n')
  assert.deepEqual(steps[2].env, { GITHUB_SHA: '${{ github.sha }}' })
  assert.deepEqual(upstreamBuildSteps(FAKE_WORKFLOW).length, 4)
  assert.deepEqual(upstreamBuildSteps(FAKE_WORKFLOW)[2].bindings, { GITHUB_SHA: { kind: 'commit' } })
})

test('upstreamBuildSteps：步骤改名 / run 里有 ${{ }} / 需要别的 env → 大声失败', () => {
  assert.throws(() => upstreamBuildSteps(FAKE_WORKFLOW.replace('Publish Windows CUA helper', 'Publish helper')), /run 步骤变了/u)
  assert.throws(() => upstreamBuildSteps(FAKE_WORKFLOW.replace('dotnet publish a.csproj', 'dotnet publish ${{ inputs.project }}')), /GitHub 表达式/u)
  assert.throws(() => upstreamBuildSteps(FAKE_WORKFLOW.replace('GITHUB_SHA: ${{ github.sha }}', 'SIGNING_KEY: ${{ secrets.KEY }}')), /无法照样提供/u)
})

/**
 * 现行上游 workflow（9e7a095）的同形片段：签名专用步骤带 `if: inputs.sign`，buildKey 经 step output 传给
 * 「Add helper metadata」。run 块是能真跑的 pwsh：签名步骤一旦被执行就 throw，借此证明它们被跳过。
 */
const CURRENT_WORKFLOW = [
  'jobs:',
  '  package:',
  '    steps:',
  '      - name: Reset packaging checkout',
  '        if: inputs.sign',
  '        working-directory: ${{ runner.temp }}',
  '        run: |',
  "          throw 'reset must not run'",
  '      - uses: actions/checkout@v7.0.1',
  '        with:',
  '          persist-credentials: false',
  '      - name: Record Windows CUA helper build inputs',
  '        id: build-inputs',
  '        run: |',
  "          \"build-key=$('b' * 64)\" >> $env:GITHUB_OUTPUT",
  '          "FROM_STEP_ENV=exported" >> $env:GITHUB_ENV',
  '      - name: Find reusable signed Windows CUA helper',
  '        id: retained',
  '        if: inputs.sign',
  '        env:',
  '          GH_TOKEN: ${{ github.token }}',
  '        run: node scripts/cua-helper/select-artifact.ts --windows',
  '      - name: Restore locked Windows helper and run protocol checks',
  "        if: steps.retained.outputs.artifact-id == ''",
  '        run: |',
  '          New-Item -ItemType Directory -Force dist/cua-helper-win-x64 | Out-Null',
  "          if ($env:FROM_STEP_ENV -ne 'exported') { throw 'GITHUB_ENV was not carried to later steps' }",
  '      - name: Publish Windows CUA helper',
  "        if: steps.retained.outputs.artifact-id == ''",
  '        run: >-',
  '          Set-Content -NoNewline -Path dist/cua-helper-win-x64/dsh-cua-windows.exe',
  '          -Value MZ-fake-helper',
  '      - name: Sign and verify Windows CUA helper',
  "        if: inputs.sign && steps.retained.outputs.artifact-id == ''",
  '        id: signing',
  "        run: throw 'sign must not run'",
  '      - name: Add helper metadata',
  "        if: steps.retained.outputs.artifact-id == ''",
  '        env:',
  '          CUA_BUILD_KEY: ${{ steps.build-inputs.outputs.build-key }}',
  "          SIGNED: ${{ steps.signing.outcome == 'success' }}",
  '        run: |',
  "          $ErrorActionPreference = 'Stop'",
  "          $directory = (Resolve-Path 'dist/cua-helper-win-x64').Path",
  '          $version = (Get-Content package.json -Raw | ConvertFrom-Json).version',
  '          $files = [ordered]@{}',
  '          Get-ChildItem $directory -Recurse -File | Sort-Object FullName | ForEach-Object {',
  "            $relative = [IO.Path]::GetRelativePath($directory, $_.FullName) -replace '\\\\', '/'",
  '            $files[$relative] = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()',
  '          }',
  '          $metadata = [ordered]@{',
  '            schemaVersion = 1',
  "            platform = 'windows'",
  '            buildKey = $env:CUA_BUILD_KEY',
  '            version = $version',
  '            commit = $env:GITHUB_SHA',
  "            architecture = 'x64'",
  "            executable = 'dsh-cua-windows.exe'",
  "            sha256 = $files['dsh-cua-windows.exe']",
  "            signing = if ($env:SIGNED -eq 'true') { 'authenticode' } else { 'unsigned' }",
  '            files = $files',
  '          }',
  '          $json = $metadata | ConvertTo-Json -Depth 5',
  "          Set-Content -Path (Join-Path $directory 'cua-helper.json') -Value \"$json`n\" -NoNewline -Encoding utf8NoBOM",
  '      - name: Archive publish output',
  "        if: steps.retained.outputs.artifact-id == ''",
  '        run: |',
  '          Compress-Archive -Path dist/cua-helper-win-x64/* -DestinationPath dist/cua-helper-win-x64.zip',
  '      - uses: actions/upload-artifact@v7.0.1',
  "        if: steps.retained.outputs.artifact-id == ''",
  '        with:',
  '          path: dist/cua-helper-win-x64.zip',
  '',
].join('\n')

/** 只替换恰好一处，避免测试改错地方还照样通过。 */
function edit(text, from, to) {
  assert.equal(text.split(from).length - 1, 1, `测试里的替换锚点应恰好一处：${from}`)
  return text.split(from).join(to)
}

const PWSH_MISSING = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-Command', 'exit 0']).error !== undefined

test('现行上游：签名专用步骤跳过，buildKey 经 step output、SIGNED 按跳过的签名步骤取 false', () => {
  const steps = upstreamBuildSteps(CURRENT_WORKFLOW)
  assert.deepEqual(steps.map((step) => step.name), UPSTREAM_STEP_SETS[0])
  assert.equal(steps[0].id, 'build-inputs')
  assert.deepEqual(steps[3].bindings, {
    CUA_BUILD_KEY: { kind: 'output', step: 'build-inputs', key: 'build-key' },
    SIGNED: { kind: 'literal', value: 'false' },
  })
})

test('现行上游：签名步骤变成无条件 / 看不懂的 if / 引用被跳过步骤的输出 / 设了 working-directory → 大声失败', () => {
  assert.throws(() => upstreamBuildSteps(edit(CURRENT_WORKFLOW, "        if: inputs.sign && steps.retained.outputs.artifact-id == ''\n        id: signing", '        id: signing')), /run 步骤变了/u)
  assert.throws(() => upstreamBuildSteps(edit(CURRENT_WORKFLOW, "        if: steps.retained.outputs.artifact-id == ''\n        run: >-", "        if: github.event_name == 'push'\n        run: >-")), /不在本执行器能判定的范围内/u)
  assert.throws(() => upstreamBuildSteps(edit(CURRENT_WORKFLOW, 'steps.build-inputs.outputs.build-key', 'steps.retained.outputs.artifact-id')), /无法照样提供/u)
  assert.throws(() => upstreamBuildSteps(edit(CURRENT_WORKFLOW, '        id: build-inputs\n', '        id: build-inputs\n        working-directory: native\n')), /不模拟/u)
})

test('parseCommandFile：name=value、CRLF、BOM、多行值；坏行与未闭合的多行值 → 失败', () => {
  assert.deepEqual(parseCommandFile('\uFEFFbuild-key=abc\r\n\r\nempty=\r\nnote<<EOF\r\nline 1\r\nline=2\r\nEOF\r\n'), { 'build-key': 'abc', empty: '', note: 'line 1\nline=2' })
  assert.deepEqual(parseCommandFile(''), {})
  assert.throws(() => parseCommandFile('no separator'), /看不懂/u)
  assert.throws(() => parseCommandFile('note<<EOF\nline'), /没有以 EOF 结束/u)
})

test('buildHelper 跑现行同形 workflow：签名步骤不执行，GITHUB_ENV 往后传，清单的 buildKey / signing 来自 step output 与 SIGNED', { skip: PWSH_MISSING ? '没有 pwsh' : false }, () => {
  const root = workspace()
  try {
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(root, UPSTREAM_WORKFLOW), CURRENT_WORKFLOW)
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.3.0-rc.4' }))
    const manifest = buildHelper({ root, commit: COMMIT })
    assert.equal(manifest.buildKey, 'b'.repeat(64))
    assert.equal(manifest.signing, 'unsigned')
    assert.equal(manifest.commit, COMMIT)
    assert.equal(manifest.version, '0.3.0-rc.4')
    assert.ok(existsSync(join(root, 'dist', 'cua-helper-win-x64.zip')))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('真实上游 cua-helper-package-windows.yml：不签名走法的 run 步骤原样取出', { skip: UPSTREAM === undefined || !existsSync(join(UPSTREAM, UPSTREAM_WORKFLOW)) ? '设 UI_LOCATE_UPSTREAM 指向上游 checkout 再跑' : false }, () => {
  const steps = upstreamBuildSteps(readFileSync(join(UPSTREAM, UPSTREAM_WORKFLOW), 'utf8'))
  const step = (name) => steps.find((entry) => entry.name === name)
  assert.match(step('Restore locked Windows helper and run protocol checks').run, /dotnet restore .*--locked-mode/u)
  assert.match(step('Restore locked Windows helper and run protocol checks').run, /Protocol\.Tests\.csproj/u)
  assert.match(step('Publish Windows CUA helper').run, /^dotnet publish \S+CuaWindows\.csproj .*--runtime win-x64 .*--output dist\/cua-helper-win-x64$/u)
  assert.match(step('Add helper metadata').run, /cua-helper\.json/u)
  assert.ok(steps.some((entry) => /\$(?:env:GITHUB_SHA|commit)`n\$sdk`nwin-x64/u.test(entry.run)), '上游 buildKey 算法变了 —— writeUpstreamManifest 也得跟着改')
  assert.match(step('Archive publish output').run, /cua-helper-win-x64\.zip/u)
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

test('stagePayload：上游语义 —— 目标必须原本不存在，只写到 cua-windows/native/bin/win-x64（新旧布局都认）', () => {
  const dir = workspace()
  try {
    const payload = join(dir, 'payload')
    makePayload(payload)
    for (const group of ['packages/computer-use', 'packages/experimental']) {
      const root = join(dir, group.replace('/', '-'))
      mkdirSync(join(root, group, 'cua-windows'), { recursive: true })
      const result = stagePayload(payload, root, { commit: COMMIT })
      assert.equal(result.directory, sourceHelperDirectory(root, 'x64'))
      assert.ok(existsSync(join(root, group, 'cua-windows/native/bin/win-x64', HELPER_EXECUTABLE)))
      assert.throws(() => stagePayload(payload, root, { commit: COMMIT }), /已存在/u)
    }
    assert.throws(() => stagePayload(payload, join(dir, 'no-cua'), { commit: COMMIT }), /找不到 CUA 包/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('CLI install --root：来源取上游树里已 stage 的 helper；--from 与 --root 同给 → 失败', () => {
  const dir = workspace()
  try {
    const root = join(dir, 'upstream')
    const packageRoot = join(dir, 'app/node_modules/@deepseek-ai/dsh-cua-windows')
    makePayload(join(root, 'packages/computer-use/cua-windows/native/bin/win-x64'))
    assert.equal(main(['install', '--root', root, '--package', packageRoot, '--commit', COMMIT]), 0)
    assert.equal(verifyInstalled(packageRoot, { commit: COMMIT }).commit, COMMIT)
    assert.throws(() => main(['install', '--root', root, '--from', root, '--package', packageRoot]), /只能给 --from 或 --root 其一/u)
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
