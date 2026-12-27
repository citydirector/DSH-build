// 运行: node --test tests/patch-desktop-welcome-retry.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { patchWelcomeSource, patchWelcomeBundle, verifyWelcomeBundle } from '../portable/patch-desktop-welcome-retry.mjs'

const source = `  const openInitialWindow = async (): Promise<void> => {
    if (quitting || recovery.active) return
    const state = await readWelcomeState()
    if (isQuitting() || backend.state.phase !== 'ready') return
    show(state)
  }`
const bundle = `\tconst openInitialWindow = async () => {
\t\tif (quitting || recovery.active) return;
\t\tconst state = await readWelcomeState();
\t\tif (isQuitting() || backend.state.phase !== "ready") return;
\t\tshow(state);
\t};`
const single = bundle.replaceAll('"', "'")

for (const [name, fixture, patch] of [
  ['source', source, patchWelcomeSource], ['bundle', bundle, patchWelcomeBundle],
  ['single-quoted bundle', single, patchWelcomeBundle],
]) {
  test(`${name}: only patch the initial window and preserve line endings`, () => {
    const other = 'const other = async () => (await readWelcomeState()).hasApiKey'
    for (const eol of ['\n', '\r\n']) {
      const input = fixture.replaceAll('\n', eol) + eol + other
      const output = patch(input)
      assert.notEqual(output, input)
      assert.ok(output.endsWith(eol + other))
      assert.doesNotMatch(output.replaceAll(eol, ''), /[\r\n]/u)
      assert.equal(patch(output), output)
      if (patch === patchWelcomeBundle) verifyWelcomeBundle(output)
    }
  })

  test(`${name}: reject missing, ambiguous, mixed and damaged entries`, () => {
    const patched = patch(fixture)
    for (const bad of [fixture.replace('openInitialWindow', 'other'), fixture.replace('readWelcomeState()', 'readSomethingElse()'),
      fixture + fixture, patched + patched, patched + fixture, patched.replace('ECONNRESET', 'EPIPE'),
      patched.replace('shuttingDown || ', ''), patched.replace('state = await readWelcomeState()', 'state = null')]) {
      assert.throws(() => patch(bad), /patch-desktop-welcome-retry/)
    }
  })
}

test('reject a second retry inside a single window entry', () => {
  const patched = patchWelcomeBundle(bundle)
  const retry = patched.slice(patched.indexOf('const welcomeHost'), patched.indexOf('show(state)'))
  assert.throws(() => verifyWelcomeBundle(patched.replace('show(state)', retry + 'show(state)')), /duplicate welcome retry/)
  assert.throws(() => patchWelcomeBundle(bundle.replace('show(state)', retry + 'show(state)')), /duplicate welcome retry/)
})

test('verification requires the complete patch and rejects conflicting quote variants', () => {
  verifyWelcomeBundle(patchWelcomeBundle(single.replaceAll('\t', '  ')))
  assert.throws(() => verifyWelcomeBundle(bundle), /missing welcome retry/)
  assert.throws(() => verifyWelcomeBundle(patchWelcomeBundle(single) + bundle), /found 2/)
  assert.throws(() => verifyWelcomeBundle(patchWelcomeBundle(bundle).replace('terminated', 'failed')), /found 0/)
})

function reset(code = 'ECONNRESET') {
  return new TypeError('terminated', { cause: Object.assign(new Error('read failed'), { code }) })
}

// 执行补丁生成的函数，Host、生命周期和窗口均由测试控制。
function setup(patched, read) {
  const backend = { host: {}, state: { phase: 'ready' } }
  const recovery = { active: false }
  const shown = []
  const create = new Function('backend', 'recovery', 'readWelcomeState', 'show', `
    let quitting = false, shuttingDown = false
    const isQuitting = () => quitting
    ${patched.replace(': Promise<void>', '')}
    return { openInitialWindow, quit() { quitting = true }, stop() { shuttingDown = true } }
  `)
  let calls = 0
  const window = create(backend, recovery, async () => read(++calls), state => shown.push(state))
  return { ...window, backend, recovery, shown, calls: () => calls }
}

for (const [name, patched] of [['source', patchWelcomeSource(source)], ['bundle', patchWelcomeBundle(bundle)]]) {
  test(`${name}: normal read once, reset during body consumption retries once`, async () => {
    const state = { loggedIn: true }
    for (const failFirst of [false, true]) {
      const app = setup(patched, call => {
        if (!failFirst || call > 1) return state
        const body = new ReadableStream({ start(controller) {
          controller.enqueue(Buffer.from('{'))
          setImmediate(() => controller.error(reset()))
        } })
        return new Response(body).json()
      })
      await app.openInitialWindow()
      assert.equal(app.calls(), failFirst ? 2 : 1)
      assert.deepEqual(app.shown, [state])
    }
  })

  test(`${name}: preserve the second failure and all unrelated errors`, async () => {
    for (const errors of [[reset(), reset()], [reset(), new SyntaxError('bad JSON')], [reset('EPIPE')],
      [new TypeError('terminated')], [new TypeError('terminated', { cause: null })],
      [new TypeError('fetch failed', { cause: reset().cause })], [new Error('terminated', { cause: reset().cause })],
      [new SyntaxError('bad JSON')], [new DOMException('aborted', 'AbortError')]]) {
      const app = setup(patched, call => { throw errors[call - 1] })
      await assert.rejects(app.openInitialWindow(), error => error === errors.at(-1))
      assert.equal(app.calls(), errors.length)
      assert.deepEqual(app.shown, [])
    }
  })

  test(`${name}: no retry or stale presentation across Host changes, shutdown or recovery`, async () => {
    for (const change of [app => { app.backend.host = {} }, app => { app.backend.host = undefined },
      app => { app.backend.state.phase = 'starting' }, app => { app.recovery.active = true },
      app => app.quit(), app => app.stop()]) {
      for (const when of [1, 2]) {
        const app = setup(patched, call => {
          if (call === when) change(app)
          if (call === 1) throw reset()
          return {}
        })
        await app.openInitialWindow()
        assert.equal(app.calls(), when)
        assert.deepEqual(app.shown, [])
      }
    }
  })
}
