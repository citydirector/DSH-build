// build-desktop-trial.mjs
// 用法: node DSH-build/tools/build-desktop-trial.mjs <base-desktop-dir> <empty-output-dir> <transform.mjs> --glue <16-lowercase-hex>
//
// Why: 本地试验包需要在已核验的成品 Desktop 目录上做增量重打包，而不是从上游全量重编。
//   Electron 的 exe 内嵌一份归档完整性清单，记录 resources\app.asar 头部 JSON 的 SHA256；
//   asar 头部本身又记录每个打包文件的大小、偏移、整体哈希和 4 MiB 块哈希。只改几个 JS 文件时，
//   必须同时重算变更文件的大小/哈希/块哈希、后续全部打包条目的偏移、新的头部 SHA256 和 exe 中的对应值，
//   否则 Electron 拒绝加载归档。本工具只重写目标归档文件，其余资源逐字节保留。
//
// 边界:
//   - 基包只读：所有基包文件以只读方式打开或复制，从不写入、移动或覆盖。
//   - 输出目录必须不存在或为空，且不能与基包相同或互为父子目录。
//   - 顶层 data/、前版试用启动器、旧 GLUE 不进入输出；
//     新 GLUE 由 --glue 显式给出并写成 16 位小写十六进制加换行。
//   - 输入与输出都不允许符号链接、junction、其他重解析点、硬链接，或 asar link 条目。
//   - 外部模块必须导出 targets（非空、唯一、归档内 POSIX 路径数组）和 transform(path, source)。
//     source 是原文件的 UTF-8 字符串；transform 可返回 string、Buffer 或 Uint8Array（可 async）。
//     只有 targets 命中的打包条目会被读取并转换；目标缺失、重复、是目录、是 unpacked 条目都会失败。
//   - 先完成全部基包校验、完整性复核和 transform，再创建输出；校验阶段失败不会留下半成品。
//     写入阶段若磁盘错误等失败，可能留下不完整输出目录，调用方应丢弃该目录。
//   - 退出码: 0 成功, 2 用法或参数错误, 1 校验或构建失败。
import {
  closeSync,
  copyFileSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packAsarHeader, parseAsarHeader, walkAsarEntries } from '../portable/asar-format.mjs'

const USAGE = '用法: node tools/build-desktop-trial.mjs <base-desktop-dir> <empty-output-dir> <transform.mjs> --glue <16-lowercase-hex>'
const HEX16 = /^[0-9a-f]{16}$/u
const HEX64 = /^[0-9a-f]{64}$/u
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const COPY_CHUNK = 4 * 1024 * 1024
const OLD_LAUNCHERS = ['DSH-Baseline.exe', 'DSH-Performance.exe', 'DSH-Fast.cmd', 'DSH-Normal.cmd']
const TOP_EXCLUDED = new Set(['data', ...OLD_LAUNCHERS, 'GLUE', 'DeepSeek Harness.exe'])
const GENERATED_RELATIVE = new Set(['DeepSeek Harness.exe', 'resources/app.asar', 'GLUE'])

class UsageError extends Error {}

function isLinkEntry(fullPath) {
  const stat = lstatSync(fullPath)
  if (stat.isSymbolicLink()) return true
  try {
    const absolute = resolve(fullPath)
    const expected = join(realpathSync.native(dirname(absolute)), basename(absolute))
    const actual = realpathSync.native(absolute)
    return actual.toLowerCase() !== expected.toLowerCase()
  } catch {
    return true
  }
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function readExact(fd, buffer, length, position) {
  let done = 0
  while (done < length) {
    const n = readSync(fd, buffer, done, length - done, position + done)
    if (n <= 0) throw new Error('unexpected end of file')
    done += n
  }
}

function writeExact(fd, buffer, position) {
  let done = 0
  while (done < buffer.length) {
    const n = writeSync(fd, buffer, done, buffer.length - done, position + done)
    if (n <= 0) throw new Error('short write')
    done += n
  }
}

function copyRange(fromFd, toFd, length, fromPosition, toPosition) {
  const chunk = Buffer.alloc(Math.min(COPY_CHUNK, Math.max(length, 1)))
  let copied = 0
  while (copied < length) {
    const wanted = Math.min(chunk.length, length - copied)
    const view = chunk.subarray(0, wanted)
    readExact(fromFd, view, wanted, fromPosition + copied)
    writeExact(toFd, view, toPosition + copied)
    copied += wanted
  }
}

function expectNonNegativeInt(value, label) {
  let number
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && /^\d+$/u.test(value)) number = Number(value)
  else throw new Error(`${label}: expected a non-negative integer, got ${JSON.stringify(value)}`)
  if (!Number.isInteger(number) || number < 0) throw new Error(`${label}: expected a non-negative integer, got ${JSON.stringify(value)}`)
  return number
}

function validateIntegrityShape(integrity, label) {
  if (integrity === null || typeof integrity !== 'object' || Array.isArray(integrity)) throw new Error(`${label}: missing integrity`)
  if (integrity.algorithm !== 'SHA256') throw new Error(`${label}: unsupported integrity algorithm ${JSON.stringify(integrity.algorithm)}`)
  if (typeof integrity.hash !== 'string' || !HEX64.test(integrity.hash)) throw new Error(`${label}: invalid integrity hash`)
  if (!Number.isInteger(integrity.blockSize) || integrity.blockSize <= 0) throw new Error(`${label}: invalid integrity blockSize`)
  if (!Array.isArray(integrity.blocks) || integrity.blocks.length === 0) throw new Error(`${label}: invalid integrity blocks`)
  for (const block of integrity.blocks) {
    if (typeof block !== 'string' || !HEX64.test(block)) throw new Error(`${label}: invalid integrity block hash`)
  }
  return integrity
}

function expectedBlockCount(size, blockSize) {
  return size === 0 ? 1 : Math.ceil(size / blockSize)
}

function readAsarHeaderFd(fd, label) {
  const sizePickle = Buffer.alloc(8)
  readExact(fd, sizePickle, 8, 0)
  const headerSize = sizePickle.readUInt32LE(4)
  if (headerSize < 8 || headerSize > 64 * 1024 * 1024) throw new Error(`${label}: implausible asar header size ${String(headerSize)}`)
  const headerPickle = Buffer.alloc(headerSize)
  readExact(fd, headerPickle, headerSize, 8)
  const { header, dataOffset } = parseAsarHeader(sizePickle, headerPickle)
  const jsonSize = headerPickle.readUInt32LE(4)
  const rawJson = headerPickle.subarray(8, 8 + jsonSize)
  return { header, dataOffset, sizePickle, headerPickle, rawJson, jsonSize, headerSize }
}

function validateHeaderTree(header, dataRegionSize, label) {
  if (header === null || typeof header !== 'object' || Array.isArray(header) || header.files === undefined) {
    throw new Error(`${label}: header has no files map`)
  }
  const entries = []
  const visit = (node, prefix) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node) || node.files === undefined) {
      throw new Error(`${label}: malformed directory at ${prefix || '.'}`)
    }
    if (node.link !== undefined) throw new Error(`${label}: link entry is not supported: ${prefix || '.'}`)
    for (const [name, entry] of Object.entries(node.files)) {
      if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
        throw new Error(`${label}: invalid entry name ${JSON.stringify(name)}`)
      }
      const path = prefix === '' ? name : `${prefix}/${name}`
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${label}: malformed entry ${path}`)
      if (entry.link !== undefined) throw new Error(`${label}: link entry is not supported: ${path}`)
      if (entry.files !== undefined) {
        visit(entry, path)
        continue
      }
      const size = expectNonNegativeInt(entry.size, `${label}: ${path} size`)
      const integrity = validateIntegrityShape(entry.integrity, `${label}: ${path}`)
      if (integrity.blocks.length !== expectedBlockCount(size, integrity.blockSize)) {
        throw new Error(`${label}: ${path}: block count does not match size ${String(size)}`)
      }
      if (entry.unpacked === true) {
        if (entry.offset !== undefined) throw new Error(`${label}: ${path}: unpacked entry must not carry an offset`)
        entries.push({ path, entry, unpacked: true, size })
      } else {
        const offset = expectNonNegativeInt(entry.offset, `${label}: ${path} offset`)
        if (offset + size > dataRegionSize) throw new Error(`${label}: ${path}: data range exceeds archive data region`)
        entries.push({ path, entry, unpacked: false, size, offset })
      }
    }
  }
  visit(header, '')
  const packed = entries.filter((entry) => !entry.unpacked).sort((a, b) => a.offset - b.offset)
  let previousEnd = 0
  for (const entry of packed) {
    if (entry.offset < previousEnd) throw new Error(`${label}: overlapping data ranges at ${entry.path}`)
    previousEnd = Math.max(previousEnd, entry.offset + entry.size)
  }
  if (previousEnd > dataRegionSize) throw new Error(`${label}: packed data exceeds archive data region`)
  return entries
}

function hashEntryFromFd(fd, position, size, integrity) {
  const full = createHash('sha256')
  const blocks = []
  if (size === 0) {
    full.update(Buffer.alloc(0))
    blocks.push(EMPTY_SHA256)
  } else {
    const chunk = Buffer.alloc(Math.min(integrity.blockSize, size))
    let done = 0
    while (done < size) {
      const length = Math.min(integrity.blockSize, size - done)
      const view = chunk.subarray(0, length)
      readExact(fd, view, length, position + done)
      full.update(view)
      blocks.push(sha256Hex(view))
      done += length
    }
  }
  return { hash: full.digest('hex'), blocks }
}

function verifyPackedIntegrity(fd, dataOffset, entries, label) {
  for (const entry of entries) {
    if (entry.unpacked) continue
    const { integrity } = entry.entry
    const actual = hashEntryFromFd(fd, dataOffset + entry.offset, entry.size, integrity)
    if (actual.hash !== integrity.hash) throw new Error(`${label}: ${entry.path}: SHA256 mismatch in original archive`)
    if (actual.blocks.length !== integrity.blocks.length || actual.blocks.some((block, index) => block !== integrity.blocks[index])) {
      throw new Error(`${label}: ${entry.path}: block hash mismatch in original archive`)
    }
  }
}

function computeIntegrity(buffer, template) {
  const integrity = validateIntegrityShape(template, 'transform target integrity')
  const hash = sha256Hex(buffer)
  const blocks = []
  if (buffer.length === 0) {
    blocks.push(EMPTY_SHA256)
  } else {
    for (let position = 0; position < buffer.length; position += integrity.blockSize) {
      blocks.push(sha256Hex(buffer.subarray(position, Math.min(position + integrity.blockSize, buffer.length))))
    }
  }
  return { algorithm: 'SHA256', hash, blockSize: integrity.blockSize, blocks }
}

function findJsonArrayEnd(buffer, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < buffer.length; index += 1) {
    const byte = buffer[index]
    if (inString) {
      if (escaped) escaped = false
      else if (byte === 0x5c) escaped = true
      else if (byte === 0x22) inString = false
    } else if (byte === 0x22) inString = true
    else if (byte === 0x5b || byte === 0x7b) depth += 1
    else if (byte === 0x5d || byte === 0x7d) {
      depth -= 1
      if (depth === 0 && byte === 0x5d) return index + 1
      if (depth <= 0) return -1
    }
  }
  return -1
}

function findExeIntegrity(exeBuffer, label) {
  const marker = Buffer.from('"file":"resources\\\\app.asar"', 'latin1')
  let first = -1
  let count = 0
  let from = 0
  for (;;) {
    const index = exeBuffer.indexOf(marker, from)
    if (index === -1) break
    count += 1
    if (first === -1) first = index
    from = index + 1
  }
  if (count !== 1) throw new Error(`${label}: expected exactly 1 resources\\app.asar integrity record in exe, found ${count}`)
  let start = first
  const lowerBound = Math.max(0, first - 64 * 1024)
  while (start >= lowerBound && exeBuffer[start] !== 0x5b) start -= 1
  if (start < lowerBound) throw new Error(`${label}: integrity record array start not found`)
  const end = findJsonArrayEnd(exeBuffer, start)
  if (end === -1 || end <= first) throw new Error(`${label}: integrity record array end not found`)
  const text = exeBuffer.subarray(start, end).toString('utf8')
  let list
  try {
    list = JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}: embedded integrity JSON is invalid: ${error.message}`)
  }
  if (!Array.isArray(list)) throw new Error(`${label}: embedded integrity record is not an array`)
  const matches = list.filter((item) => item !== null && typeof item === 'object' && item.file === 'resources\\app.asar')
  if (matches.length !== 1) throw new Error(`${label}: expected exactly 1 resources\\app.asar record, found ${matches.length}`)
  const [entry] = matches
  if (entry.alg !== 'SHA256') throw new Error(`${label}: unsupported exe integrity algorithm ${JSON.stringify(entry.alg)}`)
  if (typeof entry.value !== 'string' || !HEX64.test(entry.value)) throw new Error(`${label}: invalid exe integrity value`)
  const valueBytes = Buffer.from(entry.value, 'latin1')
  const valueStart = exeBuffer.indexOf(valueBytes, start)
  if (valueStart === -1 || valueStart + 64 > end) throw new Error(`${label}: exe integrity value offset not found`)
  if (exeBuffer.indexOf(valueBytes, valueStart + 1) !== -1 && exeBuffer.indexOf(valueBytes, valueStart + 1) < end) {
    throw new Error(`${label}: exe integrity value is not unique inside the record`)
  }
  return { value: entry.value, valueStart, valueEnd: valueStart + 64, jsonStart: start, jsonEnd: end, arrayText: text }
}

function inspectBaseInternal(baseInput) {
  const base = resolve(baseInput)
  let baseStat
  try {
    baseStat = lstatSync(base)
  } catch {
    throw new Error(`base directory not found: ${base}`)
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory() || isLinkEntry(base)) throw new Error(`base is not a plain directory: ${base}`)
  const required = ['GLUE', 'version', 'update.json', 'DeepSeek Harness.exe', 'resources/app.asar']
  for (const rel of required) {
    const full = join(base, ...rel.split('/'))
    let stat
    try {
      stat = lstatSync(full)
    } catch {
      throw new Error(`base is missing required file: ${rel}`)
    }
    if (stat.isSymbolicLink() || !stat.isFile() || isLinkEntry(full)) throw new Error(`base required file is a link or not a regular file: ${rel}`)
  }
  const glueText = readFileSync(join(base, 'GLUE'), 'utf8')
  const oldGlue = glueText.trim()
  if (!HEX16.test(oldGlue) || glueText !== `${oldGlue}\n` && glueText !== oldGlue) {
    throw new Error('base GLUE must be 16 lowercase hex characters with an optional trailing newline')
  }
  const exePath = join(base, 'DeepSeek Harness.exe')
  const exeBuffer = readFileSync(exePath)
  const exeRecord = findExeIntegrity(exeBuffer, 'base exe')
  const asarPath = join(base, 'resources', 'app.asar')
  const fd = openSync(asarPath, 'r')
  try {
    const fileSize = fstatSync(fd).size
    const headerInfo = readAsarHeaderFd(fd, 'base asar')
    if (headerInfo.dataOffset > fileSize) throw new Error('base asar: header extends past end of file')
    const dataRegionSize = fileSize - headerInfo.dataOffset
    const entries = validateHeaderTree(headerInfo.header, dataRegionSize, 'base asar')
    const oldDigest = sha256Hex(headerInfo.rawJson)
    if (oldDigest !== exeRecord.value) {
      throw new Error('base exe SHA256 value does not match the SHA256 of the original asar header JSON')
    }
    const walkPaths = walkAsarEntries(headerInfo.header).map((item) => item.path)
    if (walkPaths.length !== entries.length) throw new Error('base asar: entry walk disagrees with validation')
    return {
      fd, base, oldGlue, exeRecord, exeSize: exeBuffer.length, asarPath, asarSize: fileSize,
      ...headerInfo, entries, oldDigest, dataRegionSize,
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function inspectBase(baseInput) {
  const info = inspectBaseInternal(baseInput)
  closeSync(info.fd)
  const { fd: _fd, header: _header, ...summary } = info
  return summary
}

function isInside(parent, child) {
  const a = resolve(parent).toLowerCase()
  const b = resolve(child).toLowerCase()
  return b === a || b.startsWith(a + sep.toLowerCase())
}

function validateOutputLocation(base, out) {
  if (out === resolve(base) || isInside(base, out)) throw new Error('output directory must not be the base directory or inside it')
  if (isInside(out, base)) throw new Error('base directory must not be inside the output directory')
  let stat
  try {
    stat = lstatSync(out)
  } catch {
    stat = undefined
  }
  if (stat !== undefined) {
    if (stat.isSymbolicLink() || isLinkEntry(out)) throw new Error('output directory must not be a link')
    if (!stat.isDirectory()) throw new Error('output path exists and is not a directory')
    if (readdirSync(out).length !== 0) throw new Error('output directory must be empty')
    const parent = dirname(out)
    if (!existsSync(parent)) throw new Error('output parent directory does not exist')
    return { existed: true }
  }
  const parent = dirname(out)
  let parentStat
  try {
    parentStat = lstatSync(parent)
  } catch {
    throw new Error('output parent directory does not exist')
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || isLinkEntry(parent)) throw new Error('output parent must be a plain directory')
  return { existed: false }
}

export function parseArgs(argv) {
  const positional = []
  let glue
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { help: true }
    if (arg === '--glue') {
      if (glue !== undefined) throw new UsageError('--glue specified more than once')
      index += 1
      if (index >= argv.length) throw new UsageError('--glue requires a value')
      glue = argv[index]
    } else if (arg.startsWith('--glue=')) {
      if (glue !== undefined) throw new UsageError('--glue specified more than once')
      glue = arg.slice('--glue='.length)
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }
  if (positional.length !== 3) throw new UsageError('expected <base-desktop-dir> <empty-output-dir> <transform.mjs>')
  if (glue === undefined) throw new UsageError('--glue <16-lowercase-hex> is required')
  if (!HEX16.test(glue)) throw new UsageError('--glue must be 16 lowercase hex characters')
  return { baseDir: positional[0], outDir: positional[1], transformPath: positional[2], glue }
}

async function loadTransformModule(transformPath) {
  const abs = resolve(transformPath)
  let stat
  try {
    stat = lstatSync(abs)
  } catch {
    throw new Error(`transform module not found: ${abs}`)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`transform module is not a regular file: ${abs}`)
  let module
  try {
    module = await import(pathToFileURL(abs).href)
  } catch (error) {
    throw new Error(`failed to import transform module: ${error.message}`)
  }
  if (typeof module.transform !== 'function') throw new Error('transform module must export function transform(path, source)')
  if (!Array.isArray(module.targets) || module.targets.length === 0) throw new Error('transform module must export a non-empty targets array')
  const seen = new Set()
  for (const target of module.targets) {
    if (typeof target !== 'string' || target === '') throw new Error('transform targets must be non-empty strings')
    if (target.startsWith('/') || target.includes('\\') || target.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error(`transform target is not a clean archive-relative POSIX path: ${target}`)
    }
    if (seen.has(target)) throw new Error(`duplicate transform target: ${target}`)
    seen.add(target)
  }
  return { transform: module.transform, targets: [...module.targets] }
}

function planBaseTree(base) {
  const files = []
  const dirs = []
  const visit = (baseDir, rel) => {
    for (const name of readdirSync(baseDir).sort()) {
      const childRel = rel === '' ? name : `${rel}/${name}`
      if (rel === '' && TOP_EXCLUDED.has(name)) continue
      if (GENERATED_RELATIVE.has(childRel)) continue
      const source = join(baseDir, name)
      const stat = lstatSync(source)
      if (stat.isSymbolicLink() || isLinkEntry(source)) throw new Error(`base contains a link, refusing to copy: ${childRel}`)
      if (stat.isDirectory()) {
        dirs.push(childRel)
        visit(source, childRel)
        continue
      }
      if (!stat.isFile()) throw new Error(`base contains an unsupported entry: ${childRel}`)
      if (stat.nlink > 1) throw new Error(`base contains a hard link, refusing to copy: ${childRel}`)
      files.push({ path: childRel, size: stat.size, source })
    }
  }
  visit(base, '')
  return { files, dirs }
}

function copyPlannedTree(plan, out) {
  for (const rel of plan.dirs) mkdirSync(join(out, ...rel.split('/')))
  for (const file of plan.files) copyFileSync(file.source, join(out, ...file.path.split('/')), fsConstants.COPYFILE_EXCL)
}

function writeNewAsar(outPath, info, replacements, packedHeader, totalBytes) {
  const outFd = openSync(outPath, 'wx')
  try {
    writeExact(outFd, packedHeader.sizePickle, 0)
    writeExact(outFd, packedHeader.headerPickle, 8)
    let cursor = packedHeader.dataOffset
    for (const entry of info.entries) {
      if (entry.unpacked) continue
      const replacement = replacements.get(entry.path)
      if (replacement !== undefined) writeExact(outFd, replacement, cursor)
      else copyRange(info.fd, outFd, entry.size, info.dataOffset + entry.offset, cursor)
      cursor += replacement !== undefined ? replacement.length : entry.size
    }
    if (cursor !== packedHeader.dataOffset + totalBytes) throw new Error('asar: data region bookkeeping disagrees')
  } finally {
    closeSync(outFd)
  }
}

function writePatchedExe(base, out, record, newDigest) {
  const destination = join(out, 'DeepSeek Harness.exe')
  copyFileSync(join(base, 'DeepSeek Harness.exe'), destination, fsConstants.COPYFILE_EXCL)
  const fd = openSync(destination, 'r+')
  try {
    writeExact(fd, Buffer.from(newDigest, 'ascii'), record.valueStart)
  } finally {
    closeSync(fd)
  }
}

function collectOutputTree(root) {
  const files = new Map()
  const dirs = new Set()
  const visit = (directory, rel) => {
    for (const name of readdirSync(directory).sort()) {
      const childRel = rel === '' ? name : `${rel}/${name}`
      const full = join(directory, name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink() || isLinkEntry(full)) throw new Error(`output contains a link: ${childRel}`)
      if (stat.isDirectory()) {
        dirs.add(childRel)
        visit(full, childRel)
      } else if (stat.isFile()) {
        if (stat.nlink > 1) throw new Error(`output contains a hard link: ${childRel}`)
        files.set(childRel, stat.size)
      } else {
        throw new Error(`output contains an unsupported entry: ${childRel}`)
      }
    }
  }
  visit(root, '')
  return { files, dirs }
}

function verifyExeBytes(baseExePath, outExePath, record, newDigest) {
  const baseFd = openSync(baseExePath, 'r')
  const outFd = openSync(outExePath, 'r')
  try {
    const baseSize = fstatSync(baseFd).size
    const outSize = fstatSync(outFd).size
    if (baseSize !== outSize) throw new Error('output exe size differs from base exe')
    if (record.valueStart < 0 || record.valueEnd > outSize) throw new Error('exe integrity value range is out of bounds')
    const chunk = Buffer.alloc(1024 * 1024)
    for (let position = 0; position < outSize; position += chunk.length) {
      const length = Math.min(chunk.length, outSize - position)
      const baseView = chunk.subarray(0, length)
      readExact(baseFd, baseView, length, position)
      const outView = Buffer.alloc(length)
      readExact(outFd, outView, length, position)
      const from = Math.max(position, record.valueStart)
      const to = Math.min(position + length, record.valueEnd)
      if (from >= to) {
        if (!baseView.equals(outView)) throw new Error(`output exe differs from base outside the checksum field at ${String(position)}`)
      } else {
        const localFrom = from - position
        const localTo = to - position
        if (!baseView.subarray(0, localFrom).equals(outView.subarray(0, localFrom)) ||
            !baseView.subarray(localTo).equals(outView.subarray(localTo))) {
          throw new Error('output exe differs from base outside the checksum field')
        }
        const baseField = baseView.subarray(localFrom, localTo).toString('latin1')
        const outField = outView.subarray(localFrom, localTo).toString('latin1')
        if (baseField !== record.value) throw new Error('base exe checksum field changed unexpectedly')
        if (outField !== newDigest) throw new Error('output exe does not carry the new checksum value')
      }
    }
    const outExe = readFileSync(outExePath)
    const outRecord = findExeIntegrity(outExe, 'output exe')
    if (outRecord.value !== newDigest) throw new Error('output exe embedded checksum does not match the new header')
    if (outRecord.valueStart !== record.valueStart) throw new Error('output exe checksum field moved unexpectedly')
  } finally {
    closeSync(baseFd)
    closeSync(outFd)
  }
}

function verifyOutput(output) {
  const { base, out, info, replacements, newDigest, glue, copyStats } = output
  const tree = collectOutputTree(out)
  if (tree.files.has('data') || tree.dirs.has('data')) throw new Error('output must not contain top-level data')
  for (const launcher of OLD_LAUNCHERS) {
    if (tree.files.has(launcher)) throw new Error(`output must not contain previous launcher ${launcher}`)
  }
  const expectedFiles = new Map(copyStats.files.map((file) => [file.path, file.size]))
  expectedFiles.set('DeepSeek Harness.exe', info.exeSize)
  expectedFiles.set('resources/app.asar', statSync(join(out, 'resources', 'app.asar')).size)
  expectedFiles.set('GLUE', Buffer.byteLength(`${glue}\n`, 'utf8'))
  if (tree.files.size !== expectedFiles.size) throw new Error(`output file count mismatch: expected ${expectedFiles.size}, found ${tree.files.size}`)
  for (const [path, size] of expectedFiles) {
    if (!tree.files.has(path)) throw new Error(`output is missing expected file: ${path}`)
    if (path !== 'resources/app.asar' && tree.files.get(path) !== size) throw new Error(`output file size mismatch: ${path}`)
  }
  if (tree.dirs.size !== copyStats.dirs.length) throw new Error(`output directory count mismatch: expected ${copyStats.dirs.length}, found ${tree.dirs.size}`)
  const expectedDirs = new Set(copyStats.dirs)
  for (const dir of tree.dirs) if (!expectedDirs.has(dir)) throw new Error(`output has unexpected directory: ${dir}`)
  const glueText = readFileSync(join(out, 'GLUE'), 'utf8')
  if (glueText !== `${glue}\n`) throw new Error('output GLUE content mismatch')
  verifyExeBytes(join(base, 'DeepSeek Harness.exe'), join(out, 'DeepSeek Harness.exe'), info.exeRecord, newDigest)

  const outAsarPath = join(out, 'resources', 'app.asar')
  const outFd = openSync(outAsarPath, 'r')
  try {
    const fileSize = fstatSync(outFd).size
    const headerInfo = readAsarHeaderFd(outFd, 'output asar')
    if (headerInfo.dataOffset > fileSize) throw new Error('output asar: header extends past end of file')
    const dataRegionSize = fileSize - headerInfo.dataOffset
    const outEntries = validateHeaderTree(headerInfo.header, dataRegionSize, 'output asar')
    if (sha256Hex(headerInfo.rawJson) !== newDigest) throw new Error('output asar header SHA256 does not match the output exe value')
    if (outEntries.length !== info.entries.length) throw new Error('output asar entry count changed')
    let cursor = 0
    for (let index = 0; index < outEntries.length; index += 1) {
      const expected = info.entries[index]
      const actual = outEntries[index]
      if (actual.path !== expected.path) throw new Error(`output asar entry order changed at ${actual.path}`)
      if (actual.unpacked !== expected.unpacked) throw new Error(`output asar entry changed unpacked flag: ${actual.path}`)
      if (actual.unpacked) {
        if (actual.size !== expected.size) throw new Error(`output asar unpacked entry size changed: ${actual.path}`)
        if (JSON.stringify(actual.entry.integrity) !== JSON.stringify(expected.entry.integrity)) {
          throw new Error(`output asar unpacked entry integrity changed: ${actual.path}`)
        }
        continue
      }
      if (actual.offset !== cursor) throw new Error(`output asar offset is not contiguous at ${actual.path}`)
      const replacement = replacements.get(actual.path)
      const expectedSize = replacement !== undefined ? replacement.length : expected.size
      const expectedIntegrity = replacement !== undefined
        ? computeIntegrity(replacement, expected.entry.integrity)
        : expected.entry.integrity
      if (actual.size !== expectedSize) throw new Error(`output asar size mismatch for ${actual.path}`)
      if (JSON.stringify(actual.entry.integrity) !== JSON.stringify(expectedIntegrity)) {
        throw new Error(`output asar integrity metadata mismatch for ${actual.path}`)
      }
      const hashed = hashEntryFromFd(outFd, headerInfo.dataOffset + actual.offset, actual.size, actual.entry.integrity)
      if (hashed.hash !== expectedIntegrity.hash || hashed.blocks.length !== expectedIntegrity.blocks.length ||
          hashed.blocks.some((block, blockIndex) => block !== expectedIntegrity.blocks[blockIndex])) {
        throw new Error(`output asar data integrity mismatch for ${actual.path}`)
      }
      const length = actual.size
      const outBuffer = Buffer.alloc(length)
      if (length > 0) readExact(outFd, outBuffer, length, headerInfo.dataOffset + actual.offset)
      if (replacement !== undefined) {
        if (!outBuffer.equals(replacement)) throw new Error(`output asar transformed bytes mismatch for ${actual.path}`)
      } else {
        const baseBuffer = Buffer.alloc(length)
        if (length > 0) readExact(info.fd, baseBuffer, length, info.dataOffset + expected.offset)
        if (!outBuffer.equals(baseBuffer)) throw new Error(`output asar bytes changed for non-target ${actual.path}`)
      }
      cursor += expectedSize
    }
    if (headerInfo.dataOffset + cursor !== fileSize) throw new Error('output asar does not end at EOF after the packed data')
  } finally {
    closeSync(outFd)
  }
}

export async function buildDesktopTrial({ baseDir, outDir, transformPath, glue, log = () => {} }) {
  if (typeof glue !== 'string' || !HEX16.test(glue)) throw new Error('--glue must be 16 lowercase hex characters')
  const base = resolve(baseDir)
  const out = resolve(outDir)
  validateOutputLocation(base, out)
  const info = inspectBaseInternal(base)
  try {
    if (glue === info.oldGlue) throw new Error('new GLUE must differ from the base GLUE')
    const module = await loadTransformModule(transformPath)
    const byPath = new Map(info.entries.map((entry) => [entry.path, entry]))
    for (const target of module.targets) {
      const entry = byPath.get(target)
      if (entry === undefined) throw new Error(`transform target not found in archive: ${target}`)
      if (entry.unpacked) throw new Error(`transform target is unpacked and cannot be transformed in the archive: ${target}`)
    }
    log(`base: ${info.entries.length} entries (${info.entries.filter((entry) => !entry.unpacked).length} packed, ${info.entries.filter((entry) => entry.unpacked).length} unpacked), GLUE ${info.oldGlue}`)
    verifyPackedIntegrity(info.fd, info.dataOffset, info.entries, 'base asar')
    log('base packed entry integrity verified')
    const copyStats = planBaseTree(base)
    const replacements = new Map()
    for (const target of module.targets) {
      const entry = byPath.get(target)
      const sourceBuffer = Buffer.alloc(entry.size)
      if (entry.size > 0) readExact(info.fd, sourceBuffer, entry.size, info.dataOffset + entry.offset)
      const source = sourceBuffer.toString('utf8')
      if (!Buffer.from(source, 'utf8').equals(sourceBuffer)) throw new Error(`transform target is not valid UTF-8 text: ${target}`)
      const result = await module.transform(target, source)
      let replacement
      if (typeof result === 'string') replacement = Buffer.from(result, 'utf8')
      else if (Buffer.isBuffer(result) || result instanceof Uint8Array) replacement = Buffer.from(result)
      else throw new Error(`transform(${target}) must return string, Buffer, or Uint8Array, got ${result === null ? 'null' : typeof result}`)
      replacements.set(target, replacement)
      log(`transformed: ${target} (${entry.size} -> ${replacement.length} bytes)`)
    }
    const newHeader = JSON.parse(JSON.stringify(info.header))
    const newEntriesByPath = new Map(walkAsarEntries(newHeader).map(({ path, entry }) => [path, entry]))
    let cursor = 0
    for (const entry of info.entries) {
      if (entry.unpacked) continue
      const targetEntry = newEntriesByPath.get(entry.path)
      if (targetEntry === undefined) throw new Error(`internal error: missing cloned entry ${entry.path}`)
      const replacement = replacements.get(entry.path)
      if (replacement !== undefined) {
        targetEntry.size = replacement.length
        targetEntry.integrity = computeIntegrity(replacement, entry.entry.integrity)
      } else {
        targetEntry.size = Number(targetEntry.size)
      }
      targetEntry.offset = String(cursor)
      cursor += Number(targetEntry.size)
    }
    const packedHeader = packAsarHeader(newHeader)
    const headerJson = packedHeader.headerPickle.subarray(8, 8 + packedHeader.headerPickle.readUInt32LE(4))
    const newDigest = sha256Hex(headerJson)
    log(`header SHA256: ${info.oldDigest} -> ${newDigest}`)

    if (!existsSync(out)) mkdirSync(out)
    try {
      copyPlannedTree(copyStats, out)
      writeNewAsar(join(out, 'resources', 'app.asar'), info, replacements, packedHeader, cursor)
      writePatchedExe(base, out, info.exeRecord, newDigest)
      writeFileSync(join(out, 'GLUE'), `${glue}\n`, { flag: 'wx' })
    } catch (error) {
      throw new Error(`writing output failed: ${error.message}`)
    }
    try {
      verifyOutput({ base, out, info, replacements, newDigest, glue, copyStats })
    } catch (error) {
      throw new Error(`output verification failed: ${error.message}`)
    }
    log(`output verified: ${copyStats.files.length} copied files, ${copyStats.dirs.length} directories, no data, no links`)
    return {
      baseDir: base, outDir: out, glue, oldGlue: info.oldGlue, newDigest, oldDigest: info.oldDigest,
      targets: module.targets, transformed: [...replacements.keys()],
      entries: info.entries.length,
      packed: info.entries.filter((entry) => !entry.unpacked).length,
      unpacked: info.entries.filter((entry) => entry.unpacked).length,
      copiedFiles: copyStats.files.length, copiedDirs: copyStats.dirs.length,
    }
  } finally {
    closeSync(info.fd)
  }
}

export async function main(argv = process.argv.slice(2)) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`build-desktop-trial: ${error.message}`)
      console.error(USAGE)
      return 2
    }
    throw error
  }
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  try {
    const summary = await buildDesktopTrial({
      ...args,
      log: (line) => console.log(`build-desktop-trial: ${line}`),
    })
    console.log(`build-desktop-trial: ok entries=${summary.entries} targets=${summary.targets.length} copiedFiles=${summary.copiedFiles} glue=${summary.glue} header=${summary.newDigest}`)
    return 0
  } catch (error) {
    console.error(`build-desktop-trial: ${error.message}`)
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
