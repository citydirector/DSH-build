# portable job：内置预设的两道关（在 smoke-boot.ps1 之后跑）。
#   1. 静态：每个内置预设引用的插件行，包 / 入口 / @deepseek-ai 依赖闭包都在 portable\app 里；
#   2. 运行时：用随包 node.exe 真实 boot web（临时 DSH_HOME），agentPresets/list 不许有 broken，
#      再对每个预设各 session/create 一次 —— 与用户在 Web UI 里点「新建会话」走同一条 RPC。
# 起因：dsh-dev-latest（上游 741a7ae）在 Windows 便携版上新建会话报
#   agent-preset/invalid: tool-registry-ptc (@deepseek-ai/dsh-tool-registry-ptc): never started
# 而 smoke-boot.ps1 只看 3080 有没有监听，预设挂载失败只是一句 warn，拦不住。
# 失败时输出并入 _smoke.log（Upload smoke log on failure / notify-failure 读它）。
$ErrorActionPreference = 'Stop'

node _build_repo\portable\check-preset-rows.mjs --dir portable\app
if ($LASTEXITCODE -ne 0) { throw "check-preset-rows 失败（退出码 $LASTEXITCODE）：内置预设引用的插件行在便携包里解析不了" }

$log = "_smoke.log"
& portable\node\node.exe _build_repo\ci\smoke-presets.mjs --app portable\app *>&1 | Tee-Object -FilePath $log
$code = $LASTEXITCODE
if ($code -ne 0) { throw "smoke-presets 失败（退出码 $code）：有内置预设挂载失败或新建会话失败，详见上方输出" }
Write-Host '内置预设冒烟通过（全部预设可挂载、可新建会话）'

# 诊断（不拦构建）：真实 Windows + 全新 DSH_HOME 下装上 Andrew 在用的 Skadi 套件，再对全部预设各建一次会话。
# 起因：dsh-dev-latest（741a7ae）上 Andrew 的自定义预设 skadi / skadi-ptc 报
#   tool-document / tool-registry-ptc: never started，内置预设在 CI 全新 home 下是好的；
# 这一段把「Windows 本身 + profile bundle 里的预设行」和「他本地 data」分开。失败只打 ::warning::。
$skadiRoot = Join-Path $env:RUNNER_TEMP 'dsh-skadi-smoke'
Remove-Item $skadiRoot -Recurse -Force -ErrorAction SilentlyContinue
$skadiHome = Join-Path $skadiRoot 'home'
$savedHome = $env:DSH_HOME
$env:DSH_HOME = $skadiHome
$env:npm_config_store_dir = Join-Path $skadiRoot 'store'
$skadiLog = '_smoke-skadi.log'
try {
  & portable\node\node.exe portable\app\dsh-plugin-cli.mjs plugin --profile web add 'github:citydirector/dsh-skadi-presets#v0.1.3' 'github:citydirector/dsh-skadi#v0.3.5' --ignore-scripts *>&1 | Tee-Object -FilePath $skadiLog
  if ($LASTEXITCODE -ne 0) {
    Write-Host "::warning::Skadi 诊断：dsh plugin add 失败（退出码 $LASTEXITCODE），跳过"
  } else {
    & portable\node\node.exe _build_repo\ci\smoke-presets.mjs --app portable\app --home $skadiHome *>&1 | Tee-Object -FilePath $skadiLog -Append
    if ($LASTEXITCODE -ne 0) { Write-Host "::warning::Skadi 诊断：装上 dsh-skadi-presets v0.1.3 + dsh-skadi v0.3.5 后有预设挂载失败或建会话失败（退出码 $LASTEXITCODE），详见上方输出" }
    else { Write-Host 'Skadi 诊断通过：Windows 全新 home 装上 Skadi 套件后全部预设可建会话' }
  }
} catch {
  Write-Host "::warning::Skadi 诊断异常：$_"
} finally {
  $env:DSH_HOME = $savedHome
  Remove-Item Env:npm_config_store_dir -ErrorAction SilentlyContinue
}
$global:LASTEXITCODE = 0
