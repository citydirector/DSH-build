#!/usr/bin/env node
// smoke-presets.mjs —— 真实 boot 一个 dsh web，再对每个内置预设各建一次会话。
//
// 为什么：smoke-boot.ps1 只看 3080 端口有没有监听。预设（agent preset）在启动时**急切挂载**，
// 某一行插件 import 失败只会在日志里留一句 warn，web 照样起得来；用户点「新建会话」才看到
//   agent-preset/invalid: tool-registry-ptc (@deepseek-ai/dsh-tool-registry-ptc): never started
// 上游 auditRows（packages/preset/agent-preset-registry/src/mount.ts）里 entry.fiber 为 undefined
// 就是这句 "never started"：Entry._init 的 import 抛错后直接 return，fiber 永远不建。
// 所以这里走和 Web UI 一模一样的两条 RPC：agentPresets/list（看 broken）+ session/create（逐个预设）。
//
// 失败时对每条 "never started" 的包在运行时根目录下单独 import 一次，把真正的错误（缺包 / 链接期
// 缺导出 / 原生模块）打出来 —— 否则 CI 日志里只有一句 never started。
//
// 用法：node ci/smoke-presets.mjs --app <运行时根（含 lib/bin.js 的 @deepseek-ai/dsh 包目录）>
//         [--node <node 可执行文件>] [--home <DSH_HOME>] [--profile web] [--timeout 120]
// 退出码：0 = 全部预设可用且都能建会话；1 = 有预设坏了或建会话失败；2 = 没能 boot / 参数错。
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** 从 `dsh web` 的 stdout 里取出带 token 的入口 URL。 */
export function parseWebUrl(text) {
  const m = /dsh web: (https?:\/\/[^\s]+)/u.exec(text)
  return m === null ? undefined : new URL(m[1])
}

/** 从 auditRows 的诊断文本里取出「never started」的行：[{ id, name }]。 */
export function neverStartedRows(reason) {
  const rows = []
  for (const line of String(reason).split('\n')) {
    const m = /^\s*(\S+) \(([^)]+)\): never started\s*$/u.exec(line)
    if (m !== null) rows.push({ id: m[1], name: m[2] })
  }
  return rows
}

/** 把 Set-Cookie 头折成请求用的 Cookie 头。 */
export function cookieHeader(setCookies) {
  return setCookies.map(c => c.split(';', 1)[0]).filter(Boolean).join('; ')
}

/** 一次 Gateway 一元调用：POST /api/<endpoint>，返回 RemoteResult（{ ok, value } | { ok:false, error }）。 */
async function rpc(base, cookie, endpoint, args) {
  const response = await fetch(new URL(`api/${endpoint}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: base.origin },
    body: JSON.stringify({ type: 'client-request', rpcId: `smoke-${Date.now()}`, method: endpoint, payload: { args } }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new Error(`${endpoint}: HTTP ${response.status} ${await response.text()}`)
  const body = await response.json()
  if (body?.result === undefined) throw new Error(`${endpoint}: 无法识别的应答 ${JSON.stringify(body).slice(0, 500)}`)
  return body.result
}

/** 在运行时根目录下单独 import 一个包，返回错误文本（成功返回 undefined）。 */
export function probeImport(node, appDir, name) {
  const script = `import(${JSON.stringify(name)}).then(() => process.exit(0), e => { console.error(e && e.stack || String(e)); process.exit(1) })`
  const r = spawnSync(node, ['--input-type=module', '-e', script], { cwd: appDir, encoding: 'utf8', timeout: 60_000 })
  if (r.status === 0) return undefined
  return (r.stderr || r.stdout || `exit ${r.status}`).split('\n').slice(0, 12).join('\n')
}

async function main() {
  const { values } = parseArgs({
    options: {
      app: { type: 'string' },
      node: { type: 'string', default: process.execPath },
      home: { type: 'string' },
      profile: { type: 'string', default: 'web' },
      timeout: { type: 'string', default: '120' },
    },
  })
  if (!values.app) { console.error('用法: smoke-presets.mjs --app <运行时根> [--node <node>] [--home <DSH_HOME>]'); return 2 }
  const appDir = resolve(values.app)
  // --node 可能是相对路径（ps1 里传 portable\node\node.exe），而子进程 cwd 是 appDir：
  // 带路径分隔符的先按调用方 cwd 解析成绝对路径；裸命令名（node）照旧走 PATH。
  const node = /[\\/]/.test(values.node) ? resolve(values.node) : values.node
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-preset-smoke-'))
  const home = values.home ? resolve(values.home) : join(scratch, 'home')
  const workspace = join(scratch, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const child = spawn(node, [join(appDir, 'lib', 'bin.js'), values.profile, '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd: appDir,
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { err += d })
  const exited = new Promise(r => {
    child.on('exit', code => r(code))
    // spawn 失败（ENOENT 等）只发 'error' 不发 'exit'：不接住会变成未处理异常，掩盖真正的冒烟结论
    child.on('error', e => { err += `spawn 失败: ${e.message}\n`; r(-1) })
  })

  const failures = []
  const neverStarted = new Map()
  try {
    const deadline = Date.now() + Number(values.timeout) * 1000
    let base
    while (Date.now() < deadline) {
      base = parseWebUrl(out)
      if (base !== undefined) break
      const done = await Promise.race([exited, new Promise(r => setTimeout(() => r(undefined), 500))])
      if (done !== undefined) break
    }
    if (base === undefined) {
      console.error('dsh web 没有打印入口 URL（boot 失败或超时）')
      console.error(out.slice(-4000))
      console.error(err.slice(-8000))
      return 2
    }
    // 带 token 的入口会 303 并下发会话 cookie；之后的 /api 调用都凭它。
    const entry = await fetch(base, { redirect: 'manual' })
    const cookie = cookieHeader(entry.headers.getSetCookie?.() ?? [])
    if (!cookie) throw new Error(`入口没有下发 cookie（HTTP ${entry.status}）`)

    const list = await rpc(base, cookie, 'agentPresets/list', {})
    if (!list.ok) throw new Error(`agentPresets/list 失败：${JSON.stringify(list.error)}`)
    const presets = list.value.presets
    if (!Array.isArray(presets) || presets.length === 0) throw new Error('agentPresets/list 一个预设都没有')
    console.log(`预设：${presets.map(p => p.id + (p.isDefault ? '(默认)' : '')).join(', ')}`)
    for (const preset of presets) {
      if (preset.broken !== undefined) {
        failures.push(`预设 ${preset.id} 挂载失败：\n${preset.broken}`)
        for (const row of neverStartedRows(preset.broken)) neverStarted.set(row.name, row.id)
        continue
      }
      const created = await rpc(base, cookie, 'session/create', { request: { cwd: workspace, agentPreset: preset.id } })
      if (!created.ok) {
        const reason = created.error?.details?.reason ?? created.error?.message ?? JSON.stringify(created.error)
        failures.push(`预设 ${preset.id} 新建会话失败：${created.error?.code}: ${reason}`)
        for (const row of neverStartedRows(reason)) neverStarted.set(row.name, row.id)
        continue
      }
      console.log(`  ok  ${preset.id} → ${created.value.sessionId}`)
    }
  } catch (error) {
    failures.push(`冒烟流程出错：${error?.stack ?? error}`)
  } finally {
    child.kill()
    await Promise.race([exited, new Promise(r => setTimeout(r, 5000))])
    if (!values.home) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }

  if (failures.length === 0) {
    console.log('全部内置预设可挂载、可新建会话')
    return 0
  }
  for (const f of failures) console.error(`FAIL ${f}`)
  for (const [name, id] of neverStarted) {
    const detail = probeImport(node, appDir, name)
    console.error(`--- ${id} (${name}) 在运行时根下单独 import：${detail === undefined ? '成功（问题不在包本身，看预设的解析基址 / profile）' : '\n' + detail}`)
  }
  console.error('--- dsh stderr（尾部）---')
  console.error(err.slice(-8000))
  return 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
