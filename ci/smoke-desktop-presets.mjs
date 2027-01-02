#!/usr/bin/env node
// smoke-desktop-presets.mjs —— 按桌面版主进程的方式真实起一个 Desktop Host，再对每个预设各建一次会话。
//
// 为什么：便携版冒烟（smoke-presets.mjs）走 `dsh web`，桌面版不走这条路：
//   Electron 主进程 fork <runtime>/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js，
//   参数 [runtimeDir, profiles/desktop, primaryRuntime, pnpm, nodeBin]，经 IPC 下发 desktop-auth 秘钥，
//   等 {type:'ready', url}；之后浏览器凭 cookie dsh-desktop-session=<秘钥> 访问 /api。
// 桌面版的 runtimeDir 是 resources\app.asar\dsh（在 asar 里），node 是 Electron 本体 + ELECTRON_RUN_AS_NODE=1，
// profile 是 data\profiles\desktop（bundles = web 模板 + @deepseek-ai/dsh-desktop-host）。
// 这里一比一复刻这几样，再走和 Web UI 一样的 agentPresets/list + session/create。
//
// 用法：node ci/smoke-desktop-presets.mjs --runtime <...\resources\app.asar\dsh>
//         [--node <DeepSeek Harness.exe 或 node>] [--home <DSH_HOME>] [--timeout 180] [--only a,b]
//         [--expect a,b]（可见预设，以及支持显式选择的传统模式和创造模式旧编号）
//         [--performance official|fast]（按桌面启动策略设置宿主进程的可选开关）
//         [--timings]（从 fork 到就绪、预设列表和首次建会话的累计毫秒数）
//       node ci/smoke-desktop-presets.mjs --init-only --home <DSH_HOME>   只建 profiles/desktop（给 dsh plugin add 用）
// 退出码：0 = 全部预设可用且都能建会话；1 = 有预设坏了或建会话失败；2 = Host 没起来 / 参数错。
import { fork, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { neverStartedRows } from './smoke-presets.mjs'
import { applyFlags, preset } from '../portable/desktop-files/dsh-performance-policy.ts'

/**
 * 桌面版 createPluginProfile 的初始 bundles：web 模板（dsh-base、dsh-web-app，旧布局本仓再加 dsh-cua-bundle）+ desktop-host。
 * 新布局（上游 51a46e154 起）没有这个包：加载 profile 时上游 migrateCuaBundle 把它换成内置 Computer Use 的
 * ui-cua（enabled: true）。这里照旧写上，两种布局都能起，新布局下顺带冒烟了这条升级迁移。
 */
export const DESKTOP_BUNDLES = [
  '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-cua-bundle', '@deepseek-ai/dsh-desktop-host',
]

/** 没有 profiles/desktop/package.json 时按桌面版 initProfile 的格式建一个（已有就不动）。 */
export function ensureDesktopProfile(home) {
  const dir = join(home, 'profiles', 'desktop')
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) {
    writeFileSync(manifest, JSON.stringify({
      name: 'dsh-profile-desktop', private: true, dependencies: {}, dsh: { profile: { bundles: DESKTOP_BUNDLES } },
    }, undefined, 2) + '\n')
  }
  return dir
}

/** 一次 Gateway 一元调用（桌面版鉴权 cookie）。 */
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

// The desktop shell passes the client version to the host. CI forks it directly.
export function desktopVersion(workspace) {
  if (!workspace) return {}
  const { version } = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8'))
  if (typeof version !== 'string' || !version.trim()) throw new Error('Missing desktop client version')
  return { DSH_CLIENT_VERSION: version }
}

// Only inspect the fresh host created for the timed run. No prompts or model calls are needed.
export function verifyTrace(home) {
  const reports = readdirSync(home).filter(name => /^desktop-startup-\d+-\d+\.json$/.test(name))
  if (reports.length !== 1) throw new Error('Expected exactly one desktop diagnostic report')
  const { writers, samples, mcpCalls, prompts } = JSON.parse(readFileSync(join(home, reports[0]), 'utf8'))
  if (!(writers?.created > 0) || !Array.isArray(samples) || !Array.isArray(prompts) || !Array.isArray(mcpCalls?.recent)) {
    throw new Error('Missing desktop session writer or diagnostic windows')
  }
}

/** 保留显式请求的旧编号，让 session/create 验证隐藏预设和别名。 */
export function desktopSmokePresets({ presets, unavailable }, expected = []) {
  if (!Array.isArray(presets) || presets.length === 0) throw new Error('agentPresets/list 一个预设都没有')
  if (!presets.some(row => row.id === 'minimal')) {
    throw new Error('预设 minimal 不在 agentPresets/list 的可选列表里')
  }
  const rows = [...presets]
  for (const id of expected) {
    if (rows.some(row => row.id === id)) continue
    const target = id === 'cordis' ? 'standard' : id
    const row = unavailable?.[id]
    if (target !== 'standard' || row?.id !== target) {
      throw new Error(`预设 ${id} 不在 agentPresets/list 里或映射错误`)
    }
    rows.push({ ...row, id })
  }
  return rows
}

async function main() {
  const { values } = parseArgs({
    options: {
      runtime: { type: 'string' },
      node: { type: 'string', default: process.execPath },
      home: { type: 'string' },
      timeout: { type: 'string', default: '180' },
      only: { type: 'string' },
      expect: { type: 'string' },
      'init-only': { type: 'boolean', default: false },
      timings: { type: 'boolean', default: false },
      performance: { type: 'string' },
    },
  })
  if (values['init-only']) {
    if (!values.home) { console.error('--init-only 需要 --home'); return 2 }
    console.log(`已建桌面 profile：${ensureDesktopProfile(resolve(values.home))}`)
    return 0
  }
  if (!values.runtime) { console.error('用法: smoke-desktop-presets.mjs --runtime <app.asar\\dsh> [--node <exe>] [--home <DSH_HOME>]'); return 2 }
  // 不能 resolve(fs) 校验 asar 内路径：普通 node 看不见 asar，交给 Host 自己报错。
  const runtimeDir = resolve(values.runtime)
  const node = /[\\/]/.test(values.node) ? resolve(values.node) : values.node
  const environment = { ...process.env }
  if (values.performance !== undefined) {
    if (!['official', 'fast'].includes(values.performance)) throw new Error('Unknown desktop startup preset')
    applyFlags(environment, preset(values.performance))
    const expected = values.performance === 'official' ? '0' : '1'
    if (environment.DSH_LAZY_HISTORY !== expected) {
      throw new Error(`Desktop ${values.performance} must launch the Host with DSH_LAZY_HISTORY=${expected}`)
    }
  }
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-desktop-smoke-'))
  const home = values.home ? resolve(values.home) : join(scratch, 'home')
  const workspace = join(scratch, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const projectDir = ensureDesktopProfile(home)
  const secret = randomBytes(32).toString('base64url')
  const entry = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')

  // 主进程给 Host 的后三个参数：primary-runtime 目录、随包 pnpm 入口、node 启动器目录（都在 resources\runtime 下）。
  // 打包布局里 runtimeDir = resources\app.asar\dsh；解包目录（本地复现）没有这些，就只传空的 primary-runtime。
  const resources = basename(dirname(runtimeDir)) === 'app.asar' ? dirname(dirname(runtimeDir)) : undefined
  const support = resources === undefined ? undefined : join(resources, 'runtime')
  const hostArgs = support !== undefined && existsSync(join(support, 'primary-runtime'))
    ? [join(support, 'primary-runtime'), join(support, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'), join(support, 'bin')]
    : ['']
  const start = performance.now()
  const times = {}
  const mark = name => { times[name] ??= Math.round(performance.now() - start) }
  const child = fork(entry, [runtimeDir, projectDir, ...hostArgs], {
    execPath: node,
    execArgv: ['--expose-internals'],
    cwd: scratch,
    env: { ...environment, ...desktopVersion(process.env.GITHUB_WORKSPACE), ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let out = ''
  let err = ''
  const exited = new Promise(resolveExit => {
    child.once('exit', resolveExit)
    child.once('error', resolveExit)
  })
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { err += d })
  const ready = new Promise((resolveReady) => {
    child.on('message', (message) => {
      if (message?.type === 'starting') {
        mark('startingMs')
        child.send({ type: 'desktop-auth', secret })
      } else if (message?.type === 'ready') resolveReady({ url: message.url })
      else if (message?.type === 'fatal') resolveReady({ fatal: message.diagnostic ?? message.message })
    })
    child.on('exit', code => resolveReady({ fatal: `Host 退出，code ${code}` }))
    child.on('error', e => resolveReady({ fatal: `fork 失败: ${e.message}` }))
  })

  const failures = []
  const neverStarted = new Map()
  try {
    const timer = new Promise(r => setTimeout(() => r({ fatal: '等待 ready 超时' }), Number(values.timeout) * 1000).unref())
    const state = await Promise.race([ready, timer])
    if (state.url === undefined) {
      console.error(`Desktop Host 没起来：${state.fatal}`)
      console.error(out.slice(-4000))
      console.error(err.slice(-8000))
      return 2
    }
    mark('readyMs')
    const base = new URL(state.url)
    const cookie = `dsh-desktop-session=${secret}`
    const list = await rpc(base, cookie, 'agentPresets/list', {})
    if (!list.ok) throw new Error(`agentPresets/list 失败：${JSON.stringify(list.error)}`)
    mark('presetsMs')
    let presets = desktopSmokePresets(list.value, values.expect ? values.expect.split(',') : [])
    console.log(`预设：${presets.map(p => p.id + (p.isDefault ? '(默认)' : '')).join(', ')}`)
    if (values.only) {
      const only = new Set(values.only.split(','))
      presets = presets.filter(p => only.has(p.id))
    }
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
      mark('firstSessionMs')
      console.log(`  ok  ${preset.id} → ${created.value.sessionId}`)
    }
  } catch (error) {
    failures.push(`冒烟流程出错：${error?.stack ?? error}`)
  } finally {
    if (child.connected) child.send({ type: 'shutdown' })
    await Promise.race([exited, new Promise(r => setTimeout(r, 15_000).unref())])
    if (child.exitCode === null) child.kill()
  }
  if (!values.home && values.timings && environment.DSH_DESKTOP_STARTUP_TRACE === '1' && !failures.length) {
    try { verifyTrace(home) } catch (error) { failures.push(error.message) }
  }
  const cleanup = () => { if (!values.home) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) }

  if (failures.length === 0) {
    if (values.timings) console.log(`desktop-timings ${JSON.stringify(times)}`)
    console.log('Desktop Host：全部预设可挂载、可新建会话')
    cleanup()
    return 0
  }
  for (const f of failures) console.error(`FAIL ${f}`)
  if (neverStarted.size > 0) {
    // loader 的 _reportImport（真实 import 错误）走 cordis logger，可能在 stdout 也可能在 stderr
    const names = [...neverStarted.keys()]
    const all = (out + '\n' + err).split('\n')
    const hits = []
    all.forEach((line, index) => { if (names.some(n => line.includes(n))) hits.push(all.slice(index, index + 12).join('\n')) })
    console.error('--- Host 输出中提到 never started 包的段落 ---')
    console.error(hits.slice(-12).join('\n---\n'))
    // Host 不把 loader 的 import 错误打到 stdout/stderr：用同一个 node / 运行时 / profile 跑探针拿真错
    const diag = spawnSync(node, ['--expose-internals', join(dirname(fileURLToPath(import.meta.url)), 'diag-desktop-rows.mjs'),
      '--runtime', runtimeDir, '--home', home, '--names', names.join(',')], {
      cwd: scratch, env: { ...environment, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }, encoding: 'utf8', timeout: 120_000,
    })
    console.error('--- diag-desktop-rows（预设行 importer = profile 目录）---')
    console.error(`${diag.stdout ?? ''}${diag.stderr ?? ''}${diag.error ? String(diag.error) : ''}`.slice(-12000))
  }
  console.error('--- Host stdout（尾部）---')
  console.error(out.slice(-4000))
  console.error('--- Host stderr（尾部）---')
  console.error(err.slice(-8000))
  cleanup()
  return 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
