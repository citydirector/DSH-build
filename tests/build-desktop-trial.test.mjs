// build-desktop-trial.test.mjs — 增量重打包工具测试（node:test，零依赖）
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { packAsarHeader, parseAsarBuffer, parseAsarHeader, walkAsarEntries } from '../portable/asar-format.mjs'
import { inspectBase, parseArgs } from '../tools/build-desktop-trial.mjs'

const TOOL = resolve(import.meta.dirname, '../tools/build-desktop-trial.mjs')
const TOOL_DIR = resolve(import.meta.dirname, '..')
const TMP_ROOT = resolve(import.meta.dirname, '../../_skadi_temp/opt44-ship')
const REAL_BASE = resolve(import.meta.dirname, '../../DSH-trial-perf43/Desktop')
const BLOCK = 4 * 1024 * 1024
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const OLD_GLUE = 'aaaaaaaaaaaaaaaa'
const NEW_GLUE = 'bbbbbbbbbbbbbbbb'
const INDEX_PATH = 'dsh/node_modules/@deepseek-ai/pkg/lib/index.js'
const LARGE_PATH = 'dsh/node_modules/@deepseek-ai/pkg/lib/large-target.js'
const KEEP_PATH = 'dsh/node_modules/@deepseek-ai/pkg/lib/keep.js'
const NESTED_DATA = 'resources/runtime/primary-runtime/gyp/data/keep.txt'
const UNPACKED_PATH = 'resources/unpacked.node'

let sequence = 0

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function integrityFor(buffer) {
  const blocks = []
  if (buffer.length === 0) blocks.push(EMPTY_HASH)
  else for (let i = 0; i < buffer.length; i += BLOCK) blocks.push(sha256Hex(buffer.subarray(i, Math.min(i + BLOCK, buffer.length))))
  return { algorithm: 'SHA256', hash: sha256Hex(buffer), blockSize: BLOCK, blocks }
}

function makeAsarBuffer(entries, mutateHeader) {
  const header = { files: {} }
  const dataParts = []
  let offset = 0
  for (const entry of entries) {
    const parts = entry.path.split('/')
    let node = header
    for (const part of parts.slice(0, -1)) {
      if (node.files[part] === undefined) node.files[part] = { files: {} }
      node = node.files[part]
    }
    const name = parts[parts.length - 1]
    const integrity = integrityFor(entry.data)
    if (entry.unpacked === true) {
      node.files[name] = { size: entry.data.length, unpacked: true, integrity }
    } else {
      node.files[name] = { size: entry.data.length, offset: String(offset), integrity }
      offset += entry.data.length
      dataParts.push(entry.data)
    }
  }
  if (mutateHeader !== undefined) mutateHeader(header)
  const packed = packAsarHeader(header)
  const jsonSize = packed.headerPickle.readUInt32LE(4)
  const digest = sha256Hex(packed.headerPickle.subarray(8, 8 + jsonSize))
  return { buffer: Buffer.concat([packed.sizePickle, packed.headerPickle, ...dataParts]), digest, header, entries }
}

function makeExe(digest, extra) {
  const records = [
    { file: 'resources\\app.asar', alg: 'SHA256', value: digest },
    { file: 'resources\\default_app.asar', alg: 'SHA256', value: sha256Hex(Buffer.from('default')) },
  ]
  const text = JSON.stringify(extra === undefined ? records : extra(records))
  return Buffer.concat([
    Buffer.from('FAKE-EXE-PREFIX\0'.repeat(8), 'latin1'),
    Buffer.from(text, 'utf8'),
    Buffer.from('\0FAKE-EXE-SUFFIX', 'latin1'),
  ])
}

function fixtureInputs() {
  const unpackedData = Buffer.from('unpacked-binary-bytes')
  const largeTarget = Buffer.from('B'.repeat(BLOCK + 64), 'latin1')
  const entries = [
    { path: INDEX_PATH, data: Buffer.from('export const value = 1\n') },
    { path: LARGE_PATH, data: largeTarget },
    { path: KEEP_PATH, data: Buffer.from('export const value = 1\n') },
    { path: UNPACKED_PATH, data: unpackedData, unpacked: true },
    { path: 'package.json', data: Buffer.from('{"name":"fixture"}\n') },
  ]
  return { entries, unpackedData }
}

function makeBase(root, options = {}) {
  const { entries, unpackedData } = fixtureInputs()
  const asar = makeAsarBuffer(entries, options.mutateHeader)
  const exe = options.exe !== undefined ? options.exe(asar.digest) : makeExe(asar.digest)
  mkdirSync(join(root, 'resources', 'app.asar.unpacked', 'resources'), { recursive: true })
  mkdirSync(join(root, 'resources', 'dsh-build'), { recursive: true })
  mkdirSync(join(root, 'resources', 'runtime', 'primary-runtime', 'gyp', 'data'), { recursive: true })
  mkdirSync(join(root, 'locales'), { recursive: true })
  mkdirSync(join(root, 'data', 'xdg', 'config'), { recursive: true })
  mkdirSync(join(root, 'data', 'sessions'), { recursive: true })
  writeFileSync(join(root, 'resources', 'app.asar'), asar.buffer)
  writeFileSync(join(root, 'DeepSeek Harness.exe'), exe)
  writeFileSync(join(root, 'version'), 'a'.repeat(40))
  writeFileSync(join(root, 'update.json'), '{"kind":"desktop"}\n')
  writeFileSync(join(root, 'portable.flag'), 'trial\n')
  writeFileSync(join(root, 'GLUE'), OLD_GLUE + '\n')
  writeFileSync(join(root, 'DSH-Baseline.exe'), 'OLD-BASELINE')
  writeFileSync(join(root, 'DSH-Performance.exe'), 'OLD-PERFORMANCE')
  writeFileSync(join(root, 'DSH-Fast.cmd'), 'OLD-FAST')
  writeFileSync(join(root, 'DSH-Normal.cmd'), 'OLD-NORMAL')
  writeFileSync(join(root, 'resources', 'default_app.asar'), 'DEFAULT-APP')
  writeFileSync(join(root, 'resources', 'app.asar.unpacked', 'resources', 'unpacked.node'), unpackedData)
  writeFileSync(join(root, 'resources', 'dsh-build', 'note.txt'), 'build-note\n')
  writeFileSync(join(root, NESTED_DATA), 'nested-data-ok\n')
  writeFileSync(join(root, 'locales', 'en-US.pak'), 'LOCALE')
  writeFileSync(join(root, 'data', 'xdg', 'config', 'user.json'), '{"secret":"keep-out"}')
  writeFileSync(join(root, 'data', 'sessions', 's1.jsonl'), 'session-data\n')
  return { root, asar, entries, unpackedData }
}

function makeWorkDir(t) {
  sequence += 1
  mkdirSync(TMP_ROOT, { recursive: true })
  const dir = join(TMP_ROOT, `test-${process.pid}-${sequence}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch {
      // 测试清理尽力而为；最终由会话清理核对。
    }
  })
  return dir
}

function snapshotTree(root) {
  const result = new Map()
  const visit = (directory, rel) => {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name)
      const childRel = rel === '' ? name : `${rel}/${name}`
      const stat = lstatSync(full)
      if (stat.isDirectory()) {
        result.set(childRel + '/', 'dir')
        visit(full, childRel)
      } else {
        result.set(childRel, `${stat.size}:${sha256Hex(readFileSync(full))}`)
      }
    }
  }
  visit(root, '')
  return result
}

function runCli(args, workDir, label = 'run') {
  const stdoutPath = join(workDir, `${label}.stdout.txt`)
  const stderrPath = join(workDir, `${label}.stderr.txt`)
  const outFd = openSync(stdoutPath, 'w')
  const errFd = openSync(stderrPath, 'w')
  const result = spawnSync(process.execPath, [TOOL, ...args], {
    cwd: TOOL_DIR,
    stdio: ['ignore', outFd, errFd],
    timeout: 120000,
    env: { ...process.env, SystemDrive: 'C:', SYSTEMDRIVE: 'C:' },
  })
  closeSync(outFd)
  closeSync(errFd)
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: readFileSync(stdoutPath, 'utf8'),
    stderr: readFileSync(stderrPath, 'utf8'),
  }
}

function writeTransform(dir, name, body) {
  const path = join(dir, name)
  writeFileSync(path, body)
  return path
}

function happyTransform(dir, targets, logPath) {
  return writeTransform(dir, 'transform.mjs', [
    `import { appendFileSync } from 'node:fs'`,
    `export const targets = ${JSON.stringify(targets)}`,
    `const logPath = ${JSON.stringify(logPath)}`,
    `export async function transform(path, source) {`,
    `  appendFileSync(logPath, path + '\\n')`,
    `  await Promise.resolve()`,
    `  if (path.endsWith('/index.js')) return source.replace('value = 1', 'value = 2') + '// transformed\\n'`,
    `  if (path.endsWith('/large-target.js')) return source + '!'`,
    `  throw new Error('unexpected target: ' + path)`,
    `}`,
  ].join('\n') + '\n')
}

function readAsarRaw(root) {
  const buffer = readFileSync(join(root, 'resources', 'app.asar'))
  const headerSize = buffer.readUInt32LE(4)
  const headerPickle = buffer.subarray(8, 8 + headerSize)
  const jsonSize = headerPickle.readUInt32LE(4)
  const rawJson = headerPickle.subarray(8, 8 + jsonSize)
  return { buffer, headerPickle, rawJson, digest: sha256Hex(rawJson), parsed: parseAsarBuffer(buffer) }
}

function readEntry(buffer, dataOffset, entry) {
  const start = dataOffset + Number(entry.offset)
  return buffer.subarray(start, start + Number(entry.size))
}

function verifyAllPackedIntegrity(buffer, parsed) {
  for (const { path, entry } of walkAsarEntries(parsed.header)) {
    if (entry.unpacked === true) continue
    const data = readEntry(buffer, parsed.dataOffset, entry)
    const blocks = []
    if (data.length === 0) blocks.push(EMPTY_HASH)
    else for (let i = 0; i < data.length; i += entry.integrity.blockSize) blocks.push(sha256Hex(data.subarray(i, Math.min(i + entry.integrity.blockSize, data.length))))
    assert.equal(entry.integrity.algorithm, 'SHA256', path)
    assert.equal(entry.integrity.hash, sha256Hex(data), `hash ${path}`)
    assert.deepEqual(entry.integrity.blocks, blocks, `blocks ${path}`)
  }
}

test('happy path: only targets change; header/exe/GLUE recomputed; base untouched; no data or links', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  const fixture = makeBase(base)
  const out = join(work, 'out')
  mkdirSync(out) // 已存在的空输出目录也应接受
  const logPath = join(work, 'transform.log')
  const transform = happyTransform(work, [INDEX_PATH, LARGE_PATH], logPath)
  const baseBefore = snapshotTree(base)

  const run = runCli([base, out, transform, '--glue', NEW_GLUE], work)
  assert.equal(run.status, 0, run.stderr + run.stdout)
  assert.equal(run.signal, null)
  assert.equal(run.stderr, '')
  assert.match(run.stdout, /build-desktop-trial: ok/u)
  assert.deepEqual(snapshotTree(base), baseBefore, 'base directory must be unchanged')

  // 排除项与保留项
  assert.equal(existsSync(join(out, 'data')), false)
  assert.equal(existsSync(join(out, 'DSH-Baseline.exe')), false)
  assert.equal(existsSync(join(out, 'DSH-Performance.exe')), false)
  assert.equal(existsSync(join(out, 'DSH-Fast.cmd')), false)
  assert.equal(existsSync(join(out, 'DSH-Normal.cmd')), false)
  assert.equal(readFileSync(join(out, 'GLUE'), 'utf8'), NEW_GLUE + '\n')
  for (const rel of ['version', 'update.json', 'portable.flag', 'locales/en-US.pak', 'resources/default_app.asar', 'resources/dsh-build/note.txt', NESTED_DATA, 'resources/app.asar.unpacked/resources/unpacked.node']) {
    assert.deepEqual(readFileSync(join(out, rel)), readFileSync(join(base, rel)), rel)
  }
  assert.deepEqual(readdirSync(join(out)).includes('data'), false)

  // 输出无链接/硬链接
  const stack = [out]
  while (stack.length > 0) {
    const directory = stack.pop()
    for (const name of readdirSync(directory)) {
      const full = join(directory, name)
      const stat = lstatSync(full)
      assert.equal(stat.isSymbolicLink(), false, full)
      if (stat.isDirectory()) stack.push(full)
      else assert.equal(stat.nlink, 1, full)
    }
  }

  // transform 只对 targets 各调用一次，且按 targets 顺序
  assert.deepEqual(readFileSync(logPath, 'utf8').trim().split('\n'), [INDEX_PATH, LARGE_PATH])

  // 输出 asar 结构、条目与数据
  const outAsar = readAsarRaw(out)
  const baseAsar = readAsarRaw(base)
  assert.notEqual(outAsar.digest, baseAsar.digest)
  const outEntries = walkAsarEntries(outAsar.parsed.header)
  const baseEntries = new Map(walkAsarEntries(baseAsar.parsed.header).map((item) => [item.path, item.entry]))
  assert.equal(outEntries.length, baseEntries.size)
  let cursor = 0
  for (const { path, entry } of outEntries) {
    const before = baseEntries.get(path)
    assert.ok(before, path)
    assert.equal(entry.unpacked === true, before.unpacked === true, path)
    if (entry.unpacked === true) {
      assert.equal(entry.size, before.size, path)
      assert.deepEqual(entry.integrity, before.integrity, path)
      continue
    }
    assert.equal(Number(entry.offset), cursor, `contiguous offset ${path}`)
    cursor += Number(entry.size)
    if (path === INDEX_PATH) {
      assert.equal(readEntry(outAsar.buffer, outAsar.parsed.dataOffset, entry).toString('utf8'), 'export const value = 2\n// transformed\n')
      assert.equal(Number(entry.size), before.size + 'export const value = 2\n// transformed\n'.length - 'export const value = 1\n'.length)
    } else if (path === LARGE_PATH) {
      assert.equal(Number(entry.size), BLOCK + 65)
      assert.equal(entry.integrity.blocks.length, 2)
      assert.equal(readEntry(outAsar.buffer, outAsar.parsed.dataOffset, entry).toString('latin1'), 'B'.repeat(BLOCK + 64) + '!')
      assert.notEqual(entry.integrity.hash, before.integrity.hash)
    } else {
      assert.equal(entry.size, before.size, path)
      assert.deepEqual(entry.integrity, before.integrity, path)
      assert.deepEqual(readEntry(outAsar.buffer, outAsar.parsed.dataOffset, entry), readEntry(baseAsar.buffer, baseAsar.parsed.dataOffset, before), path)
    }
  }
  assert.equal(outAsar.parsed.dataOffset + cursor, outAsar.buffer.length)
  verifyAllPackedIntegrity(outAsar.buffer, outAsar.parsed)

  // exe: 仅嵌入的校验值变化，且等于输出 header JSON 的 SHA256
  const baseExe = readFileSync(join(base, 'DeepSeek Harness.exe'))
  const outExe = readFileSync(join(out, 'DeepSeek Harness.exe'))
  assert.equal(outExe.length, baseExe.length)
  assert.ok(outExe.includes(Buffer.from(outAsar.digest, 'latin1')))
  assert.ok(!outExe.includes(Buffer.from(baseAsar.digest, 'latin1')))
  const reverse = Buffer.from(outExe)
  const position = reverse.indexOf(Buffer.from(outAsar.digest, 'latin1'))
  assert.ok(position > 0)
  Buffer.from(baseAsar.digest, 'latin1').copy(reverse, position)
  assert.deepEqual(reverse, baseExe)
  const inspected = inspectBase(out)
  assert.equal(inspected.oldDigest, outAsar.digest)
  assert.equal(inspected.oldGlue, NEW_GLUE)
  assert.equal(inspected.exeRecord.value, outAsar.digest)
  assert.equal(inspected.entries.length, fixture.entries.length)
})

test('parseArgs validates glue, flags, and required positionals', () => {
  assert.deepEqual(parseArgs(['b', 'o', 't.mjs', '--glue', NEW_GLUE]), { baseDir: 'b', outDir: 'o', transformPath: 't.mjs', glue: NEW_GLUE })
  assert.deepEqual(parseArgs(['--glue=' + NEW_GLUE, 'b', 'o', 't.mjs']), { baseDir: 'b', outDir: 'o', transformPath: 't.mjs', glue: NEW_GLUE })
  assert.throws(() => parseArgs(['b', 'o', 't.mjs']), /--glue/u)
  assert.throws(() => parseArgs(['b', 'o', 't.mjs', '--glue', 'ABCDEF0123456789']), /lowercase/u)
  assert.throws(() => parseArgs(['b', 'o', 't.mjs', '--glue', 'short']), /lowercase/u)
  assert.throws(() => parseArgs(['b', 'o', 't.mjs', '--glue', NEW_GLUE, '--bogus']), /unknown option/u)
  assert.throws(() => parseArgs(['b', 'o', 't.mjs', '--glue', NEW_GLUE, '--glue', NEW_GLUE]), /more than once/u)
  assert.throws(() => parseArgs(['b', 'o']), /expected/u)
})

test('CLI usage errors exit 2', (t) => {
  const work = makeWorkDir(t)
  const missing = runCli(['b', 'o', 't.mjs'], work, 'missing-glue')
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /--glue/u)
  const bad = runCli(['b', 'o', 't.mjs', '--glue', 'nope'], work, 'bad-glue')
  assert.equal(bad.status, 2)
})

test('new GLUE must differ from base GLUE and output stays absent', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base)
  const out = join(work, 'out')
  const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
  const run = runCli([base, out, transform, '--glue', OLD_GLUE], work)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /must differ/u)
  assert.equal(existsSync(out), false)
})

test('base exe checksum mismatch is rejected before output creation', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base)
  const exePath = join(base, 'DeepSeek Harness.exe')
  const exe = readFileSync(exePath)
  const header = readAsarRaw(base).digest
  const index = exe.indexOf(Buffer.from(header, 'latin1'))
  assert.ok(index > 0)
  writeFileSync(exePath, Buffer.concat([exe.subarray(0, index), Buffer.from('0'.repeat(64), 'latin1'), exe.subarray(index + 64)]))
  const out = join(work, 'out')
  const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
  const run = runCli([base, out, transform, '--glue', NEW_GLUE], work)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /does not match/u)
  assert.equal(existsSync(out), false)
})

test('exe with duplicate resources\\app.asar integrity records is rejected', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base, { exe: (digest) => makeExe(digest, (records) => [records[0], records[0], records[1]]) })
  const out = join(work, 'out')
  const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
  const run = runCli([base, out, transform, '--glue', NEW_GLUE], work)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /found 2/u)
  assert.equal(existsSync(out), false)
})

test('transform target validation: missing, duplicate, unpacked, malformed targets', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base)
  const cases = [
    ['missing', `export const targets = ['dsh/nope.js']\nexport function transform() { return '' }\n`, /not found/u],
    ['duplicate', `export const targets = [${JSON.stringify(INDEX_PATH)}, ${JSON.stringify(INDEX_PATH)}]\nexport function transform() { return '' }\n`, /duplicate/u],
    ['unpacked', `export const targets = [${JSON.stringify(UNPACKED_PATH)}]\nexport function transform() { return '' }\n`, /unpacked/u],
    ['empty-targets', `export const targets = []\nexport function transform() { return '' }\n`, /non-empty targets/u],
    ['backslash', `export const targets = ['dsh\\\\x.js']\nexport function transform() { return '' }\n`, /clean archive-relative POSIX path/u],
    ['no-transform', `export const targets = [${JSON.stringify(INDEX_PATH)}]\n`, /function transform/u],
    ['no-targets', `export function transform() { return '' }\n`, /targets array/u],
  ]
  for (const [name, body, pattern] of cases) {
    const out = join(work, `out-${name}`)
    const transform = writeTransform(work, `${name}.mjs`, body)
    const run = runCli([base, out, transform, '--glue', NEW_GLUE], work, name)
    assert.equal(run.status, 1, `${name}: ${run.stderr}`)
    assert.match(run.stderr, pattern, name)
    assert.equal(existsSync(out), false, name)
  }
})

test('transform failures leave output uncreated; Uint8Array return is accepted', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base)
  const cases = [
    ['throws', `export const targets = [${JSON.stringify(INDEX_PATH)}]\nexport function transform() { throw new Error('boom-marker') }\n`, /boom-marker/u],
    ['bad-return', `export const targets = [${JSON.stringify(INDEX_PATH)}]\nexport function transform() { return 42 }\n`, /must return string, Buffer, or Uint8Array/u],
    ['undefined-return', `export const targets = [${JSON.stringify(INDEX_PATH)}]\nexport function transform() { }\n`, /must return string, Buffer, or Uint8Array/u],
  ]
  for (const [name, body, pattern] of cases) {
    const out = join(work, `out-${name}`)
    const transform = writeTransform(work, `${name}.mjs`, body)
    const run = runCli([base, out, transform, '--glue', NEW_GLUE], work, name)
    assert.equal(run.status, 1, `${name}: ${run.stderr}`)
    assert.match(run.stderr, pattern, name)
    assert.equal(existsSync(out), false, name)
  }
  // Buffer/Uint8Array 返回值也可用
  const bufferTransform = writeTransform(work, 'buffer.mjs', `export const targets = [${JSON.stringify(INDEX_PATH)}]\nexport function transform(path, source) { return new TextEncoder().encode(source.replace('1', '9')) }\n`)
  const outBuffer = join(work, 'out-buffer')
  const runBuffer = runCli([base, outBuffer, bufferTransform, '--glue', NEW_GLUE], work, 'buffer')
  assert.equal(runBuffer.status, 0, runBuffer.stderr)
  const outAsar = readAsarRaw(outBuffer)
  const entry = walkAsarEntries(outAsar.parsed.header).find((item) => item.path === INDEX_PATH).entry
  assert.equal(readEntry(outAsar.buffer, outAsar.parsed.dataOffset, entry).toString('utf8'), 'export const value = 9\n')
})

test('corrupted base packed data is rejected by integrity verification', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base)
  const asarPath = join(base, 'resources', 'app.asar')
  const buffer = readFileSync(asarPath)
  const parsed = parseAsarBuffer(buffer)
  // Keep header (and exe digest) intact; flip a byte in the first packed file's data region.
  const dataOffset = parsed.dataOffset
  const tampered = Buffer.from(buffer)
  tampered[dataOffset] ^= 0x01
  writeFileSync(asarPath, tampered)
  const out = join(work, 'out')
  const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
  const run = runCli([base, out, transform, '--glue', NEW_GLUE], work)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /SHA256 mismatch|block hash mismatch/u)
  assert.equal(existsSync(out), false)
})

test('filesystem links in base are rejected: junction, hard link, and asar link entry', (t) => {
  const work = makeWorkDir(t)
  // junction
  {
    const base = join(work, 'base-junction')
    mkdirSync(base)
    makeBase(base)
    const target = join(work, 'outside-target')
    mkdirSync(target)
    writeFileSync(join(target, 'x.txt'), 'x')
    const junction = join(base, 'resources', 'linked-dir')
    symlinkSync(target, junction, 'junction')
    const out = join(work, 'out-junction')
    const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
    const run = runCli([base, out, transform, '--glue', NEW_GLUE], work, 'junction')
    assert.equal(run.status, 1)
    assert.match(run.stderr, /link/u)
    assert.equal(existsSync(out), false)
    assert.equal(existsSync(join(target, 'x.txt')), true)
  }
  // hard link
  {
    const base = join(work, 'base-hard')
    mkdirSync(base)
    makeBase(base)
    linkSync(join(base, 'resources', 'dsh-build', 'note.txt'), join(base, 'resources', 'dsh-build', 'hard-note.txt'))
    const out = join(work, 'out-hard')
    const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
    const run = runCli([base, out, transform, '--glue', NEW_GLUE], work, 'hard')
    assert.equal(run.status, 1)
    assert.match(run.stderr, /hard link|link/u)
    assert.equal(existsSync(out), false)
  }
  // asar link entry
  {
    const base = join(work, 'base-asarlink')
    mkdirSync(base)
    makeBase(base, { mutateHeader: (header) => { header.files.dsh.files['bad-link.js'] = { link: 'index.js' } } })
    const out = join(work, 'out-asarlink')
    const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))
    const run = runCli([base, out, transform, '--glue', NEW_GLUE], work, 'asarlink')
    assert.equal(run.status, 1)
    assert.match(run.stderr, /link entry/u)
    assert.equal(existsSync(out), false)
  }
})

test('output location rules reject non-empty, base itself, inside base, and parent of base', (t) => {
  const work = makeWorkDir(t)
  const base = join(work, 'base')
  mkdirSync(base)
  makeBase(base)
  const transform = happyTransform(work, [INDEX_PATH], join(work, 'log'))

  const nonEmpty = join(work, 'non-empty')
  mkdirSync(nonEmpty)
  writeFileSync(join(nonEmpty, 'keep.txt'), 'x')
  let run = runCli([base, nonEmpty, transform, '--glue', NEW_GLUE], work, 'nonempty')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /must be empty/u)
  assert.equal(readFileSync(join(nonEmpty, 'keep.txt'), 'utf8'), 'x')

  run = runCli([base, base, transform, '--glue', NEW_GLUE], work, 'same')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /must not be the base/u)

  run = runCli([base, join(base, 'sub-out'), transform, '--glue', NEW_GLUE], work, 'inside')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /inside it/u)
  assert.equal(existsSync(join(base, 'sub-out')), false)

  run = runCli([base, work, transform, '--glue', NEW_GLUE], work, 'parent')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /base directory must not be inside/u)
})

test('real perf43 base: original header SHA256 matches unique exe value (read-only)', { skip: !existsSync(REAL_BASE) }, () => {
  const info = inspectBase(REAL_BASE)
  assert.equal(info.entries.length, 24761)
  assert.equal(info.entries.filter((entry) => !entry.unpacked).length, 22865)
  assert.equal(info.entries.filter((entry) => entry.unpacked).length, 1896)
  assert.equal(info.oldGlue, 'ace578f66e62e521')
  assert.equal(info.exeRecord.value, info.oldDigest)
  assert.equal(info.oldDigest, '910e1a73a61fcc7a134433fe108f3cd5ca825a4d451ed534afa05f90e14ece5e')
})
