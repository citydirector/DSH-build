// 两个桌面补丁脚本的回归测试：fixture 树 + 幂等 + 锚点缺失必须报错。
// 运行: node --test tests/patch-desktop.test.mjs  （或 node tests/patch-desktop.test.mjs）
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { patchDesktopUpdate, isPatched as updatePatched, EDITS } from '../portable/patch-desktop-update.mjs'
import { patchDesktopPortable, DESKTOP_FILES } from '../portable/patch-desktop-portable.mjs'
import { patchDesktopToolchain, EDITS as TOOLCHAIN_EDITS } from '../portable/patch-desktop-toolchain.mjs'
import { HELPER_UNPACK_FALLBACK, patchDesktopComputerUse, patchAsarUnpack, patchUbjsFile, patchUbjsLibPath, runtimePackages } from '../portable/patch-desktop-computer-use.mjs'
import { CUA_CHAINS } from '../portable/lib/cua-layout.mjs'
import { patchDesktopBrowserUse, RUNTIME_PACKAGES as BROWSER_USE_PACKAGES } from '../portable/patch-desktop-browser-use.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const files = resolve(HERE, '..', 'portable', 'desktop-files')

/** 造一棵只含被补丁文件的假源码树。 */
function makeTree() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-patch-'))
  const write = (rel, text) => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  write('apps/desktop/scripts/desktop-package-environment.mjs',
    'export function validateDesktopPackageEnvironment(environment, target, options = {}) {\n'
    + '  resolveDesktopAppId(environment)\n'
    + '  resolveNpmRegistry(environment)\n'
    + '  resolveDesktopPolicyEnvironment(environment)\n'
    + "  if (target.platform === 'darwin') resolveMacOSPackageSettings(environment)\n")
  write('apps/desktop/scripts/electron-builder-config.mjs',
    '  const appId = resolveDesktopAppId(env)\n'
    + '  const policy = resolveDesktopPolicyEnvironment(env)\n'
    + '  const targetPlatform = env.DSH_DESKTOP_TARGET_PLATFORM\n')
  write('apps/desktop/src/update-coordinator.ts',
    'export class DesktopUpdateCoordinator {\n'
    + '  async check(manual = false): Promise<DesktopUpdateState> {\n'
    + '    this.assertLive()\n'
    + '    if (this.downloadOperation !== undefined) return this.current\n')
  write('apps/desktop/src/main.ts', "import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'\n\nconst x = 1\n")
  write('apps/desktop/scripts/package-target.ts',
    'export async function packageTarget(invocation, targetEnv) {\n'
    + "    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts',\n"
    + "      ...(invocation.unsigned ? ['--unsigned'] : []), ...(invocation.skipNotarization ? ['--skip-notarization'] : [])], targetEnv)\n"
    + '}\n')
  write('apps/desktop/scripts/desktop-toolchain-preflight.ts',
    'export async function probeDesktopToolchain(platform, environment = process.env) {\n'
    + '  const failures = []\n'
    + "  if (platform === 'win32') failures.push(...await probeWindowsInstallerToolchain(environment))\n"
    + '  return failures\n'
    + '}\n')
  return root
}

function patchElectronBuilderEmbed(root) {
  // EDITS 里 manifest 字段的替换依赖同一文件里的 policy 变量；这里补上字段行以覆盖 4 处编辑。
  const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
  writeFileSync(path, readFileSync(path, 'utf8')
    + "    extraMetadata: {\n      dshDesktopAppId: appId,\n      dshMandatoryUpdatePolicy: policy,\n"
    + "    beforeBuild: async () => {\n      if (resolvedPlatform !== 'win32') return true\n"
    + "      await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',\n"
    + "        fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),\n"
    + "        '-OutputDirectory', join(buildPaths.root, 'installer-ui')], {\n"
    + "        env: scrubWindowsSigningEnvironment(env), windowsHide: true,\n"
    + "      })\n"
    + "      await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')\n"
    + "      return true\n    },\n"
    + "    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts',\n"
    + "      ...(invocation.unsigned ? ['--unsigned'] : []), ...(invocation.skipNotarization ? ['--skip-notarization'] : [])], targetEnv)\n")
}

/** 内置布局下上游自带的声明链：desktop-host → dsh → dsh-web-app → 链内各包。 */
const CARRIER_MANIFEST = 'packages/bundle/web-app/package.json'
const BUILTIN_RUNTIME = CUA_CHAINS['packages/computer-use'].runtime
function writeCarrierManifest(root) {
  const path = join(root, CARRIER_MANIFEST)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({
    name: '@deepseek-ai/dsh-web-app',
    dependencies: Object.fromEntries(BUILTIN_RUNTIME.slice(1).map((name) => [name, 'workspace:*'])),
    optionalDependencies: { [BUILTIN_RUNTIME[0]]: 'workspace:*' },
  }))
}
const BUILTIN_DSH_DEPS = { '@deepseek-ai/dsh-web-app': 'workspace:*' }
const BUILTIN_HOST_DEPS = { '@deepseek-ai/dsh': 'workspace:*' }

const tests = []
function test(name, fn) { tests.push([name, fn]) }

test('P3 编辑命中且不动其它', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    const { applied } = patchDesktopUpdate(root)
    assert.equal(applied.length, EDITS.length)
    const builder = readFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'), 'utf8')
    assert.ok(!builder.includes('dshMandatoryUpdatePolicy: policy'))
    assert.ok(builder.includes(EDITS[0].to))
    const pkgEnv = readFileSync(join(root, 'apps/desktop/scripts/desktop-package-environment.mjs'), 'utf8')
    assert.ok(pkgEnv.includes('resolveDesktopPolicyEnvironment(environment)'))
    assert.ok(updatePatched(root))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P3 上游条件展开写法（2604a4b 起）同样命中', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    writeFileSync(path, readFileSync(path, 'utf8').replace('      dshMandatoryUpdatePolicy: policy,\n',
      '      ...(policy === undefined ? {} : { dshMandatoryUpdatePolicy: policy }),\n'))
    patchDesktopUpdate(root)
    const builder = readFileSync(path, 'utf8')
    assert.ok(!builder.includes('dshMandatoryUpdatePolicy: policy'))
    assert.ok(updatePatched(root))
    // 二次执行是空操作，不会叠加
    const once = readFileSync(path, 'utf8')
    assert.deepEqual(patchDesktopUpdate(root).applied, [])
    assert.equal(readFileSync(path, 'utf8'), once)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P3 锚点缺失时报错而不是静默跳过', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    mkdirSync(join(root, 'apps/desktop/scripts'), { recursive: true })
    writeFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'), 'export const x = 1\n')
    assert.throws(() => patchDesktopUpdate(root), /expected exactly 1 occurrence of one known shape/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P3 不动运行时（update-coordinator 原样保留）', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    const before = readFileSync(join(root, 'apps/desktop/src/update-coordinator.ts'), 'utf8')
    patchDesktopUpdate(root)
    assert.equal(readFileSync(join(root, 'apps/desktop/src/update-coordinator.ts'), 'utf8'), before)
    assert.ok(!before.includes('never consult electron-updater'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P3 幂等：重复运行是空操作（共用 lib/apply-edits.mjs 的规则）', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    patchDesktopUpdate(root)
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    const once = readFileSync(path, 'utf8')
    assert.deepEqual(patchDesktopUpdate(root).applied, [])
    assert.equal(readFileSync(path, 'utf8'), once)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P2 写入 bootstrap 并把 import 插到第一行', () => {
  const root = makeTree()
  try {
    const result = patchDesktopPortable(root)
    assert.deepEqual(result.added, DESKTOP_FILES.map(([, target]) => target))
    assert.equal(result.insertedImport, true)
    const main = readFileSync(join(root, 'apps/desktop/src/main.ts'), 'utf8')
    assert.equal(main.split('\n')[0], "import './dsh-portable-bootstrap.ts'")
    assert.equal(readFileSync(join(root, 'apps/desktop/src/dsh-portable-bootstrap.ts'), 'utf8'),
      readFileSync(join(files, 'dsh-portable-bootstrap.ts'), 'utf8'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('P2 幂等：第二次运行不再插入 import', () => {
  const root = makeTree()
  try {
    patchDesktopPortable(root)
    const second = patchDesktopPortable(root)
    assert.equal(second.insertedImport, false)
    assert.deepEqual(second.added, [])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('工具链补丁：两处编辑都能命中且幂等', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    const first = patchDesktopToolchain(root)
    assert.equal(first.applied.length, TOOLCHAIN_EDITS.length)
    const second = patchDesktopToolchain(root)
    assert.deepEqual(second.applied, [])
    const preflight = readFileSync(join(root, 'apps/desktop/scripts/desktop-toolchain-preflight.ts'), 'utf8')
    assert.ok(preflight.includes('DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN'))
    const builder = readFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'), 'utf8')
    assert.ok(builder.includes('prepare-windows-installer.ps1'))
    assert.ok(builder.includes("env.DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN !== '1'"))
    // strings.nsh 必须在同一个 if 里：prepare 被跳过时 installer-ui 目录根本不存在，
    // 留在外面就是 ENOENT（CI run 202 的 desktop job 正是这样炸的）。
    const guarded = builder.slice(builder.indexOf("if (env.DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN !== '1') {"))
    const body = guarded.slice(0, guarded.indexOf('\n      }\n'))
    assert.ok(body.includes('strings.nsh'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('工具链补丁：只包了 prepare 的旧形态能就地升级（补上 strings.nsh）', () => {
  const root = makeTree()
  try {
    patchElectronBuilderEmbed(root)
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    // 还原成上游 9ce74cda 之前的形态：prepare 已被旧补丁包住，strings.nsh 仍在 if 外。
    const strings = "      await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')\n"
    writeFileSync(path, readFileSync(path, 'utf8').replace(strings + '      return true\n', '      return true\n')
      .replace("      })\n      return true\n", "      })\n" + strings + '      return true\n'))
    const { applied } = patchDesktopToolchain(root)
    assert.ok(applied.length >= 1)
    const body = readFileSync(path, 'utf8')
    assert.ok(body.includes(TOOLCHAIN_EDITS[1].to))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：声明注册表 + 提供方 + 平台原生包、幂等、缺件必须报错', () => {
  // 平台原生的**真实**命名带工具链后缀（win32-x64-msvc / linux-x64-gnu / darwin-arm64）——
  // 早先按 endsWith('<platform>-<arch>') 匹配，全被 -msvc 顶掉；这条就是那个回归。
  const NATIVE_SUFFIX = {
    win32: { x64: 'win32-x64-msvc', arm64: 'win32-arm64-msvc' },
    linux: { x64: 'linux-x64-gnu', arm64: 'linux-arm64-gnu' },
    darwin: { x64: 'darwin-x64', arm64: 'darwin-arm64' },
  }
  const host = NATIVE_SUFFIX[process.platform]?.[process.arch] ?? `${process.platform}-${process.arch}`
  const foreign = process.platform === 'win32' ? 'linux-x64-gnu' : 'win32-x64-msvc'
  const sdkNative = `@trycua/cua-driver-${host}`
  const ubjsNative = `@ubjs/node-${host}`

  /** 造一棵含「提供方 → SDK → ubjs」解析链的假树。 */
  const makeTree = (group) => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-'))
    mkdirSync(join(root, group, 'cua-windows'), { recursive: true })
    const write = (rel, value) => {
      const path = join(root, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
    }
    mkdirSync(join(root, 'apps/desktop/scripts'), { recursive: true })
    writeFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'),
      "  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',\n"
      + "    `**/node_modules/@deepseek-ai/libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*`]\n")
    writeCarrierManifest(root)
    write('packages/dsh/package.json', { name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/dsh-mcp-client': '0.0.0', ...BUILTIN_DSH_DEPS } })
    write('apps/desktop/package.json', { name: '@deepseek-ai/dsh-desktop', dependencies: {} })
    mkdirSync(join(root, 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist'), { recursive: true })
    writeFileSync(join(root, 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist/resolve-lib.js'),
      "    const binaryPath = (0, node_path_1.join)((0, node_path_1.dirname)(pkgJsonPath), libFileName(crateName, process.platform));\n"
      + "    if (!(0, node_fs_1.existsSync)(binaryPath)) {\n        throw new Error('malformed')\n    }\n"
      + "    return binaryPath;\n")
    write('apps/desktop-host/package.json', {
      name: '@deepseek-ai/dsh-desktop',
      version: '0.0.0',
      dependencies: { '@deepseek-ai/dsh-app-boot': 'workspace:*', ...BUILTIN_HOST_DEPS },
    })
    const provider = 'packages/experimental/computer-use-cua-driver-native'
    write(`${provider}/package.json`, { name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', version: '0.0.0' })
    // SDK 的形状照真实：平台原生包在 optionalDependencies（electron-builder 不收 —— 坑一），
    // exports 只给 import 条件、不暴露 ./package.json（require 读清单会失败 —— 坑二、三）
    write(`${provider}/node_modules/@trycua/cua-driver/package.json`, {
      name: '@trycua/cua-driver',
      version: '0.28.0',
      main: 'index.js',
      exports: { '.': { import: './index.js' } },
      optionalDependencies: { [sdkNative]: '0.28.0', [`@trycua/cua-driver-${foreign}`]: '0.28.0' },
    })
    writeFileSync(join(root, provider, 'node_modules/@trycua/cua-driver/index.js'), 'export default {}\n')
    write(`${provider}/node_modules/@trycua/cua-driver/node_modules/@ubjs/node/package.json`, {
      name: '@ubjs/node',
      version: '0.31.0-3',
      main: 'index.js',
      exports: { '.': './index.js' },
      optionalDependencies: { [ubjsNative]: '0.31.0-3', [`@ubjs/node-${foreign}`]: '0.31.0-3' },
    })
    writeFileSync(join(root, provider, 'node_modules/@trycua/cua-driver/node_modules/@ubjs/node/index.js'), 'module.exports = {}\n')
    return root
  }

  for (const [group, bundled] of [['packages/computer-use', false], ['packages/experimental', true]]) {
    const root = makeTree(group)
    const manifestPath = join(root, 'apps/desktop-host/package.json')
    const RUNTIME_PACKAGES = runtimePackages(root)
    try {
      assert.equal(RUNTIME_PACKAGES.includes('@deepseek-ai/dsh-cua-bundle'), bundled, `${group}：bundle 只在旧布局里声明`)
      assert.equal(RUNTIME_PACKAGES.includes('@deepseek-ai/dsh-cua-windows'), bundled, `${group}：链内各包只在旧布局里由本仓声明`)
      assert.ok(RUNTIME_PACKAGES.includes('@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'), '旧提供方两种布局都声明')
      const first = patchDesktopComputerUse(root)
      assert.deepEqual([...first.added['apps/desktop-host/package.json']].sort(), [...RUNTIME_PACKAGES, sdkNative, ubjsNative].sort())
      assert.deepEqual([...first.added['packages/dsh/package.json']].sort(), [...RUNTIME_PACKAGES, sdkNative, ubjsNative].sort(),
        '@deepseek-ai/dsh 本体那份才是可解析名单的来源，必须声明')
      const written = JSON.parse(readFileSync(manifestPath, 'utf8'))
      for (const name of RUNTIME_PACKAGES) assert.equal(written.dependencies[name], 'workspace:*')
      assert.equal(written.dependencies[sdkNative], '0.28.0', '平台原生包按已安装清单的精确版本声明')
      assert.equal(written.dependencies[ubjsNative], '0.31.0-3')
      assert.equal(written.dependencies['@deepseek-ai/dsh-app-boot'], 'workspace:*', '不能动原有依赖')
      assert.ok(!(`@trycua/cua-driver-${foreign}` in written.dependencies), '不声明别的平台')
      assert.ok(!(`@ubjs/node-${foreign}` in written.dependencies), 'ubjs 也不声明别的平台')
      assert.ok(Object.values(patchDesktopComputerUse(root).added).every((list) => list.length === 0), '第二次必须无改动（幂等）')
      const builder = readFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'), 'utf8')
      assert.ok(builder.includes("'**/@trycua/**'") && builder.includes("'**/@ubjs/**'"), '整树解包模式要补进 asarUnpack')
      assert.equal((builder.match(/@trycua\/\*\*/gu) ?? []).length, 1, '只能补一次')
      // 上游改了结构时必须报错，而不是静默加不上、最后打出一个没有原生二进制的包
      writeFileSync(manifestPath, JSON.stringify({ name: '@deepseek-ai/dsh-desktop' }, null, 2) + '\n')
      assert.throws(() => patchDesktopComputerUse(root), /dependencies/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }

  // 构建树里没装 SDK 也必须报错。用**新树**：require 会缓存上一次成功加载的 JSON，
  // 在同一个树里删掉文件再测会被缓存骗过去（构建里只跑一次，故不影响生产）。
  const missing = makeTree('packages/computer-use')
  try {
    rmSync(join(missing, 'packages/experimental/computer-use-cua-driver-native/node_modules'), { recursive: true, force: true })
    assert.throws(() => patchDesktopComputerUse(missing), /@trycua\/cua-driver/)
  } finally { rmSync(missing, { recursive: true, force: true }) }
})

test('computer-use 补丁：内置布局的上游声明链断开时报错，且不写任何清单', () => {
  const breakages = {
    'apps/desktop-host/package.json': /desktop-host\/package\.json 的 .* 里没有 @deepseek-ai\/dsh，/u,
    'packages/dsh/package.json': /里没有 @deepseek-ai\/dsh-web-app/u,
    [CARRIER_MANIFEST]: /dsh-cua-windows/u,
  }
  for (const [broken, expected] of Object.entries(breakages)) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-chain-'))
    const write = (rel, value) => {
      const path = join(root, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
    }
    try {
      mkdirSync(join(root, 'packages/computer-use/cua-windows'), { recursive: true })
      writeCarrierManifest(root)
      write('packages/dsh/package.json', { name: '@deepseek-ai/dsh', dependencies: BUILTIN_DSH_DEPS })
      write('apps/desktop/package.json', { name: '@deepseek-ai/dsh-desktop', dependencies: {} })
      write('apps/desktop-host/package.json', { name: '@deepseek-ai/dsh-desktop-host', dependencies: BUILTIN_HOST_DEPS })
      const provider = 'packages/experimental/computer-use-cua-driver-native'
      write(`${provider}/package.json`, { name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native' })
      write(`${provider}/node_modules/@trycua/cua-driver/package.json`, {
        name: '@trycua/cua-driver', version: '0.28.0',
        optionalDependencies: { [`@trycua/cua-driver-${process.platform}-${process.arch}`]: '0.28.0' },
      })
      write(`${provider}/node_modules/@trycua/cua-driver/node_modules/@ubjs/node/package.json`, {
        name: '@ubjs/node', version: '0.31.0-3',
        optionalDependencies: { [`@ubjs/node-${process.platform}-${process.arch}`]: '0.31.0-3' },
      })
      const manifest = JSON.parse(readFileSync(join(root, broken), 'utf8'))
      write(broken, { ...manifest, dependencies: {}, optionalDependencies: {} })
      const listed = ['apps/desktop-host/package.json', 'apps/desktop/package.json', 'packages/dsh/package.json']
      const before = listed.map((rel) => readFileSync(join(root, rel), 'utf8'))
      assert.throws(() => patchDesktopComputerUse(root), expected)
      assert.deepEqual(listed.map((rel) => readFileSync(join(root, rel), 'utf8')), before)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('computer-use 补丁：pnpm isolated 布局（包与依赖并排 + 链接）也能找齐', () => {
  const HOST = {
    win32: { x64: 'win32-x64-msvc', arm64: 'win32-arm64-msvc' },
    linux: { x64: 'linux-x64-gnu', arm64: 'linux-arm64-gnu' },
    darwin: { x64: 'darwin-x64', arm64: 'darwin-arm64' },
  }[process.platform]?.[process.arch] ?? `${process.platform}-${process.arch}`
  const sdkNative = `@trycua/cua-driver-${HOST}`
  const ubjsNative = `@ubjs/node-${HOST}`

  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-store-'))
  const write = (rel, value) => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
  }
  try {
    mkdirSync(join(root, 'packages/computer-use/cua-windows'), { recursive: true })
    mkdirSync(join(root, 'apps/desktop/scripts'), { recursive: true })
    writeFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'),
      "  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',\n"
      + "    `**/node_modules/@deepseek-ai/libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*`]\n")
    writeCarrierManifest(root)
    write('packages/dsh/package.json', { name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/dsh-mcp-client': '0.0.0', ...BUILTIN_DSH_DEPS } })
    write('apps/desktop/package.json', { name: '@deepseek-ai/dsh-desktop', dependencies: {} })
    mkdirSync(join(root, 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist'), { recursive: true })
    writeFileSync(join(root, 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist/resolve-lib.js'),
      "    const binaryPath = (0, node_path_1.join)((0, node_path_1.dirname)(pkgJsonPath), libFileName(crateName, process.platform));\n"
      + "    if (!(0, node_fs_1.existsSync)(binaryPath)) {\n        throw new Error('malformed')\n    }\n"
      + "    return binaryPath;\n")
    write('apps/desktop-host/package.json', {
      name: '@deepseek-ai/dsh-desktop',
      dependencies: { '@deepseek-ai/dsh-app-boot': 'workspace:*', ...BUILTIN_HOST_DEPS },
    })
    const provider = 'packages/experimental/computer-use-cua-driver-native'
    write(`${provider}/package.json`, { name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', version: '0.0.0' })
    // pnpm 的真实形状：SDK 与它的依赖（ubjs）**并排**躺在同一个 store 目录的 node_modules 下，
    // 而 provider 通过链接引用 SDK。不 realpath、不在 node_modules 这一级特殊处理，ubjs 就找不到。
    const store = 'node_modules/.pnpm/@trycua+cua-driver@0.28.0/node_modules'
    write(`${store}/@trycua/cua-driver/package.json`, {
      name: '@trycua/cua-driver',
      version: '0.28.0',
      exports: { '.': { import: './index.js' } },
      optionalDependencies: { [sdkNative]: '0.28.0' },
    })
    writeFileSync(join(root, store, '@trycua/cua-driver/index.js'), 'export default {}\n')
    write(`${store}/@ubjs/node/package.json`, {
      name: '@ubjs/node',
      version: '0.31.0-3',
      optionalDependencies: { [ubjsNative]: '0.31.0-3' },
    })
    mkdirSync(join(root, provider, 'node_modules/@trycua'), { recursive: true })
    symlinkSync(join(root, store, '@trycua/cua-driver'), join(root, provider, 'node_modules/@trycua/cua-driver'),
      process.platform === 'win32' ? 'junction' : 'dir')

    const { added } = patchDesktopComputerUse(root)
    const declared = added['apps/desktop-host/package.json']
    assert.ok(declared.includes(sdkNative), 'SDK 平台原生包应被声明：' + declared.join(', '))
    assert.ok(declared.includes(ubjsNative), 'ubjs 平台原生包应被声明：' + declared.join(', '))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：asarUnpack 锚点缺失时必须报错', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-anchor-'))
  try {
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '// upstream restructured this file\nexport const config = {}\n')
    assert.throws(() => patchAsarUnpack(root), /asarUnpack 锚点/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：asarUnpack 锚在数组开头，上游在数组里插条目也不断，幂等，重复命中报错', () => {
  const helper = "\n    '**/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/**/*',"
  const shapes = {
    '数组以通配项开头': "  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',",
    '通配项前插了别的条目': "  const unpack = [`${receiverBase}.json`, '**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',",
    // 上游 2026-12（0.3.0-alpha.1 前后）在 spawn-helper 与 ripgrep 之间插了 landlock-run —— 旧锚点就断在这里。
    'spawn-helper 与 ripgrep 之间插了条目': "  const unpack = [`${receiverBase}.json`, '**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run', '**/@vscode/ripgrep-*/bin/rg',",
  }
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-unpack-'))
  try {
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    mkdirSync(dirname(path), { recursive: true })
    for (const [name, line] of Object.entries(shapes)) {
      const original = line + helper + '\n    `**/libreoffice/**/*`]\n'
      writeFileSync(path, original)
      const result = patchAsarUnpack(root)
      assert.equal(result.changed, true, name)
      assert.deepEqual(result.added, ["'**/@trycua/**'", "'**/@ubjs/**'"], name + '：上游已解 helper 时只补两棵 JS 树')
      const patched = readFileSync(path, 'utf8')
      assert.equal(patched, original.replace('const unpack = [', "const unpack = ['**/@trycua/**', '**/@ubjs/**', "), name)
      assert.ok(!patched.includes("'**/native/bin/**'"), name + '：不再补宽泛的 native/bin 模式')
      assert.equal(patchAsarUnpack(root).changed, false, name + '：第二次必须无改动')
      assert.equal(readFileSync(path, 'utf8'), patched, name)
    }
    const twice = shapes['数组以通配项开头'] + '\n' + shapes['通配项前插了别的条目'] + '\n'
    writeFileSync(path, twice)
    assert.throws(() => patchAsarUnpack(root), /asarUnpack 锚点.*found 2/)
    assert.equal(readFileSync(path, 'utf8'), twice, '报错时不能写入')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：上游删掉 cua-windows 的 native/bin 解包模式时补一条同样窄的兜底', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-unpack-fallback-'))
  try {
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/spawn-helper',\n    `**/libreoffice/**/*`]\n")
    const result = patchAsarUnpack(root)
    assert.deepEqual(result.added, ["'**/@trycua/**'", "'**/@ubjs/**'", HELPER_UNPACK_FALLBACK])
    assert.ok(readFileSync(path, 'utf8').startsWith("  const unpack = ['**/@trycua/**', '**/@ubjs/**', " + HELPER_UNPACK_FALLBACK + ", '**/*.{node"))
    assert.equal(patchAsarUnpack(root).changed, false, '兜底补过之后第二次无改动')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：真实上游 electron-builder-config 能打上（UI_LOCATE_UPSTREAM / DSH_DESKTOP_SOURCE 指向上游树时）', (t) => {
  const upstream = process.env.DSH_DESKTOP_SOURCE ?? process.env.UI_LOCATE_UPSTREAM
  const config = upstream === undefined ? undefined : join(upstream, 'apps/desktop/scripts/electron-builder-config.mjs')
  if (config === undefined || !existsSync(config)) { console.log('  skip 没有上游树（真实 electron-builder-config 用例）'); return }
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-unpack-real-'))
  try {
    const path = join(root, 'apps/desktop/scripts/electron-builder-config.mjs')
    mkdirSync(dirname(path), { recursive: true })
    const source = readFileSync(config, 'utf8')
    writeFileSync(path, source)
    const result = patchAsarUnpack(root)
    if (source.includes("'**/@ubjs/**'")) { assert.equal(result.changed, false); return }
    assert.equal(result.changed, true)
    assert.ok(readFileSync(path, 'utf8').includes("const unpack = ['**/@trycua/**', '**/@ubjs/**', "))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：CLI 端到端跑得通（曾经函数改了、CLI 还按数组打印而崩）', () => {
  // 复用与上面同形的 fixture：只要 CLI 能跑完并报出两份清单即可。
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-cua-cli-'))
  const write = (rel, value) => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
  }
  try {
    mkdirSync(join(root, 'packages/computer-use/cua-windows'), { recursive: true })
    writeCarrierManifest(root)
    write('packages/dsh/package.json', { name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/dsh-mcp-client': '0.0.0', ...BUILTIN_DSH_DEPS } })
    write('apps/desktop/package.json', { name: '@deepseek-ai/dsh-desktop', dependencies: {} })
    mkdirSync(join(root, 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist'), { recursive: true })
    writeFileSync(join(root, 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist/resolve-lib.js'),
      "    const binaryPath = (0, node_path_1.join)((0, node_path_1.dirname)(pkgJsonPath), libFileName(crateName, process.platform));\n"
      + "    if (!(0, node_fs_1.existsSync)(binaryPath)) {\n        throw new Error('malformed')\n    }\n"
      + "    return binaryPath;\n")
    write('apps/desktop-host/package.json', { name: '@deepseek-ai/dsh-desktop-host', dependencies: BUILTIN_HOST_DEPS })
    const provider = 'packages/experimental/computer-use-cua-driver-native'
    write(`${provider}/package.json`, { name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', version: '0.0.0' })
    write(`${provider}/node_modules/@trycua/cua-driver/package.json`, {
      name: '@trycua/cua-driver',
      version: '0.28.0',
      optionalDependencies: { [`@trycua/cua-driver-${process.platform}-${process.arch}-msvc`]: '0.28.0' },
    })
    write(`${provider}/node_modules/@trycua/cua-driver/node_modules/@ubjs/node/package.json`, {
      name: '@ubjs/node',
      version: '0.31.0-3',
      optionalDependencies: { [`@ubjs/node-${process.platform}-${process.arch}-msvc`]: '0.31.0-3' },
    })
    mkdirSync(join(root, 'apps/desktop/scripts'), { recursive: true })
    writeFileSync(join(root, 'apps/desktop/scripts/electron-builder-config.mjs'),
      "  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',\n  ]\n")
    const output = execFileSync(process.execPath, [join(HERE, '..', 'portable', 'patch-desktop-computer-use.mjs'), root], { encoding: 'utf8' })
    assert.ok(output.includes('apps/desktop-host/package.json'), 'CLI 要报出运行时清单：' + output)
    assert.ok(output.includes('apps/desktop/package.json'), 'CLI 要报出 Electron 清单：' + output)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：@ubjs 的原生库路径解析要带上 asar→unpacked 映射', () => {
  const SRC = [
    'function resolveNpmPackage(crateName, callerUrl, npmPackageBase, tripleStyle) {',
    '    const binaryPath = (0, node_path_1.join)((0, node_path_1.dirname)(pkgJsonPath), libFileName(crateName, process.platform));',
    '    if (!(0, node_fs_1.existsSync)(binaryPath)) {',
    '        throw new Error("malformed");',
    '    }',
    '    return binaryPath;',
    '}',
  ].join('\n')
  const root = mkdtempSync(join(tmpdir(), 'ubjs-'))
  const rel = 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist/resolve-lib.js'
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), SRC)
  try {
    patchUbjsLibPath(root)
    const text = readFileSync(join(root, rel), 'utf8')
    assert.ok(text.includes('dsh-build asar fix'), '补丁标记要在')
    assert.ok(text.includes('dsh-build asar fix') && text.includes('return unpackedBinary'), '补丁标记与返回都在（正则转义由行为测试把关）')
    assert.ok(text.includes('return unpackedBinary;'), 'return 要返回映射后的路径')
    assert.ok(!text.includes('resolvedBinary'), '不要再做存在性判断（垫片会把映射否掉）')
    // 打包后补打那一手：已带 → false；文件不在 → 报错
    assert.equal(patchUbjsFile(join(root, rel)), false, '已带补丁时 patchUbjsFile 应返回 false')
    assert.throws(() => patchUbjsFile(join(root, 'nope/resolve-lib.js')), /找不到/)
    assert.deepEqual(patchUbjsLibPath(root).patched, [], '第二次必须无改动（幂等）')
    writeFileSync(join(root, rel), 'function other() {}\n')
    assert.throws(() => patchUbjsLibPath(root), /锚点/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('computer-use 补丁：行为测试 —— 打过补丁的 resolveLibPath 真能把 asar 路径映射出去', () => {
  // 字符串比对拦不住转义写错（我连着错过两次）。这条直接 require 打过补丁的文件、真调一次。
  const SRC = [
    "const node_path_1 = require('node:path');",
    "const node_fs_1 = require('node:fs');",
    'function resolveNpmPackage(crateName, callerUrl, npmPackageBase, tripleStyle) {',
    "    const pkgName = '@trycua/cua-driver-win32-x64-msvc';",
    "    const pkgJsonPath = require.resolve(pkgName + '/package.json', { paths: [node_path_1.dirname(node_path_1.resolve(callerUrl))] });",
    "function libFileName(crateName, platform) { return crateName + '.dll'; }",
    "    const binaryPath = (0, node_path_1.join)((0, node_path_1.dirname)(pkgJsonPath), libFileName(crateName, process.platform));",
    '    if (!(0, node_fs_1.existsSync)(binaryPath)) {',
    "        throw new Error('malformed');",
    '    }',
    '    return binaryPath;',
    '}',
    'module.exports = { resolveLibPath: (o) => resolveNpmPackage(o.crateName, o.callerUrl, o.npmPackageBase, o.tripleStyle) };',
  ].join('\n')

  const root = mkdtempSync(join(tmpdir(), 'ubjs-behave-'))
  const rel = 'node_modules/.pnpm/@ubjs+node@0.31.0-3/node_modules/@ubjs/node/typescript/dist/resolve-lib.js'
  const asar = join(root, 'app.asar')
  const unpacked = join(root, 'app.asar.unpacked')
  const pkg = '@trycua/cua-driver-win32-x64-msvc'
  try {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), SRC)
    mkdirSync(join(asar, 'dsh/node_modules', pkg), { recursive: true })
    writeFileSync(join(asar, 'dsh/node_modules', pkg, 'package.json'), JSON.stringify({ name: pkg, version: '0.28.0' }))
    const caller = join(asar, 'dsh/node_modules/@trycua/cua-driver/dist/native/node-runtime.js')
    mkdirSync(dirname(caller), { recursive: true })
    writeFileSync(caller, '// caller base\n')
    mkdirSync(join(unpacked, 'dsh/node_modules', pkg), { recursive: true })
    writeFileSync(join(unpacked, 'dsh/node_modules', pkg, 'cua_driver_sdk.dll'), 'fake')
    patchUbjsLibPath(root)
    const patched = createRequire(import.meta.url)(join(root, rel))
    const got = patched.resolveLibPath({
      crateName: 'cua_driver_sdk',
      callerUrl: caller,
      npmPackageBase: '@trycua/cua-driver-',
      tripleStyle: 'node',
    })
    assert.ok(got.includes('app.asar.unpacked'), '必须映射到 asar 外的真实文件；实际=' + got)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('browser-use 补丁：声明注册表 + 运行时 + 提供方 + 提供方的 registry 依赖、幂等、缺件必须报错', () => {
  /** 造一棵「@deepseek-ai/dsh 本体 + 三份清单 + 提供方 → chrome-devtools-mcp」的假树。 */
  const makeTree = () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-bu-'))
    const write = (rel, value) => {
      const path = join(root, rel)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
    }
    write('packages/dsh/package.json', { name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/dsh-mcp-client': '0.0.0' } })
    write('apps/desktop/package.json', { name: '@deepseek-ai/dsh-desktop', dependencies: {} })
    write('apps/desktop-host/package.json', {
      name: '@deepseek-ai/dsh-desktop',
      version: '0.0.0',
      dependencies: { '@deepseek-ai/dsh-app-boot': 'workspace:*' },
    })
    const provider = 'packages/experimental/browser-use-chrome-devtools-mcp'
    write(`${provider}/package.json`, {
      name: '@deepseek-ai/dsh-experimental-browser-use-chrome-devtools-mcp',
      version: '0.2.0-rc.2',
      dependencies: { 'chrome-devtools-mcp': '1.9.0', '@deepseek-ai/dsh-experimental-browser-use-runtime': 'workspace:*' },
    })
    // 真实形状：提供方把 registry 依赖装在自己的 node_modules 下（pnpm isolated 布局）
    write(`${provider}/node_modules/chrome-devtools-mcp/package.json`, { name: 'chrome-devtools-mcp', version: '1.9.0', main: 'index.js' })
    return root
  }

  const root = makeTree()
  try {
    const expected = [...BROWSER_USE_PACKAGES, 'chrome-devtools-mcp']
    const first = patchDesktopBrowserUse(root)
    assert.deepEqual([...first.added['apps/desktop-host/package.json']].sort(), [...expected].sort())
    assert.deepEqual([...first.added['apps/desktop/package.json']].sort(), [...expected].sort())
    assert.deepEqual([...first.added['packages/dsh/package.json']].sort(), [...expected].sort(),
      '@deepseek-ai/dsh 本体那份才是可解析名单的来源，必须声明')
    const written = JSON.parse(readFileSync(join(root, 'apps/desktop-host/package.json'), 'utf8'))
    for (const name of BROWSER_USE_PACKAGES) assert.equal(written.dependencies[name], 'workspace:*')
    assert.equal(written.dependencies['chrome-devtools-mcp'], '1.9.0', '提供方的 registry 依赖按已安装清单的精确版本声明')
    assert.equal(written.dependencies['@deepseek-ai/dsh-app-boot'], 'workspace:*', '不能动原有依赖')
    assert.ok(!('devDependencies' in written), '只写 dependencies，不碰 devDependencies')
    assert.ok(Object.values(patchDesktopBrowserUse(root).added).every((list) => list.length === 0), '第二次必须无改动（幂等）')
    // 上游改了结构时必须报错，而不是静默加不上、最后打出一个插件行解析不到的包
    writeFileSync(join(root, 'apps/desktop-host/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop' }, null, 2) + '\n')
    assert.throws(() => patchDesktopBrowserUse(root), /dependencies/)
  } finally { rmSync(root, { recursive: true, force: true }) }

  // 提供方的 registry 依赖没装进构建树也必须报错（提供方激活时 import 会失败）
  const missing = makeTree()
  try {
    rmSync(join(missing, 'packages/experimental/browser-use-chrome-devtools-mcp/node_modules'), { recursive: true, force: true })
    assert.throws(() => patchDesktopBrowserUse(missing), /chrome-devtools-mcp/)
  } finally { rmSync(missing, { recursive: true, force: true }) }

  // 上游把提供方挪走也必须报错
  const moved = makeTree()
  try {
    rmSync(join(moved, 'packages/experimental/browser-use-chrome-devtools-mcp'), { recursive: true, force: true })
    assert.throws(() => patchDesktopBrowserUse(moved), /提供方目录/)
  } finally { rmSync(moved, { recursive: true, force: true }) }
})

let failed = 0
for (const [name, fn] of tests) {
  try { fn(); console.log('  ok  ' + name) }
  catch (error) { failed += 1; console.error('  FAIL ' + name + '\n    ' + (error instanceof Error ? error.stack : String(error))) }
}
console.log(`patch-desktop tests: ${tests.length - failed}/${tests.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
