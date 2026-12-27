// 用法: node portable/patch-desktop-welcome-retry.mjs <repo-root>
// Host 就绪后，connectDesktopWelcome.invoke 的 response.json() 仍可能在读正文时断流。
// openInitialWindow 的首次读取失败会被 reconcileBackend 当成主进程致命错误。
// 只重试这里的只读快照一次。共享的 invoke 还承载登录和凭据写入，不能在那里重放请求。
// 构建时修改 main.ts。现场工具可对 lib/main.js 文本调用 patchWelcomeBundle，自行负责备份与写回。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

const LABEL = 'patch-desktop-welcome-retry'
const FILE = 'apps/desktop/src/main.ts'
const ENTRY = 'const openInitialWindow = async ()'
const ORIGINAL = `const state = await readWelcomeState();
if (isQuitting() || backend.state.phase !== 'ready') return;`

// 同一段逻辑须通过上游 strict TS，也须能直接插入 Electron 的 JS。
const RETRY = `const welcomeHost = backend.host;
const welcomeStale = () => isQuitting() || shuttingDown || recovery.active || !welcomeHost || backend.host !== welcomeHost || backend.state.phase !== 'ready';
let state;
try {
  state = await readWelcomeState();
} catch (error) {
  if (!(error instanceof TypeError) || error.message !== 'terminated') throw error;
  const cause = error.cause;
  if (typeof cause !== 'object' || cause === null || !('code' in cause) || cause.code !== 'ECONNRESET') throw error;
  if (welcomeStale()) return;
  state = await readWelcomeState();
}
if (welcomeStale()) return;`

function patch(text, bundle) {
  const file = bundle ? 'lib/main.js' : FILE
  // applyEditsToText 对已打补丁的文本直接返回，故先排除重复入口（含新旧混合）。
  const count = countOccurrences(text, ENTRY)
  if (count !== 1) throw new Error(`${LABEL}: expected exactly 1 openInitialWindow in ${file}, found ${count}`)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const signature = ENTRY + (bundle ? '' : ': Promise<void>') + ' => {'
  const indent = bundle && text.includes(signature + eol + '\t') ? '\t' : '  '
  const block = (body) => {
    const lines = ['if (quitting || recovery.active) return;', ...body.split('\n')]
    const code = [signature, ...lines.map(line => indent.repeat(2) + line.replace(/^  /u, indent)), ''].join(eol)
    return bundle ? code : code.replaceAll(';', '')
  }
  const from = block(ORIGINAL)
  const to = block(RETRY)
  const quote = code => code.replaceAll("'", '"')
  const double = bundle && (text.includes(quote(from)) || text.includes(quote(to)))
  const edits = [{
    name: 'retry a reset welcome read once', file,
    from: double ? quote(from) : from, to: double ? quote(to) : to,
  }]
  const result = applyEditsToText(text, edits, LABEL, file).text
  if (countOccurrences(result, 'const welcomeHost = backend.host') !== 1) {
    throw new Error(`${LABEL}: duplicate welcome retry in ${file}`)
  }
  return result
}

export function patchWelcomeSource(text) {
  return patch(text, false)
}

/** 纯文本接口。完整补丁原样返回，入口缺失、重复或内容漂移则抛错。 */
export function patchWelcomeBundle(text) {
  return patch(text, true)
}

export function verifyWelcomeBundle(text) {
  if (patchWelcomeBundle(text) !== text) throw new Error(`${LABEL}: missing welcome retry in lib/main.js`)
}

if (import.meta.main) {
  const root = process.argv[2]
  if (!root) throw new Error(`用法: node portable/${LABEL}.mjs <repo-root>`)
  const path = join(root, FILE)
  const before = readFileSync(path, 'utf8')
  const after = patchWelcomeSource(before)
  if (after !== before) writeFileSync(path, after)
  console.log(`${LABEL}: ${after === before ? 'already patched' : 'applied'}`)
}
