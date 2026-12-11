// verify-desktop 的 CUA 动画器检查（上游 630c5a4812 cua-animations）。node:test，零依赖。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ANIMATIONS_PACKAGE, checkAnimator } from '../portable/verify-desktop.mjs'

const BIN = `${ANIMATIONS_PACKAGE}/native/bin/win32-x64`

function makeUnpacked(record) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-verify-animator-'))
  const directory = join(root, BIN)
  mkdirSync(directory, { recursive: true })
  const bytes = Buffer.from('MZ fake animator')
  writeFileSync(join(directory, 'dsh-cua-animator.exe'), bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (record !== null) writeFileSync(join(directory, 'dsh-cua-animator.json'), JSON.stringify(record ?? { platform: 'win32-x64', sha256 }) + '\n')
  return root
}

test('动画器：包不在运行时树里 → 不要求', () => {
  assert.deepEqual(checkAnimator(join(tmpdir(), 'nope'), []), [])
})

test('动画器：已 unpack 且与构建记录一致 → 通过', () => {
  const root = makeUnpacked()
  try {
    const [result] = checkAnimator(root, [`${ANIMATIONS_PACKAGE}/package.json`])
    assert.equal(result.ok, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('动画器：只留在 asar 里 / 缺记录 / 记录不符 → 失败', () => {
  const asarOnly = [`${ANIMATIONS_PACKAGE}/package.json`, `${BIN}/dsh-cua-animator.exe`]
  const [inAsar] = checkAnimator(join(tmpdir(), 'nope'), asarOnly)
  assert.equal(inAsar.ok, false)
  assert.match(inAsar.detail, /asar/u)
  for (const record of [null, { platform: 'win32-x64', sha256: '0'.repeat(64) }, { platform: 'win32-arm64' }]) {
    const root = makeUnpacked(record)
    try {
      const [result] = checkAnimator(root, [`${ANIMATIONS_PACKAGE}/package.json`])
      assert.equal(result.ok, false, JSON.stringify(record))
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})
