# desktop job：桌面版运行时冒烟（在 build-desktop.mjs 打包 + verify-desktop 静态验收之后跑）。
#
# 为什么要单独一道：verify-desktop 只静态核对 app.asar 里预设行可解析（10 预设 / 198 行），桌面版的
# 运行时从没真跑过 —— Desktop Host 是 Electron 本体（ELECTRON_RUN_AS_NODE）从 app.asar\dsh 里起的，
# 模块经 asar 读，profile 是 data\profiles\desktop，和便携版的 `dsh web` 不是同一条路。
# 起因：dsh-dev-latest（上游 741a7ae）桌面版上 Andrew 新建会话报
#   agent-preset/invalid: tool-registry-ptc (...): never started; tool-document (...): never started
#
# 1. 必过：全新 DSH_HOME，用打包好的 DeepSeek Harness.exe 按主进程的方式 fork Host，
#    agentPresets/list 不许有 broken，再对每个内置预设各 session/create 一次。
# 2. 诊断（只 ::warning::）：用桌面版自己的 CLI（resources\runtime\cli\bin\dsh.cmd）把 Skadi 套件装进
#    profiles\desktop，再对全部预设建会话；然后把同一个 home 挂到一个目录联接（mklink /J）后面再跑一遍
#    —— Andrew 的桌面版 data 是 mklink 到便携版 data 的。
# 失败时输出并入 _smoke-desktop.log（Upload desktop smoke log on failure 上传）。
$ErrorActionPreference = 'Stop'

$stage = Join-Path $env:GITHUB_WORKSPACE 'desktop-build\dsh-desktop'
$exe = Join-Path $stage 'DeepSeek Harness.exe'
$runtime = Join-Path $stage 'resources\app.asar\dsh'
$cli = Join-Path $stage 'resources\runtime\cli\bin\dsh.cmd'
if (-not (Test-Path $exe)) { throw "找不到打包产物 $exe" }

$log = '_smoke-desktop.log'
& node _build_repo\ci\smoke-desktop-presets.mjs --node $exe --runtime $runtime --expect 'standard,chat,ptc,minimal,cordis' *>&1 | Tee-Object -FilePath $log
$code = $LASTEXITCODE
if ($code -ne 0) { throw "桌面版预设冒烟失败（退出码 $code）：Desktop Host 上有内置预设挂载失败或新建会话失败，详见上方输出" }
Write-Host '桌面版内置预设冒烟通过（Desktop Host 全部预设可挂载、可新建会话）'

# ---- 诊断：Skadi 套件（不拦构建）----
$root = Join-Path $env:RUNNER_TEMP 'dsh-desktop-skadi'
Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
$skadiHome = Join-Path $root 'home'
$junction = Join-Path $root 'linked-home'
$savedHome = $env:DSH_HOME
$skadiLog = '_smoke-desktop-skadi.log'
try {
  & node _build_repo\ci\smoke-desktop-presets.mjs --init-only --home $skadiHome
  $env:DSH_HOME = $skadiHome
  $env:npm_config_store_dir = Join-Path $root 'store'
  & $cli plugin --profile desktop add 'github:citydirector/dsh-skadi-presets#v0.1.3' 'github:citydirector/dsh-skadi#v0.3.5' --ignore-scripts *>&1 | Tee-Object -FilePath $skadiLog
  $added = $LASTEXITCODE
  $env:DSH_HOME = $savedHome
  if ($added -ne 0) {
    Write-Host "::warning::桌面版 Skadi 诊断：dsh.cmd plugin add 失败（退出码 $added），跳过"
  } else {
    Get-Content (Join-Path $skadiHome 'profiles\desktop\package.json') | Tee-Object -FilePath $skadiLog -Append
    & node _build_repo\ci\smoke-desktop-presets.mjs --node $exe --runtime $runtime --home $skadiHome --expect 'skadi,skadi-ptc' *>&1 | Tee-Object -FilePath $skadiLog -Append
    if ($LASTEXITCODE -ne 0) { Write-Host "::warning::桌面版 Skadi 诊断：装上 dsh-skadi-presets v0.1.3 + dsh-skadi v0.3.5 后有预设挂载失败或建会话失败（退出码 $LASTEXITCODE），详见上方输出" }
    else { Write-Host '桌面版 Skadi 诊断通过：全新 home 装上 Skadi 套件后全部预设可建会话' }

    # 同一个 home 挂到目录联接后面（Andrew：D:\dsh-desktop\data -> D:\dsh-portable\data）
    cmd /c mklink /J "$junction" "$skadiHome" | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $junction)) {
      Write-Host '::warning::桌面版 Skadi 诊断：mklink /J 失败，跳过联接变体'
    } else {
      & node _build_repo\ci\smoke-desktop-presets.mjs --node $exe --runtime $runtime --home $junction --expect 'skadi,skadi-ptc' *>&1 | Tee-Object -FilePath $skadiLog -Append
      if ($LASTEXITCODE -ne 0) { Write-Host "::warning::桌面版 Skadi 诊断（DSH_HOME 是目录联接）：有预设挂载失败或建会话失败（退出码 $LASTEXITCODE），详见上方输出" }
      else { Write-Host '桌面版 Skadi 诊断通过：DSH_HOME 经目录联接时全部预设可建会话' }
    }
  }
} catch {
  Write-Host "::warning::桌面版 Skadi 诊断异常：$_"
} finally {
  $env:DSH_HOME = $savedHome
  Remove-Item Env:npm_config_store_dir -ErrorAction SilentlyContinue
}
$global:LASTEXITCODE = 0
