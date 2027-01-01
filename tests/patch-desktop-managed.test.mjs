import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { patchManaged, targets, transform, verifyManaged } from '../portable/patch-desktop-managed.mjs'
import * as decode from '../portable/lib/managed-decode.mjs'
import * as pages from '../portable/lib/managed-pages.mjs'
import * as receipts from '../portable/lib/managed-receipts.mjs'
import * as jobs from '../portable/lib/managed-jobs.mjs'
import * as mcp from '../portable/lib/managed-mcp.mjs'
import * as diagnostics from '../portable/lib/managed-diagnostics.mjs'

const features = [decode, pages, receipts, jobs, mcp, diagnostics]
const paths = {
  'session-persistence-jsonl': 'session/session-persistence-jsonl', 'session-store': 'core/session-store',
  'session-query': 'session-query/session-query', 'session-search-sqlite': 'session-search/session-search-sqlite',
  'api-session-controller': 'api/session-controller', 'jobs-local': 'jobs/jobs-local',
  'mcp-client': 'mcp/mcp-client', 'app-boot': 'boot/app-boot',
}
function fixture(q) {
  return targets.map(path => {
    const name = path === 'lib/main.js' ? 'desktop-main' : path.split('/')[3].slice(4)
    const file = name === 'desktop-main' ? 'apps/desktop/lib/main.js' : `packages/${paths[name]}/lib/index.js`
    const edits = features.filter(f => f.targets.includes(name)).flatMap(f => f.edits(name, q))
    const source = edits.map(e => e.from).join('\n').replaceAll('\n', '\r\n')
    return { path, file, source, first: edits[0] }
  })
}

for (const q of ['"', "'"]) test(`the combined desktop patch round-trips with ${q} literals`, () => {
  const files = fixture(q)
  assert.equal(files.length, 9)
  const output = new Map(files.map(({ path, source }) => [path, transform(path, source)]))
  const prior = verifyManaged(path => output.get(path))
  for (const { path, source, first } of files) {
    const final = output.get(path)
    assert.equal(transform(path, final), final)
    assert.equal(prior(path), source)
    assert.throws(() => verifyManaged(p => p === path ? source : output.get(p)))
    const anchor = first.from.replaceAll('\n', '\r\n')
    assert.throws(() => transform(path, source.replace(anchor, '')))
    assert.throws(() => transform(path, source + anchor))
    assert.throws(() => transform(path, final + '\n' + first.to))
  }
})

test('the build validates all desktop targets before its first write', t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-managed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = fixture('"')
  for (const { file, source } of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source, { flag: 'wx' })
  }
  const last = files.at(-1)
  writeFileSync(join(root, last.file), 'broken')
  assert.throws(() => patchManaged(root))
  assert.equal(readFileSync(join(root, files[0].file), 'utf8'), files[0].source)
  writeFileSync(join(root, last.file), last.source)
  assert.equal(patchManaged(root), files.length)
  assert.equal(patchManaged(root), 0)
  for (const { file, path, source } of files) {
    assert.equal(readFileSync(join(root, file), 'utf8'), transform(path, source))
  }
})
