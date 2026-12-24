// patch-session-lock.mjs <node_modules | @deepseek-ai dir | repo root>
//
// Why: the Windows session write lock is a named kernel semaphore whose name is hashed from the lock
// path, and the stock code hashes path.resolve(path) --- a purely lexical spelling. One file reached
// through two spellings (a linked DSH_HOME, a junction, a subst drive) therefore yields two names and
// the lock silently stops excluding the second writer. Hash the reparse-point-resolved path instead.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const PKG = 'dsh-session-persistence-jsonl'
const MARKER = 'dsh-session-lock-${'
// 引号无关：上游源码用单引号、esbuild 产物用双引号，两处都得命中（旧版写死双引号，换个引号就炸）。
const UNPATCHED = /update\(\s*resolve\(path\)\.toLowerCase\(\)\s*\)\.digest\((['"])hex\1\)/
const ANCHOR = 'async function acquireLockHandleWin32(path) {'
const HELPER = [
  '/** Resolve the nearest existing ancestor, including junctions above new directories. */',
  'async function canonicalLockPath(path) {',
  "\tconst { dirname, basename, join, resolve } = process.getBuiltinModule('node:path')",
  "\tconst { realpath } = process.getBuiltinModule('node:fs/promises')",
  '\tconst parts = [basename(path)]',
  '\tlet parent = dirname(resolve(path))',
  '\tfor (;;) {',
  '\t\ttry { return join(await realpath(parent), ...parts) } catch (error) {',
  "\t\t\tif (error?.code !== 'ENOENT' || dirname(parent) === parent) throw error",
  "\t\t\tif (parts.length === 1) process.emitWarning('Session lock resolved via nearest existing parent', { code: 'DSH_LOCK_PARENT_MISSING' })",
  '\t\t\tparts.unshift(basename(parent))',
  '\t\t\tparent = dirname(parent)',
  '\t\t}',
  '\t}',
  '}',
  '',
].join('\n')

/** Directories that can hold the deployed package, bounded so a repo root also works. */
function candidates(target, depth = 0) {
  const found = []
  if (!existsSync(target) || depth > 6) return found
  const direct = join(target, PKG, 'lib')
  if (existsSync(direct)) found.push(direct)
  const scoped = join(target, 'node_modules', '@deepseek-ai', PKG, 'lib')
  if (existsSync(scoped)) found.push(scoped)
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    found.push(...candidates(join(target, entry.name), depth + 1))
  }
  return found
}

function patchFile(file) {
  const source = readFileSync(file, 'utf8')
  if (!source.includes(MARKER)) return 'absent'
  if (source.split(MARKER).length !== 2 || source.split(ANCHOR).length !== 2) {
    throw new Error('session lock surface changed upstream --- review ' + file)
  }
  if (source.includes('canonicalLockPath')) {
    if (source.includes(HELPER + ANCHOR) && source.includes('update((await canonicalLockPath(path)).toLowerCase())')
      && !UNPATCHED.test(source)) return 'already'
    throw new Error('partial or outdated session lock patch --- rebuild ' + file)
  }
  const unpatched = UNPATCHED.exec(source)
  if (unpatched === null || UNPATCHED.test(source.slice(unpatched.index + unpatched[0].length))) {
    throw new Error('session lock surface changed upstream --- review ' + file)
  }
  const patched = source
    // 只替换 `resolve(path)` 这一段，保留上游自己的引号风格。
    .replace(UNPATCHED, unpatched[0].replace('resolve(path)', '(await canonicalLockPath(path))'))
    .replace(ANCHOR, HELPER + ANCHOR)
  writeFileSync(file, patched)
  return 'patched'
}

function main() {
  const target = resolve(process.argv[2] ?? '.')
  const dirs = candidates(target)
  if (dirs.length === 0) throw new Error('deployed ' + PKG + ' not found under ' + target)
  const tally = { patched: 0, already: 0, absent: 0 }
  for (const dir of dirs) {
    for (const name of readdirSync(dir)) {
      if (!/\.(m?js|cjs)$/.test(name)) continue
      const file = join(dir, name)
      if (!statSync(file).isFile()) continue
      tally[patchFile(file)] += 1
    }
  }
  if (tally.patched === 0 && tally.already === 0) {
    throw new Error('no session lock surface found under ' + dirs.join(', '))
  }
  console.log('patch-session-lock: patched=' + tally.patched + ' already=' + tally.already)
}

main()
