# 打补丁前先确认上游产物已生成，任一脚本失败即停止发行。
# 1. patch-native-code：hasIntrinsicConstructor 的 toString 精确比较在真实浏览器输出带换行，导致全对象
#    被判非 lossless JSON、消息无法渲染 → 归一化空白后比较（dsh-workflow-ptc 里的内联字面量按上下文多
#    转义一层）；session v2→v3 迁移白名单补历史 kind "instruction-hint"（v4 批量迁移 0 拒绝的前提）。
# 2. patch-session-lock：见脚本头注释。
# 3. patch-tool-schema 仅调整发送给 Gemini 的请求副本。
# 4. patch-ptc-history 压缩嵌套工具的大字段，磁盘会话保持原样。
# 5. patch-minimal-preset 公开部署后的官方极简会话模式。
# 输入（env）：UPSTREAM_SHA（迁移器读 DSH_BUILD_COMMIT）
$ErrorActionPreference = 'Stop'
foreach ($script in @('patch-native-code', 'patch-session-lock', 'patch-tool-schema', 'patch-ptc-history', 'patch-lazy-history')) {
  $patchOptions = @()
  if ($script -eq 'patch-native-code') { $patchOptions += '--require-both' }
  node "_build_repo\portable\$script.mjs" portable\app\node_modules\@deepseek-ai @patchOptions
  if ($LASTEXITCODE -ne 0) { throw "$script 失败（退出码 $LASTEXITCODE）" }
}

node _build_repo\portable\patch-minimal-preset.mjs --runtime portable\app
if ($LASTEXITCODE -ne 0) { throw "patch-minimal-preset 失败（退出码 $LASTEXITCODE）" }

# 迁移器装载校验：--help 之前会先解析全部 import，验证迁移器的 external 依赖（cordis / dsh-session /
# format-catalog / persistence-jsonl …）确实落在 app/node_modules 里 —— 否则它会在用户机器上启动即崩。
$env:DSH_BUILD_COMMIT = $env:UPSTREAM_SHA
node portable\app\migrate-sessions-v4.mjs --help
if ($LASTEXITCODE -ne 0) { throw "migrate-sessions-v4.mjs 装载失败（external 依赖未解析）" }
