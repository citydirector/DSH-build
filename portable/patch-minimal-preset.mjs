// 用法: node portable/patch-minimal-preset.mjs (--desktop-source | --runtime) <root> [--check]
// 官方 preset-minimal 的 availability: hidden 将极简排除在新会话菜单之外。
// 删除这一行即可恢复公开，声明的顺序和工具沿用上游文件。
import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText } from './lib/apply-edits.mjs'

const LABEL = 'patch-minimal-preset'
const PRESET = 'presets/minimal.patch.yml'
const PACKAGE = '@deepseek-ai/dsh-web-app'
const HEADER = [
  '- insert:',
  '    - id: preset-minimal',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: minimal',
]
const HIDDEN = '        availability: hidden'

export function patchMinimalPresetText(text) {
  const unexpected = () => new Error(`${LABEL}: unknown or incomplete ${PRESET} declaration`)
  const blankOrComment = /^ *(?:#.*)?$/u
  const lines = text.split(/(?<=\n)/u)
  const content = lines.map(line => line.replace(/\r?\n$/u, ''))
  content[0] = content[0].replace(/^\uFEFF/u, '')
  const start = content.findIndex(line => !blankOrComment.test(line))
  if (start < 0 || HEADER.some((line, index) => content[start + index] !== line)) throw unexpected()

  const order = content[start + HEADER.length]
  if (order !== '        order: 3' && order !== '        order: 4') throw unexpected()
  const availability = start + HEADER.length + 1
  const hidden = content[availability] === HIDDEN
  if (hidden && order !== '        order: 4') throw unexpected()
  const plugins = availability + Number(hidden)
  if (content[plugins] !== '        plugins:') throw unexpected()

  // Guard the owning row before accepting an already-public declaration.
  const body = content.slice(plugins + 1).filter(line => !blankOrComment.test(line))
  if (!/^ {10}- id: [a-z0-9-]+$/u.test(body[0] ?? '') ||
      !/^ {12}name: \S/u.test(body[1] ?? '') ||
      body.some(line => !/^ {10}[^\t]/u.test(line) || /^ +['"]?availability['"]? *:/u.test(line))) {
    throw unexpected()
  }
  if (!hidden) return text
  const before = lines[availability - 1]
  const after = lines[plugins]
  const edit = { name: 'expose minimal', from: before + lines[availability] + after, to: before + after }
  return applyEditsToText(text, [edit], LABEL, PRESET).text
}

function localEntry(root, relativePath, directory = false) {
  const target = join(root, relativePath)
  const stat = lstatSync(target)
  if (realpathSync.native(target) !== target || stat.isSymbolicLink() ||
      !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error(`${LABEL}: expected an ordinary ${directory ? 'directory' : 'file'} at ${target}`)
  }
  return target
}

function replaceFile(path, text) {
  // Replace the directory entry so a pnpm hardlink cannot propagate the edit to its source.
  const pending = join(dirname(path), `.minimal.patch.${randomUUID()}.tmp`)
  const descriptor = openSync(pending, 'wx', lstatSync(path).mode)
  try {
    try {
      writeFileSync(descriptor, text)
    } finally {
      closeSync(descriptor)
    }
    renameSync(pending, path)
  } catch (error) {
    unlinkSync(pending)
    throw error
  }
}

export function patchMinimalPreset(root, { layout, check = false } = {}) {
  if (layout !== 'desktop-source' && layout !== 'runtime') throw new Error(`${LABEL}: unknown layout ${layout}`)
  const packagePath = layout === 'desktop-source' ? 'packages/bundle/web-app' : `node_modules/${PACKAGE}`
  const packageDir = localEntry(realpathSync.native(root), packagePath, true)
  const manifest = JSON.parse(readFileSync(localEntry(packageDir, 'package.json'), 'utf8'))
  const bundlePatches = manifest.dsh?.bundle?.patch
  if (manifest.name !== PACKAGE || !Array.isArray(manifest.files) || manifest.files.filter(file => file === PRESET).length !== 1 ||
      !Array.isArray(bundlePatches) || bundlePatches.filter(patch => patch === `./${PRESET}`).length !== 1) {
    throw new Error(`${LABEL}: ${packageDir} does not declare the shipped ${PACKAGE}/${PRESET}`)
  }
  localEntry(packageDir, 'cordis.patch.yml')
  if (layout === 'runtime') localEntry(packageDir, 'lib/index.js')
  const path = localEntry(packageDir, PRESET)
  const bytes = readFileSync(path)
  const text = bytes.toString('utf8')
  if (!bytes.equals(Buffer.from(text))) throw new Error(`${LABEL}: ${path} is not valid UTF-8`)
  const updated = patchMinimalPresetText(text)
  const changed = updated !== text
  if (changed && !check) replaceFile(path, updated)
  return { path, changed }
}

export function runMinimalPresetCli(args) {
  const [mode, root, check] = args
  if (!['--desktop-source', '--runtime'].includes(mode) || !root || root.startsWith('--') ||
      args.length > 3 || (check !== undefined && check !== '--check')) {
    throw new Error(`Usage: node ${LABEL}.mjs (--desktop-source | --runtime) <root> [--check]`)
  }
  const result = patchMinimalPreset(root, { layout: mode.slice(2), check: check !== undefined })
  return result.changed ? (check ? 'can expose minimal' : 'exposed minimal') : 'minimal already public'
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(`${LABEL}: ${runMinimalPresetCli(process.argv.slice(2))}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
