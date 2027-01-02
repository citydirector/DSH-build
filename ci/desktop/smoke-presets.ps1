# desktop job：桌面版运行时冒烟（在 build-desktop.mjs 打包 + verify-desktop 静态验收之后跑）。
#
# 静态检查只能确认插件行能解析。使用 Electron 从归档里启动 Desktop Host，
# 逐个检查可见预设、隐藏预设及兼容别名的实际挂载与新建会话。
# 原版、优化和诊断对照各用一个全新数据目录。额外的插件及目录联接诊断只发警告。
# 失败时输出并入 _smoke-desktop.log（Upload desktop smoke log on failure 上传）。
$ErrorActionPreference = 'Stop'

$stage = Join-Path $env:GITHUB_WORKSPACE 'desktop-build\dsh-desktop'
$exe = Join-Path $stage 'DeepSeek Harness.exe'
$runtime = Join-Path $stage 'resources\app.asar\dsh'
$cli = Join-Path $stage 'resources\runtime\cli\bin\dsh.cmd'
if (-not (Test-Path $exe)) { throw "找不到打包产物 $exe" }

$log = '_smoke-desktop.log'
& node _build_repo\ci\smoke-desktop-presets.mjs --node $exe --runtime $runtime --performance official --expect 'standard,chat,ptc,minimal,cordis' *>&1 | Tee-Object -FilePath $log
$code = $LASTEXITCODE
if ($code -ne 0) { throw "桌面版预设冒烟失败（退出码 $code）：Desktop Host 上有内置预设挂载失败或新建会话失败，详见上方输出" }
Write-Host '桌面版内置预设冒烟通过（Desktop Host 全部预设可挂载、可新建会话）'

# Exercise the Optimized preset independently of the trace-specific checks below.
& node _build_repo\ci\smoke-desktop-presets.mjs --performance fast --timings --node $exe --runtime $runtime --expect 'standard,chat,ptc,minimal,cordis' *>&1 | Tee-Object -FilePath $log -Append
if ($LASTEXITCODE -ne 0) { throw "Desktop Optimized preset smoke failed ($LASTEXITCODE)" }

# Exercise opt-in scheduling and builtin lookup without changing later plugin diagnostics.
$optIn = @(
  'DSH_DESKTOP_DURABLE_PROMPTS',
  'DSH_DESKTOP_ASYNC_MCP',
  'DSH_DESKTOP_STARTUP_TRACE',
  'DSH_DESKTOP_FAST_BOOT',
  'DSH_HISTORY_COOPERATIVE',
  'DSH_HISTORY_MANAGED',
  'DSH_HISTORY_PAGE_BATCH',
  'DSH_HISTORY_LOCALITY',
  'DSH_PTC_REUSE'
)
$previous = @{}
try {
  foreach ($name in $optIn) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, '1')
  }
  & node _build_repo\ci\smoke-desktop-presets.mjs --timings --node $exe --runtime $runtime --expect 'standard,chat,ptc,minimal,cordis' *>&1 | Tee-Object -FilePath $log -Append
  if ($LASTEXITCODE -ne 0) { throw "Desktop opt-in smoke failed ($LASTEXITCODE)" }
} finally {
  foreach ($name in $previous.Keys) {
    # PowerShell converts $null to an empty string for a string parameter.
    [Environment]::SetEnvironmentVariable($name, ($previous[$name] ?? [NullString]::Value))
  }
}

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
  & $cli plugin --profile desktop add 'github:citydirector/dsh-skadi-presets' 'github:citydirector/dsh-skadi' --ignore-scripts *>&1 | Tee-Object -FilePath $skadiLog
  $added = $LASTEXITCODE
  $env:DSH_HOME = $savedHome
  if ($added -ne 0) {
    Write-Host "::warning::桌面版 Skadi 诊断：dsh.cmd plugin add 失败（退出码 $added），跳过"
  } else {
    Get-Content (Join-Path $skadiHome 'profiles\desktop\package.json') | Tee-Object -FilePath $skadiLog -Append
    & node _build_repo\ci\smoke-desktop-presets.mjs --node $exe --runtime $runtime --home $skadiHome --expect 'skadi,skadi-ptc' *>&1 | Tee-Object -FilePath $skadiLog -Append
    if ($LASTEXITCODE -ne 0) { Write-Host "::warning::桌面版 Skadi 诊断：装上 dsh-skadi-presets + dsh-skadi（main）后有预设挂载失败或建会话失败（退出码 $LASTEXITCODE），详见上方输出" }
    else { Write-Host '桌面版 Skadi 诊断通过：全新 home 装上 Skadi 套件后全部预设可建会话' }

    # 目录联接用于模拟桌面版与便携版共享同一个数据目录。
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
