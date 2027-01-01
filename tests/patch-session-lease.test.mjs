import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { patchSessionLock, verifySessionLock } from '../portable/patch-session-lock.mjs'

const fileLock = 'import { FileLock } from "@deepseek-ai/dsh-file-lock";'
const call = 'const lock = await FileLock.tryAcquire(join(dir, LEASE_FILENAME));'
const lease = [
  fileLock,
  'import { join } from "node:path";',
  'const LEASE_FILENAME = "session.lock";',
  'export async function acquire(dir) {',
  '  ' + call,
  '  return lock;',
  '}',
].join('\n')

test('the session lease forwards the resolved Windows path to the shared lock only once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-lease-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'target')
  const link = join(root, 'alias')
  mkdirSync(dir)
  symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir')
  const patched = patchSessionLock(lease)
  assert.equal(patchSessionLock(patched), patched)
  verifySessionLock(patched)
  const fixture = patched.replace(fileLock, 'const FileLock = { tryAcquire: path => path };')
  const { acquire } = await import('data:text/javascript;base64,' + Buffer.from(fixture).toString('base64'))
  if (process.platform === 'win32') {
    // The Windows runner may spell its temp directory as an 8.3 short path.
    const direct = await acquire(dir)
    assert.equal(direct, join(realpathSync.native(dir), 'session.lock'))
    assert.equal(await acquire(link), direct)
  } else {
    assert.equal(await acquire(link), join(link, 'session.lock'))
  }
  const single = lease.replaceAll('"', "'")
  verifySessionLock(patchSessionLock(single))
})

test('unknown, mixed, duplicated, missing and partial lease edits fail verification', () => {
  const patched = patchSessionLock(lease)
  assert.throws(() => verifySessionLock(lease), /missing canonical/)
  for (const raw of [
    '', lease.replace(call, ''), lease.replace('tryAcquire', 'acquire'), lease + call, lease + lease,
    lease.replace('session.lock', 'other.lock'), lease.replace(fileLock, ''), lease + 'dsh-session-lock-${',
    patched.replace('DSH_LOCK_PARENT_MISSING', 'stale'), patched.replace('await canonicalLockPath(lockPath)', 'lockPath'),
    patched + call, patched + patched,
  ]) assert.throws(() => verifySessionLock(raw), /session lock/)
})
