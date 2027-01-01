import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { targets, transform, patchTrial, verifyTrial } from '../portable/patch-desktop-trial.mjs'
import * as locality from '../portable/lib/trial-locality.mjs'
import * as states from '../portable/lib/trial-states.mjs'
import * as stalls from '../portable/lib/trial-stalls.mjs'
import * as prompt from '../portable/lib/trial-prompt.mjs'
import * as io from '../portable/lib/trial-io.mjs'
import * as ptc from '../portable/lib/trial-ptc.mjs'
import * as token from '../portable/lib/trial-token.mjs'

const modules = [locality, states, stalls, prompt, io, ptc, token]
const paths = {
  'session-data': 'core/session-data', agent: 'core/agent', 'agent-loop': 'core/agent-loop',
  'token-meter': 'llm/token-meter', 'app-boot': 'boot/app-boot', 'api-session-controller': 'api/session-controller',
  'session-persistence-jsonl': 'session/session-persistence-jsonl', 'session-store': 'core/session-store',
  'session-search-sqlite': 'session-search/session-search-sqlite',
}
function fixtures(q) {
  return targets.map(path => {
    const name = path === 'lib/main.js' ? 'desktop-main' : path.split('/')[3].slice(4)
    const file = name === 'desktop-main' ? 'apps/desktop/lib/main.js' : `packages/${paths[name]}/lib/index.js`
    const anchors = modules.filter(m => m.targets.includes(name)).flatMap(m => m.edits(name, q).map(e => e.from))
    if (name === 'app-boot') anchors.push("'mcpFrames', 'mcpWirePartial',", "'attachmentsMs', 'enqueueMs']")
    const source = anchors.join('\n').replaceAll('\n', '\r\n')
    return { name, path, file, source, anchor: anchors[0].replaceAll('\n', '\r\n') }
  })
}

for (const q of ['"', "'"]) test(`trial targets round-trip using ${q} syntax`, () => {
  const rows = fixtures(q)
  assert.equal(rows.length, 10)
  const output = new Map(rows.map(({ path, source }) => [path, transform(path, source)]))
  const read = verifyTrial(p => output.get(p))
  for (const { source, path, anchor, name } of rows) {
    const result = output.get(path)
    assert.equal(transform(path, result), result)
    assert.equal(read(path), source)
    assert.throws(() => transform(path, source.replace(anchor, '')))
    assert.throws(() => transform(path, source + anchor))
    assert.throws(() => verifyTrial(p => p === path ? source : output.get(p)))
    if (name === 'app-boot') {
      for (const counter of ['ptcBytes', 'stateEvents', 'ioTailReadBytes', 'promptReceiptExpired', 'pageProjection', 'remoteSourceMs']) {
        assert.ok(result.includes(counter), counter)
      }
    }
  }
})

test('validate every upstream module before changing the checkout', t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-trial-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rows = fixtures('"')
  for (const { file, source } of rows.slice(0, -1)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source, { flag: 'wx' })
  }
  assert.throws(() => patchTrial(root))
  assert.equal(readFileSync(join(root, rows[0].file), 'utf8'), rows[0].source)
  const last = rows.at(-1)
  mkdirSync(dirname(join(root, last.file)), { recursive: true })
  writeFileSync(join(root, last.file), last.source, { flag: 'wx' })
  assert.equal(patchTrial(root), rows.length)
  assert.equal(patchTrial(root), 0)
})
