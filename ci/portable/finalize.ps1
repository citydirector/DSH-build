# portable job（冒烟之后）：校验 bundle、修默认 profile、打 zip。输入（env）：SHORT_SHA
$ErrorActionPreference = 'Stop'
$profileDir = 'portable\data\profiles\web'
$profileJson = "$profileDir\package.json"

# 1. 校验「随包的应用撑得住它对外宣称的 bundle」。插件面板的分区靠两个硬编码名单（客户端
#    BUILTIN_PROFILE_BUNDLES / 宿主 OPTIONAL_BUNDLES），而 profile 选中的 bundle 未必是依赖 ——
#    只靠 app/node_modules 兜着；兜不住就是启动时行加载失败，而且只有用户机器上看得见。
#    名单从已部署的包里解析，不写死；解析不出来就退出码 2。默认 profile 是 boot 时生成的，正好当被测 profile。
$cbArgs = @('_build_repo\portable\check-bundles.mjs', 'portable\app\node_modules')
if (Test-Path $profileJson) { $cbArgs += @('--profile', $profileDir) } else { Write-Host "默认 profile 不存在，只校验随包名单" }
node @cbArgs
if ($LASTEXITCODE -ne 0) { throw "check-bundles 失败：随包撑不住某个 bundle（见上面的清单）" }

# 2. 默认 profile 由 boot 生成（无 version），而 package-inventory 插件要求每个活跃条目所属包的
#    package.json 带非空 name+version；本地相对路径插件会解析到 profile 自己，缺 version 即抛错。
if (Test-Path $profileJson) {
  node -e "const fs=require('fs');const p='portable/data/profiles/web/package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));if(!j.version){j.version='0.1.0';fs.writeFileSync(p,JSON.stringify(j,null,2))}else{console.log('already has version '+j.version)}"
  if ($LASTEXITCODE -ne 0) { throw "默认 profile 注入 version 失败" }
} else { Write-Host "默认 profile 不存在，跳过 version 注入" }

# 3. 冒烟测试会留下 data/（含会话 grant、匿名 id、workspace 状态），不进发行包。
#    _smoke*.log 在 portable/ 之外，无需额外排除。
Remove-Item portable\data -Recurse -Force -ErrorAction SilentlyContinue
# 4. 打包前再复核一次 CUA 动画器（冒烟之后，任何一步把它搬走 / 改坏都在这里失败）。
$animatorVerify = @('_build_repo\portable\cua-animator.mjs', 'verify', '--app', 'portable\app')
node @animatorVerify
if ($LASTEXITCODE -ne 0) { throw "CUA 动画器缺失或与构建记录不符（见上一行）" }

$zipName = "dsh-portable-win64-$env:SHORT_SHA.zip"
Compress-Archive -Path portable\* -DestinationPath $zipName

# 5. 从成品 zip 里列出动画器目录：exe 必须真在 zip 里（日志里留证据）。插件包不在运行时树里时不要求。
if (Test-Path 'portable\app\node_modules\@deepseek-ai\dsh-cua-animations\package.json') {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $zipName).Path)
  try {
    $prefix = 'app/node_modules/@deepseek-ai/dsh-cua-animations/native/bin/win32-x64/'
    # 在 Dispose 之前取出名字与大小（条目对象依附于打开的归档）
    $animatorEntries = @($zip.Entries | ForEach-Object { [pscustomobject]@{ Name = ($_.FullName -replace '\\', '/'); Length = $_.Length } } |
      Where-Object { $_.Name.StartsWith($prefix) })
  } finally { $zip.Dispose() }
  foreach ($entry in $animatorEntries) { Write-Host ("zip: " + $entry.Length + " " + $entry.Name) }
  if (-not ($animatorEntries | Where-Object { $_.Name -eq ($prefix + 'dsh-cua-animator.exe') })) {
    throw "zip 里没有 ${prefix}dsh-cua-animator.exe"
  }
}
