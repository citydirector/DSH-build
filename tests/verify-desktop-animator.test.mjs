// verify-desktop 的 CUA 动画器检查（上游 630c5a4812 cua-animations）。node:test，零依赖。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ANIMATIONS_PACKAGE, checkAnimator } from '../portable/verify-desktop.mjs'

const BIN = `${ANIMATIONS_PACKAGE}/native/bin/win32-x64`

/** 最小 PE：MZ + e_lfanew → 'PE\0\0' + 机器类型。 */
function fakePe(machine = 0x8664) {
  const bytes = Buffer.alloc(128)
  bytes.writeUInt16LE(0x5a4d, 0)
  bytes.writeUInt32LE(64, 0x3c)
  bytes.writeUInt32LE(0x4550, 64)
  bytes.writeUInt16LE(machine, 68)
  return bytes
}

function makeUnpacked(record, bytes = fakePe()) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-verify-animator-'))
  const directory = join(root, BIN)
  mkdirSync(directory, { recursive: true })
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

test('动画器：记录一致但 PE 架构不对 → 失败', () => {
  const root = makeUnpacked(undefined, fakePe(0xaa64))
  try {
    const [result] = checkAnimator(root, [`${ANIMATIONS_PACKAGE}/package.json`])
    assert.equal(result.ok, false)
    assert.match(result.detail, /PE/u)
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
