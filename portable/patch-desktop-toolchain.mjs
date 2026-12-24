// patch-desktop-toolchain.mjs <upstream-repo-root>
//
// 我们的产物是**解包目录**（electron-builder 的 dir 目标 + 免签名），不生成 NSIS 安装器。
// 上游有两处"只服务安装器"的准备步骤，在 Windows 上无条件执行，且都需要本机没有的工具链：
//   1. 工具链预检用 vswhere 找 Visual Studio C++ Build Tools（编译安装器 helper）
//   2. electron-builder 的 beforeBuild 调 prepare-windows-installer.ps1
//      （要 VS C++ Build Tools + Windows SDK，编译 installer-ui/window-frame.dll 等）
// 两处都没有 --dir/--unsigned 豁免，于是这里加一个显式环境开关：
//   DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN=1 → 只跳过上述两项安装器步骤（tar 预检保留）
// 它不表示构建机可以没有原生工具链：打包流程里现编的原生 helper（CUA、app-cast 等）不受此开关控制，
// 各自需要的 .NET SDK / MSVC 仍须就位。
//
// 第三处是打包后冒烟，由另一个开关 DSH_DESKTOP_SKIP_PACKAGED_SMOKE=1 控制，理由见 EDITS 里写入的注释。
//
// 注意：这不改变上游默认行为，只是让"只出目录"的构建路径可选；安装器/签名路径仍属上游。
//
// 已知（有意为之）：`apps/desktop/scripts/package-target.ts` 里一共有三处
// `scripts/smoke-packaged-runtime.ts` 调用：darwin 非 directory 分支、darwin directory 分支（都不带
// `--unsigned`），以及最后带 `--unsigned` / `--skip-notarization` 条件参数的 else 分支（上游 fdbe2bce 起拆成两行）。前两处只在 macOS
// 构建路径上，Windows 目录构建走不到，所以本补丁**只包 else 分支那一处**（锚点即该调用的两行全文）。
//
// 用法: node patch-desktop-toolchain.mjs <repo-root>
import { applyEditsToFiles } from './lib/apply-edits.mjs'

/** 环境变量：跳过"安装器专用"的准备步骤。 */
export const SKIP_ENV = 'DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN'

/** 三处编辑：安装器工具链预检、安装器 UI 准备（同一开关），打包后冒烟（单独开关）。 */
export const EDITS = [
  {
    name: 'toolchain: allow skipping the installer-only Visual Studio probe',
    file: 'apps/desktop/scripts/desktop-toolchain-preflight.ts',
    from: "  if (platform === 'win32') failures.push(...await probeWindowsInstallerToolchain(environment))\n",
    to: "  // DSH-build: a directory-only unsigned build compiles no installer helper, so the Visual Studio\n"
      + "  // probe is optional; set DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN=1 to skip it.\n"
      + "  if (platform === 'win32' && environment.DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN !== '1') {\n"
      + "    failures.push(...await probeWindowsInstallerToolchain(environment))\n"
      + "  }\n",
  },
  {
    name: 'packaging: skip installer UI preparation for a directory-only build',
    file: 'apps/desktop/scripts/electron-builder-config.mjs',
    // 上游 9ce74cda 起 prepare 之后紧跟一行 strings.nsh 落盘（installer-locales），它同样是
    // 安装器专属产物；只包住 prepare 会留下这行 ENOENT（prepare 被跳过 → installer-ui 目录不存在）。
    // 旧形态（只包 prepare）作为第二种 from，好让已经打过旧补丁的树能就地升级。
    from: [
      "      await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',\n"
      + "        fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),\n"
      + "        '-OutputDirectory', join(buildPaths.root, 'installer-ui')], {\n"
      + "        env: scrubWindowsSigningEnvironment(env), windowsHide: true,\n"
      + "      })\n"
      + "      await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')\n",
      "      // DSH-build: installer UI preparation needs Visual Studio C++ Build Tools + a Windows SDK and is\n"
      + "      // only consumed by the NSIS installer; skip it when producing the unpacked directory.\n"
      + "      if (env.DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN !== '1') {\n"
      + "        await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',\n"
      + "          fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),\n"
      + "          '-OutputDirectory', join(buildPaths.root, 'installer-ui')], {\n"
      + "          env: scrubWindowsSigningEnvironment(env), windowsHide: true,\n"
      + "        })\n"
      + "      }\n"
      + "      await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')\n",
    ],
    to: "      // DSH-build: installer UI preparation needs Visual Studio C++ Build Tools + a Windows SDK and is\n"
      + "      // only consumed by the NSIS installer; skip it when producing the unpacked directory.\n"
      + "      if (env.DSH_DESKTOP_SKIP_INSTALLER_TOOLCHAIN !== '1') {\n"
      + "        await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',\n"
      + "          fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),\n"
      + "          '-OutputDirectory', join(buildPaths.root, 'installer-ui')], {\n"
      + "          env: scrubWindowsSigningEnvironment(env), windowsHide: true,\n"
      + "        })\n"
      + "        await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')\n"
      + "      }\n",
  },
  {
    name: 'packaging: allow skipping the post-package runtime smoke',
    file: 'apps/desktop/scripts/package-target.ts',
    from: "    await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts',\n"
      + "      ...(invocation.unsigned ? ['--unsigned'] : []), ...(invocation.skipNotarization ? ['--skip-notarization'] : [])], targetEnv)\n",
    to: "    // DSH-build: this smoke loads the packaged Python runtime (lxml); under a deep build directory its\n"
      + "    // site-packages paths exceed MAX_PATH and the DLL load fails with ERROR_FILENAME_EXCED_RANGE — an\n"
      + "    // environment limit, not an artifact defect. The pre-package runtime smoke in prepare:dsh still runs.\n"
      + "    if (environment.DSH_DESKTOP_SKIP_PACKAGED_SMOKE !== '1') {\n"
      + "      await execute(['exec', 'tsx', 'scripts/smoke-packaged-runtime.ts',\n"
      + "        ...(invocation.unsigned ? ['--unsigned'] : []), ...(invocation.skipNotarization ? ['--skip-notarization'] : [])], targetEnv)\n"
      + "    }\n",
  },
]

/**
 * 应用全部编辑（幂等）。
 * @param {string} root - upstream 仓库根目录。
 * @returns {{ applied: string[] }} 本次写入的编辑名。
 */
export function patchDesktopToolchain(root) {
  return applyEditsToFiles(root, EDITS, 'patch-desktop-toolchain')
}

if (import.meta.main) {
  const root = process.argv[2]
  if (root === undefined) { console.error('用法: node patch-desktop-toolchain.mjs <repo-root>'); process.exit(2) }
  try {
    const { applied } = patchDesktopToolchain(root)
    console.log(applied.length === 0 ? 'patch-desktop-toolchain: already patched' : `patch-desktop-toolchain: applied ${applied.length} edit(s)\n  - ${applied.join('\n  - ')}`)
  } catch (error) { console.error(String(error instanceof Error ? error.message : error)); process.exit(1) }
}
